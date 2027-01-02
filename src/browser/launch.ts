import { backgroundDisplay, type AgentScreen } from "./foreground.ts";
import { clearHyprlandRules, hyprlandWindow, type HyprlandWindow } from "./hyprland.ts";
import {
  clearAgentDisplays,
  clearOwnerDisplays,
  displayLock,
  displaySocket,
  displaysFolder,
  freeDisplay,
  newAuthority,
} from "./displays.ts";
import { installSoundExtension } from "../screens/extension/index.ts";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { runCommand } from "../cli/process.ts";
import { logEvent } from "../log/logger.ts";
import { repeatUntil } from "../shared/async.ts";
import type { BrowserLife } from "./browsers.ts";
import { arrivingDownloads } from "./downloads.ts";
import { clearStaleProfileLock } from "./profile-lock.ts";
import type { Browser, BrowserContext, BrowserType } from "playwright-core";
import { LEGACY_SERVICE, SERVICE_NAME } from "../cli/daemon-control.ts";
import type { Runner } from "../cli/process.ts";
import type { Config } from "../config/config.ts";
import { messageOf, ToolError } from "../shared/errors.ts";
import { REF_ENGINE, refEngineSource } from "./ref-check.ts";

const engines = new Map<Config["engine"], Promise<BrowserType>>();

export function loadChromium(engine: Config["engine"]) {
  const loading = engines.get(engine) ?? loadEngine(engine);
  engines.set(engine, loading);
  return loading;
}

async function loadEngine(engine: Config["engine"]) {
  const module =
    engine === "patchright" ? await import("patchright") : await import("playwright-core");
  // SAFETY: patchright is a drop-in fork of playwright-core with the same runtime API; only its type declarations live in another package.
  const playwright = module as typeof import("playwright-core");
  await playwright.selectors.register(REF_ENGINE, refEngineSource(), { contentScript: true });
  return playwright.chromium;
}

type LaunchParameters = NonNullable<Parameters<BrowserType["launchPersistentContext"]>[1]>;
type ChannelParameters = Omit<LaunchParameters, "acceptDownloads"> & {
  acceptDownloads: "internal-browser-default";
};
type LaunchChannel = {
  launchPersistentContext(params: ChannelParameters, timeout: number): Promise<BrowserContext>;
};

export function leavingDownloads(chromium: BrowserType): BrowserType {
  // SAFETY: Playwright's client offers downloads as accepted or denied only, while its server also knows to leave them to the browser. Any behaviour set on the owner's context, "default" too, takes the window away from Chrome's own "Save page as", so none may be set there.
  const { _channel: channel } = chromium as BrowserType & { _channel: LaunchChannel };
  const launching: LaunchChannel = Object.create(channel, {
    launchPersistentContext: {
      value: (params: LaunchParameters, timeout: number) =>
        channel.launchPersistentContext(
          { ...params, acceptDownloads: "internal-browser-default" },
          timeout,
        ),
    },
  });
  return Object.create(chromium, { _channel: { value: launching } });
}

export function skipInjectRoute(context: BrowserContext) {
  // SAFETY: patchright installs a catch-all context route for init scripts that disables the HTTP cache and holds every document of every tab until its whole body has arrived, while the scripts are already registered over CDP when each page attaches; marking the route as installed keeps it off.
  Object.assign(context, { routeInjecting: true });
}

const SANDBOX_FAILURE = /no usable sandbox|setuid sandbox|suid sandbox|namespace/i;

export function sandboxLaunchError(cause: unknown, sandbox: boolean) {
  if (!sandbox) return undefined;
  const message = messageOf(cause);
  if (!SANDBOX_FAILURE.test(message)) return undefined;
  const detail =
    message
      .split("\n")
      .find((line) => SANDBOX_FAILURE.test(line))
      ?.trim() ?? message;
  return new ToolError(
    `Chrome could not start its sandbox: ${detail.slice(0, 300)}`,
    "This kernel or container does not allow the Chrome sandbox (unprivileged user namespaces). Enable them, or restart the daemon with WEB_AGENT_CHROME_SANDBOX=false to launch Chrome without the sandbox.",
  );
}

export function contextOptions(config: Config) {
  return {
    viewport: null,
    colorScheme: null,
    locale: config.locale,
    timezoneId: config.timezoneId,
    acceptDownloads: true,
  };
}

