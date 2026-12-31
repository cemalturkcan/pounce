import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdir, readlink } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { inSequence, repeatUntil } from "../src/shared/async.ts";
import { hearDownloads } from "../src/browser/downloads.ts";
import { AgentDisplay, nextFrame } from "../src/browser/foreground.ts";
import { startMcpHarness, type McpHarness } from "../tests/mcpHarness.ts";
import { ownDesktop } from "./desktop.ts";
import { connectPeer, type Peer, serveScreens } from "./screens-peer.ts";

let desktop: Awaited<ReturnType<typeof ownDesktop>>;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: ({ url }) =>
    url.endsWith("/file")
      ? new Response("text", {
          headers: { "content-disposition": "attachment; filename=report.csv" },
        })
      : new Response(`<title>${new URL(url).pathname.slice(1)}</title><p>Text</p>`, {
          headers: { "content-type": "text/html" },
        }),
});
const at = (name: string) => site.url.href + name;

beforeAll(async () => {
  desktop = await ownDesktop();
});

afterAll(async () => {
  await desktop?.close();
  await site.stop(true);
});

async function browserSession(context: BrowserContext) {
  const session = await context.browser()?.newBrowserCDPSession();
  if (!session) throw new Error("No browser");
  return session;
}

async function chromeOf(context: BrowserContext) {
  const { processInfo } = await (await browserSession(context)).send("SystemInfo.getProcessInfo");
  const chrome = processInfo.find(({ type }) => type === "browser");
  if (!chrome) throw new Error("No browser process");
  return readlink(`/proc/${chrome.id}/exe`);
}

async function personal({ deps }: McpHarness, name: string) {
  await deps.manager.openForUser(at(name));
  const context = deps.manager.ownerContext;
  const page = context?.pages().find((open) => open.url() === at(name));
  if (!context || !page) throw new Error("The personal page did not open");
  return { context, page };
}

type Desk = { harness: McpHarness; context: BrowserContext; page: Page; peer: Peer };
let sequence = 0;

async function onDesktop(use: (desk: Desk) => Promise<void>) {
  const harness = await startMcpHarness({
    name: "owner-windows",
    env: { WEB_AGENT_HEADLESS: "false" },
  });
  const stop = await serveScreens(harness);
  const peer = await connectPeer(harness);
  try {
    await use({ harness, peer, ...(await personal(harness, "mine")) });
  } finally {
    peer.socket.destroy();
    stop?.();
    await harness.close();
  }
}

async function startAgain({ harness, context }: Desk, ...args: string[]) {
  const child = Bun.spawn(
    [
      await chromeOf(context),
      `--user-data-dir=${harness.config.profileDir}`,
      "--ozone-platform=x11",
      "--no-first-run",
      ...args,
    ],
    { env: { ...process.env, HOME: harness.workDir }, stdout: "ignore", stderr: "ignore" },
  );
  await child.exited;
}

const soon = <Found>(look: () => Promise<Found | undefined>) =>
  repeatUntil(look, { delayMs: () => 50, giveUp: (made) => made >= 100 });

async function shows(context: BrowserContext, start: string) {
  const session = await browserSession(context);
  const found = await soon(async () => {
    const { targetInfos } = await session.send("Target.getTargets", { filter: [{}] });
    return targetInfos.find(({ type, url }) => type !== "tab" && url.startsWith(start));
  });
  if (!found) throw new Error(`No ${start}`);
}

async function press({ page }: Desk, ...keys: string[]) {
  await page.bringToFront();
  const display = await AgentDisplay.open(desktop.screen);
  for (const key of keys) display.key(key, true);
  for (const key of keys.toReversed()) display.key(key, false);
  display.close();
}

const fromCommandLine =
  (...args: string[]) =>
  async (desk: Desk) => {
    const opened = desk.context.waitForEvent("page", (page) => page.url() === at("other"));
    await startAgain(desk, ...args, at("other"));
    return opened;
  };

