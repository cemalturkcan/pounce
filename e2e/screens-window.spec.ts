import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { AgentDisplay } from "../src/browser/foreground.ts";
import { agentDisplays } from "../src/browser/launch.ts";
import { inSequence } from "../src/shared/async.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";
import { connectPeer, serveScreens, takeTab, type Peer } from "./screens-peer.ts";

const GRAPHICS = "__GLX_VENDOR_LIBRARY_NAME";
const harness = useMcpHarness({
  name: "window",
  env: { WEB_AGENT_HEADLESS: "false" },
});
let stop: (() => void) | undefined;
let peer: Peer;
beforeAll(async () => {
  process.env[GRAPHICS] = "nvidia";
  stop = await serveScreens(harness);
});
afterEach(async () => {
  peer.socket.destroy();
  const manager = harness.deps.manager;
  await Promise.all(
    manager
      .listTabs()
      .filter((t) => t.screen)
      .map((t) => manager.closeTab(t.id, { reason: "turp" })),
  );
});
afterAll(() => {
  delete process.env[GRAPHICS];
  stop?.();
});

async function open(title: string, owner = "stdio") {
  const tab = await harness.deps.manager.openTab(owner);
  await tab.page.setContent(`<title>${title}</title><input style="width:100%;height:100%">`);
  return tab;
}

test("an agent clicks, focuses and types just as in front while its tab stays behind", async () => {
  peer = await connectPeer(harness);
  const owner = await open("Owner");
  const agent = await open("Agent");
  async function exercise() {
    await harness.ok("run_script", {
      tab: agent.id,
      code: 'await page.click("input"); await page.keyboard.type("letter")',
    });
    return agent.page.evaluate(() => ({
      focus: document.hasFocus(),
      input: document.activeElement?.tagName,
      value: document.querySelector("input")?.value,
    }));
  }
  await agent.page.bringToFront();
  const foreground = await exercise();
  await agent.page.locator("input").fill("");
  await owner.page.bringToFront();
  const behind = await exercise();
  expect(behind).toEqual(foreground);
  expect(behind).toEqual({ focus: true, input: "INPUT", value: "letter" });
});

test("the panel watches the window including Chrome's own controls", async () => {
  peer = await connectPeer(harness);
  const tab = await open("Welcome");
  peer.send({
    kind: "watch",
    tab: tab.id,
    surface: "window",
    view: 1,
    width: null,
    format: "png",
    id: 1,
  });
  expect(await peer.done(1)).toMatchObject({ kind: "done", to: "watch" });
  const frame = await peer.next((m) => m.kind === "picture" || m.kind === "silent");
  if (frame.kind !== "picture") throw new Error("No picture");
  expect(frame.height).toBeGreaterThan(await tab.page.evaluate(() => innerHeight));
});

test("the agents' browser composes its pages in memory, whatever graphics card the desktop names", async () => {
  peer = await connectPeer(harness);
  const context = await harness.deps.manager.ensureContext();
  const session = await context.browser()?.newBrowserCDPSession();
  const info = await session?.send("SystemInfo.getInfo");
  expect(info?.gpu.featureStatus).toMatchObject({ gpu_compositing: "disabled_software" });
});

import type { Tab } from "../src/browser/tab.ts";
import type { RequestOf } from "../src/screens/request.ts";
import { inspect } from "../src/screens/native-tabs.ts";
import { soundExtension } from "../src/screens/extension/index.ts";

let sequence = 10;
async function watch(target: Tab, view = 1) {
  const id = ++sequence;
  peer.send({
    kind: "watch",
    tab: target.id,
    surface: "window",
    view,
    width: null,
    format: "png",
    id,
  });
  expect(await peer.done(id)).toMatchObject({ kind: "done", to: "watch" });
  const picture = await peer.next(
    (m) => (m.kind === "picture" || m.kind === "silent") && m.view === view,
  );
  if (picture.kind !== "picture") throw new Error(JSON.stringify(picture));
  return picture;
}
async function held(target: Tab) {
  const { width, height, document } = await watch(target);
  const tab = target.id,
    hold = await takeTab(peer, tab, ++sequence);
  function send(action: RequestOf<"input">["action"]) {
    const id = ++sequence;
    peer.send({ kind: "input", id, tab, hold, number: id, surface: "window", document, action });
    return id;
  }
  function pointer(x: number, y: number, phase: "down" | "up") {
    return send({
      type: "pointer",
      x: x / width,
      y: y / height,
      button: "left",
      clicks: 1,
      phase,
      modifiers: [],
    });
  }
  function click(x: number, y: number) {
    pointer(x, y, "down");
    return pointer(x, y, "up");
  }
  const type = (text: string) => send({ type: "text", text });
  return { click, type, send, pointer, width, height };
}
async function step(tab: Tab, kind: "give" | "close") {
  const id = ++sequence;
  peer.send({ kind, tab: tab.id, id });
  expect(await peer.done(id)).toMatchObject({ kind: "done", to: kind });
}
async function active(tab: Tab) {
  const worker = (await harness.deps.manager.ensureContext())
    .serviceWorkers()
    .find((w) => w.url() === soundExtension(harness.config.dataDir).url + "worker.js");
  if (!worker) throw new Error("No worker");
  const browser = tab.page.context().browser();
  if (!browser) throw new Error("No browser");
  return (await inspect(browser, worker)).some(
    (t) => t.target === tab.targetId && t.focused && t.active,
  );
}

