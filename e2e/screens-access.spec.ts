import { Database } from "bun:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { repeatUntil } from "../src/shared/async.ts";
import type { Tab } from "../src/browser/tab.ts";
import { soundExtension } from "../src/screens/extension/index.ts";
import { startMcpHarness, useMcpHarness, type McpHarness } from "../tests/mcpHarness.ts";
import { startFixture, type Fixture } from "./fixture.ts";
import { connectPeer, serveScreens, takeTab, type Peer } from "./screens-peer.ts";
import { openedTab } from "./tools-harness.ts";

const harness = useMcpHarness({
  name: "screen-access",
  askAdapter: { name: "fixture", complete: async () => ({ text: "" }) },
});
let fixture: Fixture;
let stop: (() => void) | undefined;

beforeAll(async () => {
  fixture = await startFixture();
  stop = await serveScreens(harness);
});
afterAll(async () => {
  stop?.();
  await fixture.close();
});

async function open(source: McpHarness = harness) {
  const id = openedTab(await source.ok("navigate", { url: fixture.url }));
  return source.deps.manager.getTab(id);
}

async function popup(peer: Peer, parent: Tab, source: McpHarness = harness) {
  await parent.page.evaluate(() => void window.open("about:blank"));
  const event = await peer.next(
    (m) => m.kind === "opened" && m.tab.opened.by === "page" && m.tab.opened.opener === parent.id,
  );
  if (event.kind !== "opened") throw new Error("Missing popup");
  return source.deps.manager.getTab(event.tab.id);
}

async function closeAccess(peer: Peer, tab: Tab, kind: "take" | "secret") {
  if (kind === "take") return takeTab(peer, tab.id, 1);
  peer.send({ kind, tab: tab.id, id: 1 });
  expect(await peer.done(1)).toEqual({ kind: "done", to: kind, id: 1 });
}

for (const kind of ["take", "secret"] as const) {
  test(kind + " closes a popup's opener group in both directions, not unrelated tabs", async () => {
    const peer = await connectPeer(harness);
    const root = await open();
    const child = await popup(peer, root);
    const sibling = await popup(peer, root);
    const other = await open();
    try {
      await closeAccess(peer, child, kind);
      await Promise.all(
        [root, sibling].map(async (tab) => {
          const result = await harness.call("evaluate", { tab: tab.id, expression: "1" });
          expect(result.isError).toBe(true);
          expect(result.text).toMatch(/related|opener/i);
        }),
      );
      await harness.ok("evaluate", { tab: other.id, expression: "1" });
      peer.send({ kind: kind === "take" ? "give" : "close", tab: child.id, id: 2 });
      expect(await peer.done(2)).toMatchObject({ kind: "done" });
      await harness.ok("evaluate", { tab: root.id, expression: "1" });
    } finally {
      await Promise.all([root, child, sibling, other].map((tab) => tab.page.close()));
      peer.socket.destroy();
    }
  });

  test(kind + " stops work in an earlier popup before confirmation", async () => {
    const peer = await connectPeer(harness);
    const root = await open();
    const child = await popup(peer, root);
    const started = await harness.call("run_script", {
      tab: child.id,
      background: true,
      code: 'await page.evaluate(()=>document.title="running"); await new Promise(()=>{})',
    });
    const job = harness.deps.jobs.get(String(started.structured?.jobId));
    try {
      await child.page.waitForFunction(() => document.title === "running");
      await closeAccess(peer, root, kind);
      expect(job.state).toBe("cancelled");
      expect(
        (await harness.call("run_script", { tab: child.id, code: "return page.title()" })).isError,
      ).toBe(true);
    } finally {
      await harness.call("run_script", { job: job.id, cancel: true });
      await Promise.all([root.page.close(), child.page.close()]);
      peer.socket.destroy();
    }
  });
}

