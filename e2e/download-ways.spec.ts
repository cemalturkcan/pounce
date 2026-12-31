import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import { hearDownloads } from "../src/browser/downloads.ts";
import type { ServerMessage } from "../src/screens/messages.ts";
import { inSequence, repeatUntil, withTimeout } from "../src/shared/async.ts";
import { type McpHarness, startMcpHarness } from "../tests/mcpHarness.ts";
import { connectPeer, type Peer, serveScreens } from "./screens-peer.ts";
import { openedTab } from "./tools-harness.ts";

const PUBLIC = "192.0.2.10";
const OTHER_PUBLIC = "198.51.100.10";
const NAME = "report.csv";
const attached = {
  "content-type": "application/octet-stream",
  "content-disposition": `attachment; filename=${NAME}`,
};
let rest = Promise.withResolvers<void>();

function slowly(text: string) {
  let open = true;
  return new ReadableStream({
    start(controller) {
      controller.enqueue(text.repeat(4096));
      void rest.promise.then(() => open && controller.close());
    },
    cancel() {
      open = false;
    },
  });
}

const site = Bun.serve({
  hostname: "0.0.0.0",
  port: 0,
  async fetch({ url }) {
    const { pathname } = new URL(url);
    if (pathname === "/moved")
      return new Response("", { status: 302, headers: { location: "/file" } });
    if (pathname === "/late") await Bun.sleep(700);
    if (pathname === "/file" || pathname === "/late")
      return new Response("text", { headers: attached });
    if (pathname.startsWith("/slow"))
      return new Response(slowly(pathname.at(-1) ?? ""), { headers: attached });
    return new Response(
      `<title>Files</title>
      <p><a id="plain" href="/file">plain</a>
      <p><a id="tab" href="/file" target="_blank">tab</a>
      <p><a id="noopener" href="/file" target="_blank" rel="noopener">noopener</a>
      <p><a id="moved" href="/moved">moved</a>
      <p><a id="late" href="/late">late</a>
      <p><a id="slow1" href="/slow1">slow</a>
      <p><a id="slow2" href="/slow2">slow</a>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});

const siteUrl = `http://127.0.0.1:${site.port}/`;

let harness: McpHarness;
let stop: Awaited<ReturnType<typeof serveScreens>>;

beforeAll(async () => {
  harness = await startMcpHarness({
    name: "download-ways",
    env: {
      WEB_AGENT_DEFAULT_LAUNCH_ARGS: `--host-resolver-rules=MAP ${PUBLIC} 127.0.0.1:${site.port}, MAP ${OTHER_PUBLIC} 127.0.0.2:${site.port} --unsafely-treat-insecure-origin-as-secure=http://${PUBLIC},http://${OTHER_PUBLIC},http://127.0.0.2:${site.port}`,
    },
  });
  stop = await serveScreens(harness);
});

afterEach(() => {
  rest.resolve();
  rest = Promise.withResolvers();
});

afterAll(async () => {
  stop?.();
  await harness?.close();
  await site.stop(true);
});

const folder = () => path.join(harness.workDir, "Downloads");
const filesOf = async (place: string) =>
  (await readdir(place).catch(() => []))
    .filter((name) => name !== "agent" && !/^\.|\.crdownload$/.test(name))
    .toSorted();

async function personalPage() {
  const { manager } = harness.deps;
  await manager.openForUser(siteUrl);
  const page = manager.ownerContext?.pages().findLast((open) => open.url() === siteUrl);
  if (!page) throw new Error("The personal page did not open");
  return page;
}

async function arrived(before: string[], count = 1) {
  const names = await repeatUntil(
    async () => {
      const added = (await filesOf(folder())).filter((name) => !before.includes(name));
      const texts = await Promise.all(
        added.map((name) => readFile(path.join(folder(), name), "utf8")),
      );
      return added.length >= count && texts.every(Boolean) ? texts : undefined;
    },
    { delayMs: () => 50, giveUp: (made) => made >= 100 },
  );
  return names?.toSorted();
}

const WAYS = {
  "a click": (page: Page) => page.click("#plain"),
  "a link for a new tab": (page: Page) => page.click("#tab"),
  "a link for a new tab without its opener": (page: Page) => page.click("#noopener"),
  "a click with ctrl": (page: Page) => page.click("#plain", { modifiers: ["Control"] }),
  "a middle click": (page: Page) => page.click("#plain", { button: "middle" }),
  "a click with shift": (page: Page) => page.click("#plain", { modifiers: ["Shift"] }),
  "a middle click on a link that redirects": (page: Page) =>
    page.click("#moved", { button: "middle" }),
  "a middle click on a link that answers late": (page: Page) =>
    page.click("#late", { button: "middle" }),
  "a link for a new tab that answers late": (page: Page) =>
    page.evaluate(() => void window.open("/late")),
};

test.each(Object.entries(WAYS))(
  "%s in the owner's own tab brings the file into the download folder with its name",
  async (_way, act) => {
    const page = await personalPage();
    const before = await filesOf(folder());
    await act(page);
    expect(await arrived(before)).toEqual(["text"]);
    expect((await filesOf(folder())).every((name) => /^report( \(\d+\))?\.csv$/.test(name))).toBe(
      true,
    );
  },
);

type Told = Extract<ServerMessage, { kind: "download" }>;

async function told(peer: Peer, tab: string, state: Told["state"]) {
  const message = await withTimeout(
    peer.next((m) => m.kind === "download" && m.tab === tab && m.state === state),
    5000,
    () => new Error(`No download was told as ${state}`),
  );
  if (message.kind !== "download") throw new Error(JSON.stringify(message));
  return message;
}

async function agentTab(browser: "agents" | "owner") {
  const url = browser === "owner" ? `http://${PUBLIC}/` : siteUrl;
  const tab = openedTab(await harness.ok("navigate", { browser, url }));
  return { tab, page: harness.deps.manager.getTab(tab).page };
}

const AGENT_WAYS = (["agents", "owner"] as const).flatMap((browser) =>
  Object.entries(WAYS).map(([way, act]) => ({ browser, way, act })),
);

test.each(AGENT_WAYS)(
  "$way in an agent's tab of browser $browser brings the file to its session",
  async ({ browser, act }) => {
    const { tab, page } = await agentTab(browser);
    const peer = await connectPeer(harness);
    await act(page);
    const file = await told(peer, tab, "complete").finally(() => peer.socket.destroy());
    expect(file).toMatchObject({ tab, name: NAME, received: 4 });
    expect(path.dirname(file.path ?? "")).toBe(path.join(folder(), "agent"));
    expect(await readFile(file.path ?? "", "utf8")).toBe("text");
  },
);

test("two files of one name that come at once are both kept whole", async () => {
  const page = await personalPage();
  const before = await filesOf(folder());
  await inSequence(["#slow1", "#slow2"], (link) => page.click(link, { button: "middle" }));
  await Bun.sleep(300);
  rest.resolve();
  expect(await arrived(before, 2)).toEqual(["1".repeat(4096), "2".repeat(4096)]);
});

test("a download the owner cancels leaves no file", async () => {
  const page = await personalPage();
  const before = await filesOf(folder());
  const session = await page.context().browser()?.newBrowserCDPSession();
  if (!session) throw new Error("No browser");
  const begun = Promise.withResolvers<string>();
  const ended = Promise.withResolvers<string>();
  await hearDownloads(session);
  session.on("Browser.downloadWillBegin", ({ guid }) => begun.resolve(guid));
  session.on("Browser.downloadProgress", ({ state }) => {
    if (state !== "inProgress") ended.resolve(state);
  });
  await page.click("#slow1", { button: "middle" });
  await session.send("Browser.cancelDownload", { guid: await begun.promise });
  expect(await ended.promise).toBe("canceled");
  await page.click("#plain");
  expect(await arrived(before)).toEqual(["text"]);
});

test("a download runs without a file of its name until it is there", async () => {
  const page = await personalPage();
  const before = await filesOf(folder());
  await page.click("#slow1");
  await Bun.sleep(500);
  expect(await filesOf(folder())).toEqual(before);
  rest.resolve();
  expect(await arrived(before)).toEqual(["1".repeat(4096)]);
});

test.each(["agents", "owner"] as const)(
  "a middle click in a frame of another site in an agent's tab of browser %s brings the file to its session",
  async (browser) => {
    const { tab, page } = await agentTab(browser);
    const peer = await connectPeer(harness);
    const address = `http://${browser === "owner" ? OTHER_PUBLIC : `127.0.0.2:${site.port}`}/`;
    await page.evaluate((src) => {
      document.body.append(Object.assign(document.createElement("iframe"), { src }));
    }, address);
    await page.frameLocator("iframe").locator("#plain").click({ button: "middle" });
    const file = await told(peer, tab, "complete").finally(() => peer.socket.destroy());
    expect(file).toMatchObject({ tab, name: NAME, received: 4 });
  },
);
