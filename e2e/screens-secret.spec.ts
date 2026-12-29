import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawnDaemon } from "../tests/daemon.ts";
import { openedTab } from "./tools-harness.ts";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { callTool, okTool, useMcpHarness } from "../tests/mcpHarness.ts";
import { startFixture, type Fixture } from "./fixture.ts";
import { connectSocket, connectPeer, serveScreens, takeTab, type Peer } from "./screens-peer.ts";

const harness = useMcpHarness({
  name: "secret",
  env: { WEB_AGENT_LOG_LEVEL: "debug", WEB_AGENT_ASK_ADAPTER: "off" },
});
let fixture: Fixture;
let stop: (() => void) | undefined;

beforeAll(async () => {
  fixture = await startFixture();
  stop = await serveScreens(harness);
});
afterAll(async () => {
  stop?.();
  await fixture.close();
});

async function open() {
  const peer = await connectPeer(harness);
  const target = await harness.deps.manager.openTab("stdio", "agents", "agent", {
    address: fixture.url,
  });
  await target.page.goto(fixture.url);
  return { peer, target, tab: target.id, page: target.page };
}

async function mark(peer: Peer, tab: string, id = 1) {
  peer.send({ kind: "secret", tab, id });
  expect(await peer.done(id)).toEqual({ kind: "done", to: "secret", id });
}

async function denied(tab: string, client = harness.client) {
  const target = "#email";
  const calls = {
    navigate: { tab, url: fixture.url },
    snapshot: { tab },
    read_page: { tab },
    screenshot: { tab },
    click: { tab, target },
    hover: { tab, target },
    drag: { tab, target, to: target },
    fill: { tab, target, value: "text" },
    press: { tab, key: "Enter" },
    scroll: { tab, direction: "down" },
    dialog: { tab, action: "accept" },
    wait_for: { tab, text: "hello" },
    dismiss_overlays: { tab },
    handoff: { tab, message: "Look" },
    network: { tab },
    intercept: { tab, action: "list" },
    request: { tab, url: fixture.url },
    evaluate: { tab, expression: "document.title" },
    run_script: { tab, code: "return page.title()" },
    save_pages: { tabs: [tab] },
    ask_pages: { tabs: [tab], question: "Title?" },
    site: { tab },
    storage: { tab, area: "cookies", action: "list" },
    compare_design: { tab, reference: fixture.url, model: "none" },
    emulate: { tab, reset: true },
    recording: { tab, action: "start" },
    logs: { tab, source: "page" },
    tabs: { close: tab, force: true },
  };
  expect((await client.listTools()).tools.map((tool) => tool.name).toSorted()).toEqual(
    [...Object.keys(calls), "close_session_tabs"].toSorted(),
  );
  await Promise.all(
    Object.entries(calls).map(async ([name, args]) => {
      const answer = await callTool(client, name, args);
      expect(answer.isError, name).toBe(true);
      expect(answer.text, name).toMatch(/secret tab/i);
      expect(answer.content.map((item) => item.type)).toEqual(["text"]);
    }),
  );
}

test("every tool is closed even before take, and stays closed across a reconnect", async () => {
  const { peer, tab, page } = await open();
  await mark(peer, tab);
  expect(peer.seen.at(-2)).toMatchObject({
    kind: "changed",
    tab: { id: tab, secret: true, holder: null },
  });
  const marker = crypto.randomUUID();
  await page.evaluate((value) => {
    document.title = value;
    history.replaceState(null, "", "?" + value);
  }, marker);
  await denied(tab);
  expect(await harness.ok("tabs")).not.toContain(marker);
  expect(await harness.ok("close_session_tabs")).toBe("");
  peer.socket.destroy();
  const again = await connectPeer(harness);
  expect(again.tabs.find((t) => t.id === tab)).toMatchObject({ secret: true });
  await mark(again, tab);
  await denied(tab);
  await takeTab(again, tab, 2);
  again.send({ kind: "give", tab, id: 3 });
  expect(await again.done(3)).toMatchObject({ kind: "error", code: "secret" });
  again.send({ kind: "keep", tab, id: 4, kept: true });
  expect(await again.done(4)).toMatchObject({ kind: "error", code: "secret" });
  again.send({ kind: "close", tab, id: 5 });
  expect(await again.done(5)).toMatchObject({ kind: "done", to: "close" });
  expect(page.isClosed()).toBe(true);
});

