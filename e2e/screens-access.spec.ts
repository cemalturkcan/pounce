import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import type { BrowserContext, Page } from "playwright-core";
import { repeatUntil, sleep } from "../src/shared/async.ts";
import { ORPHANED_OWNER, type Tab } from "../src/browser/tab.ts";
import type { Job } from "../src/script/jobs.ts";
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
const plain = useMcpHarness({ name: "screen-access-plain" });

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

async function logged(job: Job, line: string) {
  await repeatUntil(async () => (job.recentLogs.includes(line) ? true : undefined), {
    giveUp: () => job.state === "failed",
    delayMs: () => 20,
  });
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
    const result = await harness.call("run_script", {
      code: "await context.browser().newBrowserCDPSession()",
    });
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
    code: 'await context.browser().newBrowserCDPSession();log("running");await new Promise(()=>{})',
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
  'await page.goto("\\u0001chrome://history/")',
  'await page.mainFrame().goto("\\u0000chrome://history/")',
  'await openTab("view-source:chrome://history/")',
  'await page.goto("chrome-error://chromewebdata/")',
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

for (const [name, args] of [
  ["storage", { area: "cookies", action: "list" }],
  ["run_script", { code: "return page.request.storageState()" }],
  ["run_script", { code: "return context.request.storageState()" }],
] as const)
  test(
    JSON.stringify(args) + " cannot use shared state through an unrelated tab in the same context",
    async () => {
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
    },
  );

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
    const tab = await source.deps.manager.openTab("stdio");
    const peer = await connectPeer(source);
    peer.send({ kind: "listen", id: 1, tab: tab.id, on: true });
    await peer.done(1);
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

for (const action of ["take", "secret"] as const)
  test(action + " leaves noopener links and the opener's intercept alone", async () => {
    const peer = await connectPeer(harness);
    const tab = await open();
    await tab.page.setContent('<a href="/doc" target="_blank">open</a>');
    const link = async () => {
      const popupPage = tab.page.waitForEvent("popup");
      await tab.page.click("a");
      const page = await popupPage;
      const created = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
      if (created.kind !== "opened") throw new Error("No tab");
      expect(await page.evaluate(() => window.opener === null)).toBe(true);
      return harness.deps.manager.getTab(created.tab.id);
    };
    const one = await link();
    const two = await link();
    try {
      await harness.ok("intercept", {
        tab: tab.id,
        action: "add",
        url: "**/api",
        mode: "mock",
        mock_body: "mocked",
      });
      await closeAccess(peer, one, action);
      await harness.ok("read_page", { tab: two.id });
      expect(
        await harness.ok("evaluate", {
          tab: tab.id,
          expression: "fetch('/api').then(r=>r.text())",
        }),
      ).toContain("mocked");
    } finally {
      peer.socket.destroy();
      await Promise.all([one, two, tab].map((t) => t.page.close()));
    }
  });

test("the agent is told that taking a related tab removed its rules", async () => {
  const peer = await connectPeer(harness);
  const root = await open();
  const child = await popup(peer, root);
  try {
    await harness.ok("intercept", {
      tab: root.id,
      action: "add",
      url: "**/api",
      mode: "mock",
      mock_body: "mocked",
    });
    await closeAccess(peer, child, "take");
    peer.send({ kind: "give", tab: child.id, id: 2 });
    await peer.done(2);
    expect(await harness.ok("snapshot", { tab: root.id })).toMatch(/related.*intercept/i);
  } finally {
    peer.socket.destroy();
    await Promise.all([root.page.close(), child.page.close()]);
  }
});

const continued = {
  request: (tab: string) => harness.ok("request", { tab, url: fixture.url }),
  pageRequest: (tab: string) =>
    harness.ok("run_script", { tab, code: "return (await page.request.get(page.url())).status()" }),
  contextRequest: (tab: string) =>
    harness.ok("run_script", {
      tab,
      code: "return (await context.request.get(page.url())).status()",
    }),
  cookie: (tab: string) =>
    harness.ok("storage", { tab, area: "cookies", action: "set", key: "theme", value: "dark" }),
  grant: (tab: string) => harness.ok("site", { tab, grant: ["geolocation"] }),
  clear: (tab: string) => harness.ok("site", { tab, clear: true }),
  pdf: async () =>
    expect(
      await harness.ok("save_pages", {
        urls: [fixture.url + "/files/report.pdf"],
        include: ["text"],
      }),
    ).toContain("application/pdf"),
  ...Object.fromEntries(
    [
      'const opened = context.waitForEvent("page"); await (await openTab(page.url())).close(); await opened',
      'const opened = Promise.withResolvers(); context.on("page", opened.resolve); await (await openTab(page.url())).close(); await opened.promise',
      "context.setDefaultTimeout(8000)",
      "context.setDefaultNavigationTimeout(30000)",
      "await context.setExtraHTTPHeaders({})",
      "await context.setOffline(false)",
      "await context.setGeolocation(null)",
      "context.isClosed()",
      "context.browser().version()",
      "context.browser().isConnected()",
      "context.browser().contexts()",
    ].map((code) => [code, (tab: string) => harness.ok("run_script", { tab, code })]),
  ),
  pageSession: (tab: string) =>
    harness.ok("run_script", {
      tab,
      code: 'const cdp=await context.newCDPSession(page);return !!(await cdp.send("Page.getLayoutMetrics")).cssLayoutViewport',
    }),
};
for (const [name, call] of Object.entries(continued))
  test(name + " continues beside a held tab", async () => {
    const peer = await connectPeer(harness);
    const held = await open();
    const other = await open();
    try {
      await closeAccess(peer, held, "take");
      await call(other.id);
    } finally {
      peer.socket.destroy();
      await Promise.all([held.page.close(), other.page.close()]);
    }
  });

for (const [code, state] of [
  ["await page.request.get(page.url())", "running"],
  ['context.on("page", () => {})', "running"],
  ["context.browser().version()", "running"],
  ['context.on("request", () => {})', "cancelled"],
  ['void context.waitForEvent("response").catch(() => {})', "cancelled"],
] as const)
  test("a script that ran " + code + " is " + state + " after an unrelated take", async () => {
    const peer = await connectPeer(harness);
    const held = await open();
    const other = await open();
    const answer = await harness.call("run_script", {
      tab: other.id,
      background: true,
      code: code + ';log("ready");await new Promise(()=>{})',
    });
    const job = harness.deps.jobs.get(String(answer.structured?.jobId));
    try {
      await logged(job, "ready");
      await closeAccess(peer, held, "take");
      expect(job.state).toBe(state);
    } finally {
      await harness.call("run_script", { job: job.id, cancel: true, wait: true });
      peer.socket.destroy();
      await Promise.all([held.page.close(), other.page.close()]);
    }
  });

for (const code of [
  'context.on("request", () => {})',
  'context.once("response", () => {})',
  'context.on("console", () => {})',
  'await context.waitForEvent("requestfinished")',
  "await context.cookies()",
  'await context.route("**", (route) => route.continue())',
  'await context.exposeFunction("told", () => {})',
  "await context.tracing.start()",
  "await context.browser().startTracing()",
])
  test(code + " waits for the owner", async () => {
    const peer = await connectPeer(harness);
    const held = await open();
    const other = await open();
    try {
      await closeAccess(peer, held, "take");
      const result = await harness.call("run_script", { tab: other.id, code });
      expect(result.text).toMatch(/owner/i);
    } finally {
      peer.socket.destroy();
      await closePages(held, other);
    }
  });

for (const operation of ["navigate", "close", "cookies"])
  test("an internal tab does not prevent " + operation, async () => {
    const manager = harness.deps.manager;
    const tab = await manager.openTab("stdio");
    try {
      await tab.page.goto("chrome://version/");
      if (operation === "navigate")
        await harness.ok("navigate", { tab: tab.id, url: "about:blank" });
      if (operation === "close") await harness.ok("tabs", { close: tab.id });
      if (operation === "cookies") await harness.ok("storage", { area: "cookies", action: "list" });
    } finally {
      await tab.page.close();
    }
  });

for (const operation of ["navigate", "secret", "close"])
  test(operation + " does not depend on the extension", async () => {
    const source = await startMcpHarness({ name: "extension-down" });
    const end = await serveScreens(source);
    try {
      const manager = source.deps.manager;
      const peer = await connectPeer(source);
      const tab = await manager.openTab("stdio");
      const shared = tab.page.context();
      const address = "https://ordinary.example/";
      await shared.route(address, (r) =>
        r.fulfill({ contentType: "text/html", body: "<title>Ordinary</title>" }),
      );
      if (operation === "close") await closeAccess(peer, tab, "secret");
      const worker = shared.serviceWorkers().find((w) => w.url().startsWith("chrome-extension:"));
      const unavailable = worker
        ? spyOn(worker, "evaluate").mockRejectedValue(new Error("Worker stopped"))
        : spyOn(shared, "serviceWorkers").mockImplementation(() => {
            throw new Error("Worker unavailable");
          });
      try {
        if (operation === "navigate") await source.ok("navigate", { url: address });
        if (operation === "secret") await closeAccess(peer, tab, "secret");
        if (operation === "close") {
          peer.send({ kind: "close", tab: tab.id, id: 2 });
          expect(await peer.done(2)).toMatchObject({ kind: "done" });
        }
      } finally {
        unavailable.mockRestore();
      }
    } finally {
      end?.();
      await source.close();
    }
  });

test("a browser session remains available when no tab is protected", async () => {
  const result = await harness.call("run_script", {
    code: 'const cdp=await context.browser().newBrowserCDPSession(); return !!(await cdp.send("Browser.getVersion")).product',
  });
  expect(result.structured?.value).toBe(true);
});

for (const command of [
  "Target.getTargets",
  "Storage.getCookies",
  "Network.getCookies",
  "Browser.getVersion",
  "SystemInfo.getInfo",
  "Tracing.getCategories",
  "Extensions.getExtensions",
  "DOM.setFileInputFiles",
  "IO.read",
])
  test("page sessions refuse " + command + " beside a hold", async () => {
    const peer = await connectPeer(harness);
    const held = await open();
    const tab = await open();
    try {
      await closeAccess(peer, held, "take");
      const result = await harness.call("run_script", {
        tab: tab.id,
        code:
          'const session=await context.newCDPSession(page);await session.send("' + command + '")',
      });
      expect(result.text).toContain(command + " is not available");
    } finally {
      peer.socket.destroy();
      await Promise.all([held.page.close(), tab.page.close()]);
    }
  });

const frameId = '{ frameId: (await session.send("Page.getFrameTree")).frameTree.frame.id }';
for (const [command, params] of Object.entries({
  "WebAuthn.enable": "{}",
  "LayerTree.enable": "{}",
  "IndexedDB.enable": "{}",
  "DOMStorage.enable": "{}",
  "CacheStorage.requestCacheNames": "{ securityOrigin: new URL(page.url()).origin }",
  "Memory.getDOMCounters": "{}",
  "Security.enable": "{}",
  "Preload.enable": "{}",
  "FedCm.enable": "{}",
  "WebMCP.enable": "{}",
  "DeviceAccess.enable": "{}",
  "EventBreakpoints.disable": "{}",
  "Console.enable": "{}",
  "Ads.getAdMetrics": "{}",
  "FindInPage.stop": "{}",
  "CrashReportContext.getEntries": "{}",
  "Storage.getStorageKey": frameId,
  "Network.clearBrowserCache": "{}",
}))
  test("a page session can use " + command + " beside a hold", async () => {
    const peer = await connectPeer(harness);
    const held = await open();
    const tab = await open();
    try {
      await closeAccess(peer, held, "take");
      await harness.ok("run_script", {
        tab: tab.id,
        code:
          "const session = await context.newCDPSession(page); await session.send(" +
          JSON.stringify(command) +
          ", " +
          params +
          ")",
      });
    } finally {
      peer.socket.destroy();
      await closePages(held, tab);
    }
  });

for (const [command, params] of Object.entries({
  "CacheStorage.requestCacheNames": (securityOrigin: string) => ({ securityOrigin }),
  "CacheStorage.requestEntries": (origin: string) => ({ cacheId: origin + "/|held-cache" }),
  "IndexedDB.requestDatabaseNames": (securityOrigin: string) => ({ securityOrigin }),
  "DOMStorage.getDOMStorageItems": (securityOrigin: string) => ({
    storageId: { securityOrigin, storageKey: securityOrigin + "/", isLocalStorage: true },
  }),
}))
  test(command + " does not reach the site of a held tab from another site", async () => {
    const peer = await connectPeer(harness);
    const held = await open();
    const tab = await open();
    const origin = fixture.url.replace("127.0.0.1", "localhost");
    try {
      await held.page.goto(origin);
      await held.page.evaluate(async () => {
        localStorage.setItem("held-item", "held");
        await (await caches.open("held-cache")).put("/held-entry", new Response("held"));
        const request = indexedDB.open("held-database");
        await new Promise((resolve) => {
          request.onsuccess = resolve;
        });
        request.result.close();
      });
      await closeAccess(peer, held, "take");
      const result = await harness.call("run_script", {
        tab: tab.id,
        code:
          "const session = await context.newCDPSession(page); return session.send(" +
          JSON.stringify(command) +
          ", " +
          JSON.stringify(params(origin)) +
          ")",
      });
      expect(result.text).toMatch(/Protocol error/);
    } finally {
      peer.socket.destroy();
      await closePages(held, tab);
    }
  });

test("a page session reads the cookies while no tab of their set is closed", async () => {
  const tab = await open();
  try {
    const result = await harness.call("run_script", {
      tab: tab.id,
      code: 'await context.addCookies([{ name: "seen", value: "yes", url: page.url() }]); const session = await context.newCDPSession(page); return (await session.send("Network.getCookies")).cookies.find((c) => c.name === "seen").value',
    });
    expect(result.structured?.value).toBe("yes");
  } finally {
    await tab.page.close();
  }
});

test("a session can be opened for the frame of an open page", async () => {
  const tab = await open();
  try {
    const result = await harness.call("run_script", {
      tab: tab.id,
      code: 'const session = await context.newCDPSession(page.mainFrame()); return (await session.send("Runtime.evaluate", { expression: "location.href" })).result.value',
    });
    expect(result.structured?.value).toBe(tab.page.url());
  } finally {
    await tab.page.close();
  }
});

test("a page session checks the address before navigation", async () => {
  const tab = await open();
  try {
    const result = await harness.call("run_script", {
      tab: tab.id,
      code: 'const session=await context.newCDPSession(page);await session.send("Page.navigate",{url:"chrome://history/"})',
    });
    expect(result.text).toMatch(/internal browser pages/i);
    expect(tab.page.url()).toBe(fixture.url + "/");
  } finally {
    await tab.page.close();
  }
});

test("a page session detaches before its tab is handed to the owner", async () => {
  const peer = await connectPeer(harness);
  const tab = await open();
  const context = tab.page.context();
  const attach = context.newCDPSession.bind(context);
  let closed = false;
  const monitor = spyOn(context, "newCDPSession").mockImplementation(async (page) => {
    const session = await attach(page);
    session.once("close", () => {
      closed = true;
    });
    return session;
  });
  const started = await harness.call("run_script", {
    tab: tab.id,
    background: true,
    code: 'await context.newCDPSession(page);log("attached");await new Promise(()=>{})',
  });
  const job = harness.deps.jobs.get(String(started.structured?.jobId));
  try {
    await repeatUntil(async () => (job.recentLogs.includes("attached") ? true : undefined), {
      giveUp: () => job.state === "failed",
      delayMs: () => 20,
    });
    expect(job.state).toBe("running");
    await closeAccess(peer, tab, "take");
    expect(closed).toBe(true);
  } finally {
    monitor.mockRestore();
    await harness.call("run_script", { job: job.id, cancel: true });
    peer.socket.destroy();
    await tab.page.close();
  }
});

test("a privileged commit cannot run an agent's init script", async () => {
  const tab = await harness.deps.manager.openTab("stdio");
  const started = await harness.call("run_script", {
    tab: tab.id,
    background: true,
    code: 'await page.addInitScript(()=>{window.name="agent-init"});log("armed");await new Promise(()=>{})',
  });
  const job = harness.deps.jobs.get(String(started.structured?.jobId));
  try {
    await repeatUntil(async () => (job.recentLogs.includes("armed") ? true : undefined), {
      giveUp: () => job.state === "failed",
      delayMs: () => 20,
    });
    expect(job.state).toBe("running");
    await tab.page.goto("chrome://version/", { waitUntil: "commit" }).catch(() => undefined);
    if (!tab.page.isClosed()) await tab.page.waitForEvent("close", { timeout: 2000 });
    expect(tab.page.isClosed()).toBe(true);
  } finally {
    await harness.call("run_script", { job: job.id, cancel: true });
    await tab.page.close();
  }
});

async function opensWith(peer: Peer, parent: Tab, expression: string) {
  await harness.ok("evaluate", { tab: parent.id, expression: "void (" + expression + ")" });
  const event = await peer.next(
    (m) => m.kind === "opened" && m.tab.opened.by === "page" && m.tab.opened.opener === parent.id,
  );
  if (event.kind !== "opened") throw new Error("Missing popup");
  return harness.deps.manager.getTab(event.tab.id);
}

const closePages = (...tabs: Tab[]) => Promise.all(tabs.map((tab) => tab.page.close()));

const plainPopup = "window.w = window.open('about:blank')";
type Cut = { opening: string; cut?: (child: Tab) => Promise<void> };
const cuts = {
  "it was cut off when it opened": { opening: "(" + plainPopup + ").opener = null" },
  "it cut the way back itself": {
    opening: plainPopup,
    cut: (child) =>
      child.page.evaluate(() => {
        window.opener = null;
      }),
  },
  "it went to a page with a group of its own": {
    opening: plainPopup,
    cut: async (child) => {
      const url = "https://apart.example/";
      await child.page.route(url, (r) =>
        r.fulfill({
          contentType: "text/html",
          headers: { "cross-origin-opener-policy": "same-origin" },
          body: "Apart",
        }),
      );
      await child.page.goto(url);
    },
  },
} satisfies { [name: string]: Cut };
for (const kind of ["take", "secret"] as const)
  for (const [name, { opening, cut }] of Object.entries<Cut>(cuts))
    test(kind + " of a popup closes its opener though " + name, async () => {
      const peer = await connectPeer(harness);
      const root = await open();
      const child = await opensWith(peer, root, opening);
      try {
        await cut?.(child);
        await closeAccess(peer, child, kind);
        const result = await harness.call("evaluate", {
          tab: root.id,
          expression: "w.document.title",
        });
        expect(result.text).toMatch(/related/i);
      } finally {
        peer.socket.destroy();
        await closePages(root, child);
      }
    });

for (const [how, expression] of Object.entries({
  name: "window.open('', 'first').document.title",
  handle: "window.sibling.document.title",
}))
  test("a sibling stays closed by " + how + " after their opener is gone", async () => {
    const peer = await connectPeer(harness);
    const root = await open();
    const first = await opensWith(peer, root, "window.first = window.open('about:blank', 'first')");
    const second = await opensWith(peer, root, "window.second = window.open('about:blank')");
    try {
      await harness.ok("evaluate", {
        tab: root.id,
        expression: "void (window.second.sibling = window.first)",
      });
      await harness.ok("tabs", { close: [root.id] });
      await closeAccess(peer, first, "take");
      const result = await harness.call("evaluate", { tab: second.id, expression });
      expect(result.text).toMatch(/related/i);
    } finally {
      peer.socket.destroy();
      await closePages(first, second);
    }
  });

test("another take leaves a held popup's opener closed", async () => {
  const peer = await connectPeer(harness);
  const root = await open();
  const child = await opensWith(peer, root, "window.w = window.open('about:blank')");
  const other = await open();
  try {
    await closeAccess(peer, child, "take");
    await child.page.evaluate(() => {
      window.opener = null;
    });
    await takeTab(peer, other.id, 2);
    const result = await harness.call("evaluate", { tab: root.id, expression: "w.document.title" });
    expect(result.text).toMatch(/related/i);
  } finally {
    peer.socket.destroy();
    await closePages(root, child, other);
  }
});

test("a popup is closed with its opener from the moment it has a screen", async () => {
  const peer = await connectPeer(harness);
  const root = await open();
  const opening = root.page.waitForEvent("popup");
  await harness.ok("evaluate", { tab: root.id, expression: "void window.open('about:blank')" });
  const page = await opening;
  const child = harness.deps.manager.tabOf(page);
  if (!child) throw new Error("Missing popup");
  try {
    await repeatUntil(async () => child.screen, { delayMs: () => 1 });
    await closeAccess(peer, root, "secret");
    const result = await harness.call("evaluate", {
      tab: child.id,
      expression: "window.opener.document.title",
    });
    expect(result.isError).toBe(true);
  } finally {
    peer.socket.destroy();
    await closePages(root, child);
  }
});

for (const kind of ["take", "secret"] as const)
  test(kind + " waits until a popup that is opening is known", async () => {
    const peer = await connectPeer(harness);
    const root = await open();
    const context = root.page.context();
    const attach = context.newCDPSession.bind(context);
    const known = Promise.withResolvers<void>();
    let settled = false;
    const monitor = spyOn(context, "newCDPSession").mockImplementation(async (page) => {
      await known.promise;
      return attach(page);
    });
    const opening = root.page.waitForEvent("popup");
    await root.page.evaluate(() => void window.open("about:blank"));
    const page = await opening;
    try {
      const confirmed = closeAccess(peer, root, kind);
      setTimeout(() => {
        settled = true;
        known.resolve();
      }, 300);
      await confirmed;
      expect(settled).toBe(true);
    } finally {
      known.resolve();
      monitor.mockRestore();
      peer.socket.destroy();
      await Promise.all([root.page.close(), page.close()]);
    }
  });

function gateSessions(context: BrowserContext, gates: Promise<void>[]) {
  const attach = context.newCDPSession.bind(context);
  return spyOn(context, "newCDPSession").mockImplementation(async (page) => {
    await gates.shift();
    return attach(page);
  });
}

async function openingPopup(root: Tab) {
  const opening = root.page.waitForEvent("popup");
  await root.page.evaluate(() => void window.open("about:blank"));
  const page = await opening;
  await repeatUntil(
    async () => [...(root.group ?? [])].some((tab) => tab.page === page) || undefined,
    { delayMs: () => 5 },
  );
  return page;
}

for (const kind of ["take", "secret"] as const)
  test(kind + " goes on when a popup closes before it is known", async () => {
    const peer = await connectPeer(harness);
    const root = await open();
    const never = Promise.withResolvers<void>();
    const monitor = gateSessions(root.page.context(), [never.promise]);
    try {
      const page = await openingPopup(root);
      const confirmed = closeAccess(peer, root, kind).then(() => "confirmed");
      await sleep(100);
      await page.close();
      expect(await Promise.race([confirmed, sleep(3000)])).toBe("confirmed");
    } finally {
      never.resolve();
      monitor.mockRestore();
      peer.socket.destroy();
      await root.page.close();
    }
  });

for (const kind of ["take", "secret"] as const)
  test(kind + " waits for a popup that opened while another one closed", async () => {
    const peer = await connectPeer(harness);
    const root = await open();
    const never = Promise.withResolvers<void>();
    const known = Promise.withResolvers<void>();
    const monitor = gateSessions(root.page.context(), [never.promise, known.promise]);
    const order: string[] = [];
    try {
      const first = await openingPopup(root);
      const confirmed = closeAccess(peer, root, kind).then(() => order.push("confirmed"));
      await sleep(100);
      const second = await openingPopup(root);
      await first.close();
      await sleep(300);
      order.push("known");
      known.resolve();
      await Promise.race([confirmed, sleep(3000)]);
      expect(order).toEqual(["known", "confirmed"]);
      await second.close();
    } finally {
      never.resolve();
      known.resolve();
      monitor.mockRestore();
      peer.socket.destroy();
      await root.page.close();
    }
  });

test("a popup that is opening is as open as its opener", async () => {
  const root = await open();
  const context = root.page.context();
  const attach = context.newCDPSession.bind(context);
  const known = Promise.withResolvers<void>();
  const monitor = spyOn(context, "newCDPSession").mockImplementation(async (page) => {
    await known.promise;
    return attach(page);
  });
  const opening = root.page.waitForEvent("popup");
  await root.page.evaluate(() => void window.open("about:blank#opening"));
  const page = await opening;
  try {
    const result = await harness.call("run_script", {
      tab: root.id,
      code: 'return context.pages().some((p) => p.url() === "about:blank#opening")',
    });
    expect(result.structured?.value).toBe(true);
  } finally {
    known.resolve();
    monitor.mockRestore();
    await Promise.all([root.page.close(), page.close()]);
  }
});

for (const served of [true, false])
  for (const listen of [
    'page.on("popup", hear)',
    'page.once("popup", hear)',
    'page.prependOnceListener("popup", hear)',
    'context.on("page", hear)',
    'context.once("page", hear)',
    'page.waitForEvent("popup").then(hear)',
    'context.waitForEvent("page", { predicate: (p) => p !== page }).then(hear)',
  ])
    test(listen + " hears a popup " + (served ? "with" : "without") + " screens", async () => {
      const source = served ? harness : plain;
      const tab = await open(source);
      try {
        const result = await source.call("run_script", {
          tab: tab.id,
          timeout_ms: 5000,
          code:
            "const heard = Promise.withResolvers(); const hear = async (p) => { await p.waitForLoadState(); heard.resolve(await p.title()); await p.close(); };" +
            listen +
            "; await page.evaluate(() => { const a = document.createElement('a'); a.href = '/popup-child'; a.target = '_blank'; document.body.append(a); a.click(); }); return heard.promise",
        });
        expect(result.structured?.value).toBe("Provider");
      } finally {
        await tab.page.close();
      }
    });

test("a listener for one page waits past a popup that is closed to tools", async () => {
  const peer = await connectPeer(harness);
  const held = await open();
  const tab = await open();
  const started = await harness.call("run_script", {
    tab: tab.id,
    background: true,
    code: 'const heard = Promise.withResolvers(); context.once("page", (p) => heard.resolve(tabId(p))); log("ready"); log(await heard.promise)',
  });
  const job = harness.deps.jobs.get(String(started.structured?.jobId));
  try {
    await logged(job, "ready");
    await closeAccess(peer, held, "take");
    const hidden = await popup(peer, held);
    const shown = await popup(peer, tab);
    await job.finished;
    expect(job.recentLogs).toEqual(["ready", shown.id]);
    await closePages(hidden, shown);
  } finally {
    await harness.call("run_script", { job: job.id, cancel: true });
    peer.socket.destroy();
    await closePages(held, tab);
  }
});

const publicSite = "https://192.0.2.20/";

async function openForOwner(peer: Peer, browser: "agents" | "owner", address: string) {
  peer.send({ kind: "open", id: 1, session: "stdio", browser, address });
  const answer = await peer.done(1);
  if (answer.kind !== "done" || !("tab" in answer)) throw new Error("No tab");
  return harness.deps.manager.getTab(answer.tab);
}

async function openIn(browser: "agents" | "owner") {
  if (browser === "agents") return open();
  const context = await harness.deps.manager.ensureContext("owner");
  await context.route(publicSite + "**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Public</title>" }),
  );
  const id = openedTab(await harness.ok("navigate", { browser, url: publicSite }));
  return harness.deps.manager.getTab(id);
}

