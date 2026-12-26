import { afterAll, beforeAll, expect, test } from "bun:test";
import { repeatUntil } from "../src/shared/async.ts";
import { startMcpHarness, type McpHarness } from "../tests/mcpHarness.ts";
import { startFixture, type Fixture } from "./fixture.ts";
import { openedTab } from "./tools-harness.ts";

let mcp: McpHarness;
let fixture: Fixture;

beforeAll(async () => {
  mcp = await startMcpHarness({ name: "two-browsers" });
  fixture = await startFixture();
});

afterAll(async () => {
  await mcp?.close();
  await fixture?.close();
});

test("refuses a local address before starting the owner's browser", async () => {
  const refused = await mcp.call("navigate", { browser: "owner", url: fixture.url });
  expect(refused.text).toContain("agents' browser");
  expect(mcp.deps.manager.running).toBe(false);
});

test("names the browser when a client omits it", async () => {
  const id = openedTab(await mcp.ok("navigate", { url: fixture.url }));
  expect((await mcp.call("tabs")).structured?.tabs).toContainEqual(
    expect.objectContaining({ id, browser: "agents" }),
  );
});

const publicSite = "https://192.0.2.10/";

async function ownerSite() {
  const context = await mcp.deps.manager.ensureContext("owner");
  await context.unroute(publicSite + "**");
  await context.route(publicSite + "**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>Account</title><a href='/more' target='_blank'>More</a>",
    }),
  );
  return context;
}

async function openOwner() {
  await ownerSite();
  return openedTab(await mcp.ok("navigate", { browser: "owner", url: publicSite }));
}

test.each([
  "http://localhost.:8080",
  "http://[::1]",
  "http://[::ffff:127.0.0.1]",
  "http://0177.0.0.1",
  "http://10.0.0.1",
  "http://app.test",
  "file:///example",
  "data:text/html,hello",
  "blob:https://example.org/test",
  "about:blank",
])("refuses %s before opening an owner tab", async (url) => {
  const result = await mcp.call("navigate", { browser: "owner", url });
  expect(result.text).toContain("agents' browser");
});

test("refuses a public page marked as self-made", async () => {
  const result = await mcp.call("navigate", { browser: "owner", url: publicSite, self_made: true });
  expect(result.text).toContain("agents' browser");
});

test("lists both browsers in one session, in text and structured data", async () => {
  const [owner, agents] = await Promise.all([
    openOwner(),
    mcp.ok("navigate", { browser: "agents", url: fixture.url }).then(openedTab),
  ]);
  const listed = await mcp.call("tabs");
  for (const [id, browser] of [
    [owner, "owner"],
    [agents, "agents"],
  ] as const) {
    expect(listed.structured?.tabs).toContainEqual(
      expect.objectContaining({ id, browser, ownership: "yours" }),
    );
    expect(listed.text.split("\n").find((line) => line.startsWith(id))).toContain(
      "[" + browser + "]",
    );
  }
});

test("a tab never changes browsers", async () => {
  const tab = await openOwner();
  const result = await mcp.call("navigate", { tab, browser: "agents", url: fixture.url });
  expect(result.text).toContain("cannot change browsers");
  expect(mcp.deps.manager.getTab(tab).page.url()).toBe(publicSite);
});

test("a tab keeps its browser when navigate omits the choice", async () => {
  const tab = await openOwner();
  const result = await mcp.call("navigate", { tab, url: fixture.url });
  expect(result.text).toContain("agents' browser");
  expect(mcp.deps.manager.getTab(tab).page.url()).toBe(publicSite);
});

test("cookie actions use only the selected tab's profile", async () => {
  const tab = await openOwner();
  const agents = await mcp.deps.manager.ensureContext("agents");
  await mcp.ok("storage", { tab, area: "cookies", action: "set", key: "theme", value: "blue" });
  expect(await mcp.deps.manager.getTab(tab).page.evaluate(() => document.cookie)).toBe(
    "theme=blue",
  );
  expect(await agents.cookies(publicSite)).toEqual([]);
});

test("user-created tabs of the owner are outside the MCP list", async () => {
  const context = await ownerSite();
  const page = await context.newPage();
  await page.goto(publicSite + "personal");
  expect((await mcp.call("tabs")).text).not.toContain("personal");
  await page.close();
});

test("owner tabs keep running when the agents' browser ends", async () => {
  const tab = await openOwner();
  await (await mcp.deps.manager.ensureContext("agents")).close();
  expect(await mcp.ok("evaluate", { tab, expression: "document.title" })).toContain("Account");
});

test("does not expose a private owner page to scripts on an agent's tab", async () => {
  const tab = await openOwner();
  const context = mcp.deps.manager.getTab(tab).page.context();
  const personal = await context.newPage();
  try {
    await personal.goto(publicSite + "personal");
    const result = await mcp.ok("run_script", {
      tab,
      code: "return context.pages().map(p => p.url());",
    });
    expect(result).toContain(publicSite);
    expect(result).not.toContain("personal");
  } finally {
    await personal.close();
  }
});

