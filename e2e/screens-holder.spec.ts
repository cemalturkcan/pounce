import { afterAll, beforeAll, expect, test } from "bun:test";
import { z } from "zod";
import { evaluateMain } from "../src/browser/evaluate.ts";
import { agentsDone } from "../src/screens/holder.ts";
import type { TurpMessage } from "../src/screens/messages.ts";
import { sleep } from "../src/shared/async.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";
import { startFixture, type Fixture } from "./fixture.ts";
import { connectPeer, serveScreens, takeTab } from "./screens-peer.ts";

const harness = useMcpHarness({ name: "holder" });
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

const connect = () => connectPeer(harness);

async function open() {
  const peer = await connect();
  const target = await harness.deps.manager.openTab("stdio", "agents", "agent", {
    address: fixture.url,
  });
  const { id: tab, page } = target;
  await page.goto(fixture.url);
  const take = (id = 1) => takeTab(peer, tab, id);
  async function give(id = 2) {
    peer.send({ kind: "give", id, tab });
    expect(await peer.done(id)).toEqual({ kind: "done", to: "give", id });
  }
  return { peer, target, tab, page, take, give };
}

const hundred = `for (let i = 1; i <= 100; i++) {
  await page.evaluate(async n => {
    document.title = 'Step ' + n;
    if (n === 50) await new Promise(resolve => addEventListener('proceed', resolve, {once:true}));
  }, i);
}`;

test("a take ends a hundred-step script at the running step, even after give", async () => {
  const { tab, peer, page, give } = await open();
  const script = harness.call("run_script", { tab, code: hundred });
  await page.waitForFunction(() => document.title === "Step 50");
  peer.send({ kind: "take", tab, id: 1 });
  expect(await peer.state(tab, "taking")).toMatchObject({ kind: "changed" });
  await page.evaluate(() => dispatchEvent(new Event("proceed")));
  expect(await peer.state(tab, "held")).toMatchObject({ kind: "changed" });
  expect(await peer.done(1)).toMatchObject({ kind: "done", to: "take" });
  await give();
  expect((await script).text).toMatch(/owner.*result.*unknown/i);
  expect(await page.title()).toBe("Step 50");
});

async function stuck() {
  const screen = await open();
  const { page, tab, peer } = screen;
  const pending = harness.call("evaluate", {
    tab,
    expression: `(
    document.title = 'Blocked',
    new Promise(resolve => addEventListener('release', () => resolve('finished'), {once:true}))
  )`,
  });
  await page.waitForFunction(() => document.title === "Blocked");
  peer.send({ kind: "take", tab, id: 1 });
  expect(await peer.state(tab, "taking")).toMatchObject({ kind: "changed" });
  return {
    ...screen,
    pending,
    release: () => page.evaluate(() => dispatchEvent(new Event("release"))),
  };
}

test("give passes a blocked take and restores agent access without confirming", async () => {
  const { peer, tab, pending, release } = await stuck();
  expect((await harness.call("read_page", { tab })).text).toMatch(/owner has/i);
  peer.send({ kind: "give", tab, id: 2 });
  expect(await peer.done(1)).toMatchObject({ kind: "error", id: 1, code: "cancelled" });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "give" });
  await release();
  expect((await pending).text).toMatch(/result.*unknown/i);
  expect(await harness.ok("evaluate", { tab, expression: "document.title" })).toContain("Blocked");
});

test("only the last take is confirmed, once a blocked operation really ends", async () => {
  const { peer, tab, pending, release, give } = await stuck();
  peer.send({ kind: "keep", tab, id: 2, kept: true });
  const other = await connect();
  other.send({ kind: "take", tab, id: 3 });
  expect(await peer.done(1)).toMatchObject({ kind: "error", id: 1, code: "cancelled" });
  expect((await connect()).tabs.find((t) => t.id === tab)?.holder).toEqual({ state: "taking" });
  await release();
  expect((await pending).isError).toBe(true);
  expect(await other.done(3)).toMatchObject({ kind: "done", to: "take" });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "keep" });
  await give(4);
});

test("a lost pending take is cancelled but a confirmed hold survives reconnect", async () => {
  const { peer, tab, pending, release } = await stuck();
  const observer = await connect();
  peer.socket.destroy();
  expect(await observer.state(tab, undefined)).toMatchObject({ kind: "changed" });
  await release();
  await pending;
  observer.send({ kind: "take", tab, id: 1 });
  const done = await observer.done(1);
  if (!("hold" in done)) throw new Error("No hold");
  observer.socket.destroy();
  const again = await connect();
  expect(again.tabs.find((t) => t.id === tab)?.holder).toEqual({ state: "held", hold: done.hold });
  again.send({ kind: "take", tab, id: 1 });
  const next = await again.done(1);
  if (!("hold" in next)) throw new Error("No new hold");
  expect(next.hold).toBeGreaterThan(done.hold);
  again.send({ kind: "give", tab, id: 2 });
  await again.done(2);
});