export function launchOptions(config: Config) {
  return {
    ...contextOptions(config),
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    channel: config.executablePath ? undefined : config.channel,
    executablePath: config.executablePath,
    headless: config.headless,
    ignoreDefaultArgs: ["--password-store=basic", "--use-mock-keychain", "--disable-sync"],
    chromiumSandbox: config.chromeSandbox,
    args: ["--hide-crash-restore-bubble", "--test-type", ...ownArgs(config)],
  };
}

function ownArgs({ passwordStore, extraArgs }: Config) {
  return [`--password-store=${passwordStore}`, ...extraArgs];
}

export const DISPLAY_VARIABLES = new Set([
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "HYPRLAND_INSTANCE_SIGNATURE",
]);

async function sessionDisplay(runner: Runner) {
  const result = await runner(["systemctl", "--user", "show-environment"]);
  if (result.code !== 0) return [];
  return result.stdout.split("\n").flatMap((line) => {
    const split = line.indexOf("=");
    const key = line.slice(0, split);
    const value = line.slice(split + 1);
    return split > 0 && DISPLAY_VARIABLES.has(key) && value && !value.startsWith("$'")
      ? [[key, value] as const]
      : [];
  });
}

function runsAsService(cgroup: string) {
  const unit = cgroup.trim().split("/").at(-1);
  return unit === SERVICE_NAME || unit === LEGACY_SERVICE;
}

function withUtf8Names(env: Record<string, string>) {
  const language = env.LANGUAGE || env.LC_ALL || env.LC_MESSAGES || env.LANG;
  return { ...env, ...(language && { LANGUAGE: language }), LC_ALL: "C.UTF-8" };
}

export async function launchEnvironment(
  env: NodeJS.ProcessEnv,
  runner: Runner,
  cgroup: string,
): Promise<Record<string, string>> {
  const inherited = Object.entries(env).flatMap(([key, value]) =>
    value === undefined ? [] : [[key, value] as const],
  );
  const session = runsAsService(cgroup) ? await sessionDisplay(runner) : [];
  return withUtf8Names(Object.fromEntries([...inherited, ...session]));
}