test("a lost confirmation cannot resume a script or a recorder", async () => {
  const { peer, tab, page, target } = await open();
  await harness.ok("recording", { tab, action: "start" });
  const script = harness.call("run_script", {
    tab,
    code: 'await page.evaluate(()=>new Promise(resolve=>{document.title="pending";addEventListener("release",()=>resolve(),{once:true})})); await page.evaluate(()=>document.title="resumed")',
  });
  await page.waitForFunction(() => document.title === "pending");
  peer.send({ kind: "secret", tab, id: 1 });
  expect(await peer.next((m) => m.kind === "changed" && m.tab.secret)).toMatchObject({
    kind: "changed",
  });
  peer.socket.destroy();
  const again = await connectPeer(harness);
  expect(again.tabs.find((t) => t.id === tab)).toMatchObject({ secret: true });
  again.send({ kind: "secret", tab, id: 1 });
  await denied(tab);
  expect(again.seen.some((m) => m.kind === "done")).toBe(false);
  await page.evaluate(() => dispatchEvent(new Event("release")));
  expect(await again.done(1)).toMatchObject({ kind: "done", to: "secret" });
  expect((await script).isError).toBe(true);
  expect(await page.title()).toBe("pending");
  const recording = () => harness.deps.recordings.list().find((r) => r.tab === tab);
  const finished = recording();
  expect(finished?.state).toBe("finished");
  const marker = crypto.randomUUID();
  await page.evaluate(async (value) => {
    document.title = value;
    history.replaceState(null, "", "?" + value);
    await fetch("/doc?" + value);
  }, marker);
  await page.evaluate("console.warn(document.title)");
  expect(JSON.stringify(target.console)).not.toContain(marker);
  expect(target.network.map((entry) => entry.url).join()).not.toContain(marker);
  expect(recording()).toEqual(finished);
  expect(
    (await harness.call("run_script", { code: 'return tab("' + tab + '").title()' })).text,
  ).toMatch(/secret tab/i);
  await page.close();
  await harness.deps.log.flush();
  expect(await harness.ok("logs", { source: "server", level: "debug" })).not.toContain(marker);
  expect((await harness.call("read_page", { tab })).text).not.toContain(marker);
});

test("a kept screen gives live frames and input only to the socket, including after a failed close", async () => {
  const { peer, tab, page, target } = await open();
  peer.send({ kind: "keep", id: 1, tab, kept: true });
  await peer.done(1);
  const hold = await takeTab(peer, tab, 2);
  await mark(peer, tab, 3);
  await page.locator("#email").focus();
  peer.send({ kind: "watch", tab, view: 1, surface: "page", format: "png", width: null, id: 4 });
  const frame = await peer.next((m) => m.kind === "picture" && m.tab === tab);
  if (frame.kind !== "picture") throw new Error("Expected live frame");
  const marker = crypto.randomUUID();
  peer.send({
    kind: "input",
    tab,
    hold,
    document: frame.document,
    number: frame.number,
    surface: "page",
    action: { type: "text", text: marker },
    id: 5,
  });
  expect(await peer.done(5)).toMatchObject({ kind: "done", to: "input" });
  expect(await page.locator("#email").inputValue()).toBe(marker);
  const close = spyOn(target.page, "close").mockRejectedValueOnce(new Error("Could not close"));
  try {
    peer.send({ kind: "close", tab, id: 6 });
    expect(await peer.done(6)).toMatchObject({ kind: "error", code: "failed" });
  } finally {
    close.mockRestore();
  }
  await denied(tab);
  peer.send({ kind: "close", tab, id: 7 });
  expect(await peer.done(7)).toMatchObject({ kind: "done", to: "close" });
  expect(page.isClosed()).toBe(true);
});

test("popups inherit the mark immediately and closing the root closes later generations", async () => {
  const { peer, tab, page } = await open();
  const sibling = await open();
  await mark(peer, tab);
  const marker = crypto.randomUUID();
  const childPage = page.waitForEvent("popup");
  await page.evaluate((value) => void window.open("/doc?" + value, "_blank", "noopener"), marker);
  const child = await childPage;
  const popup = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
  if (popup.kind !== "opened") throw new Error("Missing popup");
  expect(popup.tab).toMatchObject({
    secret: true,
    holder: null,
    opened: { by: "page", opener: tab },
  });
  await denied(popup.tab.id);
  const listing = await harness.ok("run_script", {
    tab: sibling.tab,
    code: "return context.pages().map(p=>p.url())",
  });
  expect(listing).not.toContain(marker);
  await child.evaluate((value) => void window.open("/doc?" + value), marker);
  const nested = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
  if (nested.kind !== "opened") throw new Error("Missing nested popup");
  expect(nested.tab.secret).toBe(true);
  await child.close();
  await denied(nested.tab.id);
  peer.send({ kind: "close", tab, id: 2 });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "close" });
  expect((await connectPeer(harness)).tabs.map((t) => t.id)).toEqual([sibling.tab]);
  await sibling.page.close();
});

