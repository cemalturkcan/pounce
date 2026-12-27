import { backgroundDisplay, hyprlandWindow } from "./foreground.ts";
import { installSoundExtension } from "../screens/extension/index.ts";
import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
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
    args: [
      `--password-store=${config.passwordStore}`,
      "--hide-crash-restore-bubble",
      "--test-type",
      ...config.extraArgs,
    ],
  };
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

export async function launchEnvironment(
  env: NodeJS.ProcessEnv,
  runner: Runner,
  cgroup: string,
): Promise<Record<string, string>> {
  const inherited = Object.entries(env).flatMap(([key, value]) =>
    value === undefined ? [] : [[key, value] as const],
  );
  const session = runsAsService(cgroup) ? await sessionDisplay(runner) : [];
  return Object.fromEntries([...inherited, ...session]);
}

function freeDisplay(): number {
  const number = randomInt(100, 60000);
  const lock = `/tmp/.X${number}-lock`;
  const socket = `/tmp/.X11-unix/X${number}`;
  return existsSync(lock) || existsSync(socket) ? freeDisplay() : number;
}

async function virtualDisplay(number: number) {
  const lock = `/tmp/.X${number}-lock`;
  const socket = `/tmp/.X11-unix/X${number}`;
  const display = `:${number}`;
  const server = Bun.spawn(
    ["Xvfb", display, "-screen", "0", "1920x1080x24", "-nolisten", "tcp", "-terminate"],
    { stdout: "ignore", stderr: "ignore" },
  );
  const ready = await repeatUntil(
    async () => {
      const pid = await readFile(lock, "utf8").catch(() => "");
      return Number(pid) === server.pid && existsSync(socket) ? true : undefined;
    },
    { delayMs: () => 50, giveUp: () => server.exitCode !== null || server.signalCode !== null },
  );
  if (!ready) throw new ToolError("Xvfb ended before the agents' display was ready.");
  return { display, stop: () => server.kill() };
}

async function agentsOptions(config: Config) {
  const options = launchOptions(config);
  options.ignoreDefaultArgs.push("--disable-extensions", "--mute-audio");
  options.args.push(
    "--disable-audio-output",
    "--auto-accept-this-tab-capture",
    "--enable-unsafe-extension-debugging",
    "--allowlisted-extension-id=" + (await installSoundExtension(config.dataDir)),
  );
  return options;
}

function ownerOptions(config: Config) {
  const options = launchOptions(config);
  return {
    ...options,
    ignoreDefaultArgs: true,
    args: [
      `--user-data-dir=${config.profileDir}`,
      "--remote-debugging-pipe",
      "--no-startup-window",
      "--disable-extensions",
      "--no-first-run",
      "--no-default-browser-check",
      ...(config.headless ? ["--headless"] : []),
      ...(config.chromeSandbox ? [] : ["--no-sandbox"]),
      ...options.args,
    ],
  };
}

async function displayFor(
  name: BrowserLife["name"],
  env: Record<string, string>,
  args: string[],
  acting: () => boolean,
) {
  if (name === "owner" && env.WAYLAND_DISPLAY) {
    if (!env.HYPRLAND_INSTANCE_SIGNATURE)
      throw new ToolError(
        "The owner's Wayland window requires HYPRLAND_INSTANCE_SIGNATURE to keep desktop focus.",
      );
    const workspace = await hyprlandWindow(env.HYPRLAND_INSTANCE_SIGNATURE);
    args.push("--ozone-platform=wayland", "--class=" + workspace.name);
    return workspace;
  }
  const screen =
    name === "agents"
      ? await virtualDisplay(freeDisplay())
      : await backgroundDisplay(env.DISPLAY, freeDisplay(), acting);
  delete env.WAYLAND_DISPLAY;
  if (name === "agents") {
    delete env.XAUTHORITY;
    delete env.HYPRLAND_INSTANCE_SIGNATURE;
  }
  env.DISPLAY = screen.display;
  env.XDG_SESSION_TYPE = "x11";
  args.push("--ozone-platform=x11");
  return screen;
}

export const ownerDisplays = new WeakMap<Browser, { signature: string; name: string }>();
export const agentDisplays = new WeakMap<Browser, string>();

export async function launchBrowser(
  { config, name, otherProfileDir }: BrowserLife,
  acting: () => boolean,
) {
  await mkdir(config.profileDir, { recursive: true });
  const downloadsPath = arrivingDownloads(config);
  await mkdir(downloadsPath, { recursive: true });
  const profile = await realpath(config.profileDir);
  if (profile === (await realpath(otherProfileDir).catch(() => undefined)))
    throw new ToolError("The two browsers need different profiles.");
  const chromium = await loadChromium(config.engine);
  const lock = await clearStaleProfileLock(config.profileDir);
  if (lock === "cleared")
    logEvent("profile_lock_cleared", { profileDir: config.profileDir }, "warn");
  if (lock === "in-use") throw new ToolError("The browser profile is already in use.");
  const cgroup = await readFile("/proc/self/cgroup", "utf8").catch(() => "");
  const env = await launchEnvironment(process.env, runCommand, cgroup);
  const options = name === "owner" ? ownerOptions(config) : await agentsOptions(config);
  const screen = config.headless ? undefined : await displayFor(name, env, options.args, acting);
  try {
    const context = await chromium.launchPersistentContext(config.profileDir, {
      ...options,
      downloadsPath,
      env,
    });
    if (screen) context.once("close", screen.stop);
    const browser = context.browser();
    if (browser && screen && "name" in screen && env.HYPRLAND_INSTANCE_SIGNATURE)
      ownerDisplays.set(browser, { signature: env.HYPRLAND_INSTANCE_SIGNATURE, name: screen.name });
    if (browser && name === "agents" && screen && env.DISPLAY)
      agentDisplays.set(browser, env.DISPLAY);
    return context;
  } catch (cause) {
    await screen?.stop();
    throw sandboxLaunchError(cause, config.chromeSandbox) ?? cause;
  }
}