test("closing a blocked tab cancels the unconfirmed take", async () => {
  const { peer, tab, pending } = await stuck();
  peer.send({ kind: "close", tab, id: 2 });
  expect(await peer.done(1)).toMatchObject({ kind: "error", id: 1, code: "cancelled" });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "close" });
  await pending;
});

const WAITING: ((tab: string, hold: number) => TurpMessage)[] = [
  (tab) => ({ kind: "give", tab, id: 2 }),
  (tab, hold) => ({ kind: "copy", tab, hold, id: 2 }),
  (tab, hold) => ({ kind: "fit", tab, hold, id: 2, size: { width: 500, height: 400 } }),
  (tab, hold) => ({ kind: "go", tab, hold, id: 2, to: "reload" }),
];

test.each(WAITING.map((request) => [request("", 1).kind, request] as const))(
  "closing a hung tab passes its waiting %s",
  async (_, request) => {
    const { peer, tab, page, take } = await open();
    const hold = await take();
    await page.evaluate(() => {
      setTimeout(() => {
        for (;;);
      }, 0);
    });
    await sleep(200);
    peer.send(request(tab, hold));
    await sleep(200);
    peer.send({ kind: "close", tab, id: 3 });
    expect(await peer.done(2)).toMatchObject({ kind: "error", id: 2, code: "cancelled" });
    expect(await peer.done(3)).toMatchObject({ kind: "done", to: "close", id: 3 });
    expect((await connect()).tabs.find((t) => t.id === tab)).toBeUndefined();
  },
);

test("closing a hung tab ends a take whose popup hangs with it", async () => {
  const { peer, tab, page, pending } = await stuck();
  await page.evaluate(() => void window.open("/doc"));
  const popup = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
  if (popup.kind !== "opened") throw new Error("No popup");
  await page.evaluate(() => {
    setTimeout(() => {
      for (;;);
    }, 0);
  });
  await sleep(200);
  peer.send({ kind: "close", tab, id: 2 });
  expect(await peer.done(1)).toMatchObject({ kind: "error", id: 1, code: "cancelled" });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "close", id: 2 });
  peer.send({ kind: "close", tab: popup.tab.id, id: 3 });
  expect(await peer.done(3)).toMatchObject({ kind: "done", to: "close", id: 3 });
  await pending;
});

test("another connection closes a tab whose give hangs", async () => {
  const { peer, tab, page, take } = await open();
  await take();
  await page.evaluate(() => {
    setTimeout(() => {
      for (;;);
    }, 0);
  });
  await sleep(200);
  peer.send({ kind: "give", tab, id: 2 });
  await sleep(200);
  peer.socket.destroy();
  const again = await connect();
  again.send({ kind: "close", tab, id: 1 });
  expect(await again.done(1)).toMatchObject({ kind: "done", to: "close", id: 1 });
});

test("a held screen is unavailable also through lists, other sessions and scripts without a tab", async () => {
  const { tab, page, target, take, give } = await open();
  target.owner = crypto.randomUUID();
  await take();
  const typed = crypto.randomUUID();
  await page.evaluate((value) => {
    document.title = value;
    history.replaceState(null, "", "?" + value);
  }, typed);
  await Promise.all(
    (
      [
        ["read_page", { tab }],
        ["logs", { tab, source: "page" }],
        ["network", { tab }],
        ["recording", { tab, action: "start" }],
        ["tabs", { close: tab, force: true }],
        ["save_pages", { tabs: [tab] }],
        ["ask_pages", { tabs: [tab], question: "Title?" }],
        ["run_script", { code: `return tab("${tab}").title()` }],
      ] as const
    ).map(async ([name, args]) => {
      const result = await harness.call(name, args);
      expect(result.isError, name).toBe(true);
      expect(result.text, name).toMatch(/owner has/i);
      expect(JSON.stringify(result)).not.toContain(typed);
    }),
  );
  const list = await harness.call("tabs");
  expect(list.text).toMatch(/owner has/i);
  expect(JSON.stringify(list)).not.toContain(typed);
  expect(
    await harness.ok("run_script", { code: `return context.pages().map(p=>p.url())` }),
  ).not.toContain(typed);
  await give();
});

