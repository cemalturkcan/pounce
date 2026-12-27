import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startCopy, stopCopy } from "../scripts/copy-daemon.ts";
import {
  encodeMessage,
  PROTOCOL_VERSION,
  serverReader,
  type ServerMessage,
  type TurpMessage,
} from "../src/screens/messages.ts";
import { inSequence, sleep, TIMED_OUT, withDeadline } from "../src/shared/async.ts";
import { messageOf } from "../src/shared/errors.ts";
import { freePort } from "../tests/daemon.ts";
import { callTool, type ToolArgs } from "../tests/mcpHarness.ts";
import { startFixture } from "./fixture.ts";

const [folder, minutes = "60"] = process.argv.slice(2);
if (!folder || !path.isAbsolute(folder))
  throw new Error("Usage: bun e2e/dense-use.ts <absolute folder> [minutes]");

const DISPLAY = 29752;
const SESSIONS = 4;
const SAMPLE_MS = 15_000;
const PUBLIC = "http://192.0.2.10";
const ROUTES = ["/", "/article", "/doc", "/counter", "/frames", "/checkout", "/animate", "/clock"];

const copy = {
  dataDir: path.join(folder, "data"),
  runtimeDir: path.join(folder, "run"),
  port: freePort(),
  display: DISPLAY,
};
const samples = path.join(folder, "memory.jsonl");
const until = Date.now() + Number(minutes) * 60_000;
const running = () => Date.now() < until;

const calls = new Map<string, number>();
const told = new Map<string, number>();
const problems = new Map<string, number>();
const add = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);
const sorted = (counts: Map<string, number>) =>
  Object.fromEntries([...counts].toSorted(([, a], [, b]) => b - a));
const problem = (where: string, text: string) =>
  add(
    problems,
    `${where}: ${text
      .split("\n")[0]
      ?.replace(/ \[req .*\]/, "")
      .replaceAll(/\d+/g, "N")
      .slice(0, 160)}`,
  );

function pick<T>(items: readonly T[]) {
  const item = items[Math.floor(Math.random() * items.length)];
  if (item === undefined) throw new Error("Nothing to pick from");
  return item;
}

async function whileRunning(where: string, step: () => Promise<void>): Promise<void> {
  if (!running()) return;
  await step().catch((cause: unknown) => problem(where, messageOf(cause)));
  return whileRunning(where, step);
}

const times = (count: number, step: (index: number) => Promise<void>) =>
  inSequence(
    Array.from({ length: count }, (_value, index) => index),
    async (index) => (running() ? step(index) : undefined),
  );

async function useTools(endpoint: URL, local: string) {
  const transport = new StreamableHTTPClientTransport(endpoint);
  const client = new Client({ name: "dense-use", version: "0" });
  await client.connect(transport);
  const tabs: string[] = [];
  async function call(name: string, args: ToolArgs = {}) {
    add(calls, name);
    const result = await callTool(client, name, args, { timeout: 120_000 });
    if (result.isError) problem(name, result.text);
    return result.text;
  }
  async function open() {
    const url = pick([local, PUBLIC]) + pick(ROUTES);
    const where = pick([
      {},
      {},
      {},
      { clean: true },
      ...(url.startsWith(PUBLIC) ? [{ browser: "owner" }] : []),
    ]);
    const tab = /Opened (t\d+)/.exec(await call("navigate", { url, ...where }))?.[1];
    if (tab) tabs.push(tab);
  }
  const steps: ((tab: string) => Promise<string>)[] = [
    (tab) => call("snapshot", { tab }),
    (tab) => call("read_page", { tab }),
    (tab) => call("screenshot", { tab }),
    (tab) => call("screenshot", { tab, full_page: true }),
    (tab) => call("evaluate", { tab, expression: "document.title" }),
    (tab) => call("press", { tab, key: "End" }),
    (tab) => call("scroll", { tab, direction: "down" }),
    (tab) => call("network", { tab }),
    (tab) => call("logs", { source: "page", tab }),
    () => call("tabs"),
    (tab) =>
      call("run_script", {
        tab,
        code: 'log(await page.title()); const own = await openTab("about:blank", "clean"); await own.close();',
      }),
    async (tab) => {
      await call("navigate", { tab, url: "reload" });
      return call("hover", { tab, target: "body" });
    },
    () => call("save_pages", { urls: ["/article", "/doc"].map((route) => local + route) }),
    async () => {
      const text = await call("navigate", { url: `${local}/` });
      const tab = /Opened (t\d+)/.exec(text)?.[1];
      if (!tab) return text;
      tabs.push(tab);
      await call("click", { tab, target: "#change" });
      await call("fill", { tab, fields: [{ target: "#email", value: "ada@example.test" }] });
      return call("click", { tab, target: "#popup" });
    },
  ];
  await times(3, open);
  await times(20, async () => {
    if (tabs.length) await pick(steps)(pick(tabs));
    if (tabs.length > 5) await call("tabs", { close: tabs.splice(0, 2) });
  });
  if (Math.random() < 0.5) await call("close_session_tabs");
  await transport.terminateSession();
  await client.close();
}

