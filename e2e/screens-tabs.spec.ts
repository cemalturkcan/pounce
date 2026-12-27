import { afterAll, beforeAll, expect, test } from "bun:test";
import { once } from "node:events";
import { createConnection, type Socket } from "node:net";
import { chmod, mkdir, mkdtemp, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import {
  encodeMessage,
  fromTurp,
  PROTOCOL_VERSION,
  serverReader,
  type ServerMessage,
  type TurpMessage,
} from "../src/screens/messages.ts";
import type { BrowserManager } from "../src/browser/manager.ts";
import type { Tab } from "../src/browser/tab.ts";
import { ScreenTabs } from "../src/screens/tabs.ts";
import { callTool, okTool, startMcpHarness } from "../tests/mcpHarness.ts";
import { startFixture, type Fixture } from "./fixture.ts";
import { openedTab } from "./tools-harness.ts";
import hello from "../tests/screens-socket/turp-hello.json" with { type: "json" };
import keep from "../tests/screens-socket/turp-keep.json" with { type: "json" };
import { healthy, heldPort, type SpawnedDaemon, spawnDaemon } from "../tests/daemon.ts";

let workDir: string;
let daemon: SpawnedDaemon;
let fixture: Fixture;
const sockets = new Set<Socket>();
let socketPath: string;
const clients: Client[] = [];

async function connect() {
  const transport = new StreamableHTTPClientTransport(daemon.endpoint);
  const client = new Client({ name: "screens-e2e", version: "0" });
  await client.connect(transport);
  clients.push(client);
  if (!transport.sessionId) throw new Error("No MCP session");
  return { client, transport, session: transport.sessionId };
}

type Connection = Awaited<ReturnType<typeof connect>>;

async function start() {
  daemon = await spawnDaemon(workDir, { XDG_RUNTIME_DIR: workDir });
  expect(await healthy(daemon.port), daemon.stderr()).toBe(true);
}

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "screens-"));
  socketPath = path.join(workDir, "pounce", "screens.sock");
  fixture = await startFixture();
  await start();
});

afterAll(async () => {
  await Promise.allSettled(clients.map((client) => client.close()));
  for (const socket of sockets) socket.destroy();
  await daemon?.stop();
  await fixture?.close();
  await rm(workDir, { recursive: true, force: true });
});

test("a daemon takes its screens socket from config.json", async () => {
  const home = path.join(workDir, "home");
  const file = path.join(workDir, "second", "screens.sock");
  await mkdir(path.join(home, ".config", "pounce"), { recursive: true });
  await writeFile(
    path.join(home, ".config", "pounce", "config.json"),
    JSON.stringify({ env: { WEB_AGENT_SCREENS_SOCKET: file } }),
  );
  const second = await spawnDaemon(path.join(workDir, "second-data"), {
    HOME: home,
    XDG_CONFIG_HOME: undefined,
    XDG_RUNTIME_DIR: workDir,
  });
  try {
    expect((await stat(file).catch(() => undefined))?.isSocket(), second.stderr()).toBe(true);
  } finally {
    await second.stop();
  }
});

test("a second daemon on the same screens socket names the variable that parts them", async () => {
  const second = await spawnDaemon(path.join(workDir, "second-data"), { XDG_RUNTIME_DIR: workDir });
  try {
    expect(second.stderr()).toContain("WEB_AGENT_SCREENS_SOCKET");
  } finally {
    await second.stop();
  }
});

test("the session end tool names the private screens socket", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const { _meta } = tools.find(({ name }) => name === "close_session_tabs") ?? {};
  expect(_meta?.["com.cemalturkcan.turp/screens"]).toBe(socketPath);
});

function dial() {
  const socket = createConnection(socketPath);
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  const reader = serverReader();
  const queue = new ReadableStream<ServerMessage>({
    start(controller) {
      socket.on("data", (data: Buffer) => {
        for (const message of reader.push(data)) {
          if (message.refusal) throw new Error(message.refusal.message);
          controller.enqueue(message.message);
        }
      });
      socket.on("close", () => controller.close());
      socket.on("error", (error) => controller.error(error));
    },
  }).getReader();
  async function next() {
    const { value } = await queue.read();
    if (!value) throw new Error("Socket closed");
    return value;
  }
  async function until<K extends ServerMessage["kind"]>(
    kind: K,
    matches: (value: Extract<ServerMessage, { kind: K }>) => boolean = () => true,
  ): Promise<Extract<ServerMessage, { kind: K }>> {
    const message = await next();
    if (message.kind === "error" && kind !== "error") throw new Error(message.code);
    if (isKind(message, kind) && matches(message)) return message;
    return until(kind, matches);
  }
  function send(...messages: TurpMessage[]) {
    socket.write(Buffer.concat(messages.map((message) => encodeMessage(message))));
  }
  return { socket, next, until, send };
}