test("browser-wide script handles show the open tabs and no secret one of another cookie set", async () => {
  const { peer, tab, page } = await open();
  const other = await open();
  await mark(peer, tab);
  const marker = crypto.randomUUID();
  await page.evaluate((value) => history.replaceState(null, "", "?" + value), marker);
  const handles = await harness.call("run_script", {
    code: "return context.browser().contexts().flatMap(c=>c.pages().map(p=>p.url()))",
  });
  expect(handles.text).toContain(other.page.url());
  expect(handles.text).not.toContain(marker);
  await page.close();
  await other.page.close();
});

test("the opener may disappear before its popup becomes a page", async () => {
  const answer = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  const late = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      arrived.resolve();
      await answer.promise;
      return new Response("late");
    },
  });
  try {
    const { peer, tab, page } = await open();
    const sibling = await open();
    await mark(peer, tab);
    const opened = page.context().waitForEvent("page");
    await page.evaluate((url) => void window.open(url), late.url.href);
    await arrived.promise;
    await page.close();
    answer.resolve();
    const popup = await opened;
    await popup.waitForLoadState().catch(() => undefined);
    expect(await harness.ok("tabs")).not.toContain(late.url.href);
    if (!popup.isClosed()) await popup.waitForEvent("close", { timeout: 2000 });
    await sibling.page.close();
  } finally {
    answer.resolve();
    await late.stop(true);
  }
});