test("scripts cannot replace an owner document with one they make", async () => {
  const tab = await openOwner();
  const result = await mcp.call("run_script", {
    tab,
    code: "await page.setContent('<title>Made</title>');",
  });
  expect(result.text).toContain("agents' browser");
});

test("links to local pages are stopped inside the owner's browser", async () => {
  const tab = await openOwner();
  const page = mcp.deps.manager.getTab(tab).page;
  const result = await page.goto(fixture.url).catch((e: Error) => e.message);
  expect(result).toContain("ERR_BLOCKED_BY_CLIENT");
});

test("the owner's clipboard cannot be granted to agents", async () => {
  const tab = await openOwner();
  const result = await mcp.call("site", { tab, grant: ["clipboard-read", "clipboard-write"] });
  expect(result.text).toContain("clipboard");
  expect(result.isError).toBe(true);
});

test("a page opens a background tab in its browser and session", async () => {
  const tab = await openOwner();
  const { manager } = mcp.deps;
  const parent = manager.getTab(tab);
  const result = await mcp.ok("evaluate", {
    tab,
    expression: `window.open("${publicSite}popup") === null`,
  });
  expect(result).toContain("true");
  const popup = await repeatUntil(
    async () =>
      manager
        .listTabs()
        .find((child) => child.openerId === tab && child.page.url() === publicSite + "popup"),
    { delayMs: () => 50, giveUp: (count) => count >= 40 },
  );
  expect(popup).toMatchObject({ browser: "owner", owner: parent.owner });
});

test("a popup cannot load a local document", async () => {
  const tab = await openOwner();
  await mcp.ok("evaluate", { tab, expression: `window.open("${fixture.url}"); true` });
  const parent = mcp.deps.manager.getTab(tab);
  await mcp.deps.manager.settlePopups(parent);
  expect(mcp.deps.manager.listTabs().filter((child) => child.openerId === tab)).toHaveLength(0);
});

test("an owner document cannot read or write the desktop clipboard", async () => {
  const tab = await openOwner();
  const result = await mcp.call("evaluate", { tab, expression: "typeof navigator.clipboard" });
  expect(result.structured?.value).toBe("undefined");
});

test("agents cannot make a page inside the owner's browser with intercept", async () => {
  const tab = await openOwner();
  const result = await mcp.call("intercept", {
    action: "add",
    mode: "mock",
    url: publicSite,
    mock_body: "my page",
    tab,
  });
  expect(result.text).toContain("agents' browser");
});

test("new-window links open behind the existing tab", async () => {
  const tab = await openOwner();
  const { manager } = mcp.deps;
  const parent = manager.getTab(tab);
  await mcp.ok("click", { tab, target: "a" });
  await manager.settlePopups(parent);
  const opened = manager.listTabs().find((child) => child.openerId === tab);
  expect(opened?.page.url()).toBe(publicSite + "more");
});

test("a local redirect is refused before the destination receives it", async () => {
  const tab = await openOwner();
  const page = mcp.deps.manager.getTab(tab).page;
  await page.route(publicSite + "redirect", (route) =>
    route.fulfill({ status: 302, headers: { location: fixture.url } }),
  );
  const result = await page.goto(publicSite + "redirect").catch((e: Error) => e.message);
  expect(result).toContain("ERR_BLOCKED_BY_CLIENT");
});

test("refuses one profile for both browsers", async () => {
  const shared = await startMcpHarness({
    name: "shared-profile",
    prepare: async (config) => {
      config.profileDir = config.agentsProfileDir;
    },
  });
  try {
    expect((await shared.call("navigate", { url: fixture.url })).text).toContain(
      "different profiles",
    );
  } finally {
    await shared.close();
  }
});

test("the agents' window stays open after ending a session, but will not reopen if closed externally", async () => {
  const isolated = await startMcpHarness({ name: "agent-window" });
  try {
    const { manager } = isolated.deps;
    const tab = await manager.openTab("first", "owner");
    const context = tab.page.context();
    await manager.endTabsOf("first");
    expect(context.pages()).toHaveLength(1);
    await context.pages()[0]!.close();
    const refused = await isolated.call("navigate", { browser: "owner", url: publicSite });
    expect(refused.text).toContain("window was closed");
  } finally {
    await isolated.close();
  }
});

test("a script can choose an account tab without changing its default browser", async () => {
  await ownerSite();
  const result = await mcp.ok("run_script", {
    code: `const account = await openTab("${publicSite}", "owner"); return [await account.title(), context.pages().includes(account)];`,
  });
  expect(result).toContain('["Account",false]');
});

test("agents' tabs keep running if the owner closes the browser", async () => {
  const tab = openedTab(await mcp.ok("navigate", { url: fixture.url + "/article" }));
  await (await mcp.deps.manager.ensureContext("owner")).close();
  expect(await mcp.ok("evaluate", { tab, expression: "document.title" })).toContain(
    "Fixture Article",
  );
  expect((await mcp.call("navigate", { url: publicSite, browser: "owner" })).text).toContain(
    "window was closed",
  );
});