function isKind<K extends ServerMessage["kind"]>(
  message: ServerMessage,
  kind: K,
): message is Extract<ServerMessage, { kind: K }> {
  return message.kind === kind;
}

async function screens() {
  const peer = dial();
  expect(await peer.next()).toMatchObject({ kind: "hello", version: PROTOCOL_VERSION });
  peer.send(fromTurp.parse(hello.message));
  const message = await peer.next();
  if (message.kind !== "tabs") throw new Error("Expected a snapshot after hello");
  return { ...peer, tabs: message.tabs };
}

const open = async (client: Client, route = "/doc") =>
  openedTab(await okTool(client, "navigate", { url: fixture.url + route }));

async function keptTab(client: Client) {
  const peer = await screens();
  const tab = await open(client);
  peer.send(fromTurp.parse({ ...keep.message, tab }));
  const kept = await peer.until("changed", (event) => event.tab.id === tab && event.tab.kept);
  expect(await peer.next()).toMatchObject({ kind: "done", to: "keep" });
  return { peer, tab, kept: kept.tab };
}

test("the socket and directory exclude other users", async () => {
  const folder = path.dirname(socketPath);
  expect((await stat(folder)).mode & 0o777).toBe(0o700);
  expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
  const other = Bun.spawnSync(
    [
      "unshare",
      "--user",
      "--map-root-user",
      "--map-auto",
      "--setuid=1",
      "--setgid=1",
      "python3",
      "-I",
      "-c",
      "import socket,sys,errno; s=socket.socket(socket.AF_UNIX); sys.exit(0 if s.connect_ex(sys.argv[1]) == errno.EACCES else 1)",
      path.basename(socketPath),
    ],
    { cwd: folder },
  );
  expect(other.exitCode, other.stderr.toString()).toBe(0);
});

test("a version mismatch ends the connection after the error", async () => {
  const peer = dial();
  const closed = once(peer.socket, "close");
  await peer.until("hello");
  peer.send({ kind: "hello", version: PROTOCOL_VERSION + 1 });
  expect(await peer.next()).toMatchObject({ kind: "error", code: "version", id: null });
  await closed;
});

test("a reconnect lists each live session tab once and no personal tabs", async () => {
  await fetch(new URL("/open", daemon.endpoint), {
    method: "POST",
    body: JSON.stringify({ url: fixture.url + "/article" }),
  });
  const one = await connect();
  const two = await connect();
  const a = await open(one.client);
  const b = await open(two.client, "/article");
  const first = await screens();
  expect(first.tabs.map(({ id, session }) => [id, session])).toEqual([
    [a, one.session],
    [b, two.session],
  ]);
  first.socket.destroy();
  const second = await screens();
  expect(second.tabs).toEqual(first.tabs);
  await one.transport.terminateSession();
  await two.transport.terminateSession();
  expect((await screens()).tabs).toEqual([]);
});

test("title, history and viewport changes keep the document until reload", async () => {
  const { client, transport } = await connect();
  const peer = await screens();
  const tab = await open(client);
  const opened = await peer.until("opened");
  expect(opened.tab).toMatchObject({
    id: tab,
    opened: { by: "agent" },
    browser: "agents",
    holder: null,
    privateTyped: false,
  });
  const loaded = await peer.until("changed", ({ tab: t }) => t.title === "Fixture Doc");
  await okTool(client, "evaluate", {
    tab,
    expression: "history.pushState({},'', '?q=2#here'); document.title='Updated'",
  });
  expect(await okTool(client, "evaluate", { tab, expression: "document.title" })).toContain(
    "Updated",
  );
  const changed = await peer.until(
    "changed",
    ({ tab: t }) => t.title === "Updated" && t.address.endsWith("?q=2#here"),
  );
  expect(changed.tab.document).toBe(loaded.tab.document);
  const size = { width: 500, height: 600 };
  await okTool(client, "emulate", { tab, viewport: size });
  const resized = await peer.until(
    "changed",
    ({ tab: t }) => t.width === size.width && t.height === size.height,
  );
  expect(resized.tab.document).toBe(loaded.tab.document);
  await okTool(client, "navigate", { tab, url: "reload" });
  await peer.until("changed", ({ tab: t }) => t.document !== loaded.tab.document);
  await transport.terminateSession();
  expect(await peer.until("closed")).toEqual({ kind: "closed", tab, reason: "session_ended" });
});