async function restartable(dir: string) {
  const daemon = await spawnDaemon(dir, {
    XDG_RUNTIME_DIR: dir,
    WEB_AGENT_ASK_ADAPTER: "off",
    WEB_AGENT_LOG_LEVEL: "debug",
  });
  const peer = await connectSocket(path.join(dir, "pounce", "screens.sock"));
  const client = new Client({ name: "secret-screen", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(daemon.endpoint));
  return {
    client,
    peer,
    async other() {
      const other = new Client({ name: "other-session", version: "0" });
      await other.connect(new StreamableHTTPClientTransport(daemon.endpoint));
      return other;
    },
    async stop(kill = false) {
      if (kill) {
        const exited = once(daemon.process, "exit");
        daemon.process.kill("SIGKILL");
        await exited;
      }
      peer.socket.destroy();
      await client.close();
      if (!kill) await daemon.stop();
    },
  };
}

for (const cut of ["preparing", "confirmed", "held", "popup", "closed"]) {
  test("server death while " + cut + " leaves no readable page or history", async () => {
    const dir = path.join(harness.workDir, cut);
    await mkdir(dir, { mode: 0o700 });
    const marker = crypto.randomUUID();
    const site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          '<body><input autofocus><script>oninput=e=>{const v=e.target.value; document.title=v; history.replaceState(null,"","?"+v); console.warn(v); window.open("/child?"+v)}</script>',
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const server = await restartable(dir);
    let tab: string;
    try {
      const { peer, client } = server;
      tab = openedTab(await okTool(client, "navigate", { url: site.url.href }));
      if (cut === "preparing") {
        await okTool(client, "run_script", {
          tab,
          background: true,
          code: 'await page.evaluate(()=>new Promise(()=>{document.title="running"}))',
        });
        await peer.next((m) => m.kind === "changed" && m.tab.title === "running");
        peer.send({ kind: "secret", tab, id: 1 });
        await peer.next((m) => m.kind === "changed" && m.tab.secret);
      } else {
        await mark(peer, tab);
        if (cut !== "confirmed") {
          const hold = await takeTab(peer, tab, 2);
          if (cut !== "held") {
            peer.send({
              kind: "watch",
              tab,
              id: 3,
              view: 1,
              surface: "page",
              format: "png",
              width: null,
            });
            const frame = await peer.next((m) => m.kind === "picture");
            if (frame.kind !== "picture") throw new Error("No picture");
            peer.send({
              kind: "input",
              tab,
              hold,
              document: frame.document,
              number: frame.number,
              surface: "page",
              action: { type: "text", text: marker },
              id: 4,
            });
            const child = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
            if (child.kind !== "opened") throw new Error("Missing secret popup");
            expect(child.tab.secret).toBe(true);
            const other = await server.other();
            try {
              await denied(tab, other);
              await denied(child.tab.id, other);
              expect(await okTool(other, "tabs")).not.toContain(marker);
              expect(await okTool(other, "close_session_tabs")).toBe("");
            } finally {
              await other.close();
            }
            if (cut === "closed") {
              peer.send({ kind: "close", tab, id: 5 });
              expect(await peer.done(5)).toMatchObject({ kind: "done", to: "close" });
            }
          }
        }
      }
    } finally {
      await server.stop(true);
      await site.stop(true);
    }
    const next = await restartable(dir);
    try {
      expect(next.peer.tabs).toEqual([]);
      const fresh = openedTab(await okTool(next.client, "navigate", { url: fixture.url }));
      expect(fresh).not.toBe(tab);
      const missing = await callTool(next.client, "read_page", { tab });
      expect(missing.isError).toBe(true);
      expect(missing.text).not.toContain(marker);
      expect(await okTool(next.client, "logs", { source: "server", level: "debug" })).not.toContain(
        marker,
      );
      expect(await okTool(next.client, "tabs")).not.toContain(marker);
    } finally {
      await next.stop();
    }
  });
}

test("secret confirmation stops browser-wide and indirect context listeners", async () => {
  const { peer, tab, page } = await open();
  const other = await open();
  const code =
    'const contextOfTab=tab("' +
    other.tab +
    '").context();contextOfTab.on("request",r=>log(r.url())); await tab("' +
    other.tab +
    '").evaluate(()=>document.title="listening"); await new Promise(()=>{})';
  const action = await harness.call("run_script", { code, background: true });
  await other.page.waitForFunction(() => document.title === "listening");
  const job = harness.deps.jobs.get(String(action.structured?.jobId));
  try {
    await mark(peer, tab);
    const marker = crypto.randomUUID();
    await page.evaluate(async (value) => {
      await fetch("/doc?" + value);
    }, marker);
    await job.finished;
    expect(job.recentLogs.join()).not.toContain(marker);
    expect(
      (
        await harness.call("run_script", {
          code: "await context.browser().newBrowserCDPSession()",
        })
      ).text,
    ).toMatch(/secret tab/i);
  } finally {
    await harness.call("run_script", { job: job.id, cancel: true, wait: true });
    await page.close();
    await other.page.close();
  }
});

test("a close can finish an unconfirmed mark without returning the running step", async () => {
  const { peer, tab, page } = await open();
  const running = harness.call("evaluate", {
    tab,
    expression: 'new Promise(()=>{document.title="waiting"})',
  });
  await page.waitForFunction(() => document.title === "waiting");
  peer.send({ kind: "secret", tab, id: 1 });
  await peer.next((m) => m.kind === "changed" && m.tab.secret);
  peer.send({ kind: "close", tab, id: 2 });
  try {
    await page.waitForEvent("close", { timeout: 2000 });
    expect(await peer.done(1)).toMatchObject({ kind: "error", id: 1 });
    expect(await peer.done(2)).toMatchObject({ kind: "done", to: "close" });
    expect((await running).isError).toBe(true);
  } finally {
    if (!page.isClosed()) await page.close();
  }
});

test("a trace left behind by a finished script ends before confirmation", async () => {
  const { peer, tab, page } = await open();
  await harness.ok("run_script", { tab, code: "await context.tracing.start({screenshots:true})" });
  await mark(peer, tab);
  const { tracing } = page.context();
  try {
    await tracing.start({ screenshots: true });
  } finally {
    await tracing.stop();
    await page.close();
  }
});

test("browser-wide tracing started by a finished script is stopped too", async () => {
  const { peer, tab, page } = await open();
  await harness.ok("run_script", {
    tab,
    code: "await context.browser().startTracing(page, { screenshots:true })",
  });
  await mark(peer, tab);
  const browser = page.context().browser();
  if (!browser) throw new Error("Browser ended");
  try {
    await browser.startTracing(page);
  } finally {
    await browser.stopTracing();
    await page.close();
  }
});