for (const browser of ["agents", "owner"] as const)
  for (const listen of [
    'context.on("page", hear)',
    'context.once("page", hear)',
    'context.waitForEvent("page").then(hear)',
  ])
    test(listen + " passes over a tab the owner opens in the browser of " + browser, async () => {
      const peer = await connectPeer(harness);
      const tab = await openIn(browser);
      const started = await harness.call("run_script", {
        tab: tab.id,
        background: true,
        code:
          "const heard = Promise.withResolvers(); const hear = (p) => heard.resolve(tabId(p));" +
          listen +
          '; log("ready"); log(await heard.promise)',
      });
      const job = harness.deps.jobs.get(String(started.structured?.jobId));
      try {
        await logged(job, "ready");
        const address = browser === "agents" ? fixture.url : publicSite;
        const own = await openForOwner(peer, browser, address);
        const child = await popup(peer, tab);
        await job.finished;
        expect(job.recentLogs).toEqual(["ready", child.id]);
        await closePages(own, child);
      } finally {
        await harness.call("run_script", { job: job.id, cancel: true });
        peer.socket.destroy();
        await closePages(tab);
      }
    });

function orphaned(page: Page) {
  const tab = harness.deps.manager.tabOf(page);
  if (!tab) throw new Error("Missing tab");
  tab.owner = ORPHANED_OWNER;
  return tab;
}