type Tab = Extract<ServerMessage, { kind: "opened" }>["tab"];
type Request = Exclude<TurpMessage, { kind: "hello" }>;
type Asked<Kind extends Request = Request> = Kind extends Request ? Omit<Kind, "id"> : never;

async function screens(socketPath: string) {
  const socket = createConnection(socketPath);
  const reader = serverReader();
  const tabs = new Map<string, Tab>();
  const documents = new Map<number, string>();
  const waiting = new Map<number, (message: ServerMessage) => void>();
  let last = 0;
  socket.on("data", (data: Buffer) => {
    for (const received of reader.push(data)) {
      if (received.refusal) {
        problem("socket", received.refusal.message);
        continue;
      }
      const { message } = received;
      add(told, message.kind);
      if (message.kind === "silent") add(told, `silent ${message.reason}`);
      if (message.kind === "tabs") for (const tab of message.tabs) tabs.set(tab.id, tab);
      if (message.kind === "opened" || message.kind === "changed")
        tabs.set(message.tab.id, message.tab);
      if (message.kind === "closed") tabs.delete(message.tab);
      if (message.kind === "picture") documents.set(message.view, message.document);
      if ((message.kind === "done" || message.kind === "error") && message.id !== null)
        waiting.get(message.id)?.(message);
    }
  });
  socket.on("error", (cause) => problem("socket", cause.message));
  async function ask(request: Asked) {
    last += 1;
    const id = last;
    const { promise, resolve } = Promise.withResolvers<ServerMessage>();
    waiting.set(id, resolve);
    socket.write(encodeMessage({ ...request, id }));
    const answer = await withDeadline(promise, 60_000);
    waiting.delete(id);
    if (answer === TIMED_OUT) {
      problem(request.kind, "no answer in 60 s");
      return undefined;
    }
    if (answer.kind === "error") problem(request.kind, `${answer.code} ${answer.message}`);
    return answer.kind === "done" ? answer : undefined;
  }
  socket.write(encodeMessage({ kind: "hello", version: PROTOCOL_VERSION }));
  return { ask, tabs, documents, end: () => socket.destroy() };
}

type Screens = Awaited<ReturnType<typeof screens>>;

async function watchOne({ ask, tabs, documents }: Screens, view: number) {
  const tab = [...tabs.values()].toSorted(() => Math.random() - 0.5)[0];
  if (!tab) return sleep(200);
  documents.delete(view);
  await ask({
    kind: "watch",
    view,
    tab: tab.id,
    surface: tab.browser === "agents" ? pick(["page", "window"] as const) : "page",
    format: pick(["png", "jpeg", "h264"] as const),
    width: pick([null, 480]),
  });
  const heard = tab.browser === "agents" && Math.random() < 0.3;
  if (heard) await ask({ kind: "listen", tab: tab.id, on: true });
  await sleep(1000 + Math.random() * 3000);
  const document = documents.get(view);
  if (document && Math.random() < 0.4) {
    const taken = await ask({ kind: "take", tab: tab.id });
    if (taken?.to === "take") {
      const { hold } = taken;
      const input = { kind: "input", tab: tab.id, hold, document, surface: "page" } as const;
      await inSequence(["down", "up"] as const, async (phase, index) =>
        ask({
          ...input,
          number: index + 1,
          action: {
            type: "pointer",
            phase,
            x: 0.5,
            y: 0.3,
            button: "left",
            clicks: 1,
            modifiers: [],
          },
        }),
      );
      await ask({ ...input, number: 3, action: { type: "text", text: "Çay" } });
      await ask({ kind: "fit", tab: tab.id, hold, size: { width: 390, height: 700 } });
      await ask({ kind: "give", tab: tab.id });
    }
  }
  if (heard) await ask({ kind: "listen", tab: tab.id, on: false });
  await ask({ kind: "unwatch", view });
}

