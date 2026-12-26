import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { freePort, healthy } from "../tests/daemon.ts";
import {
  copyEnvironment,
  copyStatus,
  displaySocket,
  ownersCopy,
  startCopy,
  stopCopy,
} from "./copy-daemon.ts";

const root = mkdtempSync(path.join(tmpdir(), "pounce-copy-"));
const FIRST_DISPLAY = 30_000;
const DISPLAYS = 20_000;

function madeUpCopy(name: string) {
  const port = freePort();
  const display = FIRST_DISPLAY + (port % DISPLAYS);
  return { dataDir: path.join(root, name), port, display, runtimeDir: root };
}

const copy = madeUpCopy("data");
const OWNER = { HOME: "/home/ada", XDG_RUNTIME_DIR: "/run/user/1000", PATH: "/usr/bin" };

let first: Awaited<ReturnType<typeof startCopy>>;
let again: Awaited<ReturnType<typeof startCopy>>;
let running: Awaited<ReturnType<typeof copyStatus>>;
let ended: Awaited<ReturnType<typeof copyStatus>>;
let daemonVariables: string[];

const alive = (pid: number | undefined) => {
  try {
    return pid !== undefined && process.kill(pid, 0);
  } catch {
    return false;
  }
};

beforeAll(async () => {
  first = await startCopy(copy);
  again = await startCopy(copy);
  running = await copyStatus(copy);
  daemonVariables = readFileSync(`/proc/${first.pid}/environ`, "utf8").split("\0");
  await stopCopy(copy);
  ended = await copyStatus(copy);
});

afterAll(async () => {
  await stopCopy(copy);
  rmSync(root, { recursive: true, force: true });
});

test("the owner's copy has a port and a data folder of its own", () => {
  expect(ownersCopy(OWNER)).toEqual({
    dataDir: "/home/ada/.local/share/pounce-turp",
    port: 29751,
    display: 29751,
    runtimeDir: "/run/user/1000",
  });
});

test("the copy keeps its settings, profile and output below its data folder", () => {
  const { configDir, profileDir, outputDir, logDir, homeDir, userDirsFile } = loadConfig(
    copyEnvironment(copy, OWNER),
  );
  const outside = [configDir, profileDir, outputDir, logDir, homeDir, userDirsFile].filter(
    (folder) => !folder.startsWith(`${copy.dataDir}/`),
  );
  expect(outside).toEqual([]);
});

test("the copy takes nothing of the owner's desktop, keys or pounce settings along", () => {
  const environment = copyEnvironment(copy, {
    ...OWNER,
    WAYLAND_DISPLAY: "wayland-1",
    ANTHROPIC_API_KEY: "made-up",
    WEB_AGENT_OUTPUT_DIR: "/home/ada/output",
  });
  expect(environment).not.toContainAnyKeys([
    "WAYLAND_DISPLAY",
    "ANTHROPIC_API_KEY",
    "WEB_AGENT_OUTPUT_DIR",
  ]);
});

test("a started copy answers at its own port", () => {
  expect(running).toMatchObject({ state: "running", daemon: { port: copy.port, pid: first.pid } });
});

test("the daemon of the copy runs on the display started for it", () => {
  expect(daemonVariables).toContain(`DISPLAY=:${copy.display}`);
});

test("a second start finds the copy that runs", () => {
  expect(again.pid).toBe(first.pid);
});

test("a display another server has is left to it", async () => {
  const taken = madeUpCopy("taken");
  const second = { ...madeUpCopy("second"), display: taken.display };
  await startCopy(taken);
  const refusal = await startCopy(second).then(
    () => "started",
    (cause: Error) => cause.message,
  );
  const { display } = await copyStatus(taken);
  const kept = { refusal, alive: alive(display?.pid), socket: existsSync(displaySocket(taken)) };
  await stopCopy(taken);
  expect(kept).toEqual({
    refusal: `Xvfb ended before display :${taken.display} was ready.`,
    alive: true,
    socket: true,
  });
});

test("a stopped copy leaves neither its daemon nor its display behind", async () => {
  expect({
    state: ended.state,
    answers: await healthy(copy.port),
    daemon: alive(first.pid),
    display: alive(running.display?.pid),
  }).toEqual({ state: "stopped", answers: false, daemon: false, display: false });
});
