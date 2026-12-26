import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PACKAGE_DIR } from "../src/config/version.ts";
import { inSequence, repeatUntil } from "../src/shared/async.ts";
import { healthy, type SpawnedDaemon, spawnDaemon } from "../tests/daemon.ts";
import { callTool, okTool } from "../tests/mcpHarness.ts";
import { CLOCK_MOVED } from "../tests/moving-clock.ts";
import { type Fixture, startFixture } from "./fixture.ts";
import { openedTab } from "./tools-harness.ts";

const END_MARK = "com.cemalturkcan.turp/ends-session";
const HOURS = Array.from({ length: 13 }, (_, hour) => hour);

type Session = { client: Client; transport: StreamableHTTPClientTransport };

let fixture: Fixture;
let workDir: string;
let daemon: SpawnedDaemon;
const daemons: SpawnedDaemon[] = [];
const clients: Client[] = [];

async function start(name: string, server?: string[]) {
  const started = await spawnDaemon(path.join(workDir, name), {}, PACKAGE_DIR, server);
  daemons.push(started);
  expect(await healthy(started.port), started.stderr()).toBe(true);
  return started;
}

async function connect(to = daemon, sessionId?: string): Promise<Session> {
  const transport = new StreamableHTTPClientTransport(to.endpoint, { sessionId });
  const client = new Client({ name: "session-end-e2e", version: "0" });
  await client.connect(transport);
  clients.push(client);
  return { client, transport };
}

async function open({ client }: Session, route: string) {
  return openedTab(await okTool(client, "navigate", { url: `${fixture.url}${route}` }));
}

async function draftIn(session: Session) {
  const tab = await open(session, "/unsaved");
  await okTool(session.client, "fill", { tab, target: "#draft", value: "not saved" });
  return tab;
}

async function job({ client }: Session, tab: string | undefined, code: string) {
  const started = await okTool(client, "run_script", { tab, background: true, code });
  return /background job (j\d+)/.exec(started)?.[1] ?? "";
}

async function endedJob(session: Session, id: string) {
  return okTool(session.client, "run_script", { job: id, wait: true, timeout_ms: 5000 });
}

const endTabs = ({ client }: Session) => okTool(client, "close_session_tabs");

async function openTabs() {
  const { client } = await connect();
  const listed = await okTool(client, "tabs");
  return listed.split("\n").flatMap((line) => /^(t\d+) \[/.exec(line)?.[1] ?? []);
}

async function listedAs(tab: string, state: RegExp) {
  const { client } = await connect();
  const listed = await repeatUntil(
    async () => {
      const lines = (await okTool(client, "tabs")).split("\n");
      return lines.find((line) => line.startsWith(`${tab} `) && state.test(line));
    },
    { delayMs: () => 100, giveUp: (made) => made >= 50 },
  );
  expect(listed, `${tab} was never listed as ${state}`).toBeDefined();
}

async function unclaimedTab() {
  const { client } = await connect();
  const listed = await okTool(client, "tabs");
  return /^(t\d+) \[unclaimed\]/m.exec(listed)?.[1] ?? "";
}

beforeAll(async () => {
  fixture = await startFixture();
  workDir = await mkdtemp(path.join(tmpdir(), "web-agent-session-end-"));
  daemon = await start("shared");
  await fetch(`http://127.0.0.1:${daemon.port}/open`, {
    method: "POST",
    body: JSON.stringify({ url: `${fixture.url}/article` }),
  });
});

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  await Promise.all(daemons.map((started) => started.stop()));
  await fixture?.close();
  await rm(workDir, { recursive: true, force: true });
});