test("what waits for the window is joined, and each request of it is answered", async () => {
  peer = await connectPeer(harness);
  const tab = await open("Turning");
  await tab.page.evaluate(() => {
    let turned = 0;
    window.addEventListener("wheel", (ev) => {
      turned += Math.sign(ev.deltaY);
      document.title = String(turned);
    });
  });
  const { send } = await held(tab);
  const wheel = { type: "wheel", x: 0.5, y: 0.6, deltaX: 0, deltaY: 10, modifiers: [] } as const;
  const turns = Array.from({ length: 12 }, () => send({ ...wheel, modifiers: [] }));
  const answers = await inSequence(turns, (id) => peer.done(id));
  expect(answers.map(({ kind }) => kind)).toEqual(turns.map(() => "done"));
  await tab.page.waitForFunction(() => Number(document.title) > 0);
  expect(Number(await tab.page.title())).toBeLessThan(turns.length);
});

test("pressing another agent's tab stops input until the next hold", async () => {
  peer = await connectPeer(harness);
  const a = await open("First"),
    b = await open("Second");
  const { click, type } = await held(a);
  await a.page.locator("input").focus();
  await b.page.locator("input").focus();
  click(310, 20);
  const early = type("too early");
  expect(await peer.next((m) => m.kind === "front")).toEqual({
    kind: "front",
    from: a.id,
    tab: b.id,
  });
  const firstError = await peer.next((m) => m.kind === "error");
  if (firstError.kind === "error" && firstError.id !== early)
    expect(await peer.done(early)).toMatchObject({ kind: "error", code: "stale" });
  await step(a, "give");
  const next = await held(b);
  expect(await peer.done(next.type("right"))).toMatchObject({ kind: "done" });
  expect(await b.page.locator("input").inputValue()).toBe("right");
  expect(await a.page.locator("input").inputValue()).toBe("");
  expect(await harness.ok("evaluate", { tab: a.id, expression: "document.title" })).toContain(
    "First",
  );
  expect((await harness.call("read_page", { tab: b.id })).text).toMatch(/owner has/i);
});

test("agent activation, creation and popup leave typing in the held tab", async () => {
  peer = await connectPeer(harness);
  const a = await open("Owner"),
    b = await open("Behind");
  const { type, click, width, height } = await held(a);
  expect(await peer.done(click(width / 2, height / 2))).toMatchObject({ kind: "done" });
  const press = async (text: string) =>
    expect(await peer.done(type(text))).toMatchObject({ kind: "done" });
  await press("one");
  await harness.ok("run_script", {
    tab: b.id,
    code: 'await page.bringToFront(); await page.click("input"); await page.keyboard.type("background")',
  });
  await press("two");
  const c = await open("New");
  await press("three");
  const popup = c.page.waitForEvent("popup");
  await harness.ok("evaluate", { tab: c.id, expression: 'void window.open("about:blank")' });
  const child = await popup;
  await press("four");
  expect(await a.page.locator("input").inputValue()).toBe("onetwothreefour");
  expect(await b.page.locator("input").inputValue()).toBe("background");
  expect(await active(a)).toBe(true);
  expect(harness.deps.manager.tabOf(child)?.openerId).toBe(c.id);
});

async function front(from: Tab) {
  const changed = await peer.next((m) => m.kind === "front" && m.from === from.id);
  if (changed.kind !== "front") throw new Error(JSON.stringify(changed));
  return harness.deps.manager.getTab(changed.tab);
}

test("Chrome's plus makes an owner tab, and after give the agent can use it", async () => {
  peer = await connectPeer(harness);
  const a = await open("Page");
  const controller = await held(a);
  controller.click(292, 20);
  const created = await front(a);
  expect(created.screen).toMatchObject({ holder: { state: "held" }, opened: { by: "owner" } });
  expect(created.owner).toBe(a.owner);
  await step(a, "give");

  const next = await held(created);
  expect(await peer.done(next.click(300, 63))).toMatchObject({ kind: "done" });
  const address = "data:text/html,<title>Opened</title>";
  expect(await peer.done(next.type(address))).toMatchObject({ kind: "done" });
  const enter = (phase: "down" | "up") =>
    next.send({ type: "key", phase, key: "Enter", code: "Enter", repeat: false, modifiers: [] });
  enter("down");
  await peer.done(enter("up"));
  await created.page.waitForFunction(() => document.title === "Opened");
  await step(created, "give");
  expect(await harness.ok("evaluate", { tab: created.id, expression: "document.title" })).toContain(
    "Opened",
  );
  await harness.deps.manager.endTabsOf(a.owner);
  expect(created.page.isClosed()).toBe(true);
});

