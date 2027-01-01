import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Tab } from "../src/browser/tab.ts";
import { extensionWorker, soundExtension } from "../src/screens/extension/index.ts";
import { inspect } from "../src/screens/native-tabs.ts";
import type { RequestOf } from "../src/screens/request.ts";
import { inSequence, repeatUntil } from "../src/shared/async.ts";
import { decodePng } from "../src/visual/png.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";
import { connectPeer, serveScreens, takeTab, type Peer } from "./screens-peer.ts";

const PAGE = `<!doctype html><title>Sizes</title>
<style>
  body { margin: 0; background: #fff; }
  #target { position: fixed; left: 30%; top: 70vh; width: 60px; height: 14px; background: #f00; }
</style>
<p>0</p><div id="target"></div>
<script>
  addEventListener("mousedown", ({ target }) => (document.body.dataset.pressed = target.id || "page"));
  if (location.hash === "#moving")
    setInterval(() => document.querySelector("p").textContent++, 100);
</script>`;

const harness = useMcpHarness({ name: "sizes", env: { WEB_AGENT_HEADLESS: "false" } });
const often = { delayMs: () => 20, giveUp: (made: number) => made > 400 };
let stop: (() => void) | undefined;
let site: Bun.Server<undefined>;
let peer: Peer;
let id = 0;

beforeAll(async () => {
  stop = await serveScreens(harness);
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(PAGE, { headers: { "Content-Type": "text/html" } }),
  });
});
afterEach(async () => {
  peer.socket.destroy();
  const { manager } = harness.deps;
  await Promise.all(manager.listTabs().map((tab) => manager.closeTab(tab.id, { reason: "turp" })));
});
afterAll(async () => {
  stop?.();
  await site.stop(true);
});

type Viewport = { width: number; height: number; scale?: number };
type Surface = RequestOf<"watch">["surface"];

async function open(address: string, viewport?: Viewport) {
  const { manager } = harness.deps;
  const tab = await manager.openTab("stdio", "agents", "agent", { address });
  await tab.page.goto(address);
  if (viewport) await harness.ok("emulate", { tab: tab.id, viewport });
  return tab;
}

async function done(request: Parameters<Peer["send"]>[0] & { id: number }) {
  peer.send(request);
  expect(await peer.done(request.id)).toMatchObject({ kind: "done" });
}

const watch = (tab: Tab, surface: Surface) =>
  done({ kind: "watch", id: ++id, tab: tab.id, view: 1, surface, width: null, format: "png" });

async function placeInChrome(tab: Tab) {
  const context = await harness.deps.manager.ensureContext();
  const browser = context.browser();
  if (!browser) throw new Error("No browser");
  const session = await browser.newBrowserCDPSession();
  const worker = await extensionWorker(
    context,
    session,
    soundExtension(harness.config.dataDir),
  ).finally(() => session.detach());
  return (await inspect(browser, worker)).find(({ target }) => target === tab.targetId)?.height;
}

async function settled(tab: Tab) {
  const heights: (number | undefined)[] = [];
  await repeatUntil(async () => {
    heights.push(await placeInChrome(tab));
    return (heights.length > 10 && new Set(heights.slice(-10)).size === 1) || undefined;
  }, often);
  return heights.at(-1);
}

const sound = (tab: Tab, on: boolean) => done({ kind: "listen", id: ++id, tab: tab.id, on });

async function listen(tab: Tab, on: boolean) {
  const before = await placeInChrome(tab);
  await sound(tab, on);
  const moves = async () => (await placeInChrome(tab)) !== before || undefined;
  expect(await repeatUntil(moves, often)).toBe(true);
  await settled(tab);
}

async function nextPicture<Value>(from: (picture: Peer["pictures"][number]) => Value) {
  const since = Date.now();
  const found = await repeatUntil(async () => {
    const picture = peer.pictures.findLast(({ message }) => message.time > since);
    return picture && from(picture);
  }, often);
  if (!found) throw new Error("No such picture");
  return found;
}

async function targetIn({ message, bytes }: Peer["pictures"][number]) {
  const { width, height, data } = await decodePng(bytes);
  const red = Array.from({ length: width * height }, (_, at) => at).filter(
    (at) => data[at * 4] === 255 && data[at * 4 + 1] === 0 && data[at * 4 + 2] === 0,
  );
  const [first, last] = [red.at(0), red.at(-1)];
  if (first === undefined || last === undefined) return;
  return {
    document: message.document,
    x: ((first % width) + (last % width) + 1) / 2 / width,
    y: (Math.floor(first / width) + Math.floor(last / width) + 1) / 2 / height,
  };
}

async function pressesTarget(tab: Tab, surface: Surface, hold: number) {
  await tab.page.locator("body").evaluate((body) => body.removeAttribute("data-pressed"));
  const { document, ...at } = await nextPicture(targetIn);
  await inSequence(["down", "up"] as const, (phase) => {
    const number = ++id;
    const action: RequestOf<"input">["action"] = {
      type: "pointer",
      phase,
      button: "left",
      clicks: 1,
      modifiers: [],
      ...at,
    };
    return done({ kind: "input", id, tab: tab.id, hold, number, surface, document, action });
  });
  const pressed = () => tab.page.locator("body").getAttribute("data-pressed");
  return repeatUntil(async () => (await pressed()) ?? undefined, often);
}

const sizes = [
  { width: 945, height: 900, scale: 1 },
  { width: 945, height: 900, scale: 2 },
  { width: 600, height: 400, scale: 1 },
  { width: 1300, height: 1000, scale: 1 },
  undefined,
];

