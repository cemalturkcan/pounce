import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { format } from "node:util";
import { z } from "zod";
import { displaysFolder, newAuthority } from "../src/browser/displays.ts";
import { ensureDaemon } from "../src/cli/daemon-control.ts";
import { loadConfig } from "../src/config/config.ts";
import { writeStderr } from "../src/log/stderr.ts";
import { daemonPresence, refuseSecondDaemon, stopDaemon } from "../src/server/daemon.ts";
import { repeatUntil } from "../src/shared/async.ts";
import { parseJsonOrThrow } from "../src/shared/decode.ts";

const COPY_NAME = "pounce-turp";
const COPY_PORT = 29751;
const COPY_DISPLAY = 29751;
const SCREEN = "1920x1080x24";
const POLL_MS = 100;
const STOP_TIMEOUT_MS = 30_000;
const INHERITED = ["PATH", "LANG", "LC_ALL", "TZ", "USER", "LOGNAME"];
const USAGE = "Usage: bun scripts/copy-daemon.ts start|stop|status";

type Copy = { dataDir: string; port: number; display: number; runtimeDir: string };

const displayRecord = z.object({ pid: z.number(), started: z.string() });
type DisplayRecord = z.infer<typeof displayRecord>;

export function ownersCopy(env: NodeJS.ProcessEnv): Copy {
  const { HOME, XDG_RUNTIME_DIR } = env;
  if (!HOME || !XDG_RUNTIME_DIR) throw new Error("HOME and XDG_RUNTIME_DIR must be set.");
  return {
    dataDir: path.join(HOME, ".local", "share", COPY_NAME),
    port: COPY_PORT,
    display: COPY_DISPLAY,
    runtimeDir: XDG_RUNTIME_DIR,
  };
}