const KINDS = {
  "an incognito window": async (desk: Desk) => {
    await Promise.all([desk.context.waitForEvent("page"), press(desk, "Control", "Shift", "n")]);
  },
  "a guest window": fromCommandLine("--guest"),
  "a window of a second profile": fromCommandLine("--profile-directory=Second"),
  "the developer tools": async ({ context, page }: Desk) => {
    const { targetInfo } = await (await context.newCDPSession(page)).send("Target.getTargetInfo");
    await (
      await browserSession(context)
    ).send("Target.openDevTools", {
      targetId: targetInfo.targetId,
    });
    await shows(context, "devtools://");
  },
  "a side panel": async (desk: Desk) => {
    await press(desk, "Alt", "Shift", "r");
    await shows(desk.context, "chrome-untrusted://read-anything-side-panel");
  },
  "the print preview": async ({ context, page }: Desk) => {
    await page.evaluate(() => void setTimeout(() => print()));
    await shows(context, "chrome://print/");
  },
  "a picture in picture": async ({ context, page }: Desk) => {
    await page.evaluate(
      `addEventListener("click", () => documentPictureInPicture.requestWindow(), { once: true })`,
    );
    await nextFrame(await context.newCDPSession(page));
    await Promise.all([context.waitForEvent("page"), page.mouse.click(200, 200)]);
  },
};

async function list({ peer }: Desk) {
  const id = ++sequence;
  peer.send({ kind: "owner_list", id });
  const reply = await peer.done(id);
  if (reply.kind !== "done" || reply.to !== "owner_list") throw new Error(JSON.stringify(reply));
  return reply.tabs;
}

const addresses = async (desk: Desk) => (await list(desk)).map(({ address }) => address);

test.each(Object.entries(KINDS))(
  "%s leaves the owner's browser running and their own tabs in the list",
  (_kind, open) =>
    onDesktop(async (desk) => {
      await open(desk);
      expect(await addresses(desk)).toEqual([at("mine")]);
      const { context } = await personal(desk.harness, "next");
      expect(context).toBe(desk.context);
      expect(await addresses(desk)).toEqual([at("mine"), at("next")]);
    }),
);

test("an app window of the owner is in the list, and new tabs do not go into it", () =>
  onDesktop(async (desk) => {
    const opened = desk.context.waitForEvent("page", (page) => page.url() === at("app"));
    await startAgain(desk, `--app=${at("app")}`);
    await (await opened).waitForLoadState();
    expect(await addresses(desk)).toEqual([at("mine"), at("app")]);
    await personal(desk.harness, "next");
    expect(await addresses(desk)).toEqual([at("mine"), at("next"), at("app")]);
  }));

async function worldsOf(page: Page) {
  const session = await page.context().newCDPSession(page);
  const names: string[] = [];
  session.on("Runtime.executionContextCreated", ({ context }) => names.push(context.name));
  await session.send("Runtime.enable");
  return names;
}

const WORLD = "pounce-owner-close";

test.each([["--incognito"], ["--guest"], ["--profile-directory=Second"]])(
  "a page in a window of %s is not watched for what the owner types",
  (flag) =>
    onDesktop(async (desk) => {
      const watched = await soon(
        async () => (await worldsOf(desk.page)).includes(WORLD) || undefined,
      );
      expect(watched).toBe(true);
      const page = await fromCommandLine(flag)(desk);
      await addresses(desk);
      expect(await worldsOf(page)).not.toContain(WORLD);
    }),
);

test("pounce opens a page beside an incognito window that is the only one left", () =>
  onDesktop(async (desk) => {
    await fromCommandLine("--incognito")(desk);
    const left = desk.context.pages().filter((page) => page.url() !== at("other"));
    await inSequence(left, (page) => page.close());
    const { context } = await personal(desk.harness, "next");
    expect(context).toBe(desk.context);
    expect(await addresses(desk)).toEqual([at("next")]);
  }));

test("a tab the owner was looking at when the list was read keeps that time after they look elsewhere", () =>
  onDesktop(async (desk) => {
    const read = Date.now();
    await list(desk);
    await fromCommandLine("--new-window")(desk);
    const mine = (await list(desk)).find(({ address }) => address === at("mine"));
    expect(mine?.lookedAt).toBeGreaterThanOrEqual(read);
  }));

const load = (from: Page) => from.evaluate(() => void location.assign("/file"));

test("what the owner loads in an incognito window stays with Chrome", () =>
  onDesktop(async (desk) => {
    const page = await fromCommandLine("--incognito")(desk);
    const session = await browserSession(desk.context);
    await hearDownloads(session);
    const begun = new Promise((resolve) => session.on("Browser.downloadWillBegin", resolve));
    await load(page);
    await begun;
    await load(desk.page);
    const folder = path.join(desk.harness.workDir, "Downloads");
    const files = () => readdir(folder).catch(() => []);
    await soon(async () => (await files()).length || undefined);
    expect(await files()).toEqual(["report.csv"]);
  }));
