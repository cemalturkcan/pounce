import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import type { Config } from "../src/config/config.ts";
import { inSequence, repeatUntil } from "../src/shared/async.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";
import { type Fixture, startFixture } from "./fixture.ts";
import { connectPeer, serveScreens } from "./screens-peer.ts";
import { openedTab } from "./tools-harness.ts";

const publicSite = "https://192.0.2.10/";

const chosenFolder = (config: Config) => path.join(config.dataDir, "chosen-downloads");

const mcp = useMcpHarness({
  name: "downloads",
  prepare: async (config) => {
    await Promise.all(
      [config.profileDir, config.agentsProfileDir].map(async (profile) => {
        await mkdir(path.join(profile, "Default"), { recursive: true });
        await writeFile(
          path.join(profile, "Default", "Preferences"),
          JSON.stringify({ download: { default_directory: chosenFolder(config) } }),
        );
      }),
    );
  },
});
let fixture: Fixture | undefined;

beforeAll(async () => {
  fixture = await startFixture();
});

afterAll(async () => {
  await fixture?.close();
});

function fixtureUrl() {
  if (!fixture) throw new Error("The downloads fixture has not started");
  return fixture.url;
}

async function contentSoon(file: string) {
  return repeatUntil(
    () =>
      readFile(file, "utf8").then(
        (text) => text || undefined,
        () => undefined,
      ),
    {
      delayMs: () => 100,
      giveUp: (attempts) => attempts >= 50,
    },
  );
}

async function personalPage(address = fixtureUrl()) {
  const { manager } = mcp.deps;
  await manager.openForUser(address);
  const page = manager.ownerContext?.pages().findLast((open) => open.url().startsWith(address));
  if (!page) throw new Error("The personal page did not open");
  return page;
}

const filesOf = (folder: string) => readdir(folder).catch(() => []);

async function arriving<T>(work: () => Promise<T>) {
  const folder = chosenFolder(mcp.config);
  const before = new Set(await filesOf(folder));
  await work();
  const name = await repeatUntil(
    async () => (await filesOf(folder)).find((file) => file !== "agent" && !before.has(file)),
    { delayMs: () => 100, giveUp: (attempts) => attempts >= 50 },
  );
  return { name, text: name && (await contentSoon(path.join(folder, name))) };
}

const REPORT = {
  name: expect.stringMatching(/^report( \(\d+\))?\.csv$/),
  text: "a,b\n1,2\n",
};

test("a download in the user's own tab lands in Chrome's download folder with its real name", async () => {
  const user = await personalPage();
  await user.click("#download");
  expect(await contentSoon(path.join(chosenFolder(mcp.config), "report.csv"))).toBe("a,b\n1,2\n");
});

const pressLink = (page: Page, target: string, rel: string) =>
  page.evaluate(
    (link) => {
      const anchor = document.createElement("a");
      Object.assign(anchor, link).click();
    },
    { href: "/download", target, rel },
  );

test.each(["opener", "noopener"])(
  "a file behind a link for a new tab (%s) of the user's page lands in the download folder",
  async (rel) => {
    const user = await personalPage();
    expect(await arriving(() => pressLink(user, "_blank", rel))).toEqual(REPORT);
  },
);

test("a download in a popup of the user's page lands in the download folder", async () => {
  const user = await personalPage();
  const [popup] = await Promise.all([user.waitForEvent("popup"), user.click("#popup")]);
  await popup.waitForLoadState();
  expect(await arriving(() => pressLink(popup, "", ""))).toEqual(REPORT);
});

test("a file the user opens by its address lands in the download folder", async () => {
  await personalPage();
  expect(await arriving(() => mcp.deps.manager.openForUser(`${fixtureUrl()}/download`))).toEqual(
    REPORT,
  );
});

test("a download gives agents neither the user's tab nor word of the file", async () => {
  const stop = await serveScreens(mcp);
  try {
    const peer = await connectPeer(mcp);
    peer.send({ kind: "owner_open", id: 1, address: fixtureUrl() });
    await peer.done(1);
    const user = await personalPage();
    expect(await arriving(() => user.click("#download"))).toEqual(REPORT);
    expect(mcp.deps.manager.tabOf(user)).toBeUndefined();
    expect(mcp.deps.manager.screens?.downloads.list()).toEqual([]);
    peer.socket.destroy();
  } finally {
    stop?.();
    mcp.deps.manager.screens = undefined;
  }
});

const saveText = (page: Page, name: string) =>
  page.evaluate((download) => {
    const href = URL.createObjectURL(new Blob(["agent text"]));
    Object.assign(document.createElement("a"), { href, download }).click();
  }, name);

async function agentPageOfOwner() {
  const { manager } = mcp.deps;
  const context = await manager.ensureContext("owner");
  await context.route(`${publicSite}**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>Account</title><a id='more' href='/more' target='_blank'>More</a>",
    }),
  );
  const tab = openedTab(await mcp.ok("navigate", { browser: "owner", url: publicSite }));
  return manager.getTab(tab).page;
}

test.each(["tab", "popup"])(
  "a download in an agent's %s in the user's browser is saved once, among the agents' files",
  async (place) => {
    const opened = await agentPageOfOwner();
    const page =
      place === "tab"
        ? opened
        : (await Promise.all([opened.waitForEvent("popup"), opened.click("#more")]))[0];
    await page.waitForLoadState();
    const name = `${place}.txt`;
    await saveText(page, name);
    const folder = chosenFolder(mcp.config);
    expect(await contentSoon(path.join(folder, "agent", name))).toBe("agent text");
    const user = await personalPage();
    expect(await arriving(() => user.click("#download"))).toEqual(REPORT);
    expect(await filesOf(folder)).not.toContain(name);
  },
);

test("a download in an agent tab lands in the agent subfolder of the download folder", async () => {
  const tab = /Opened (t\d+)/.exec(await mcp.ok("navigate", { url: fixtureUrl() }))?.[1] ?? "";
  const text = await mcp.ok("click", { tab, target: "#download" });
  const reported =
    /download saved to (.+)$/m.exec(text)?.[1] ??
    /download saved to (.+)$/m.exec(await mcp.ok("press", { tab, key: "Shift" }))?.[1];
  expect(reported).toBe(path.join(chosenFolder(mcp.config), "agent", "report.csv"));
});

test("the owner's browser ends with its last window once the file they are loading is there", async () => {
  const rest = Promise.withResolvers<void>();
  const half = "one, ".repeat(1000);
  const files = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) =>
      url.endsWith("/slow.txt")
        ? new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(half);
                void rest.promise.then(() => {
                  controller.enqueue("two");
                  controller.close();
                });
              },
            }),
            {
              headers: {
                "content-disposition": "attachment",
                "content-type": "application/octet-stream",
              },
            },
          )
        : new Response("<a href='/slow.txt'>Slow</a>", {
            headers: { "content-type": "text/html" },
          }),
  });
  try {
    const page = await personalPage(files.url.href);
    const context = page.context();
    await Promise.all([page.waitForEvent("download"), page.click("a")]);
    const ended = context.waitForEvent("close", { timeout: 20_000 });
    await inSequence(context.pages(), (open) => open.close());
    rest.resolve();
    await ended;
    expect(await contentSoon(path.join(chosenFolder(mcp.config), "slow.txt"))).toBe(`${half}two`);
  } finally {
    await files.stop(true);
  }
});
