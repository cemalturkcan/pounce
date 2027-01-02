import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import { launchOptions, loadChromium } from "../src/browser/launch.ts";
import { PACKAGE_DIR } from "../src/config/version.ts";
import { inSequence, repeatUntil } from "../src/shared/async.ts";
import { parseJsonOrThrow } from "../src/shared/decode.ts";
import { type McpHarness, startMcpHarness } from "../tests/mcpHarness.ts";
import { ownDesktop } from "./desktop.ts";
import { connectPeer, type Peer, serveScreens } from "./screens-peer.ts";

const EXTENSION = path.join(PACKAGE_DIR, "tests", "fixtures", "owner-extension");
const account = "https://192.0.2.10/";

const MINE = `<title>Mine</title><p>Text</p><script>
  navigator.credentials
    .get({ publicKey: { challenge: new Uint8Array(16) } })
    .then((answer) => (document.documentElement.dataset.passkey = answer));
</script>`;

let desktop: Awaited<ReturnType<typeof ownDesktop>>;
let harness: McpHarness;
let peer: Peer;
let stop: (() => void) | undefined;
let context: BrowserContext;
let page: Page;
let installed: string;
let sequence = 0;
const before = process.env.XDG_CONFIG_HOME;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: ({ url }) =>
    url.endsWith("/advert")
      ? new Response("advert")
      : new Response(MINE, {
          headers: { "content-type": "text/html" },
        }),
});

const soon = <Found>(look: () => Promise<Found | undefined>) =>
  repeatUntil(look, { delayMs: () => 50, giveUp: (made) => made >= 100 });

async function install(config: McpHarness["config"]) {
  const options = launchOptions(config);
  const chromium = await loadChromium(config.engine);
  const own = await chromium.launchPersistentContext(config.profileDir, {
    ...options,
    headless: true,
    ignoreDefaultArgs: [...options.ignoreDefaultArgs, "--disable-extensions"],
    args: [...options.args, "--enable-unsafe-extension-debugging"],
  });
  const session = await own.browser()?.newBrowserCDPSession();
  if (!session) throw new Error("No browser");
  const extension = path.join(config.dataDir, "extension");
  await cp(EXTENSION, extension, { recursive: true });
  const { id } = await session.send("Extensions.loadUnpacked", { path: extension });
  const settings = await own.newPage();
  await settings.goto("chrome://extensions");
  await (
    await own.newCDPSession(settings)
  ).send("Runtime.evaluate", {
    awaitPromise: true,
    expression: "chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })",
  });
  await own.close();
  await keepInstalled(path.join(config.profileDir, "Default", "Preferences"), id);
  return id;
}

const LOADED_BY_PROTOCOL = 1 << 15;
const storedExtensions = z.looseObject({
  extensions: z.looseObject({
    settings: z.record(z.string(), z.looseObject({ creation_flags: z.int() })),
  }),
});

async function keepInstalled(file: string, id: string) {
  const stored = parseJsonOrThrow(await readFile(file, "utf8"), storedExtensions);
  const extension = stored.extensions.settings[id];
  if (!extension) throw new Error("The extension was not stored");
  extension.creation_flags &= ~LOADED_BY_PROTOCOL;
  await writeFile(file, JSON.stringify(stored));
}

async function openMine(address: string) {
  await harness.deps.manager.openForUser(address);
  const found = harness.deps.manager.ownerContext;
  const opened = found?.pages().findLast((open) => open.url() === address);
  if (!found || !opened) throw new Error("The personal page did not open");
  return { context: found, page: opened };
}

beforeAll(async () => {
  desktop = await ownDesktop();
  harness = await startMcpHarness({
    name: "owner-chrome",
    env: { WEB_AGENT_HEADLESS: "false" },
    prepare: async (config) => {
      installed = await install(config);
      const folder = path.join(config.dataDir, "config");
      await mkdir(folder);
      await writeFile(
        path.join(folder, "chrome-flags.conf"),
        "# mine\n--force-prefers-reduced-motion\n",
      );
      process.env.XDG_CONFIG_HOME = folder;
    },
  });
  stop = await serveScreens(harness);
  peer = await connectPeer(harness);
  ({ context, page } = await openMine(site.url.href));
});

