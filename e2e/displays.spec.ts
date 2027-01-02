import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PACKAGE_DIR } from "../src/config/version.ts";
import { repeatUntil } from "../src/shared/async.ts";
import { startMcpHarness, type McpHarness } from "../tests/mcpHarness.ts";

const COOKIE_NAME = "MIT-MAGIC-COOKIE-1";
const work = mkdtempSync(path.join(tmpdir(), "pounce-displays-"));
const socketOf = (display: string) => "/tmp/.X11-unix/X" + display.slice(1);
const padded = (text: Buffer) => Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4)]);

async function accepts(display: string, cookie?: Buffer) {
  const name = Buffer.from(cookie ? COOKIE_NAME : "");
  const data = cookie ?? Buffer.alloc(0);
  const setup = Buffer.alloc(12);
  setup[0] = 0x6c;
  setup.writeUInt16LE(11, 2);
  setup.writeUInt16LE(name.length, 6);
  setup.writeUInt16LE(data.length, 8);
  const socket = connect(socketOf(display));
  try {
    await once(socket, "connect");
    socket.write(Buffer.concat([setup, padded(name), padded(data)]));
    const [answer] = await once(socket, "data");
    return answer[0] === 1;
  } finally {
    socket.destroy();
  }
}

function cookieIn(file: string) {
  return readFileSync(file).subarray(-16);
}

function environmentOf(pid: string) {
  try {
    const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    return env.some((line) => line.startsWith("DISPLAY=")) ? env : undefined;
  } catch {
    return undefined;
  }
}

function startedBy(pid: string) {
  return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").split(" ").filter(Boolean);
}

function chromeOf(profileDir: string) {
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name)))
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split(/[\0 ]/);
      if (
        !args.includes("--user-data-dir=" + profileDir) ||
        args.some((a) => a.startsWith("--type="))
      )
        continue;
      const env = environmentOf(pid) ?? startedBy(pid).map(environmentOf).find(Boolean) ?? [];
      const read = (key: string) =>
        env.find((line) => line.startsWith(key + "="))?.slice(key.length + 1);
      return { display: read("DISPLAY") ?? "", authority: read("XAUTHORITY") };
    } catch {
      continue;
    }
  throw new Error("No Chrome runs with this profile.");
}

function field(bytes: Buffer) {
  const size = Buffer.alloc(2);
  size.writeUInt16BE(bytes.length);
  return Buffer.concat([size, bytes]);
}

function authorityEntry(number: string, cookie: Buffer) {
  return Buffer.concat([
    Buffer.from([255, 255]),
    ...[Buffer.alloc(0), Buffer.from(number), Buffer.from(COOKIE_NAME), cookie].map(field),
  ]);
}

const guarded = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
const foreign = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
const desktop = ":" + randomInt(60_000, 65_000);
const session = path.join(work, "session-authority");
let server: Bun.Subprocess;

