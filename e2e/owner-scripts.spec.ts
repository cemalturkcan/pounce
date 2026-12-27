import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import type { BrowserContext } from "playwright-core";
import { z } from "zod";
import { emulationSession } from "../src/browser/emulate.ts";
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
      body: `<meta name="viewport" content="width=device-width"><title>${new URL(route.request().url()).pathname}</title><p id="p">text</p><script>console.log(location.pathname)</script>`,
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

test("a script leaves the emulated media of its account tab as they were", async () => {
  const { page } = mcp.deps.manager.getTab(tab);
  const media = () =>
    page.evaluate(() =>
      ["print", "(prefers-color-scheme: dark)", "(prefers-reduced-motion: reduce)"].map(
        (query) => matchMedia(query).matches,
      ),
    );
  await mcp.ok("emulate", { tab, color_scheme: "dark", reduced_motion: "reduce" });
  await script("await page.emulateMedia({ media: 'print', colorScheme: 'light' });");
  expect(await media()).toEqual([false, true, true]);
  await mcp.ok("emulate", { tab, reset: true });
});

const metrics = () =>
  mcp.deps.manager
    .getTab(tab)
    .page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio, navigator.maxTouchPoints]);

test.each([
  ["a sharp screen", { viewport: { width: 490, height: 550, scale: 2 } }],
  ["a device", { device: "iPhone 15" }],
  ["a size", { viewport: { width: 700, height: 520 } }],
])("a script leaves %s as emulate set it, and so does the reset", async (_name, wish) => {
  const natural = await metrics();
  await mcp.ok("emulate", { tab, ...wish });
  const emulated = await metrics();
  const { value, text } = await script(
    `await page.setViewportSize({ width: 611, height: 500 });
    return [page.viewportSize(), await page.evaluate(() => [innerWidth, innerHeight])];`,
  );
  expect(value, text).toEqual([{ width: 611, height: 500 }, [611, 500]]);
  expect(await metrics()).toEqual(emulated);
  await mcp.ok("emulate", { tab, reset: true });
  expect(await metrics()).toEqual(natural);
});

test.each([1, 2])(
  "a screenshot keeps the script's layout and %dx scale for the next click",
  async (scale) => {
    const { page } = mcp.deps.manager.getTab(tab);
    await mcp.ok("emulate", { tab, viewport: { width: 700, height: 520, scale } });
    try {
      await page.evaluate(() => {
        document.body.innerHTML =
          '<style>@media(max-width:800px){button{display:none}}</style><button onclick="this.textContent=42">Desktop</button>';
      });
      const { value, text } = await script(
        `await page.setViewportSize({width:911,height:710});
      const picture = await page.screenshot();
      const button = page.locator('button');
      await button.click({timeout:1000});
      return [await button.innerText(), picture.readUInt32BE(16), page.viewportSize(), await page.evaluate(() => [innerWidth, devicePixelRatio])];`,
      );
      expect(value, text).toEqual(["42", 911 * scale, { width: 911, height: 710 }, [911, scale]]);
    } finally {
      await mcp.ok("emulate", { tab, reset: true });
      await page.reload();
    }
  },
);

test("a device screenshot uses its own pixel ratio unless the script asks for CSS pixels", async () => {
  await mcp.ok("emulate", { tab, device: "iPhone 15" });
  try {
    const { value, text } = await script(`await page.setViewportSize({ width: 410, height: 700 });
      const device = await page.screenshot();
      const css = await page.screenshot({ scale:"css" });
      await page.reload();
      return [device.readUInt32BE(16),css.readUInt32BE(16),await page.evaluate(() => [innerWidth, devicePixelRatio, navigator.maxTouchPoints])];`);
    expect(value, text).toEqual([1230, 410, [410, 3, 5]]);
  } finally {
    await mcp.ok("emulate", { tab, reset: true });
    await mcp.deps.manager.getTab(tab).page.reload();
  }
});

test("a partial script media choice keeps the other emulated preferences", async () => {
  await mcp.ok("emulate", { tab, color_scheme: "dark", reduced_motion: "reduce" });
  try {
    const { value, text } = await script(`await page.emulateMedia({ media: 'print' });
      return page.evaluate(() => ['print', '(prefers-color-scheme: dark)', '(prefers-reduced-motion: reduce)'].map(query => matchMedia(query).matches));`);
    expect(value, text).toEqual([true, true, true]);
  } finally {
    await mcp.ok("emulate", { tab, reset: true });
  }
});

test("reset restores the viewport even before Chrome drops the detached session", async () => {
  const { page } = mcp.deps.manager.getTab(tab);
  const before = await metrics();
  await mcp.ok("emulate", { tab, viewport: { width: 490, height: 550, scale: 2 } });
  await script("await page.setViewportSize({ width:611,height:500 });");
  const session = emulationSession(page);
  if (!session) throw new Error("Missing emulation session");
  const detach = spyOn(session, "detach").mockResolvedValue(undefined);
  try {
    await mcp.ok("emulate", { tab, reset: true });
    expect(await metrics()).toEqual(before);
  } finally {
    detach.mockRestore();
    await session.detach();
  }
});