test("a hold cuts off the browser across cookie sets", async () => {
  const peer = await connectPeer(harness);
  const local = await open();
  try {
    await takeTab(peer, local.id, 1);
    const result = await harness.call("run_script", { code: "return context.browser().version()" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/owner/i);
  } finally {
    await local.page.close();
    peer.socket.destroy();
  }
});

test("a hold ends existing browser-wide work in another cookie set", async () => {
  const peer = await connectPeer(harness);
  const local = await open();
  const started = await harness.call("run_script", {
    background: true,
    code: 'context.browser().version();log("running");await new Promise(()=>{})',
  });
  const job = harness.deps.jobs.get(String(started.structured?.jobId));
  try {
    await repeatUntil(async () => (job.recentLogs.includes("running") ? true : undefined), {
      giveUp: () => job.state === "failed",
      delayMs: () => 20,
    });
    await takeTab(peer, local.id, 1);
    expect(job.state).toBe("cancelled");
  } finally {
    await harness.call("run_script", { job: job.id, cancel: true });
    await local.page.close();
    peer.socket.destroy();
  }
});

for (const how of ["crash", "self-close"]) {
  test("a tool starts Chrome and a secret root ends by " + how, async () => {
    const source = await startMcpHarness({ name: "secret-end" });
    const end = await serveScreens(source);
    try {
      const root = await open(source);
      const peer = await connectPeer(source);
      await closeAccess(peer, root, "secret");
      const child = await popup(peer, root, source);
      if (how === "crash") await root.page.goto("chrome://kill").catch(() => undefined);
      else await root.page.close();
      await peer.next((m) => m.kind === "closed" && m.tab === root.id);
      expect(root.page.isClosed()).toBe(true);
      if (!child.page.isClosed()) await child.page.waitForEvent("close", { timeout: 3000 });
      expect(child.page.isClosed()).toBe(true);
    } finally {
      end?.();
      await source.close();
    }
  });
}

for (const address of ["chrome://history/", "chrome-extension://"]) {
  test("agents cannot navigate to " + address, async () => {
    const url =
      address === "chrome-extension://"
        ? soundExtension(harness.config.dataDir).url + "capture.html"
        : address;
    const result = await harness.call("navigate", { url });
    expect(result.text).toMatch(/browser pages|internal page/i);
  });
}

for (const code of [
  'await openTab("chrome://history/")',
  'await page.goto("chrome://history/")',
  'await page.mainFrame().goto("chrome://history/")',
  "await context.newCDPSession(page)",
]) {
  test("screens refuse privileged script access: " + code, async () => {
    const tab = openedTab(await harness.ok("navigate", { url: "about:blank" }));
    try {
      const result = await harness.call("run_script", { tab, code });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/browser pages|internal page|CDP/i);
    } finally {
      await harness.deps.manager.getTab(tab).page.close();
    }
  });
}

test("closing a shared-profile secret tab removes its visits but keeps other visits", async () => {
  const peer = await connectPeer(harness);
  const manager = harness.deps.manager;
  const shared = await manager.ensureContext("agents");
  const tab = await manager.openTab("stdio");
  const other = await manager.openTab("stdio");
  const site = "https://visits.example/";
  const visible = "Ordinary visit";
  const privateTitle = "Private visit";
  try {
    await shared.route(site + "**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          "<title>" +
          (route.request().url().endsWith("first") ? visible : privateTitle) +
          "</title>",
      }),
    );
    await closeAccess(peer, tab, "secret");
    await tab.page.goto(site + "second");
    await other.page.goto(site + "first");
    peer.send({ kind: "close", tab: tab.id, id: 2 });
    expect(await peer.done(2)).toMatchObject({ kind: "done" });
    await other.page.goto("chrome://history/");
    await other.page.getByText(visible, { exact: true }).first().waitFor();
    expect(await other.page.getByText(privateTitle, { exact: true }).count()).toBe(0);
  } finally {
    await shared.unroute(site + "**");
    await Promise.all([other.page.close(), tab.page.close()]);
    peer.socket.destroy();
  }
});