test("the native close button follows Chrome without taking the next tab", async () => {
  peer = await connectPeer(harness);
  const a = await open("Page");
  await open("Second");
  await open("Third");
  const controller = await held(a);
  controller.click(256, 20);
  const next = await front(a);
  expect(peer.seen).toContainEqual({ kind: "closed", tab: a.id, reason: "owner" });
  expect(next.screen?.holder).toBeNull();
  expect(await active(next)).toBe(true);
});

test("the owner's link opens held in front and closing it goes back", async () => {
  peer = await connectPeer(harness);
  const a = await open("Page");
  await held(a);
  await a.page.evaluate(() => void window.open("about:blank"));
  const created = await front(a);
  expect(created.screen).toMatchObject({
    opened: { by: "page", opener: a.id },
    holder: { state: "held" },
  });
  await step(a, "give");
  await watch(created);
  peer.send({ kind: "close", id: ++sequence, tab: created.id });
  expect((await front(created)).id).toBe(a.id);
});

test("a stopped take can be cancelled without a key reaching the waiting page", async () => {
  peer = await connectPeer(harness);
  const a = await open("First"),
    b = await open("Second");
  const controller = await held(a);
  const pending = harness.call("evaluate", {
    tab: b.id,
    expression:
      'new Promise(resolve=>{document.title="Waiting";addEventListener("release",()=>resolve(1),{once:true})})',
  });
  await b.page.waitForFunction(() => document.title === "Waiting");
  try {
    controller.click(310, 20);
    expect((await front(a)).id).toBe(b.id);
    const button = await peer.next((m) => m.kind === "done" && m.id === sequence);
    expect(["done", "error"]).toContain(button.kind);
    await step(a, "give");
    const { document } = await watch(b);
    const take = ++sequence;
    peer.send({ kind: "take", id: take, tab: b.id });
    await peer.state(b.id, "taking");
    const input = ++sequence;
    peer.send({
      kind: "input",
      tab: b.id,
      document,
      number: input,
      id: input,
      surface: "window",
      action: { type: "text", text: "no" },
      hold: 1,
    });
    const cancel = ++sequence;
    peer.send({ kind: "give", id: cancel, tab: b.id });
    expect(await peer.done(take)).toMatchObject({ kind: "error", code: "cancelled" });
    expect(await peer.done(cancel)).toMatchObject({ kind: "done", to: "give" });
    expect(await peer.done(input)).toMatchObject({ kind: "error", code: "stale" });
  } finally {
    await b.page.evaluate(() => dispatchEvent(new Event("release")));
    await pending;
  }
  expect(await b.page.locator("input").inputValue()).toBe("");
  expect(await harness.ok("evaluate", { tab: b.id, expression: "document.title" })).toContain(
    "Waiting",
  );
});

const winId = async (t: Tab) =>
  (await (await t.session).send("Browser.getWindowForTarget", { targetId: t.targetId })).windowId;

test("a different job's tab never shares the watched window, including later opens", async () => {
  peer = await connectPeer(harness);
  const a = await open("Page"),
    b = await open("Another job", "another");
  await held(a);
  expect(await winId(b)).not.toBe(await winId(a));
  const c = await open("Also another", "another");
  expect(await winId(c)).not.toBe(await winId(a));
});

test.each([
  ["shared", {}],
  ["local", { address: "http://localhost/" }],
])("every job shows its own %s window whole, however many are open", async (_store, place) => {
  peer = await connectPeer(harness);
  const jobs = await inSequence(["one", "two", "three", "four"], async (owner) => {
    const tab = await harness.deps.manager.openTab(owner, "agents", "agent", place);
    await watch(tab);
    return tab;
  });
  const pictures = await inSequence(jobs, (tab) => watch(tab));
  expect(new Set(pictures.map(({ width, height }) => `${width}x${height}`)).size).toBe(1);
});

test("local and clean cookie stores are selectable from the job window", async () => {
  peer = await connectPeer(harness);
  const a = await open("Page");
  const local = await harness.deps.manager.openTab(a.owner, "agents", "agent", {
    address: "http://localhost/",
  });
  const clean = await harness.deps.manager.openTab(a.owner, "agents", "agent", { clean: true });
  const controller = await held(a);
  controller.pointer(80, controller.height - 20, "down");
  expect((await front(a)).id).toBe(local.id);
  const other = await held(local);
  other.pointer(310, other.height - 20, "down");
  expect((await front(local)).id).toBe(clean.id);
});