test("a kept tab survives the end of its session and moves without losing its page", async () => {
  const before = await connect();
  const { tab, peer, kept } = await keptTab(before.client);
  const other = await open(before.client, "/article");
  const next = await connect();
  peer.send({ kind: "move", id: 1, tab, session: next.session });
  expect(await peer.until("error")).toMatchObject({ code: "refused" });
  await okTool(before.client, "close_session_tabs");
  expect(await peer.until("closed")).toMatchObject({ tab: other, reason: "session_ended" });
  await before.transport.terminateSession();
  peer.socket.destroy();
  const back = await screens();
  expect(back.tabs).toEqual([kept]);
  back.send({ kind: "move", id: 2, tab, session: next.session });
  expect(await back.next()).toEqual({ kind: "changed", tab: { ...kept, session: next.session } });
  expect(await back.next()).toEqual({ kind: "done", to: "move", id: 2 });
  expect(await okTool(next.client, "read_page", { tab })).toContain("Doc Title");
  const close = await callTool(next.client, "tabs", { close: tab, force: true });
  expect(close.isError).toBe(true);
  expect(close.text).toMatch(/kept/i);
  back.send({ kind: "keep", id: 3, tab, kept: false });
  await back.until("done");
  await next.transport.terminateSession();
  expect(await back.next()).toMatchObject({ kind: "closed", tab, reason: "session_ended" });
});

test("letting go after DELETE closes the tab before confirming", async () => {
  const { client, transport } = await connect();
  const { peer, tab } = await keptTab(client);
  await transport.terminateSession();
  peer.send({ kind: "keep", id: 1, tab, kept: false }, { kind: "keep", id: 2, tab, kept: true });
  expect(await peer.until("closed")).toMatchObject({ tab, reason: "turp" });
  expect(await peer.next()).toEqual({ kind: "done", id: 1, to: "keep" });
  expect(await peer.next()).toMatchObject({ kind: "error", id: 2, code: "unknown_tab" });
});

test("a popup inherits keeping and its opener's session from its first event", async () => {
  const { client, transport, session } = await connect();
  const { peer, tab } = await keptTab(client);
  await okTool(client, "evaluate", { tab, expression: "void window.open('/article')" });
  const popup = await peer.until("opened");
  expect(popup.tab).toMatchObject({ session, kept: true, opened: { by: "page", opener: tab } });
  await transport.terminateSession();
  expect((await screens()).tabs.map((t) => t.id)).toEqual([tab, popup.tab.id]);
  peer.send({ kind: "close", tab, id: 1 }, { kind: "close", tab: popup.tab.id, id: 2 });
  await peer.until("done");
  await peer.until("done");
});

test("open requires a live session and refuses local addresses in the owner browser", async () => {
  const { session, transport } = await connect();
  const peer = await screens();
  const request = { kind: "open", browser: "owner", session, address: fixture.url, id: 1 } as const;
  peer.send(request);
  expect(await peer.next()).toMatchObject({ kind: "error", code: "refused" });
  await transport.terminateSession();
  peer.send({ ...request, browser: "agents", id: 2 });
  expect(await peer.next()).toMatchObject({ kind: "error", code: "unknown_session" });
});

