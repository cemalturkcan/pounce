import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import type { BrowserContext } from "playwright-core";
import { z } from "zod";
import { repeatUntil } from "../src/shared/async.ts";
import { startMcpHarness, type McpHarness } from "../tests/mcpHarness.ts";
import { startFixture, type Fixture } from "./fixture.ts";
import { openedTab } from "./tools-harness.ts";

const publicSite = "https://192.0.2.20/";

let mcp: McpHarness;
let fixture: Fixture;
let context: BrowserContext;
let tab: string;

beforeAll(async () => {
  fixture = await startFixture();
  mcp = await startMcpHarness({ name: "owner-scripts" });
  context = await mcp.deps.manager.ensureContext("owner");
  await context.route(publicSite + "**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<title>${new URL(route.request().url()).pathname}</title><p id="p">text</p><script>console.log(location.pathname)</script>`,
    }),
  );
  tab = openedTab(await mcp.ok("navigate", { browser: "owner", url: publicSite + "account" }));
});

afterAll(async () => {
  await mcp?.close();
  await fixture?.close();
});

async function script(code: string) {
  const { text, structured } = await mcp.call("run_script", { tab, code, timeout_ms: 20_000 });
  return { text, value: structured?.value };
}

async function whileOwnerBrowses(code: string) {
  const { page } = mcp.deps.manager.getTab(tab);
  await page.evaluate(() => {
    document.title = "waiting";
  });
  const running = script(code);
  await repeatUntil(
    async () => ((await page.title().catch(() => "")) === "listening" ? true : undefined),
    { delayMs: () => 20, giveUp: (made) => made >= 250 },
  );
  const personal = await context.newPage();
  try {
    await personal.goto(publicSite + "personal");
    await personal.evaluate(() => {
      document.title = "seen";
      setTimeout(() => {
        throw new Error("personal fault");
      }, 0);
    });
    await page.evaluate(() => {
      document.title = "browsed";
    });
    return await running;
  } finally {
    await personal.close();
  }
}

const LISTENING = "await page.evaluate(() => { document.title = 'listening'; });";
const BROWSED = "while ((await page.title()) !== 'browsed') await sleep(20);";
const OWN_POPUP = `await page.evaluate(() => { open("${publicSite}popup"); });`;

test("a script waiting for a page of the owner's browser gets only its own", async () => {
  const { value, text } = await whileOwnerBrowses(
    `const next = context.waitForEvent("page"); ${LISTENING} ${BROWSED} ${OWN_POPUP}
    const opened = await next; await opened.waitForURL("**/popup"); const url = opened.url(); await opened.close(); return url;`,
  );
  expect(value, text).toBe(publicSite + "popup");
});

const ADDRESS_OF = {
  request: "event.url()",
  response: "event.url()",
  requestfinished: "event.url()",
  framenavigated: "event.url()",
  page: "event.url()",
};

test.each(Object.entries(ADDRESS_OF))(
  "a script hears no %s of a personal tab",
  async (event, address) => {
    const { value, text } = await whileOwnerBrowses(
      `const heard = []; context.on("${event}", (event) => heard.push(${address}));
      ${LISTENING} ${BROWSED} await sleep(100); return heard;`,
    );
    expect(value, text).toEqual([]);
  },
);

test.each(["request", "response"])("a script hears a %s of its own tab", async (event) => {
  const { value, text } = await script(
    `const heard = []; context.on("${event}", (event) => heard.push(event.url()));
    await page.reload(); await sleep(100); return heard.length > 0;`,
  );
  expect(value, text).toBe(true);
});

test("a wait for one event passes over those of personal tabs", async () => {
  const { value, text } = await whileOwnerBrowses(
    `const heard = []; context.once("request", (request) => heard.push(request.url()));
    const waited = context.waitForEvent("request", (request) => request.url().includes("/"));
    ${LISTENING} ${BROWSED} await page.reload(); await page.reload(); return [...heard, (await waited).url()];`,
  );
  expect(value, text).toEqual([publicSite + "account", publicSite + "account"]);
});