test("a finished recording and the page logs contain only agent activity", async () => {
  const { tab, page, take, give, target } = await open();
  await harness.ok("recording", { tab, action: "start" });
  await take();
  const typed = crypto.randomUUID();
  const recorded = harness.deps.recordings.list().find((entry) => entry.tab === tab);
  expect(recorded?.state).toBe("finished");
  await page.locator("#password").fill(typed);
  await evaluateMain(
    harness.config.engine,
    page,
    `(async()=>{
    const value = document.querySelector("#password").value;
    console.warn(value);
    await fetch("/doc?"+value);
  })()`,
    z.unknown(),
  );
  const buffer = await evaluateMain(
    harness.config.engine,
    page,
    'JSON.stringify(window[Symbol.for("web-agent-mcp.console")] ?? [])',
    z.string(),
  );
  expect(buffer).not.toContain(typed);
  expect(JSON.stringify(target.console)).not.toContain(typed);
  expect(target.network.map((entry) => entry.url).join()).not.toContain(typed);
  await give();
  await harness.ok("evaluate", { tab, expression: 'console.warn("after give")' });
  const logs = await harness.ok("logs", { tab, source: "page" });
  expect(logs).toContain("after give");
  expect(logs).not.toContain(typed);
  expect(await harness.ok("network", { tab })).not.toContain(typed);
  expect(harness.deps.recordings.list().find((entry) => entry.tab === tab)).toEqual(recorded);
});

test("a takeover releases held keys and mouse buttons before confirmation", async () => {
  const { tab, page, take, give } = await open();
  await page.evaluate(() => {
    document.title = "Input";
    window.addEventListener("keyup", (e) => (document.title += " " + e.key));
    window.addEventListener("mouseup", (e) => (document.title += " " + e.button));
  });
  await harness.ok("run_script", {
    tab,
    code: 'await page.keyboard.down("Shift"); await page.mouse.down({button:"middle"})',
  });
  await take();
  expect((await page.title()).split(" ").toSorted()).toEqual(["1", "Input", "Shift"]);
  await give();
});

test("the owner takes an account tab as it was before the script that was stopped", async () => {
  const { manager } = harness.deps;
  const url = "https://192.0.2.20/";
  await (
    await manager.ensureContext("owner")
  ).route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Account</title>" }),
  );
  const { id: tab, page } = await manager.openTab("stdio", "owner");
  await page.goto(url);
  const look = () =>
    page.evaluate(() => [innerWidth, innerHeight, matchMedia("print").matches] as const);
  const before = await look();
  const script = harness.call("run_script", {
    tab,
    code: `await page.emulateMedia({ media: "print" });
    await page.setViewportSize({ width: 611, height: 500 });
    await page.evaluate(() => { document.title = "Changed"; }); await sleep(60_000);`,
  });
  await page.waitForFunction(() => document.title === "Changed");
  expect(await look()).toEqual([611, 500, true]);
  const peer = await connect();
  await takeTab(peer, tab, 1);
  expect(await look()).toEqual(before);
  expect((await script).isError).toBe(true);
  peer.send({ kind: "close", tab, id: 2 });
  await peer.done(2);
});

test("a confirmed fit outlasts the script stopped at a dialog", async () => {
  const { manager } = harness.deps;
  const target = await manager.openTab("stdio", "owner");
  const { id: tab, page } = target;
  const peer = await connect();
  const script = harness.call("run_script", {
    tab,
    code: `signal.addEventListener("abort", () => { const until = Date.now() + 150; while (Date.now() < until); });
      page.on("dialog", () => undefined);
      await page.setViewportSize({width:911, height:710});
      await page.evaluate(() => alert("Wait")); await sleep(60_000);`,
  });
  const pending = await peer.next((message) => message.kind === "asks" && message.tab === tab);
  if (pending.kind !== "asks") throw new Error("Missing dialog");
  const { ask } = pending;
  const hold = await takeTab(peer, tab, 1);
  peer.send({
    kind: "answer",
    id: 2,
    tab,
    hold,
    ask,
    answer: { type: "dialog", accept: true, text: null },
  });
  await peer.done(2);
  peer.send({ kind: "fit", id: 3, tab, hold, size: { width: 520, height: 400 } });
  expect(await peer.done(3)).toMatchObject({ kind: "done", to: "fit" });
  await script;
  await agentsDone(target);
  const fitted = await page.evaluate(() => [innerWidth, innerHeight]);
  peer.send({ kind: "close", id: 4, tab });
  await peer.done(4);
  expect(fitted).toEqual([520, 400]);
});