describe("close_session_tabs", () => {
  test("is the only tool with the mark that ends a session", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const marked = tools.filter(({ _meta }) => _meta?.[END_MARK] === true);
    expect(marked.map(({ name }) => name)).toEqual(["close_session_tabs"]);
  });

  test("answers one line with title and address for each tab", async () => {
    const session = await connect();
    await open(session, "/doc");
    await open(session, "/article");
    expect(await endTabs(session)).toBe(
      `"Fixture Doc" ${fixture.url}/doc\n"Fixture Article" ${fixture.url}/article`,
    );
  });

  test("answers nothing the second time", async () => {
    const session = await connect();
    await open(session, "/doc");
    await endTabs(session);
    expect(await endTabs(session)).toBe("");
  });

  test("closes a tab that asks before leaving", async () => {
    const session = await connect();
    const tab = await draftIn(session);
    await endTabs(session);
    expect(await openTabs()).not.toContain(tab);
  });

  test("closes a tab with an open dialog", async () => {
    const session = await connect();
    const tab = await open(session, "/doc");
    await okTool(session.client, "evaluate", {
      tab,
      expression: "setTimeout(() => alert(1), 100)",
    });
    await listedAs(tab, /alert/);
    await endTabs(session);
    expect(await openTabs()).not.toContain(tab);
  });

  test("closes a tab whose page never stops running", async () => {
    const session = await connect();
    const tab = await open(session, "/doc");
    await okTool(session.client, "evaluate", {
      tab,
      expression: "setTimeout(() => { for (;;); }, 100)",
    });
    await listedAs(tab, /\(unresponsive\)/);
    await endTabs(session);
    expect(await openTabs()).not.toContain(tab);
  });

  test("closes a tab with a running script", async () => {
    const session = await connect();
    const tab = await open(session, "/doc");
    await job(session, tab, "await sleep(600000);");
    await endTabs(session);
    expect(await openTabs()).not.toContain(tab);
  });

  test("ends a background script that runs on a tab", async () => {
    const session = await connect();
    const tab = await open(session, "/doc");
    const id = await job(session, tab, "await sleep(600000);");
    await endTabs(session);
    expect(await endedJob(session, id)).toContain(`${id} failed `);
  });

  test("ends a background script on a tab the script opened itself", async () => {
    const session = await connect();
    const id = await job(
      session,
      undefined,
      "await openTab(); log('opened'); await sleep(600000);",
    );
    await repeatUntil(
      async () =>
        /opened/.test(await okTool(session.client, "run_script", { job: id })) ? true : undefined,
      { delayMs: () => 50, giveUp: (made) => made >= 100 },
    );
    await endTabs(session);
    expect(await endedJob(session, id)).toContain(`${id} failed `);
  });

  test("ends a script a call still waits for", async () => {
    const session = await connect();
    const tab = await open(session, "/doc");
    const running = callTool(session.client, "run_script", {
      tab,
      code: "await page.evaluate(() => { document.title = 'Script started'; }); await sleep(100000);",
    });
    await okTool(session.client, "evaluate", {
      tab,
      expression:
        "new Promise((resolve) => { const look = () => document.title === 'Script started' ? resolve(true) : setTimeout(look, 20); look(); })",
    });
    await endTabs(session);
    expect((await running).text).toContain("The script was stopped because its session");
  });

  test("leaves the tab of another session open", async () => {
    const other = await connect();
    const tab = await open(other, "/doc");
    const session = await connect();
    await open(session, "/article");
    await endTabs(session);
    expect(await openTabs()).toContain(tab);
  });

  test("leaves the script another session runs on its own tab running", async () => {
    const other = await connect();
    const id = await job(other, await open(other, "/doc"), "await sleep(3000); return 'done';");
    const session = await connect();
    await open(session, "/article");
    await endTabs(session);
    expect(await endedJob(other, id)).toContain("Returned: done");
  });

  test("leaves the owner's tab the session has used open", async () => {
    const session = await connect();
    const tab = await unclaimedTab();
    await okTool(session.client, "read_page", { tab });
    await endTabs(session);
    expect(await openTabs()).toContain(tab);
  });
});