test("a shared secret loses only its own visit to the same URL, without an earlier listen", async () => {
  const source = await startMcpHarness({ name: "private-visits" });
  const end = await serveScreens(source);
  try {
    const peer = await connectPeer(source);
    const manager = source.deps.manager;
    const shared = await manager.ensureContext("agents");
    const address = "https://same.example/";
    await shared.route(address, (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Shared</title>" }),
    );
    const other = await manager.openTab("stdio");
    const marked = await manager.openTab("stdio");
    await other.page.goto(address);
    await closeAccess(peer, marked, "secret");
    await marked.page.goto(address);
    await other.page.reload();
    peer.send({ kind: "close", tab: marked.id, id: 2 });
    expect(await peer.done(2)).toMatchObject({ kind: "done" });
    await shared.close();
    expect(visitCount(source, address)).toBe(2);
  } finally {
    end?.();
    await source.close();
  }
});

function visitCount(source: McpHarness, url: string) {
  using db = new Database(join(source.config.agentsProfileDir, "Default", "History"), {
    readonly: true,
  });
  return db
    .query("select visits.id from visits join urls on visits.url = urls.id where urls.url = ?")
    .all(url).length;
}

for (const [name, code] of Object.entries({
  page: 'await page.goto("chrome://history/")',
  frame: 'await page.mainFrame().goto("chrome://history/")',
  "raw session": "await context.newCDPSession(page)",
  browser: "await context.browser().newBrowserCDPSession()",
}))
  test("personal history is inaccessible by " + name, async () => {
    const context = await harness.deps.manager.ensureContext("owner");
    const url = "https://192.0.2.20/account";
    await context.route(url, (r) =>
      r.fulfill({ contentType: "text/html", body: '<a href="chrome://history/">History</a>' }),
    );
    const tab = openedTab(await harness.ok("navigate", { browser: "owner", url }));
    const { page } = harness.deps.manager.getTab(tab);
    try {
      expect((await harness.call("run_script", { tab, code })).isError).toBe(true);
      expect((await harness.call("navigate", { tab, url: "chrome://history/" })).isError).toBe(
        true,
      );
      await harness.ok("click", { tab, target: "a" });
      expect(page.url()).toBe(url);
    } finally {
      await page.close();
      await context.unroute(url);
    }
  });

test("a crash before visit removal leaves cleanup for the next browser", async () => {
  const source = await startMcpHarness({ name: "pending-visit" });
  const end = await serveScreens(source);
  try {
    const manager = source.deps.manager;
    const root = await manager.openTab("stdio");
    const shared = root.page.context();
    const peer = await connectPeer(source);
    const url = "https://pending.example/";
    await shared.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Visit</title>" }),
    );
    await closeAccess(peer, root, "secret");
    const extension = soundExtension(source.config.dataDir);
    const worker = shared.serviceWorkers().find((w) => w.url() === extension.url + "worker.js");
    if (!worker) throw new Error("History protection is not active");
    await worker.evaluate(
      "void (globalThis.deleting = new Promise(resolve=>{chrome.history.deleteRange = () => {resolve(); return new Promise(()=>{})}}))",
    );
    await root.page.goto(url);
    await worker.evaluate("deleting");
    await root.page.goto("chrome://kill").catch(() => undefined);
    await shared.close();
    expect(visitCount(source, url)).toBe(1);
    await (await manager.ensureContext()).close();
    expect(visitCount(source, url)).toBe(0);
  } finally {
    end?.();
    await source.close();
  }
});

for (const [name, args] of [
  ["storage", { area: "cookies", action: "list" }],
  ["run_script", { code: "return page.request.storageState()" }],
  ["site", { grant: ["notifications"] }],
] as const)
  test(name + " cannot use shared state through an unrelated tab in the same context", async () => {
    const peer = await connectPeer(harness);
    const tab = await open();
    const other = await open();
    try {
      await closeAccess(peer, tab, "secret");
      const result = await harness.call(name, { ...args, tab: other.id });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/secret tab/i);
    } finally {
      peer.socket.destroy();
      await Promise.all([tab.page.close(), other.page.close()]);
    }
  });

test("a popup opened from a frame stays related through the middle tab's close", async () => {
  const peer = await connectPeer(harness);
  const tab = await open();
  const middle = await popup(peer, tab);
  const popupPage = middle.page.waitForEvent("popup");
  await middle.page.setContent("<iframe></iframe>");
  const frame = middle.page.frames()[1];
  if (!frame) throw new Error("Missing frame");
  await frame.evaluate(() => void window.open("about:blank"));
  const child = await popupPage;
  const event = await peer.next(
    (m) => m.kind === "opened" && m.tab.opened.by === "page" && m.tab.opened.opener === middle.id,
  );
  if (event.kind !== "opened") throw new Error("No popup");
  try {
    await middle.page.close();
    await closeAccess(peer, tab, "secret");
    expect((await harness.call("snapshot", { tab: event.tab.id })).text).toMatch(/related/i);
  } finally {
    peer.socket.destroy();
    await Promise.all([tab.page.close(), child.close()]);
  }
});

test("a script cannot use browser history controls to return to internal pages", async () => {
  const tab = await harness.deps.manager.openTab("stdio");
  try {
    await tab.page.goto("chrome://history/");
    await tab.page.goto("about:blank");
    const result = await harness.call("run_script", { tab: tab.id, code: "await page.goBack()" });
    expect(result.isError).toBe(true);
    expect(tab.page.url()).toBe("about:blank");
  } finally {
    await tab.page.close();
  }
});