test.each([
  "context.addInitScript('document.title = 1')",
  "context.exposeFunction('reach', () => 1)",
  "context.exposeBinding('reach', () => 1)",
  "context.setOffline(true)",
  "context.setExtraHTTPHeaders({ reach: '1' })",
  "context.setHTTPCredentials(null)",
  "context.setGeolocation(null)",
  "context.setDefaultTimeout(1)",
  "context.cookies()",
  "context.addCookies([])",
  "context.clearCookies()",
  "context.storageState()",
  "context.tracing.start()",
  "context.clock.install()",
  "context.route('**', (route) => route.abort())",
  "context.routeWebSocket('**', () => 1)",
  "context.newPage()",
  "context.newCDPSession(page)",
  "context.browser()",
  "context.removeAllListeners()",
  "context.listeners('page')",
  "context.request.storageState()",
  "context.request.dispose()",
  "page.context().browser()",
  "page.mainFrame().page().context().browser()",
  "page.locator('p').page().context().clearCookies()",
  "page.request.storageState()",
  "page.clock.install()",
  "page.setContent('made')",
  "page.mainFrame().setContent('made')",
  "page.removeAllListeners()",
  "page.routeWebSocket('**', () => 1)",
  "page.coverage.startCSSCoverage()",
  "page.exposeFunction('reach', () => 1)",
  "page.exposeBinding('reach', () => 1)",
])("a script on an account tab is refused %s", async (call) => {
  const { text } = await script(`await ${call}; return "reached";`);
  expect(text).toContain("agents' browser");
});

test("a frame of an account tab cannot be sent to a local page", async () => {
  const { text } = await script(`await page.mainFrame().goto("${fixture.url}");`);
  expect(text).toContain("requires a public web address");
});

test("an element found through a ref stays under the rules of the account tab", async () => {
  await mcp.ok("snapshot", { tab });
  const { text } = await script(
    `const [, id] = /\\[ref=(\\w+)\\]/.exec(await snapshot()); await ref(id).page().context().clearCookies(); return "reached";`,
  );
  expect(text).toContain("agents' browser");
});

test.each(["owner", "agents"] as const)(
  "the inner parts of the browser library stay hidden on a tab of the %s browser",
  async (browser) => {
    const url = browser === "owner" ? publicSite + "account" : fixture.url;
    const own = openedTab(await mcp.ok("navigate", { browser, url }));
    const { structured, text } = await mcp.call("run_script", {
      tab: own,
      code: "return [page._connection, page._browserContext, context._pages, page.constructor].every((part) => part === undefined);",
    });
    expect(structured?.value, text).toBe(true);
  },
);

test("the agents' browser gives no session on an account tab", async () => {
  const own = openedTab(await mcp.ok("navigate", { url: fixture.url }));
  const { text } = await mcp.call("run_script", {
    tab: own,
    code: `const cdp = await context.newCDPSession(tab("${tab}")); await cdp.send("Runtime.evaluate", { expression: "1" }); return "reached";`,
  });
  expect(text).not.toContain("Returned");
});

test("a page that opened an account tab stays the owner's", async () => {
  const personal = await context.newPage();
  await personal.goto(publicSite + "personal");
  const { page } = mcp.deps.manager.getTab(tab);
  const spy = spyOn(page, "opener").mockResolvedValue(personal);
  try {
    const { value, text } = await script("return (await page.opener()) === null;");
    expect(value, text).toBe(true);
  } finally {
    spy.mockRestore();
    await personal.close();
  }
});

test("what a script sets for its account tab ends with it", async () => {
  const { page } = mcp.deps.manager.getTab(tab);
  const state = async () => {
    const request = page.waitForRequest(publicSite + "account");
    await page.reload();
    return {
      header: (await (await request).allHeaders())["x-script"],
      dark: await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches),
      print: await page.evaluate(() => matchMedia("print").matches),
      width: await page.evaluate(() => innerWidth),
      started: await page.evaluate(() => "started" in window),
    };
  };
  const before = await state();
  const { text } = await script(`
    await page.setExtraHTTPHeaders({ "x-script": "1" });
    await page.emulateMedia({ media: "print", colorScheme: "dark" });
    await page.setViewportSize({ width: 611, height: 500 });
    await page.addInitScript(() => { window.started = true; });
    page.setDefaultTimeout(50);
    await page.addLocatorHandler(page.locator("p"), () => { throw new Error("handled"); });
    await page.reload();
    return "set";`);
  expect(text).toContain("set");
  expect(await state()).toEqual(before);
  await page.evaluate(() => {
    setTimeout(() => document.body.append(document.createElement("button")), 400);
  });
  await page.locator("button").click({ trial: true, force: true });
});

test("a script leaves no listener on the owner's browser", async () => {
  const listeners = z.object({ listenerCount: z.custom<(event: string) => number>() });
  const count = () =>
    ["page", "request"].map((event) => listeners.parse(context).listenerCount.call(context, event));
  const before = count();
  await script(
    "context.on('page', () => 1); context.once('request', () => 1); const off = () => 1; context.on('request', off); context.off('request', off);",
  );
  expect(count()).toEqual(before);
});

test("requests go out with the cookies of the account browser", async () => {
  await context.addCookies([{ name: "sign-in", value: "1", url: fixture.url }]);
  const { value, text } = await script(
    `return (await context.request.get("${fixture.url}/doc")).status();`,
  );
  expect(value, text).toBe(200);
});