describe("a session ended by DELETE", () => {
  test("has its tabs closed when the answer comes", async () => {
    const session = await connect();
    const tab = await draftIn(session);
    await session.transport.terminateSession();
    expect(await openTabs()).not.toContain(tab);
  });

  test("has the scripts on its tabs ended", async () => {
    const session = await connect();
    const id = await job(session, await open(session, "/doc"), "await sleep(600000);");
    await session.transport.terminateSession();
    expect(await endedJob(await connect(), id)).toContain(`${id} failed `);
  });

  test("leaves the tab of another session open", async () => {
    const other = await connect();
    const tab = await open(other, "/doc");
    const session = await connect();
    await open(session, "/article");
    await session.transport.terminateSession();
    expect(await openTabs()).toContain(tab);
  });

  test("leaves the owner's tab open", async () => {
    const session = await connect();
    const tab = await unclaimedTab();
    await okTool(session.client, "read_page", { tab });
    await session.transport.terminateSession();
    expect(await openTabs()).toContain(tab);
  });

  test("has a tab closed that a script without one opens later", async () => {
    const session = await connect();
    const id = await job(
      session,
      undefined,
      `await sleep(1000); log("opened " + tabId(await openTab("${fixture.url}/doc")));`,
    );
    await session.transport.terminateSession();
    const ended = await endedJob(await connect(), id);
    const tab = /opened (t\d+)/.exec(ended)?.[1] ?? "";
    const gone = await repeatUntil(
      async () => ((await openTabs()).includes(tab) ? undefined : true),
      { delayMs: () => 100, giveUp: (made) => made >= 30 },
    );
    expect({ tab, gone }).toEqual({ tab: expect.stringMatching(/^t\d+$/), gone: true });
  });
});

describe("a connection with session ids", () => {
  test("speaks protocol version 2025-11-25", async () => {
    const answer = await fetch(daemon.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "session-end-e2e", version: "0" },
        },
      }),
    });
    expect(await answer.text()).toContain('"protocolVersion":"2025-11-25"');
  });

  test("gives every connection a session of its own", async () => {
    const [first, second] = [await connect(), await connect()];
    expect(first.transport.sessionId).toBeString();
    expect(first.transport.sessionId).not.toBe(second.transport.sessionId);
  });

  test("goes on with its tab after the connection broke", async () => {
    const broken = await connect();
    const tab = await open(broken, "/doc");
    const waiting = callTool(broken.client, "wait_for", { tab, text: "never there" });
    waiting.catch(() => undefined);
    await broken.client.close();
    const back = await connect(daemon, broken.transport.sessionId);
    expect(await okTool(back.client, "tabs")).toMatch(new RegExp(`^${tab} \\[yours\\]`, "m"));
  });
});

describe("after thirteen hours", () => {
  let later: SpawnedDaemon;
  let pinging: Session;
  let silent: Session;
  let tab: string;

  async function hourPasses(hour: number) {
    await pinging.client.ping();
    later.process.kill("SIGUSR2");
    const moved = await repeatUntil(
      async () => (later.stderr().split(CLOCK_MOVED).length - 1 > hour ? true : undefined),
      { delayMs: () => 20, giveUp: (made) => made >= 250 },
    );
    expect(moved, later.stderr()).toBe(true);
  }

  beforeAll(async () => {
    later = await start("clock", [
      process.execPath,
      "--preload",
      "./tests/moving-clock-daemon.ts",
      "src/server.ts",
    ]);
    pinging = await connect(later);
    silent = await connect(later);
    tab = await open(pinging, "/doc");
    await inSequence(HOURS, hourPasses);
  });

  test("a session that only pings still has its tab", async () => {
    expect(await okTool(pinging.client, "tabs")).toMatch(new RegExp(`^${tab} \\[yours\\]`, "m"));
  });

  test("a session without a request is gone", async () => {
    await expect(silent.client.ping()).rejects.toThrow(/Session not found/);
  });
});
