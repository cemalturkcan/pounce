import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { sleep } from "../src/shared/async.ts";
import { freePort, healthy, type SpawnedDaemon, spawnDaemon } from "../tests/daemon.ts";
import { callTool, okTool } from "../tests/mcpHarness.ts";
import { startFixture, type Fixture } from "./fixture.ts";
import { connectSocket } from "./screens-peer.ts";

const jsonValue = z.json();
const jsonObject = z.record(z.string(), jsonValue);

type Daemon = SpawnedDaemon & { clients: Client[] };

let fixture: Fixture;
let workDir: string;
const daemons: Daemon[] = [];

async function startDaemon(dataDir: string, env: NodeJS.ProcessEnv = {}): Promise<Daemon> {
  const spawned = await spawnDaemon(dataDir, { DISPLAY: "", WAYLAND_DISPLAY: "", ...env });
  const daemon: Daemon = { ...spawned, clients: [] };
  daemons.push(daemon);
  expect(await healthy(daemon.port), `daemon not healthy:\n${daemon.stderr()}`).toBe(true);
  return daemon;
}

async function stopDaemon(daemon: Daemon) {
  await Promise.all(daemon.clients.map((client) => client.close().catch(() => undefined)));
  await daemon.stop();
}

async function connect(daemon: Daemon) {
  const client = new Client({ name: "daemon-tabs-e2e", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(daemon.endpoint));
  daemon.clients.push(client);
  return client;
}

const call = callTool;
const ok = okTool;

const openedId = (text: string) => /Opened (t\d+)/.exec(text)?.[1] ?? "";

beforeAll(async () => {
  fixture = await startFixture();
  workDir = await mkdtemp(path.join(tmpdir(), "web-agent-daemon-tabs-"));
});

afterAll(async () => {
  await Promise.all(daemons.map(stopDaemon));
  await fixture?.close();
  await rm(workDir, { recursive: true, force: true });
});

test("agents keep a sign-in across jobs and a daemon restart", async () => {
  const dataDir = path.join(workDir, "persistent-login");
  const address = fixture.url.replace("127.0.0.1", "192.0.2.10");
  const settings = {
    WEB_AGENT_DEFAULT_LAUNCH_ARGS: "--host-resolver-rules=MAP 192.0.2.10 127.0.0.1",
  };
  const first = await startDaemon(dataDir, settings);
  const before = await connect(first);
  const tab = openedId(await ok(before, "navigate", { browser: "agents", url: address }));
  await ok(before, "evaluate", {
    tab,
    expression: "document.cookie='session=active; Max-Age=3600'",
  });
  await ok(before, "close_session_tabs");
  await stopDaemon(first);
  const next = await startDaemon(dataDir, settings);
  const after = await connect(next);
  const later = openedId(await ok(after, "navigate", { browser: "agents", url: address }));
  expect(await ok(after, "evaluate", { tab: later, expression: "document.cookie" })).toContain(
    "session=active",
  );
  await stopDaemon(next);
});

test("the file of a download nobody collected is still there after a daemon restart", async () => {
  const dataDir = path.join(workDir, "restart-download");
  const settings = { HOME: dataDir, XDG_CONFIG_HOME: path.join(dataDir, "config") };
  const first = await startDaemon(dataDir, settings);
  const client = await connect(first);
  const saved = await ok(client, "navigate", { url: `${fixture.url}/download` });
  const file = /^Downloaded .* to (.+)$/m.exec(saved)?.[1] ?? "";
  await stopDaemon(first);
  const next = await startDaemon(dataDir, settings);
  await ok(await connect(next), "navigate", { url: fixture.url });
  expect(await readFile(file, "utf8")).toBe("a,b\n1,2\n");
  await stopDaemon(next);
});

test("a tab id from before a daemon restart is not open afterwards and never names another page", async () => {
  const dataDir = path.join(workDir, "restart");
  const first = await startDaemon(dataDir);
  const before = await connect(first);
  const old = openedId(await ok(before, "navigate", { url: `${fixture.url}/article` }));
  expect(old).toMatch(/^t\d+$/);
  await stopDaemon(first);

  const second = await startDaemon(dataDir);
  const after = await connect(second);
  const fresh = openedId(await ok(after, "navigate", { url: `${fixture.url}/doc` }));
  expect(fresh).not.toBe(old);
  const stale = await call(after, "snapshot", { tab: old });
  expect(stale.isError).toBe(true);
  expect(stale.text).toMatch(
    new RegExp(
      `Tab ${old} is not open \\(it was at ${fixture.url}/article "Fixture Article"\\); it was open before the daemon restarted`,
    ),
  );
  await stopDaemon(second);
});

test("a tab closed in this daemon is described with its last url and title", async () => {
  const daemon = await startDaemon(path.join(workDir, "closed"));
  const client = await connect(daemon);
  const tab = openedId(await ok(client, "navigate", { url: `${fixture.url}/doc` }));
  await ok(client, "tabs", { close: [tab] });
  const gone = await call(client, "snapshot", { tab });
  expect(gone.isError).toBe(true);
  expect(gone.text).toMatch(
    new RegExp(
      `^Tab ${tab} is not open \\(it was at ${fixture.url}/doc "Fixture Doc"\\); it was closed\\.`,
    ),
  );
  await stopDaemon(daemon);
});

test("acting on a tab of another live session is allowed and noted at the start of the result", async () => {
  const daemon = await startDaemon(path.join(workDir, "owners"));
  const owner = await connect(daemon);
  const other = await connect(daemon);
  const tab = openedId(await ok(owner, "navigate", { url: fixture.url }));
  const foreign = await ok(other, "read_page", { tab, max_chars: 200 });
  expect(foreign, foreign).toStartWith(`Note: ${tab} belongs to another session.\n`);
  expect(foreign).toMatch(/Fixture/);
  expect(await ok(owner, "read_page", { tab, max_chars: 200 })).not.toMatch(
    /belongs to another session/,
  );
  await stopDaemon(daemon);
});

test("a tab a navigate call opens while its session ends is closed when the call ends", async () => {
  const daemon = await startDaemon(path.join(workDir, "ending"));
  const transport = new StreamableHTTPClientTransport(daemon.endpoint);
  const ending = new Client({ name: "daemon-tabs-e2e", version: "0" });
  await ending.connect(transport);
  daemon.clients.push(ending);
  const opening = call(ending, "navigate", { url: `${fixture.url}/doc` }).catch(() => undefined);
  await sleep(50);
  await transport.terminateSession();
  await Promise.race([opening, sleep(5000)]);
  await sleep(500);
  const other = await connect(daemon);
  const opened = tabLines(await ok(other, "tabs")).filter((line) =>
    line.includes(`${fixture.url}/doc`),
  );
  expect(opened).toEqual([]);
  await stopDaemon(daemon);
});

const EVENT_PREFIX = String.raw`(?:Event \(\d\d:\d\d:\d\d[+-]\d\d:\d\d\)|Earlier event \(\d\d:\d\d:\d\d[+-]\d\d:\d\d, before this call\)): `;
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("tabs that open or close outside a tool action name the opener, the time and any running tool", async () => {
  const daemon = await startDaemon(path.join(workDir, "events"));
  const client = await connect(daemon);
  const tab = openedId(await ok(client, "navigate", { url: `${fixture.url}/popups` }));
  const opener = escaped(`${fixture.url}/popups`);

  const clicked = await ok(client, "click", { tab, target: "#open-popup" });
  const events = /opened new tab t\d+/.test(clicked)
    ? clicked
    : `${clicked}\n${await ok(client, "press", { tab, key: "Shift" })}`;
  const popup = /opened new tab (t\d+)/.exec(events)?.[1] ?? "";
  expect(popup, events).toMatch(/^t\d+$/);
  expect(events).toMatch(
    new RegExp(
      `^${EVENT_PREFIX}opened new tab ${popup} from ${tab} \\(${opener}\\), during click on ${tab}$`,
      "m",
    ),
  );

  await ok(client, "click", { tab: popup, target: "#finish" });
  await sleep(300);
  const closed = await ok(client, "press", { tab, key: "Shift" });
  expect(closed).toMatch(
    new RegExp(
      `^${EVENT_PREFIX}tab ${popup} \\(popup\\) closed, with no tool call running on ${tab}; this tab ${tab} is at ${opener}$`,
      "m",
    ),
  );

  await ok(client, "evaluate", {
    tab,
    expression: `document.body.insertAdjacentHTML("beforeend", '<button id="later" onclick="setTimeout(() => window.open(\\'/article\\', \\'_blank\\'), 2500)">Later</button>'); "added"`,
  });
  await ok(client, "click", { tab, target: "#later" });
  await sleep(4000);
  const later = await ok(client, "press", { tab, key: "Shift" });
  expect(later).toMatch(
    new RegExp(
      `^Earlier event \\(\\d\\d:\\d\\d:\\d\\d[+-]\\d\\d:\\d\\d, before this call\\): opened new tab t\\d+ from ${tab} \\(${opener}\\), with no tool call running on ${tab}$`,
      "m",
    ),
  );
  await stopDaemon(daemon);
});

test("a navigation blocked by the client names the Chrome policy file and pattern that match it", async () => {
  const policyRoot = path.join(workDir, "policies");
  await mkdir(path.join(policyRoot, "managed"), { recursive: true });
  const blockedPath = `${new URL(fixture.url).host}/blocked`;
  await writeFile(
    path.join(policyRoot, "managed", "agent.json"),
    JSON.stringify({ URLBlocklist: [blockedPath] }),
  );
  const daemon = await startDaemon(path.join(workDir, "policy"), {
    WEB_AGENT_CHROME_POLICY_DIRS: `${path.join(policyRoot, "managed")}:${path.join(policyRoot, "recommended")}`,
  });
  const client = await connect(daemon);
  const tab = openedId(await ok(client, "navigate", { url: fixture.url }));
  await ok(client, "intercept", { tab, action: "add", url: "/blocked", mode: "block" });
  await ok(client, "intercept", { tab, action: "add", url: "/other-block", mode: "block" });

  const blocked = await call(client, "navigate", { tab, url: `${fixture.url}/blocked/page` });
  expect(blocked.isError).toBe(true);
  expect(blocked.text).toMatch(/ERR_BLOCKED_BY_CLIENT/);
  expect(blocked.text).toContain(
    `Chrome policy: URLBlocklist pattern "${blockedPath}" in ${path.join(policyRoot, "managed", "agent.json")} matches ${fixture.url}/blocked/page.`,
  );

  const other = await call(client, "navigate", { tab, url: `${fixture.url}/other-block` });
  expect(other.isError).toBe(true);
  expect(other.text).toMatch(/ERR_BLOCKED_BY_CLIENT/);
  expect(other.text).not.toMatch(/Chrome policy/);
  await stopDaemon(daemon);
});

async function postOpen(port: number, body: string, headers: Record<string, string> = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/open`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  return {
    status: response.status,
    json: jsonObject.optional().parse(await response.json().catch(() => undefined)),
  };
}

const tabLines = (list: string) => list.split("\n").filter((line) => /^t\d+ \[/.test(line));

const ownedTabs = z.object({
  to: z.literal("owner_list"),
  tabs: z.array(z.object({ address: z.string() })),
});

async function openDaemon(name: string) {
  const dataDir = path.join(workDir, name);
  await mkdir(dataDir, { mode: 0o700 });
  const daemon = await startDaemon(dataDir, { XDG_RUNTIME_DIR: dataDir });
  const peer = await connectSocket(path.join(dataDir, "pounce", "screens.sock"));
  let id = 0;
  async function owned() {
    id += 1;
    peer.send({ kind: "owner_list", id });
    return ownedTabs.parse(await peer.done(id)).tabs.map((tab) => tab.address);
  }
  return { daemon, owned, end: () => peer.socket.destroy() };
}

test("POST /open opens each page in the owner's browser and none among the agents' tabs", async () => {
  const { daemon, owned, end } = await openDaemon("open");
  const [first, second] = [`${fixture.url}/article`, `${fixture.url}/doc`];
  expect(await postOpen(daemon.port, JSON.stringify({ url: first }))).toStrictEqual({
    status: 200,
    json: { launched: true, running: false, url: first },
  });
  expect(await postOpen(daemon.port, JSON.stringify({ url: second }))).toStrictEqual({
    status: 200,
    json: { launched: true, running: false, url: second },
  });
  expect(await owned()).toEqual(expect.arrayContaining([first, second]));
  const client = await connect(daemon);
  await ok(client, "navigate", { url: `${fixture.url}/form` });
  const listed = await ok(client, "tabs");
  expect([first, second].filter((address) => listed.includes(address))).toEqual([]);
  end();
  await stopDaemon(daemon);
});

test("POST /open answers with the reason when the page does not load", async () => {
  const { daemon, end } = await openDaemon("open-failed");
  const url = `http://127.0.0.1:${freePort()}/`;
  const { status, json } = await postOpen(daemon.port, JSON.stringify({ url }));
  expect(status).toBe(200);
  expect(json?.launched).toBe(true);
  expect(json?.error).toContain("ERR_CONNECTION_REFUSED");
  end();
  await stopDaemon(daemon);
});

test("POST /open without a URL opens the new tab page, and the route keeps the loopback checks", async () => {
  const { daemon, owned, end } = await openDaemon("open-blank");
  expect((await postOpen(daemon.port, "{}", { origin: "https://evil.test" })).status).toBe(403);
  expect((await postOpen(daemon.port, "not json")).status).toBe(400);
  expect((await postOpen(daemon.port, JSON.stringify({ url: 42 }))).status).toBe(400);
  expect((await fetch(`http://127.0.0.1:${daemon.port}/open`)).status).toBe(405);

  const opened = await postOpen(daemon.port, "");
  expect(opened.status).toBe(200);
  expect(String(opened.json?.url)).toMatch(/^chrome:\/\/new/);
  expect(await owned()).toContainEqual(expect.stringMatching(/^chrome:\/\/new/));
  end();
  await stopDaemon(daemon);
});