test("the next script sees the size and media set on an agents' tab", async () => {
  const target = await mcp.deps.manager.openTab("stdio", "agents");
  try {
    await mcp.ok("run_script", {
      tab: target.id,
      code: "await page.setViewportSize({width:607,height:403});await page.emulateMedia({media:'print'});",
    });
    const next = await mcp.call("run_script", {
      tab: target.id,
      code: "return page.evaluate(()=>[innerWidth,innerHeight,matchMedia('print').matches]);",
    });
    expect(next.structured?.value, next.text).toEqual([607, 403, true]);
  } finally {
    await mcp.deps.manager.closeTab(target.id);
  }
});

test("emulate can replace a running script's size without replacing its other choices", async () => {
  const { page } = mcp.deps.manager.getTab(tab);
  await mcp.ok("emulate", { tab, viewport: { width: 510, height: 660 }, color_scheme: "light" });
  const running = script(`await page.setViewportSize({width:911,height:710});
    await page.emulateMedia({colorScheme:'dark'});
    await page.evaluate(()=>document.title='resized');
    await page.waitForFunction(()=>document.title==='release');`);
  try {
    await page.waitForFunction(() => document.title === "resized");
    await mcp.ok("emulate", { tab, viewport: { width: 400, height: 600 } });
    expect(
      await page.evaluate(() => [
        innerWidth,
        innerHeight,
        matchMedia("(prefers-color-scheme:dark)").matches,
      ]),
    ).toEqual([400, 600, true]);
  } finally {
    await page.evaluate(() => (document.title = "release"));
    await running;
    await mcp.ok("emulate", { tab, reset: true });
  }
});

test("later media settings do not reapply an older viewport", async () => {
  const target = await mcp.deps.manager.openTab("stdio", "agents");
  try {
    await mcp.ok("emulate", { tab: target.id, viewport: { width: 510, height: 660 } });
    await mcp.ok("run_script", {
      tab: target.id,
      code: "await page.setViewportSize({width:911,height:710});await page.emulateMedia({colorScheme:'dark',media:'print'});",
    });
    await mcp.ok("emulate", { tab: target.id, color_scheme: "light" });
    expect(
      await target.page.evaluate(() => [
        innerWidth,
        matchMedia("print").matches,
        matchMedia("(prefers-color-scheme:light)").matches,
      ]),
    ).toEqual([911, true, true]);
  } finally {
    await mcp.deps.manager.closeTab(target.id);
  }
});

const HANG = "() => { const end = Date.now() + 6000; while (Date.now() < end); }";

test("a script that leaves its page hanging is answered, and the tab waits until it is as before", async () => {
  const own = openedTab(await mcp.ok("navigate", { browser: "owner", url: publicSite + "hangs" }));
  const { page } = mcp.deps.manager.getTab(own);
  const startedAt = Date.now();
  const ended = await mcp.call("run_script", {
    tab: own,
    code: `await page.emulateMedia({ media: "print" }); await page.evaluate(${HANG});`,
    timeout_ms: 1000,
  });
  expect(ended.text).toContain("timed out");
  expect(Date.now() - startedAt).toBeLessThan(5000);
  const look = () => mcp.call("evaluate", { tab: own, expression: "matchMedia('print').matches" });
  expect((await look()).text).toMatch(/still has what a script set/);
  const reached = await mcp.call("run_script", { code: `return tab("${own}").url();` });
  expect(reached.text).toMatch(/still has what a script set/);
  await page.evaluate(() => 1);
  const later = await repeatUntil(
    async () => {
      const result = await look();
      return result.isError ? undefined : result;
    },
    { delayMs: () => 50, giveUp: (made) => made > 100 },
  );
  expect(later?.structured?.value).toBe(false);
  await mcp.ok("tabs", { close: own });
});

test("a tab that is not as before yet can be closed", async () => {
  const own = openedTab(await mcp.ok("navigate", { browser: "owner", url: publicSite + "hangs" }));
  await mcp.call("run_script", {
    tab: own,
    code: `await page.emulateMedia({ media: "print" }); await page.evaluate(() => { for (;;); });`,
    timeout_ms: 1000,
  });
  await mcp.ok("tabs", { close: own, force: true });
  expect(mcp.deps.manager.peekTab(own)).toBeUndefined();
});

test("a dialog that keeps a tab from being as before can be answered", async () => {
  const own = openedTab(await mcp.ok("navigate", { browser: "owner", url: publicSite + "asks" }));
  await mcp.call("run_script", {
    tab: own,
    code: `page.on("dialog", () => undefined); await page.emulateMedia({ media: "print" });
    await page.evaluate(() => { setTimeout(() => alert("Wait"), 0); }); await sleep(20_000);`,
    timeout_ms: 1000,
  });
  await mcp.ok("dialog", { tab: own, action: "accept" });
  const looked = await repeatUntil(
    async () => {
      const result = await mcp.call("evaluate", {
        tab: own,
        expression: "matchMedia('print').matches",
      });
      return result.isError ? undefined : result;
    },
    { delayMs: () => 50, giveUp: (made) => made > 100 },
  );
  expect(looked?.structured?.value).toBe(false);
  await mcp.ok("tabs", { close: own });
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