test("two views keep the agent behind until the last one leaves", async () => {
  peer = await connectPeer(harness);
  const a = await open("Owner"),
    b = await open("Agent");
  await watch(a);
  await watch(a, 2);
  await harness.ok("run_script", { tab: b.id, code: "await page.bringToFront()" });
  async function unwatch(view: number) {
    const id = ++sequence;
    peer.send({ kind: "unwatch", id, view });
    expect(await peer.done(id)).toMatchObject({ kind: "done" });
  }
  await unwatch(1);
  expect(await active(a)).toBe(true);
  await unwatch(2);
  await b.page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(await active(b)).toBe(true);
});

test("a button let go as the window's view ends does not stay down for the next one", async () => {
  peer = await connectPeer(harness);
  const tab = await open("Pressed");
  const { page } = tab;
  await page.evaluate(() => {
    document.addEventListener("mousedown", () => {
      document.body.dataset.presses = String(Number(document.body.dataset.presses ?? 0) + 1);
    });
  });
  await watch(tab);
  const browser = page.context().browser();
  const display = browser && agentDisplays.get(browser);
  if (!display) throw new Error("No display");
  const press = async (end: (x: AgentDisplay) => void) => {
    const x = await AgentDisplay.open(display);
    const { width, height, ...at } = await x.focused();
    x.move(at.x + width / 2, at.y + height / 2);
    x.button(1, true);
    await x.focused();
    end(x);
  };
  await press((x) => {
    for (let picture = 0; picture < 20; picture += 1)
      void x.pixels({ x: 0, y: 0, width: 1920, height: 1080 }).catch(() => undefined);
    Bun.sleepSync(20);
    x.button(1, false);
    x.close();
  });
  await press((x) => {
    x.button(1, false);
    x.close();
  });
  await page.waitForFunction(() => document.body.dataset.presses === "2", undefined, {
    timeout: 5000,
  });
});

test("closing the final held tab ends the job window", async () => {
  peer = await connectPeer(harness);
  const a = await open("Last");
  const { click } = await held(a);
  click(256, 20);
  expect(await peer.next((m) => m.kind === "closed")).toEqual({
    kind: "closed",
    tab: a.id,
    reason: "owner",
  });
  expect(harness.deps.manager.screens?.list()).toEqual([]);
});

test("a watcher cannot press a Chrome tab before taking control", async () => {
  peer = await connectPeer(harness);
  const a = await open("First");
  await open("Second");
  const { width, height, document } = await watch(a);
  const id = ++sequence;
  peer.send({
    kind: "input",
    id,
    tab: a.id,
    document,
    hold: 1,
    number: 1,
    surface: "window",
    action: {
      type: "pointer",
      button: "left",
      clicks: 1,
      phase: "down",
      modifiers: [],
      x: 310 / width,
      y: 20 / height,
    },
  });
  expect(await peer.done(id)).toMatchObject({ kind: "error", code: "stale" });
  expect(await active(a)).toBe(true);
});

test("typing while a background page opens a child reaches only the held page", async () => {
  peer = await connectPeer(harness);
  const a = await open("First"),
    b = await open("Agent");
  const { type, click, width, height } = await held(a);
  await peer.done(click(width / 2, height / 2));
  const popup = b.page.waitForEvent("popup");
  const run = b.page.evaluate(() => void window.open("about:blank"));
  const letters = "İğneŞış";
  const ids = [...letters].map(type);
  await run;
  await popup;
  expect(await peer.done(ids[letters.length - 1] ?? 0)).toMatchObject({ kind: "done" });
  expect(await a.page.locator("input").inputValue()).toBe(letters);
  expect(await active(a)).toBe(true);
});

test("physical keys go to the page in a window even as another tab opens", async () => {
  peer = await connectPeer(harness);
  const a = await open("First"),
    b = await open("Behind");
  const { send, click, width, height } = await held(a);
  await peer.done(click(width / 2, height / 2));
  const popup = b.page.waitForEvent("popup");
  const run = b.page.evaluate(() => void window.open("about:blank"));
  const key = "ğ";
  send({ type: "key", phase: "down", code: "BracketLeft", key, repeat: false, modifiers: [] });
  const up = send({
    type: "key",
    phase: "up",
    code: "BracketLeft",
    key,
    repeat: false,
    modifiers: [],
  });
  await run;
  await popup;
  expect(await peer.done(up)).toMatchObject({ kind: "done" });
  expect(await a.page.locator("input").inputValue()).toBe(key);
});