test("a script that knows an empty tab goes on when the owner opens one", async () => {
  const peer = await connectPeer(harness);
  const tab = await open();
  const started = await harness.call("run_script", {
    tab: tab.id,
    background: true,
    code: 'context.on("page", (p) => log(tabId(p))); log("ready"); await page.waitForFunction(() => document.title === "go"); log("went on")',
  });
  const job = harness.deps.jobs.get(String(started.structured?.jobId));
  await logged(job, "ready");
  const empty = await tab.page.context().newPage();
  const { id: known } = orphaned(empty);
  try {
    await logged(job, known);
    const own = await openForOwner(peer, "agents", fixture.url);
    await tab.page.evaluate(() => {
      document.title = "go";
    });
    await job.finished;
    expect(job.recentLogs).toEqual(["ready", known, "went on"]);
    await closePages(own);
  } finally {
    await harness.call("run_script", { job: job.id, cancel: true });
    peer.socket.destroy();
    await empty.close();
    await closePages(tab);
  }
});

test("the empty tab that stays after the last one closed is open to tools", async () => {
  const { manager } = harness.deps;
  const shared = await manager.ensureContext("agents");
  const inShared = () => manager.listTabs().filter((tab) => tab.page.context() === shared);
  const last = await manager.openTab("stdio");
  await Promise.all(inShared().map((tab) => tab !== last && tab.page.close()));
  await manager.closeTab(last.id);
  const [keeper] = inShared();
  if (!keeper) throw new Error("Missing tab");
  await harness.ok("evaluate", { tab: keeper.id, expression: "1" });
});