test("jobs running and queued before take do not resume on give", async () => {
  const { tab, peer, page, give } = await open();
  await harness.ok("run_script", { tab, background: true, code: hundred });
  await page.waitForFunction(() => document.title === "Step 50");
  await harness.ok("run_script", {
    tab,
    background: true,
    code: 'await page.evaluate(()=>document.title="queued")',
  });
  peer.send({ kind: "take", tab, id: 1 });
  await peer.state(tab, "taking");
  await page.evaluate(() => dispatchEvent(new Event("proceed")));
  expect(await peer.done(1)).toMatchObject({ kind: "done", to: "take" });
  await give();
  expect(
    harness.deps.jobs
      .list()
      .filter((job) => job.tabId === tab)
      .map((job) => job.state),
  ).toEqual(["cancelled", "cancelled"]);
  expect(await page.title()).toBe("Step 50");
});

test("native script history excludes held network and console entries", async () => {
  const { tab, page, take, give } = await open();
  await take();
  const marker = crypto.randomUUID();
  await evaluateMain(
    harness.config.engine,
    page,
    `(async()=>{console.warn("${marker}"); await fetch("/doc?${marker}");})()`,
    z.unknown(),
  );
  await give();
  const result = await harness.ok("run_script", {
    tab,
    code: "return [(await page.requests()).map(r=>r.url()), (await page.consoleMessages()).map(m=>m.text())]",
  });
  expect(result).not.toContain(marker);
});

test("a popup born during a pending take can be given back independently", async () => {
  const { tab, page, peer, release, pending, give } = await stuck();
  await page.evaluate(() => void window.open("/doc"));
  const popup = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
  if (popup.kind !== "opened") throw new Error("No popup");
  expect(popup.tab.holder).toEqual({ state: "taking" });
  peer.send({ kind: "give", id: 2, tab: popup.tab.id });
  await peer.done(2);
  expect((await connect()).tabs.find((t) => t.id === tab)?.holder).toEqual({ state: "taking" });
  await release();
  await pending;
  expect(await peer.done(1)).toMatchObject({ kind: "done", to: "take" });
  await give(3);
});

test("an unawaited call from a finished script is still a barrier", async () => {
  const { tab, page, peer, give } = await open();
  await harness.ok("run_script", {
    tab,
    code: 'void page.evaluate(()=>new Promise(resolve=>{document.title="pending";addEventListener("release",()=>{document.title="released";resolve()}, {once:true})}))',
  });
  await page.waitForFunction(() => document.title === "pending");
  peer.send({ kind: "take", tab, id: 1 });
  await peer.state(tab, "taking");
  expect((await harness.call("read_page", { tab })).text).toMatch(/owner has/i);
  expect((await connect()).tabs.find((t) => t.id === tab)?.holder).toEqual({ state: "taking" });
  await page.evaluate(() => dispatchEvent(new Event("release")));
  expect(await peer.done(1)).toMatchObject({ kind: "done", to: "take" });
  expect(await page.title()).toBe("released");
  await give();
});

test("a timed-out evaluation cannot be confirmed while still running in Chrome", async () => {
  const { tab, page, peer, give } = await open();
  const action = await harness.call("evaluate", {
    tab,
    timeout_ms: 100,
    expression: 'new Promise(resolve=>addEventListener("release",()=>resolve(1),{once:true}))',
  });
  expect(action.text).toMatch(/timed out/);
  peer.send({ kind: "take", tab, id: 1 });
  await peer.state(tab, "taking");
  expect((await harness.call("read_page", { tab })).text).toMatch(/owner has/i);
  expect((await connect()).tabs.find((t) => t.id === tab)?.holder).toEqual({ state: "taking" });
  await page.evaluate(() => dispatchEvent(new Event("release")));
  expect(await peer.done(1)).toMatchObject({ kind: "done", to: "take" });
  await give();
});

test("take removes every agent intercept before the owner's first request", async () => {
  const { tab, page, take, give } = await open();
  await harness.ok("intercept", { tab, action: "add", url: "/doc", mode: "block" });
  await harness.ok("intercept", { tab, action: "add", url: "/article", mode: "block" });
  await take();
  expect(
    await page.evaluate(() =>
      Promise.all(["/doc", "/article"].map(async (url) => (await fetch(url)).status)),
    ),
  ).toEqual([200, 200]);
  await give();
});

test("the same page requires a fresh snapshot after give", async () => {
  const { tab, take, give } = await open();
  const snapshot = await harness.ok("snapshot", { tab });
  const target = /\[ref=([a-z0-9]+)\]/.exec(snapshot)?.[1];
  if (!target) throw new Error("No ref");
  await take();
  await give();
  const stale = await harness.call("click", { tab, target });
  expect(stale.isError).toBe(true);
  expect(stale.text).toMatch(/snapshot/i);
});