export function copyEnvironment(copy: Copy, env: NodeJS.ProcessEnv) {
  const { dataDir } = copy;
  const inherited = INHERITED.flatMap((key) => {
    const value = env[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  return {
    ...Object.fromEntries(inherited),
    HOME: path.join(dataDir, "home"),
    XDG_CONFIG_HOME: path.join(dataDir, "config"),
    XDG_DATA_HOME: path.join(dataDir, "share"),
    XDG_CACHE_HOME: path.join(dataDir, "cache"),
    XDG_STATE_HOME: path.join(dataDir, "state"),
    XDG_RUNTIME_DIR: copy.runtimeDir,
    XDG_SESSION_TYPE: "x11",
    DISPLAY: `:${copy.display}`,
    XAUTHORITY: path.join(displaysFolder(dataDir), authorityName(copy)),
    DBUS_SESSION_BUS_ADDRESS: "disabled:",
    PULSE_SERVER: `unix:${path.join(dataDir, "no-sound")}`,
    PIPEWIRE_RUNTIME_DIR: path.join(dataDir, "no-sound"),
    WEB_AGENT_DAEMON_PORT: String(copy.port),
    WEB_AGENT_DATA_DIR: dataDir,
    WEB_AGENT_DAEMON_DATA_DIR: dataDir,
    WEB_AGENT_PASSWORD_STORE: "basic",
    WEB_AGENT_SECRETS: "none",
    WEB_AGENT_ASK_ADAPTER: "off",
    WEB_AGENT_SCREENS_SOCKET: path.join(copy.runtimeDir, COPY_NAME, "screens.sock"),
  };
}

const authorityName = (copy: Copy) => "copy-" + copy.display;

const forgetCookie = (copy: Copy) =>
  rmSync(path.join(displaysFolder(copy.dataDir), authorityName(copy)), { force: true });

function prepareFolders(copy: Copy) {
  const env = copyEnvironment(copy, {});
  const downloads = path.join(env.HOME, "Downloads");
  for (const dir of [
    path.join(env.XDG_CONFIG_HOME, "pounce"),
    env.XDG_DATA_HOME,
    env.XDG_CACHE_HOME,
    env.XDG_STATE_HOME,
    downloads,
  ])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(env.XDG_CONFIG_HOME, "user-dirs.dirs"),
    `XDG_DOWNLOAD_DIR="${downloads}"\n`,
  );
}

function startedAt(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const [state, ...fields] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return state === "Z" ? undefined : fields[18];
  } catch {
    return undefined;
  }
}

const displayFile = (copy: Copy) => path.join(copy.dataDir, "display.json");

function runningDisplay(copy: Copy): DisplayRecord | undefined {
  let text: string;
  try {
    text = readFileSync(displayFile(copy), "utf8");
  } catch {
    return undefined;
  }
  const record = parseJsonOrThrow(text, displayRecord);
  return startedAt(record.pid) === record.started ? record : undefined;
}

export const displaySocket = (copy: Copy) => `/tmp/.X11-unix/X${copy.display}`;

function displayOwner(copy: Copy) {
  try {
    return Number(readFileSync(`/tmp/.X${copy.display}-lock`, "utf8"));
  } catch {
    return undefined;
  }
}

async function startDisplay(copy: Copy) {
  const { file } = newAuthority(displaysFolder(copy.dataDir), authorityName(copy), copy.display);
  const log = openSync(path.join(copy.dataDir, "display.log"), "a");
  const child = spawn(
    "Xvfb",
    [`:${copy.display}`, "-screen", "0", SCREEN, "-auth", file, "-nolisten", "tcp", "-noreset"],
    { detached: true, stdio: ["ignore", log, log] },
  );
  let ended = false;
  child.once("exit", () => (ended = true));
  child.once("error", () => (ended = true));
  child.unref();
  const ready = await repeatUntil(
    async () => (displayOwner(copy) === child.pid && existsSync(displaySocket(copy))) || undefined,
    { delayMs: () => POLL_MS, giveUp: () => ended },
  );
  const started = child.pid && startedAt(child.pid);
  if (!ready || !child.pid || !started) {
    forgetCookie(copy);
    throw new Error(`Xvfb ended before display :${copy.display} was ready.`);
  }
  const record: DisplayRecord = { pid: child.pid, started };
  writeFileSync(displayFile(copy), `${JSON.stringify(record)}\n`);
}

async function processEnded(pid: number, started: string | undefined) {
  const ended = await repeatUntil(
    async () => (started === undefined || startedAt(pid) !== started ? true : undefined),
    { delayMs: () => POLL_MS, giveUp: (made) => made * POLL_MS >= STOP_TIMEOUT_MS },
  );
  if (!ended) throw new Error(`Process ${pid} does not end.`);
}

async function stopDisplay(copy: Copy) {
  const display = runningDisplay(copy);
  if (display) {
    process.kill(display.pid, "SIGTERM");
    await processEnded(display.pid, display.started);
  }
  rmSync(displayFile(copy), { force: true });
  forgetCookie(copy);
}

const configOf = (copy: Copy) => loadConfig(copyEnvironment(copy, {}));

export async function startCopy(copy: Copy, env: NodeJS.ProcessEnv = process.env) {
  prepareFolders(copy);
  const present = runningDisplay(copy);
  if (!present) await startDisplay(copy);
  const surroundings = copyEnvironment(copy, env);
  try {
    return await ensureDaemon(loadConfig(surroundings), surroundings);
  } catch (cause) {
    if (!present) await stopDisplay(copy);
    throw cause;
  }
}

export async function stopCopy(copy: Copy) {
  prepareFolders(copy);
  const config = configOf(copy);
  const { state, registry } = await daemonPresence(config);
  if (registry && state === "not responding") throw new Error(refuseSecondDaemon(state, registry));
  const started = registry && startedAt(registry.pid);
  const stopped = await stopDaemon(config);
  if (registry && stopped.stopped) await processEnded(registry.pid, started);
  await stopDisplay(copy);
  return stopped;
}

export async function copyStatus(copy: Copy) {
  prepareFolders(copy);
  const { state, registry } = await daemonPresence(configOf(copy));
  return { state, daemon: registry, display: runningDisplay(copy) };
}

async function main(command: string | undefined) {
  const copy = ownersCopy(process.env);
  if (command === "start") return startCopy(copy);
  if (command === "stop") return stopCopy(copy);
  if (command === "status") return copyStatus(copy);
  throw new Error(USAGE);
}

if (import.meta.main)
  try {
    process.stdout.write(`${JSON.stringify(await main(process.argv[2]), null, 2)}\n`);
  } catch (cause) {
    writeStderr(format(cause));
    process.exitCode = 1;
  }