async function usePersonalTabs({ ask }: Screens, local: string) {
  await ask({ kind: "owner_open", address: local + pick(ROUTES) });
  await sleep(5000);
  const listed = await ask({ kind: "owner_list" });
  if (listed?.to !== "owner_list") return;
  await inSequence(
    listed.tabs.filter((tab) => !tab.front),
    async (tab) => {
      const closed = await ask({ kind: "owner_close", tab: tab.id, address: tab.address });
      if (closed?.to === "owner_close") add(told, `owner_close ${closed.stayed ?? "closed"}`);
    },
  );
}

function processes() {
  const rows = execFileSync("ps", ["-eo", "pid=,ppid=,args="], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return rows.split("\n").flatMap((row) => {
    const [, pid, parent, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row) ?? [];
    return pid && parent && args ? [{ pid: Number(pid), parent: Number(parent), args }] : [];
  });
}

function proportional(pid: number) {
  try {
    const kib = /^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))?.[1];
    return Number(kib ?? 0) / 1024;
  } catch {
    return 0;
  }
}

function measure(daemon: number) {
  const listed = processes();
  const memory = { daemon: 0, agents: 0, owner: 0, helpers: 0, processes: 0 };
  type Part = "daemon" | "agents" | "owner" | "helpers";
  function visit(pid: number, part: Part) {
    memory[part] += proportional(pid);
    memory.processes += 1;
    for (const child of listed.filter(({ parent }) => parent === pid)) {
      if (part !== "daemon") visit(child.pid, part);
      else if (child.args.includes(`--user-data-dir=${copy.dataDir}/agents-profile`))
        visit(child.pid, "agents");
      else if (child.args.includes(`--user-data-dir=${copy.dataDir}/profile`))
        visit(child.pid, "owner");
      else visit(child.pid, "helpers");
    }
  }
  visit(daemon, "daemon");
  return memory;
}

const fixture = await startFixture();
const settings = path.join(copy.dataDir, "config", "pounce");
mkdirSync(settings, { recursive: true, mode: 0o700 });
mkdirSync(copy.runtimeDir, { recursive: true, mode: 0o700 });
writeFileSync(
  path.join(settings, "config.json"),
  JSON.stringify({
    env: {
      WEB_AGENT_DEFAULT_LAUNCH_ARGS: `--host-resolver-rules=MAP 192.0.2.10 ${new URL(fixture.url).host}`,
    },
  }),
);
writeFileSync(samples, "");
const daemon = await startCopy(copy);
const socket = await screens(path.join(copy.runtimeDir, "pounce-turp", "screens.sock"));
const startedAt = Date.now();
const sampler = setInterval(() => {
  const memory = measure(daemon.pid);
  const rounded = Object.fromEntries(
    Object.entries(memory).map(([part, value]) => [part, Math.round(value)]),
  );
  const at = Math.round((Date.now() - startedAt) / 1000);
  appendFileSync(samples, `${JSON.stringify({ at, tabs: socket.tabs.size, ...rounded })}\n`);
}, SAMPLE_MS);
try {
  await Promise.all([
    ...Array.from({ length: SESSIONS }, () =>
      whileRunning("session", () => useTools(new URL(daemon.endpoint), fixture.url)),
    ),
    whileRunning("screens", () => watchOne(socket, 1)),
    whileRunning("screens", () => watchOne(socket, 2)),
    whileRunning("personal", () => usePersonalTabs(socket, fixture.url)),
  ]);
} finally {
  clearInterval(sampler);
  const left = socket.tabs.size;
  const atEnd = measure(daemon.pid);
  socket.end();
  await stopCopy(copy);
  await fixture.close();
  process.stdout.write(
    `${JSON.stringify({ calls: sorted(calls), told: sorted(told), problems: sorted(problems), left, atEnd }, null, 2)}\n`,
  );
}
process.exit(0);