test("the extension never reaches a script waiting for a service worker", async () => {
  const source = await startMcpHarness({ name: "worker-event" });
  const end = await serveScreens(source);
  try {
    const started = await source.call("run_script", {
      background: true,
      code: 'const event=context.waitForEvent("serviceworker");log("ready");return (await event).url()',
    });
    const job = source.deps.jobs.get(String(started.structured?.jobId));
    await repeatUntil(async () => (job.recentLogs.includes("ready") ? true : undefined), {
      giveUp: () => job.state === "failed",
      delayMs: () => 20,
    });
    await source.deps.manager.openTab("stdio", "agents", "agent", {
      address: "https://worker.example/",
    });
    await job.finished;
    expect(job.failure).toMatch(/browser pages/i);
  } finally {
    end?.();
    await source.close();
  }
});

test("without screens browser pages and raw sessions remain available", async () => {
  const source = await startMcpHarness({ name: "without-screens" });
  try {
    const tab = openedTab(await source.ok("navigate", { url: "chrome://history/" }));
    const result = await source.call("run_script", {
      tab,
      code: "const session=await context.newCDPSession(page); await session.detach();return page.url()",
    });
    expect(result.structured?.value).toBe("chrome://history/");
  } finally {
    await source.close();
  }
});

test("a failed crash close keeps the secret screen until Chrome really closes it", async () => {
  const peer = await connectPeer(harness);
  const root = await open();
  await closeAccess(peer, root, "secret");
  const failed = Promise.withResolvers<void>();
  const rejection = spyOn(root.page, "close").mockImplementationOnce(async () => {
    failed.resolve();
    throw new Error("Close refused");
  });
  try {
    await root.page.goto("chrome://kill").catch(() => undefined);
    await failed.promise;
    const fresh = await connectPeer(harness);
    expect(fresh.tabs.find((tab) => tab.id === root.id)).toMatchObject({ secret: true });
    fresh.socket.destroy();
    peer.send({ kind: "close", tab: root.id, id: 2 });
    expect(await peer.done(2)).toMatchObject({ kind: "done" });
    expect(root.page.isClosed()).toBe(true);
  } finally {
    rejection.mockRestore();
    await root.page.close();
    peer.socket.destroy();
  }
});

test("a script starting in the owner browser cannot reach a held agents context", async () => {
  const peer = await connectPeer(harness);
  const local = await open();
  const other = await open();
  const account = await harness.deps.manager.openTab("stdio", "owner");
  try {
    await closeAccess(peer, local, "take");
    const result = await harness.call("run_script", {
      tab: account.id,
      code: 'return tab("' + other.id + '").context().cookies()',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/owner/i);
  } finally {
    await Promise.all([local, other, account].map((t) => t.page.close()));
    peer.socket.destroy();
  }
});

test("history cleanup follows document changes and secret popup navigation", async () => {
  const source = await startMcpHarness({ name: "visit-chain" });
  const end = await serveScreens(source);
  try {
    const peer = await connectPeer(source);
    const manager = source.deps.manager;
    const shared = await manager.ensureContext("agents");
    const site = "https://chain.example/";
    await shared.route(site + "**", (r) =>
      r.fulfill({ contentType: "text/html", body: "<title>Fixture</title>" }),
    );
    const id = openedTab(await source.ok("navigate", { url: site + "before" }));
    const root = manager.getTab(id);
    await closeAccess(peer, root, "secret");
    await root.page.goto(site + "first");
    await root.page.evaluate(() => history.pushState(null, "", "/state"));
    const child = root.page.waitForEvent("popup");
    await root.page.evaluate(() => void window.open("/popup"));
    const opened = await child;
    await opened.waitForLoadState();
    await peer.next((m) => m.kind === "opened" && m.tab.secret);
    peer.send({ kind: "close", tab: id, id: 2 });
    expect(await peer.done(2)).toMatchObject({ kind: "done" });
    await shared.close();
    expect(
      ["before", "first", "state", "popup"].map((route) => visitCount(source, site + route)),
    ).toEqual([0, 0, 0, 0]);
  } finally {
    end?.();
    await source.close();
  }
});

for (const tool of ["save_pages", "ask_pages"])
  test(tool + " cannot open an internal page", async () => {
    const urls = ["chrome://history/"];
    const result = await harness.call(
      tool,
      tool === "ask_pages" ? { urls, question: "Title?" } : { urls },
    );
    expect(result.text).toMatch(/internal browser pages/i);
  });

test("an internal page without a screen record is not an agent tab", async () => {
  const manager = harness.deps.manager;
  const context = await manager.ensureContext("agents");
  const page = await context.newPage();
  try {
    await page.goto("chrome://history/");
    const tab = manager.tabOf(page);
    if (!tab) throw new Error("Missing native tab");
    const result = await harness.call("evaluate", { tab: tab.id, expression: "1" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/browser pages/i);
  } finally {
    await page.close();
  }
});