for (const target of ["context", "context.browser()"])
  for (const use of [
    'listenerCount("close")',
    "eventNames()",
    "getMaxListeners()",
    "setMaxListeners(20)",
    "toString()",
    'hasOwnProperty("page")',
  ])
    test(target + "." + use + " does not tie a script to a tab the owner takes", async () => {
      const peer = await connectPeer(harness);
      const tab = await open();
      const other = await open();
      const started = await harness.call("run_script", {
        tab: tab.id,
        background: true,
        code: `${target}.${use}; log("ready"); await page.waitForFunction(() => document.title === "go"); ${target}.${use}; log("went on")`,
      });
      const job = harness.deps.jobs.get(String(started.structured?.jobId));
      try {
        await logged(job, "ready");
        await closeAccess(peer, other, "take");
        await tab.page.evaluate(() => {
          document.title = "go";
        });
        await job.finished;
        expect(job.recentLogs).toEqual(["ready", "went on"]);
      } finally {
        await harness.call("run_script", { job: job.id, cancel: true });
        peer.socket.destroy();
        await closePages(tab, other);
      }
    });

test("a live popup given back before its opener stays closed to tools", async () => {
  const peer = await connectPeer(harness);
  const root = await open();
  await closeAccess(peer, root, "take");
  const child = await popup(peer, root);
  try {
    peer.send({ kind: "give", tab: child.id, id: 2 });
    expect(await peer.done(2)).toMatchObject({ kind: "done" });
    expect((await harness.call("snapshot", { tab: child.id })).text).toMatch(/related/i);
    peer.send({ kind: "give", tab: root.id, id: 3 });
    expect(await peer.done(3)).toMatchObject({ kind: "done" });
    await harness.ok("snapshot", { tab: child.id });
  } finally {
    peer.socket.destroy();
    await Promise.all([root.page.close(), child.page.close()]);
  }
});

test("an agent init script runs on an ordinary document with its argument", async () => {
  const tab = await open();
  try {
    const result = await harness.call("run_script", {
      tab: tab.id,
      code: 'await page.addInitScript(value=>{window.name=value},"loaded");await page.reload();return page.evaluate(()=>window.name)',
    });
    expect(result.structured?.value).toBe("loaded");
  } finally {
    await tab.page.close();
  }
});