afterAll(async () => {
  peer?.socket.destroy();
  stop?.();
  await harness?.close();
  await desktop?.close();
  await site.stop(true);
  if (before === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = before;
});

const marks = (from: Page) =>
  from.evaluate(() => {
    const { extension, frame } = document.documentElement.dataset;
    return { extension, frame };
  });

async function ask(name: string) {
  await page.evaluate(
    (detail) => dispatchEvent(new CustomEvent("ask-extension", { detail })),
    name,
  );
  return soon(() => page.evaluate((key) => document.documentElement.dataset[key], name));
}

async function list() {
  const id = ++sequence;
  peer.send({ kind: "owner_list", id });
  const reply = await peer.done(id);
  if (reply.kind !== "done" || reply.to !== "owner_list") throw new Error(JSON.stringify(reply));
  return reply.tabs;
}

test("an extension the owner installed works in their pages", async () => {
  await soon(async () => (await marks(page)).extension);
  expect(await marks(page)).toMatchObject({ extension: installed });
});

test("a page of an extension inside the owner's page loads", async () => {
  expect(await soon(async () => (await marks(page)).frame)).toBe("loaded");
});

test("the blocker of the owner blocks in their pages", async () => {
  const answer = await page.evaluate(() =>
    fetch("/advert").then(
      () => "loaded",
      () => "blocked",
    ),
  );
  expect(answer).toBe("blocked");
});

const passkey = () => page.evaluate(() => document.documentElement.dataset.passkey);

test("a password manager answers for a passkey in the owner's page", async () => {
  expect(await soon(passkey)).toBe("from the extension");
});

test("the hidden page of an extension loads, and stays out of the list", async () => {
  expect(await ask("offscreen")).toBe("loaded");
  expect((await list()).map(({ address }) => address)).toEqual([site.url.href]);
});

test("the pages of an extension open for the owner", async () => {
  const opened = context.waitForEvent("page", (found) => found.url().endsWith("/options.html"));
  expect(await ask("options")).toBe("opened");
  const options = await opened;
  expect(await options.locator("p").textContent()).toBe("The options page");
  expect((await list()).map(({ title }) => title)).toEqual(["Mine", "options"]);
  await options.close();
});

test("the popup of an extension opens beside the owner's tabs", async () => {
  await page.bringToFront();
  expect(await ask("popup")).toBe("1");
  expect((await list()).map(({ title }) => title)).toEqual(["Mine"]);
});

test("agents work in the owner's browser beside its extensions, and do not get at those", async () => {
  await context.route(account + "**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>Account</title><button onclick=\"document.title='Done'\">Press</button>",
    }),
  );
  const opened = await harness.ok("navigate", { browser: "owner", url: account });
  const tab = /\bt\d+\b/.exec(opened)?.[0];
  await harness.ok("click", { tab, target: "button" });
  expect(await harness.ok("evaluate", { tab, expression: "document.title" })).toContain("Done");
  const listed = await harness.ok("tabs");
  expect(listed).not.toContain(installed);
  const address = "chrome-extension://" + installed + "/options.html";
  expect((await harness.call("navigate", { browser: "owner", url: address })).isError).toBe(true);
  expect((await harness.call("navigate", { tab, url: address })).isError).toBe(true);
  await harness.ok("tabs", { close: [tab] });
});

const seen = (from: Page) =>
  from.evaluate(() => ({
    focus: document.hasFocus(),
    still: matchMedia("(prefers-reduced-motion: reduce)").matches,
  }));

test("the owner's pages see the settings of the desktop and where the focus is", async () => {
  const other = await openMine(site.url.href + "other");
  await other.page.bringToFront();
  expect(await seen(page)).toEqual({ focus: false, still: true });
  await other.page.close();
});

async function commandLine() {
  const session = await context.browser()?.newBrowserCDPSession();
  if (!session) throw new Error("No browser");
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  const chrome = processInfo.find(({ type }) => type === "browser");
  const args = (await readFile(`/proc/${chrome?.id}/cmdline`, "utf8")).split(/[\0 ]/);
  return args.filter((arg) => arg.startsWith("--"));
}

test("nothing but what pounce needs is added to the owner's own start", async () => {
  const names = (await commandLine()).map((arg) => arg.replace(/=.*/, ""));
  expect(names).toEqual([
    "--force-prefers-reduced-motion",
    "--user-data-dir",
    "--remote-debugging-pipe",
    "--no-startup-window",
    "--no-first-run",
    "--password-store",
    "--ozone-platform",
  ]);
});

test("the owner's browser ends with its last window, whatever an extension keeps open", async () => {
  const ended = new Promise<void>((resolve) => context.once("close", () => resolve()));
  await inSequence(context.pages(), (open) => open.close());
  await ended;
  expect(harness.deps.manager.ownerContext).toBeUndefined();
});