async function virtualDisplay(folder: string) {
  const number = freeDisplay();
  const display = `:${number}`;
  const { cookie, file } = newAuthority(folder, "agents-" + number, number);
  const forget = () => rmSync(file, { force: true });
  try {
    const server = Bun.spawn(
      [
        "Xvfb",
        display,
        "-screen",
        "0",
        "1920x1080x24",
        "-auth",
        file,
        "-nolisten",
        "tcp",
        "-terminate",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    void server.exited.then(forget);
    const ready = await repeatUntil(
      async () => {
        const pid = await readFile(displayLock(number), "utf8").catch(() => "");
        return Number(pid) === server.pid && existsSync(displaySocket(number)) ? true : undefined;
      },
      { delayMs: () => 50, giveUp: () => server.exitCode !== null || server.signalCode !== null },
    );
    if (!ready) throw new ToolError("Xvfb ended before the agents' display was ready.");
    const stop = () => {
      server.kill();
      forget();
    };
    return { display, authority: file, screen: { number, cookie }, stop };
  } catch (cause) {
    forget();
    throw cause;
  }
}

async function agentsOptions(config: Config, screens: boolean) {
  const downloadsPath = arrivingDownloads(config);
  await mkdir(downloadsPath, { recursive: true });
  const options = { ...launchOptions(config), downloadsPath };
  options.ignoreDefaultArgs.push("--disable-extensions", "--mute-audio");
  options.args.push(
    "--disable-audio-output",
    ...(screens ? ["--auto-accept-this-tab-capture"] : []),
    "--enable-unsafe-extension-debugging",
    "--allowlisted-extension-id=" + (await installSoundExtension(config.dataDir)),
  );
  return options;
}

const WRAPPERS = new Map([
  ["chrome", "google-chrome-stable"],
  ["chrome-beta", "google-chrome-beta"],
  ["chrome-dev", "google-chrome-unstable"],
]);

function ownerOptions(config: Config) {
  const options = launchOptions(config);
  const wrapper = WRAPPERS.get(options.channel ?? "");
  return {
    ...options,
    focusControl: true,
    reducedMotion: null,
    forcedColors: null,
    contrast: null,
    executablePath: options.executablePath ?? (wrapper && Bun.which(wrapper)) ?? undefined,
    ignoreDefaultArgs: true,
    args: [
      `--user-data-dir=${config.profileDir}`,
      "--remote-debugging-pipe",
      "--no-startup-window",
      "--no-first-run",
      ...(config.headless ? ["--headless"] : []),
      ...(config.chromeSandbox ? [] : ["--no-sandbox", "--test-type"]),
      ...ownArgs(config),
    ],
  };
}

async function clearDisplays({ name, config }: BrowserLife, signature: string | undefined) {
  const folder = displaysFolder(config.dataDir);
  if (name === "agents") clearAgentDisplays(folder);
  else await Promise.all([clearOwnerDisplays(folder), clearHyprlandRules(folder, signature)]);
}

type Desktop = {
  stop: () => void | Promise<void>;
  owner?: HyprlandWindow;
  agents?: AgentScreen;
};

async function displayFor(
  { name, config }: BrowserLife,
  env: Record<string, string>,
  args: string[],
  acting: () => boolean,
): Promise<Desktop> {
  const folder = displaysFolder(config.dataDir);
  if (name === "owner" && env.WAYLAND_DISPLAY) {
    if (!env.HYPRLAND_INSTANCE_SIGNATURE)
      throw new ToolError(
        "The owner's Wayland window requires HYPRLAND_INSTANCE_SIGNATURE to keep desktop focus.",
      );
    const owner = await hyprlandWindow(env.HYPRLAND_INSTANCE_SIGNATURE, folder);
    args.push("--ozone-platform=wayland");
    return { stop: owner.stop, owner };
  }
  const agents = name === "agents" ? await virtualDisplay(folder) : undefined;
  const { display, authority, stop } = agents ?? (await backgroundDisplay(env, folder, acting));
  delete env.WAYLAND_DISPLAY;
  if (name === "agents") {
    delete env.HYPRLAND_INSTANCE_SIGNATURE;
    args.push("--disable-gpu-compositing");
  }
  if (authority) env.XAUTHORITY = authority;
  env.DISPLAY = display;
  env.XDG_SESSION_TYPE = "x11";
  args.push("--ozone-platform=x11");
  return { stop, agents: agents?.screen };
}

export const ownerDisplays = new WeakMap<Browser, NonNullable<Desktop["owner"]>>();
export const agentDisplays = new WeakMap<Browser, AgentScreen>();

export async function launchBrowser(life: BrowserLife, screens: boolean, acting: () => boolean) {
  const { config, name, otherProfileDir } = life;
  await mkdir(config.profileDir, { recursive: true });
  const profile = await realpath(config.profileDir);
  if (profile === (await realpath(otherProfileDir).catch(() => undefined)))
    throw new ToolError("The two browsers need different profiles.");
  const engine = await loadChromium(config.engine);
  const chromium = name === "owner" ? leavingDownloads(engine) : engine;
  const lock = await clearStaleProfileLock(config.profileDir);
  if (lock === "cleared")
    logEvent("profile_lock_cleared", { profileDir: config.profileDir }, "warn");
  if (lock === "in-use") throw new ToolError("The browser profile is already in use.");
  const cgroup = await readFile("/proc/self/cgroup", "utf8").catch(() => "");
  const env = await launchEnvironment(process.env, runCommand, cgroup);
  const options = name === "owner" ? ownerOptions(config) : await agentsOptions(config, screens);
  await clearDisplays(life, env.HYPRLAND_INSTANCE_SIGNATURE);
  const screen = config.headless ? undefined : await displayFor(life, env, options.args, acting);
  try {
    const context = await chromium.launchPersistentContext(config.profileDir, {
      ...options,
      env,
    });
    if (screen) context.once("close", screen.stop);
    const browser = context.browser();
    if (browser && screen?.owner) ownerDisplays.set(browser, screen.owner);
    if (browser && screen?.agents) agentDisplays.set(browser, screen.agents);
    return context;
  } catch (cause) {
    await screen?.stop();
    throw sandboxLaunchError(cause, config.chromeSandbox) ?? cause;
  }
}
