import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import type { Tab } from "../src/browser/tab.ts";
import { repeatUntil, sleep } from "../src/shared/async.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";
import { TargetFamilies } from "../src/browser/target-families.ts";
import { connectPeer, serveScreens } from "./screens-peer.ts";
import { openedTab } from "./tools-harness.ts";

const harness = useMcpHarness({
  name: "clean-tabs",
  env: { WEB_AGENT_DEFAULT_LAUNCH_ARGS: "--host-resolver-rules=MAP devbox 127.0.0.1" },
});
const PUBLIC = "https://192.0.2.10/";
const sites: Bun.Server<undefined>[] = [];
let stop: (() => void) | undefined;

const signedPage = (request: Request) =>
  `<title>${/sid=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1] ?? "nobody"}</title>
  <a id="more" href="/" target="_blank">More</a>`;

function serveApp() {
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const headers = new Headers({ "content-type": "text/html" });
      if (pathname === "/in")
        headers.set("set-cookie", `sid=${searchParams.get("user")}; Path=/; Max-Age=3600`);
      if (pathname === "/out") headers.set("set-cookie", "sid=; Path=/; Max-Age=0");
      return new Response(signedPage(request), { headers });
    },
  });
  sites.push(site);
  return site.url.href;
}

let app = "";
let other = "";

beforeAll(async () => {
  app = serveApp();
  other = serveApp();
  stop = await serveScreens(harness);
  const context = await harness.deps.manager.ensureContext();
  await context.route(`${PUBLIC}**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<title>Public</title><a id="local" href="${app}">Local</a>`,
      headers: { "set-cookie": "visitor=1; Max-Age=3600" },
    }),
  );
});

afterAll(async () => {
  stop?.();
  await Promise.all(sites.map((site) => site.stop(true)));
});

const session = (name: string) => `${name}-${crypto.randomUUID()}`;

async function openAs(owner: string, address: string, clean = false) {
  const tab = await harness.deps.manager.openTab(owner, "agents", "agent", { address, clean });
  await tab.page.goto(address);
  return tab;
}

async function whoIs(tab: Tab, address: string) {
  await tab.page.goto(address);
  return tab.page.title();
}

test("two jobs on two ports sign out without touching each other", async () => {
  const [one, two] = [session("one"), session("two")];
  const first = await openAs(one, `${app}in?user=ada`);
  const second = await openAs(two, `${other}in?user=grace`);
  await first.page.goto(`${app}out`);
  expect([await whoIs(first, app), await whoIs(second, other)]).toEqual(["nobody", "grace"]);
});

test("the local tabs of one job share their sign-in", async () => {
  const job = session("job");
  await openAs(job, `${app}in?user=ada`);
  expect(await whoIs(await openAs(job, app), app)).toBe("ada");
});

test("a clean tab starts as a new visitor and its popups stay with it", async () => {
  await harness.ok("navigate", { url: `${app}in?user=ada` });
  const clean = openedTab(
    await harness.ok("navigate", { url: `${app}in?user=grace`, clean: true }),
  );
  const { page } = harness.deps.manager.getTab(clean);
  const popup = page.waitForEvent("popup");
  await page.click("#more");
  const opened = await popup;
  await opened.waitForLoadState();
  expect(await opened.title()).toBe("grace");
  expect(await harness.ok("navigate", { url: app })).toContain("ada");
  await harness.ok("tabs", { close: clean });
});

test("the cookies of a clean tab go with it", async () => {
  const first = openedTab(await harness.ok("navigate", { url: `${app}in?user=ada`, clean: true }));
  await harness.ok("tabs", { close: first });
  expect(await harness.ok("navigate", { url: app, clean: true })).toContain("nobody");
});

test("the list of tabs names a clean one", async () => {
  const id = openedTab(await harness.ok("navigate", { url: app, clean: true }));
  expect((await harness.call("tabs")).structured?.tabs).toContainEqual(
    expect.objectContaining({ id, clean: true }),
  );
});