test("an agent's delayed cookie action ends when the owner takes control", async () => {
  const { tab, page, take, give } = await open();
  await harness.ok("navigate", { tab, url: fixture.url + "/doc" });
  await take();
  await page.goto(fixture.url + "/consent/delayed");
  await page.waitForFunction(
    () =>
      document.querySelector("#consent-banner") ||
      document.querySelector("#consent-state")?.textContent === "accepted",
  );
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(await page.locator("#consent-state").textContent()).toBe("pending");
  await give();
});

test("a context listener cannot follow the owner into a new held tab", async () => {
  const { tab, page, peer } = await open();
  const action = await harness.call("run_script", {
    tab,
    background: true,
    code: 'context.on("request",r=>log(r.url())); await page.evaluate(()=>document.title="Listening"); await new Promise(()=>{})',
  });
  await page.waitForFunction(() => document.title === "Listening");
  const marker = crypto.randomUUID();
  peer.send({
    kind: "open",
    id: 1,
    session: "stdio",
    browser: "agents",
    address: fixture.url + "/doc?" + marker,
  });
  const answer = await peer.done(1);
  if (answer.kind !== "done" || !("tab" in answer)) throw new Error("No tab");
  const job = harness.deps.jobs.get(z.string().parse(action.structured?.jobId));
  await harness.call("run_script", { job: job.id, cancel: true, wait: true });
  expect(job.recentLogs.join()).not.toContain(marker);
  peer.send({ kind: "close", id: 2, tab: answer.tab });
  await peer.done(2);
});

test("the end of the opener cancels a popup's inherited pending take", async () => {
  const { tab, page, peer, pending } = await stuck();
  await page.evaluate(() => void window.open("/doc"));
  const popup = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
  if (popup.kind !== "opened") throw new Error("No popup");
  peer.send({ kind: "close", id: 2, tab });
  expect(await peer.done(1)).toMatchObject({ kind: "error", id: 1, code: "cancelled" });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "close" });
  await pending;
  expect((await connect()).tabs.find((t) => t.id === popup.tab.id)?.holder).toBeNull();
});

test("the last hold of an ended session closes its unkept tab on give", async () => {
  const { target, peer, tab, take } = await open();
  await take();
  target.owner = "ended";
  await harness.deps.manager.endTabsOf(target.owner);
  peer.send({ kind: "give", id: 2, tab });
  expect(await peer.next((m) => m.kind === "closed" || m.kind === "done")).toMatchObject({
    kind: "closed",
    tab,
  });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "give" });
});

test("an interrupted tool reports an unknown result even if its browser call never answers", async () => {
  const { tab, pending, peer, release } = await stuck();
  peer.send({ kind: "give", tab, id: 2 });
  await peer.done(1);
  await peer.done(2);
  const resumed = harness.ok("evaluate", { tab, expression: "document.title" });
  const first = await Promise.race([pending.then((result) => result.text), resumed]);
  await release();
  await Promise.all([pending, resumed]);
  expect(first).toMatch(/result.*unknown/i);
});

test("logs resume on the page returned, not the one the agent left", async () => {
  const { tab, take, give, page } = await open();
  await take();
  await page.goto(fixture.url + "/doc");
  await give();
  await harness.ok("evaluate", { tab, expression: 'console.warn("returned")' });
  const logs = await harness.call("logs", { tab, source: "page", contains: "returned" });
  expect(logs.structured?.pages).toMatchObject([{ url: page.url(), current: true }]);
});

test("a response patch in progress ends before the owner gets the tab", async () => {
  const { tab, peer, page, give } = await open();
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/patch") return new Response("fixture");
      sent.resolve();
      await answer.promise;
      return new Response("before");
    },
  });
  try {
    await page.goto(server.url.href);
    const url = server.url.href + "patch";
    await harness.ok("intercept", {
      tab,
      action: "add",
      url,
      mode: "patch_response",
      replacements: [{ find: "before", replace: "after" }],
    });
    const request = page.evaluate(async (address) => (await fetch(address)).text(), url);
    await sent.promise;
    peer.send({ kind: "take", tab, id: 1 });
    await peer.state(tab, "taking");
    await harness.call("read_page", { tab });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const state = (await connect()).tabs.find((t) => t.id === tab)?.holder;
    answer.resolve();
    expect(await request).toBe("after");
    expect(await peer.done(1)).toMatchObject({ kind: "done", to: "take" });
    await give();
    expect(state).toEqual({ state: "taking" });
  } finally {
    await server.stop(true);
  }
});