beforeAll(async () => {
  writeFileSync(
    session,
    Buffer.concat([authorityEntry("7", foreign), authorityEntry(desktop.slice(1), guarded)]),
    { mode: 0o600 },
  );
  server = Bun.spawn(["Xvfb", desktop, "-auth", session, "-nolisten", "tcp", "-noreset"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await repeatUntil(async () => existsSync(socketOf(desktop)) || undefined, {
    delayMs: () => 50,
    giveUp: () => server.exitCode !== null,
  });
});

afterAll(async () => {
  server.kill();
  await server.exited;
  rmSync(work, { recursive: true, force: true });
});

const DESKTOP = {
  DISPLAY: desktop,
  XAUTHORITY: session,
  WAYLAND_DISPLAY: undefined,
  HYPRLAND_INSTANCE_SIGNATURE: undefined,
};

async function onDesktop<Result>(use: () => Promise<Result>) {
  const before = { ...process.env };
  for (const [key, value] of Object.entries(DESKTOP))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  try {
    return await use();
  } finally {
    for (const key of Object.keys(DESKTOP))
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
  }
}

async function headed(use: (harness: McpHarness) => Promise<void>) {
  const harness = await startMcpHarness({
    name: "displays",
    env: { WEB_AGENT_HEADLESS: "false" },
  });
  try {
    await use(harness);
  } finally {
    await harness.close();
  }
}

test("only who has the cookie file reaches the agents' display", () =>
  headed(async ({ deps, config, workDir }) => {
    const context = await deps.manager.ensureContext("agents");
    const { display, authority } = chromeOf(config.agentsProfileDir);
    expect(await accepts(display)).toBe(false);
    if (!authority) throw new Error("No cookie file.");
    const cookie = cookieIn(authority);
    expect(await accepts(display, foreign)).toBe(false);
    expect(await accepts(display, cookie)).toBe(true);
    expect(statSync(authority).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(authority)).mode & 0o777).toBe(0o700);
    expect(authority.startsWith(workDir)).toBe(true);
    const pid = readFileSync(`/tmp/.X${display.slice(1)}-lock`, "utf8").trim();
    const args = readFileSync(`/proc/${pid}/cmdline`);
    expect(args.includes(cookie.toString("hex")) || args.includes(cookie)).toBe(false);
    const closed = context.waitForEvent("close");
    await deps.manager.shutdown();
    await closed;
    expect(existsSync(authority)).toBe(false);
  }));

test("the owner's browser opens on a desktop that asks for a cookie, with this cookie alone", () =>
  headed(({ deps, config }) =>
    onDesktop(async () => {
      expect(await accepts(desktop)).toBe(false);
      await deps.manager.ensureContext("owner");
      const { display, authority } = chromeOf(config.profileDir);
      expect(display).not.toBe(desktop);
      if (!authority) throw new Error("No cookie file.");
      expect(authority).not.toBe(session);
      expect(statSync(authority).mode & 0o777).toBe(0o600);
      const copied = readFileSync(authority);
      expect(copied.includes(foreign)).toBe(false);
      expect(await accepts(display, cookieIn(authority))).toBe(true);
      expect(await accepts(display)).toBe(false);
      await deps.manager.shutdown();
      expect(existsSync(authority)).toBe(false);
      expect(existsSync(socketOf(display))).toBe(false);
    }),
  ));

async function killedPounce(harness: McpHarness, code: string, PATH = process.env.PATH) {
  const { workDir } = harness;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { BrowserManager } = await import("${PACKAGE_DIR}/src/browser/manager.ts");
       const { loadConfig } = await import("${PACKAGE_DIR}/src/config/config.ts");
       const { hyprlandWindow } = await import("${PACKAGE_DIR}/src/browser/hyprland.ts");
       const manager = new BrowserManager(loadConfig(process.env));
       process.stdout.write(String(await (async () => { ${code} })()));
       setInterval(() => undefined, 1000);`,
    ],
    {
      env: {
        ...process.env,
        PATH,
        HOME: workDir,
        WEB_AGENT_DATA_DIR: workDir,
        WEB_AGENT_HEADLESS: "false",
        WEB_AGENT_PASSWORD_STORE: "basic",
      },
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const { value } = await child.stdout.getReader().read();
  return {
    said: new TextDecoder().decode(value),
    async kill() {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

const chromeGone = (profileDir: string) =>
  repeatUntil(
    async () => {
      try {
        chromeOf(profileDir);
      } catch {
        return true;
      }
    },
    { delayMs: () => 50, giveUp: (made) => made > 100 },
  );

test("a killed pounce leaves no display of the owner's browser after the next start", () =>
  headed((harness) =>
    onDesktop(async () => {
      const { deps, config } = harness;
      const pounce = await killedPounce(harness, 'await manager.ensureContext("owner");');
      const { display, authority } = chromeOf(config.profileDir);
      await pounce.kill();
      expect(existsSync(socketOf(display))).toBe(true);
      await chromeGone(config.profileDir);
      await deps.manager.ensureContext("owner");
      expect(existsSync(socketOf(display))).toBe(false);
      if (!authority) throw new Error("No cookie file.");
      expect(existsSync(authority)).toBe(false);
    }),
  ));

test("a killed pounce leaves no cookie of the agents' display after the next start", () =>
  headed(async (harness) => {
    const { deps, config } = harness;
    const pounce = await killedPounce(harness, 'await manager.ensureContext("agents");');
    const { display, authority } = chromeOf(config.agentsProfileDir);
    await pounce.kill();
    await chromeGone(config.agentsProfileDir);
    await deps.manager.ensureContext("agents");
    if (!authority) throw new Error("No cookie file.");
    expect(existsSync(authority)).toBe(false);
    expect(existsSync(socketOf(display))).toBe(false);
  }));

test("a killed pounce leaves no window rule in Hyprland after the next start", () =>
  headed((harness) =>
    onDesktop(async () => {
      const tools = path.join(work, "bin");
      const told = path.join(work, "hyprctl.log");
      mkdirSync(tools);
      writeFileSync(path.join(tools, "hyprctl"), `#!/bin/sh\necho "$@" >> ${told}\necho ok\n`, {
        mode: 0o700,
      });
      const folder = path.join(harness.config.dataDir, "displays");
      const pounce = await killedPounce(
        harness,
        `return (await hyprlandWindow("made-up", "${folder}")).name;`,
        tools,
      );
      await pounce.kill();
      const disabled = () =>
        readFileSync(told, "utf8")
          .split("\n")
          .filter((line) => line.startsWith("-i made-up eval if") && line.includes(pounce.said));
      expect(disabled()).toEqual([]);
      const next = await killedPounce(harness, 'await manager.ensureContext("owner");', tools);
      await next.kill();
      await chromeGone(harness.config.profileDir);
      await harness.deps.manager.ensureContext("owner");
      expect(disabled()).toEqual([expect.stringContaining("set_enabled(false)")]);
      expect(readdirSync(folder).filter((name) => name.startsWith("hyprland-"))).toEqual([]);
    }),
  ));