test("open is held from the start, survives DELETE, and closes for every connection", async () => {
  const { session, transport } = await connect();
  const peer = await screens();
  const observer = await screens();
  peer.send({ kind: "open", browser: "agents", session, address: fixture.url + "/doc", id: 1 });
  const { tab } = await peer.until("opened");
  expect(tab).toMatchObject({ session, opened: { by: "owner" }, holder: { state: "held" } });
  expect(await observer.next()).toEqual({ kind: "opened", tab });
  const hold = z.object({ hold: z.number() }).parse(tab.holder).hold;
  expect(await peer.until("done")).toEqual({ kind: "done", to: "open", id: 1, tab: tab.id, hold });
  await transport.terminateSession();
  expect((await screens()).tabs).toMatchObject([
    { id: tab.id, holder: tab.holder, address: fixture.url + "/doc" },
  ]);
  peer.send({ kind: "close", tab: tab.id, id: 2 });
  const closed = await peer.until("closed");
  expect(closed).toMatchObject({ tab: tab.id, reason: "turp" });
  expect(await peer.next()).toEqual({ kind: "done", id: 2, to: "close" });
  expect(await observer.until("closed")).toEqual(closed);
});

test("a daemon restart opens nothing and does not recycle ids", async () => {
  const before = await connect();
  const { tab } = await keptTab(before.client);
  await daemon.stop();
  await start();
  expect((await screens()).tabs).toEqual([]);
  const after = await connect();
  const fresh = await open(after.client);
  expect(fresh).not.toBe(tab);
  expect((await screens()).tabs.map((t) => t.id)).toEqual([fresh]);
  await after.transport.terminateSession();
});

test("a script cannot close a kept page through the browser object", async () => {
  const { client, transport } = await connect();
  const { tab, peer } = await keptTab(client);
  const result = await callTool(client, "run_script", { tab, code: "await page.close()" });
  expect(result.text).toMatch(/kept/i);
  peer.send({ kind: "close", id: 1, tab });
  await peer.until("done");
  await transport.terminateSession();
});

test("context.newPage belongs to the script session", async () => {
  const { client, transport, session } = await connect();
  const result = await okTool(client, "run_script", {
    code: "const p = await context.newPage(); return tabId(p)",
  });
  const id = /t\d+/.exec(result)?.[0];
  expect((await screens()).tabs).toEqual([
    expect.objectContaining({ id, session, opened: { by: "agent" } }),
  ]);
  await transport.terminateSession();
});

test("a stale socket left by an interrupted daemon is reclaimed", async () => {
  await daemon.stop();
  await start();
  const peer = await screens();
  const exited = once(daemon.process, "exit");
  daemon.process.kill("SIGKILL");
  await exited;
  peer.socket.destroy();
  await start();
  expect((await screens()).tabs).toEqual([]);
});

test("a malformed frame ends only its own connection", async () => {
  const peer = await screens();
  const stopped = once(peer.socket, "close");
  peer.socket.write(Buffer.from([0, 0, 0, 4, 0, 0, 0, 1]));
  await stopped;
  expect((await screens()).tabs).toEqual([]);
});

const backgroundJob = async (client: Client, tab: string, code: string) =>
  /background job (j\d+)/.exec(
    await okTool(client, "run_script", { tab, background: true, code }),
  )?.[1] ?? "";

test.each([
  ["close_session_tabs", ({ client }: Connection) => okTool(client, "close_session_tabs")],
  ["DELETE", ({ transport }: Connection) => transport.terminateSession()],
])("a script queued on a kept tab never starts after %s", async (_, end) => {
  const session = await connect();
  const { tab, peer } = await keptTab(session.client);
  await backgroundJob(session.client, tab, "await sleep(600000);");
  const queued = await backgroundJob(
    session.client,
    tab,
    "await page.evaluate(() => { document.title = 'Queued script ran'; });",
  );
  await end(session);
  const { client } = await connect();
  const ended = await okTool(client, "run_script", { job: queued, wait: true, timeout_ms: 5000 });
  expect(ended).toContain(`${queued} failed `);
  expect((await screens()).tabs).toMatchObject([{ id: tab, title: "Fixture Doc" }]);
  peer.send({ kind: "close", tab, id: 1 });
  await peer.until("done");
});

test("a daemon that finds its port taken leaves no screens socket behind", async () => {
  const held = heldPort();
  const runtime = path.join(workDir, "taken-port");
  await mkdir(runtime, { mode: 0o700 });
  const second = await spawnDaemon(path.join(workDir, "taken-port-data"), {
    XDG_RUNTIME_DIR: runtime,
    WEB_AGENT_DAEMON_PORT: String(held.port),
  });
  held.stop(true);
  expect(second.process.exitCode).toBe(1);
  expect(await readdir(path.join(runtime, "pounce"))).toEqual([]);
});