test("the owner's browser has no clean tabs", async () => {
  const refused = await harness.call("navigate", { url: PUBLIC, browser: "owner", clean: true });
  expect(refused.text).toMatch(/clean tab.*agents' browser/i);
});

test("only a new tab can be a clean one", async () => {
  const tab = openedTab(await harness.ok("navigate", { url: app }));
  expect((await harness.call("navigate", { tab, url: app, clean: true })).text).toMatch(/new tab/i);
});

test("public sites keep one set of cookies for all jobs", async () => {
  await openAs(session("one"), PUBLIC);
  const later = await openAs(session("two"), PUBLIC);
  expect(await later.page.evaluate(() => document.cookie)).toBe("visitor=1");
});

test("a tab on a public site is not taken to a local address", async () => {
  const tab = openedTab(await harness.ok("navigate", { url: PUBLIC }));
  const refused = await harness.call("navigate", { tab, url: app });
  expect(refused.text).toMatch(/new tab/i);
  expect(harness.deps.manager.getTab(tab).page.url()).toBe(PUBLIC);
});

test("a tab with the local cookies of its job is not taken to a public site", async () => {
  const tab = openedTab(await harness.ok("navigate", { url: app }));
  expect((await harness.call("navigate", { tab, url: PUBLIC })).text).toMatch(/new tab/i);
});

test("a link of a public page does not reach a local address with the shared cookies", async () => {
  const tab = openedTab(await harness.ok("navigate", { url: PUBLIC }));
  const { page } = harness.deps.manager.getTab(tab);
  const failed = page.waitForEvent("requestfailed");
  await page.click("#local");
  expect((await failed).url()).toBe(app);
  expect(await harness.ok("read_page", { tab }).catch(() => "")).not.toContain("nobody");
});

const byName = (address: string) => address.replace("127.0.0.1", "devbox");

test.each([
  ["a link", (url: string) => url],
  ["a link that is sent on", (url: string) => `${PUBLIC}sent?to=${encodeURIComponent(url)}`],
])("%s of a public page to a name without a dot is refused and told", async (_way, from) => {
  const tab = await openAs("stdio", PUBLIC);
  const { page } = tab;
  await page.context().route(`${PUBLIC}sent?**`, (route) =>
    route.fulfill({
      status: 302,
      headers: { location: new URL(route.request().url()).searchParams.get("to") ?? "" },
    }),
  );
  const target = byName(app);
  await page.evaluate((href) => {
    const link = document.querySelector<HTMLAnchorElement>("#local");
    if (link) link.href = href;
  }, from(target));
  const failed = page.waitForEvent("requestfailed", (request) => request.url() === target);
  await page.click("#local");
  expect((await failed).failure()?.errorText).toContain("ERR_BLOCKED_BY_CLIENT");
  expect(await harness.ok("run_script", { tab: tab.id, code: "return 1" })).toMatch(
    /devbox.* did not load here.*new tab/,
  );
});

test("a name without a dot opens in a tab with the local cookies of its job", async () => {
  await openAs(session("one"), `${byName(app)}in?user=ada`);
  expect(await whoIs(await openAs(session("two"), byName(app)), byName(app))).toBe("nobody");
});

const FRAMING = "https://192.0.2.20/";

async function addFrame(page: Page, address: string) {
  const answered = Promise.race([
    page.waitForEvent("requestfinished", (request) => request.url() === address),
    page.waitForEvent("requestfailed", (request) => request.url() === address),
  ]);
  await page
    .frames()
    .at(-1)
    ?.evaluate((src) => {
      document.body.append(
        Object.assign(document.createElement("iframe"), {
          src,
          allow: "local-network-access; local-network; loopback-network",
        }),
      );
    }, address);
  return (await answered).failure()?.errorText ?? "loaded";
}

test.each(["the tab", "a frame of another site", "its popup", "a popup whose opener is gone"])(
  "a local frame inside %s with the shared cookies is refused and told",
  async (where) => {
    const tab = await openAs("stdio", PUBLIC);
    let { page } = tab;
    await page.context().grantPermissions(["local-network-access"]);
    await page
      .context()
      .route(`${FRAMING}**`, (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>Framing</title>" }),
      );
    if (where === "a frame of another site") expect(await addFrame(page, FRAMING)).toBe("loaded");
    if (where.includes("popup")) {
      const opened = page.waitForEvent("popup");
      await page.evaluate((url) => void window.open(url), PUBLIC);
      page = await opened;
      await page.waitForLoadState();
    }
    if (where.endsWith("gone")) await tab.page.close();
    expect(await addFrame(page, `${app}framed`)).toContain("ERR_BLOCKED_BY_CLIENT");
    const holder = harness.deps.manager.listTabs().find((candidate) => candidate.page === page);
    if (!holder) throw new Error("No tab.");
    expect(await harness.ok("run_script", { tab: holder.id, code: "return 1" })).toMatch(
      /framed did not load here.*new tab/,
    );
    await page.close();
  },
);

test("a local frame inside a tab with the local cookies of its job is signed in", async () => {
  const { page } = await openAs(session("job"), `${app}in?user=ada`);
  expect(await addFrame(page, `${app}framed`)).toBe("loaded");
  expect(await page.frames().at(-1)?.title()).toBe("ada");
});

test("a local frame loads while the page around it asks", async () => {
  const { page } = await openAs(session("job"), app);
  const loaded = page.waitForEvent("requestfinished", {
    predicate: (request) => request.url().endsWith("framed"),
    timeout: 20_000,
  });
  const asked = page.waitForEvent("dialog");
  await page.evaluate((src) => {
    document.body.append(Object.assign(document.createElement("iframe"), { src }));
    setTimeout(() => alert("Wait"), 0);
  }, `${app}framed`);
  const dialog = await asked;
  await sleep(9000);
  await dialog.accept();
  expect((await loaded).failure()).toBeNull();
});

test("a script opens local and clean tabs with their own cookies", async () => {
  await harness.ok("navigate", { url: `${app}in?user=ada` });
  const result = await harness.call("run_script", {
    code: `const mine = await openTab("${app}"); const clean = await openTab("${app}", "clean");
    return [await mine.title(), await clean.title()];`,
  });
  expect(result.structured?.value).toEqual(["ada", "nobody"]);
});

test("a script is told how to reach a local address from a shared tab", async () => {
  const result = await harness.call("run_script", {
    code: `const page = await openTab(); await page.goto("${app}");`,
  });
  expect(result.text).toMatch(/openTab\(url\)/);
});

test("the cookie tool reads and changes the local cookies of its own job alone", async () => {
  const stranger = await openAs(session("stranger"), `${app}in?user=grace`);
  await harness.ok("navigate", { url: `${app}in?user=ada` });
  expect(await harness.ok("storage", { area: "cookies", action: "list", key: "sid" })).toContain(
    "sid=ada",
  );
  await harness.ok("storage", { area: "cookies", action: "delete", domain: "127.0.0.1" });
  expect(await whoIs(stranger, app)).toBe("grace");
  expect(await harness.ok("navigate", { url: app })).toContain("nobody");
});

test("a cookie set for a local address without a tab reaches the job's next local tab", async () => {
  await harness.ok("storage", {
    area: "cookies",
    action: "set",
    key: "sid",
    value: "linus",
    url: app,
  });
  expect(await harness.ok("navigate", { url: app })).toContain("linus");
});

test("a request from the browser sends the local cookies of its job", async () => {
  await harness.ok("navigate", { url: `${app}in?user=ada` });
  expect(await harness.ok("request", { url: app })).toContain("<title>ada</title>");
});

test("a page saved from a local address is seen as the job sees it", async () => {
  await harness.ok("navigate", { url: `${app}in?user=ada` });
  const saved = await harness.call("save_pages", { urls: [app], include: ["text"] });
  expect(JSON.stringify(saved.structured)).toContain('"title":"ada"');
});

test("a permission granted to a site holds in a tab with cookies of its own", async () => {
  const tab = openedTab(await harness.ok("navigate", { url: app, clean: true }));
  await harness.ok("site", { tab, grant: ["geolocation"] });
  const { page } = harness.deps.manager.getTab(tab);
  const state = await page.evaluate(
    async () => (await navigator.permissions.query({ name: "geolocation" })).state,
  );
  expect(state).toBe("granted");
});

const contexts = () =>
  new Set(harness.deps.manager.listTabs().map((tab) => tab.page.context())).size;

test("the cookies of a job go when its session ends", async () => {
  const { manager } = harness.deps;
  const job = session("ended");
  const tab = await openAs(job, `${app}in?user=ada`);
  const before = contexts();
  const closed = Promise.withResolvers<void>();
  tab.page.context().on("close", () => closed.resolve());
  await manager.endTabsOf(job);
  await closed.promise;
  expect(contexts()).toBe(before - 1);
  expect(await whoIs(await openAs(job, app), app)).toBe("nobody");
});

test("a kept tab takes the local cookies of its job to the new session", async () => {
  const { manager } = harness.deps;
  const [old, next] = [session("ended"), session("next")];
  const tab = await openAs(old, `${app}in?user=ada`);
  const peer = await connectPeer(harness);
  peer.send({ kind: "keep", id: 1, tab: tab.id, kept: true });
  await peer.done(1);
  await manager.endTabsOf(old);
  peer.send({ kind: "move", id: 2, tab: tab.id, session: next });
  await peer.done(2);
  expect(await whoIs(await openAs(next, app), app)).toBe("ada");
});

test("tabs with cookies of their own end with the browser", async () => {
  const { manager } = harness.deps;
  const tab = await openAs(session("job"), app);
  const peer = await connectPeer(harness);
  const devtools = await (await manager.ensureContext()).browser()?.newBrowserCDPSession();
  void devtools?.send("Browser.crash").catch(() => undefined);
  expect(await peer.next((m) => m.kind === "closed" && m.tab === tab.id)).toMatchObject({
    reason: "browser_ended",
  });
  expect(await repeatUntil(async () => (manager.running ? undefined : true))).toBe(true);
  expect(await whoIs(await openAs(session("job"), app), app)).toBe("nobody");
});

test("a second watch over a browser knows the pages that stood there before", async () => {
  const context = await harness.deps.manager.ensureContext();
  const watcher = await context.browser()?.newBrowserCDPSession();
  if (!watcher) throw new Error("No browser");
  await TargetFamilies.watch(watcher, (id) => id);
  const families = await TargetFamilies.watch(watcher, (id) => id);
  const { targetInfos } = await watcher.send("Target.getTargets");
  const page = targetInfos.find(({ type }) => type === "page")?.targetId ?? "";
  expect(await families.find(page)).toEqual({ agent: page });
});