test.each(
  (["page", "window"] as const).flatMap((surface) =>
    sizes.map(
      (size) =>
        [
          surface,
          size ? `${size.width}x${size.height} @${size.scale}` : "its own size",
          size,
        ] as const,
    ),
  ),
)(
  "a press in the %s at %s lands while the tab is heard, and as sound goes off and on",
  async (surface, _, size) => {
    peer = await connectPeer(harness);
    const tab = await open(site.url.href + "#moving", size);
    await watch(tab, surface);
    const hold = await takeTab(peer, tab.id, ++id);
    const landed = [await pressesTarget(tab, surface, hold)];
    await inSequence([true, false, true, false], async (on) => {
      await listen(tab, on);
      landed.push(await pressesTarget(tab, surface, hold));
    });
    expect(landed).toEqual(landed.map(() => "target"));
  },
);

test("a press lands on an emulated page that is loaded anew while it is heard", async () => {
  peer = await connectPeer(harness);
  const tab = await open(site.url.href + "#moving", sizes[0]);
  await watch(tab, "page");
  const hold = await takeTab(peer, tab.id, ++id);
  await listen(tab, true);
  await tab.page.reload();
  await settled(tab);
  expect(await pressesTarget(tab, "page", hold)).toBe("target");
});

test.each(["emulate", "fit"] as const)(
  "every picture of a page sized by %s has the size of the page as sound goes on and off",
  async (by) => {
    peer = await connectPeer(harness);
    const size = { width: 945, height: 900 };
    const tab = await open(site.url.href + "#moving", by === "emulate" ? size : undefined);
    const hold = await takeTab(peer, tab.id, ++id);
    if (by === "fit") await done({ kind: "fit", id: ++id, tab: tab.id, hold, size });
    await watch(tab, "page");
    await inSequence([true, false], async (on) => {
      await listen(tab, on);
      await nextPicture(targetIn);
    });
    const shown = peer.pictures.map(({ message: { width, height } }) => ({ width, height }));
    expect(shown).toEqual(shown.map(() => size));
  },
);

test("a page that gets its own size back while the tab is heard fills its room, as its picture does", async () => {
  peer = await connectPeer(harness);
  const tab = await open(site.url.href);
  const hold = await takeTab(peer, tab.id, ++id);
  const fit = (size: { width: number; height: number } | null) =>
    done({ kind: "fit", id: ++id, tab: tab.id, hold, size });
  await fit({ width: 600, height: 400 });
  await watch(tab, "page");
  await listen(tab, true);
  await tab.page.locator("p").evaluate((text) => text.append("1"));
  await settled(tab);
  await fit(null);
  const size = { width: 945, height: (await settled(tab)) ?? 0 };
  const fits = async () => {
    const shown = peer.pictures.at(-1)?.message;
    return (shown?.width === size.width && shown.height === size.height) || undefined;
  };
  expect(await repeatUntil(fits, often)).toBe(true);
  expect(await tab.page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(size);
});

test("an emulated page stays where it was scrolled to as sound goes on", async () => {
  peer = await connectPeer(harness);
  const tab = await open(site.url.href + "#moving", sizes[2]);
  await tab.page.addStyleTag({ content: "body { height: 150vw } p { position: fixed }" });
  const end = await tab.page.evaluate(() => {
    scrollTo(0, document.body.scrollHeight);
    return scrollY;
  });
  await watch(tab, "page");
  await listen(tab, true);
  await nextPicture(targetIn);
  expect(await tab.page.evaluate(() => scrollY)).toBe(end);
});

test("a press lands at the right edge of a page with a scroll bar", async () => {
  peer = await connectPeer(harness);
  const tab = await open(site.url.href + "#moving");
  await tab.page.addStyleTag({
    content: "body { height: 300vh } #target { left: auto; right: 0; width: 8px }",
  });
  const hold = await takeTab(peer, tab.id, ++id);
  await watch(tab, "page");
  const size = { width: 600, height: 400 };
  await done({ kind: "fit", id: ++id, tab: tab.id, hold, size });
  await done({ kind: "fit", id: ++id, tab: tab.id, hold, size: null });
  expect(await pressesTarget(tab, "page", hold)).toBe("target");
});

test("the picture of an emulated page keeps the size of the page in a window of another size", async () => {
  peer = await connectPeer(harness);
  const tab = await open(site.url.href + "#moving", { width: 945, height: 900 });
  await watch(tab, "page");
  await nextPicture(targetIn);
  const before = await placeInChrome(tab);
  const session = await tab.session;
  const { windowId, bounds } = await session.send("Browser.getWindowForTarget");
  const resize = (height = 0) =>
    session.send("Browser.setWindowBounds", { windowId, bounds: { height } });
  await resize((bounds.height ?? 0) - 200);
  expect(await settled(tab)).not.toBe(before);
  const { message } = await nextPicture((picture) => picture);
  await resize(bounds.height);
  expect(message).toMatchObject({ width: 945, height: 900 });
});

test("a page that changes once as Chrome gives it another size is shown at that size", async () => {
  peer = await connectPeer(harness);
  const tab = await open(site.url.href);
  await watch(tab, "page");
  const shown: boolean[] = [];
  await inSequence([true, false, true, false], async (on) => {
    const before = tab.screenSize?.height;
    await sound(tab, on);
    await tab.page.locator("p").evaluate((text) => text.append("1"));
    const fits = async () => {
      const height = tab.screenSize?.height;
      return (height !== before && peer.pictures.at(-1)?.message.height === height) || undefined;
    };
    shown.push((await repeatUntil(fits, often)) ?? false);
  });
  expect(shown).toEqual(shown.map(() => true));
});