const RUNTIME_FOLDERS: [string, (runtime: string) => Promise<void>, boolean][] = [
  ["others can read", (runtime) => chmod(runtime, 0o755), true],
  ["others can write to", (runtime) => chmod(runtime, 0o777), false],
  ["is missing", (runtime) => rmdir(runtime), false],
  ["cannot be written to", (runtime) => chmod(runtime, 0o500), false],
  [
    "has a pounce folder others can read",
    async (runtime) => {
      await mkdir(path.join(runtime, "pounce"));
      await chmod(path.join(runtime, "pounce"), 0o755);
    },
    false,
  ],
];

test.each(RUNTIME_FOLDERS)(
  "a daemon starts with a runtime folder that %s",
  async (_, prepare, served) => {
    const runtime = await mkdtemp(path.join(workDir, "runtime-"));
    await prepare(runtime);
    const own = await spawnDaemon(path.join(runtime + "-data"), { XDG_RUNTIME_DIR: runtime });
    try {
      expect(await healthy(own.port), own.stderr()).toBe(true);
      const socket = await stat(path.join(runtime, "pounce", "screens.sock")).catch(
        () => undefined,
      );
      expect({
        served: socket?.isSocket() ?? false,
        told: own.stderr().includes("runs without its screens socket"),
      }).toEqual({ served, told: !served });
    } finally {
      await own.stop();
    }
  },
);

test("a repeated request id cannot undo a confirmed change", async () => {
  const { client, transport } = await connect();
  const { tab, peer } = await keptTab(client);
  peer.send({ kind: "keep", id: keep.message.id, tab, kept: false });
  expect(await peer.next()).toMatchObject({ kind: "error", id: keep.message.id, code: "invalid" });
  await transport.terminateSession();
  expect((await screens()).tabs[0]?.kept).toBe(true);
  peer.send({ kind: "close", tab, id: 1 });
  await peer.until("done");
});

async function heldPage(
  check: (
    tab: Tab,
    state: ScreenTabs,
    events: ServerMessage[],
    manager: BrowserManager,
  ) => Promise<void>,
) {
  const harness = await startMcpHarness({ name: "held-page" });
  try {
    const { manager } = harness.deps;
    const events: ServerMessage[] = [];
    const session = crypto.randomUUID();
    const state = new ScreenTabs(
      socketPath,
      (id) => id === session,
      (event) => events.push(event),
      manager.redactor,
    );
    manager.screens = state;
    const tab = await manager.openTab(session, "agents", "owner", { address: fixture.url });
    await check(tab, state, events, manager);
  } finally {
    await harness.close();
  }
}

test("a private field marks only its held document and never sends the value", async () => {
  await heldPage(async (tab, state, events) => {
    await tab.page.goto(fixture.url);
    const document = z.string().parse(state.list()[0]?.document);
    await tab.page.locator("#password").pressSequentially("ab");
    expect(events.filter((event) => event.kind === "typed")).toEqual([
      { kind: "typed", tab: tab.id, document },
    ]);
    expect(state.list()[0]?.privateTyped).toBe(true);
    await tab.page.reload();
    expect(state.list()[0]?.privateTyped).toBe(false);
  });
});

test("a browser ending removes its held tabs", async () => {
  await heldPage(async (tab, state, events, manager) => {
    await (await manager.ensureContext()).close();
    expect(events.filter((event) => event.kind === "closed")).toEqual([
      { kind: "closed", tab: tab.id, reason: "browser_ended" },
    ]);
    expect(state.list()).toEqual([]);
  });
});

test("a crashed renderer closes its held tab", async () => {
  await heldPage(async (tab, state, events) => {
    await tab.page.goto(fixture.url);
    const closed = new Promise<void>((resolve) => tab.page.once("close", () => resolve()));
    await tab.page.goto("chrome://kill").catch(() => undefined);
    await closed;
    expect(events.filter((event) => event.kind === "closed")).toEqual([
      { kind: "closed", tab: tab.id, reason: "crashed" },
    ]);
    expect(state.list()).toEqual([]);
  });
});
