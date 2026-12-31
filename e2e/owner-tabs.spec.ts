import { afterAll, beforeAll, expect, test } from "bun:test";
import { hearDownloads } from "../src/browser/downloads.ts";
import { inSequence } from "../src/shared/async.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";
import { connectPeer, serveScreens, type Peer } from "./screens-peer.ts";

const harness = useMcpHarness({ name: "owner-tabs" });
let stop: (() => void) | undefined;
let peer: Peer;
let sequence = 0;
const hanging = Promise.withResolvers<void>();
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const name = new URL(request.url).pathname.slice(1);
    if (name === "download")
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(65536));
          },
        }),
        {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": "attachment",
          },
        },
      );
    if (name === "existing")
      return new Response("<title>existing</title><div contenteditable>Loaded</div>", {
        headers: { "content-type": "text/html" },
      });
    if (name === "hanging") hanging.resolve();
    return new Response(`<title>${name}</title><input><div contenteditable></div>`, {
      headers: { "content-type": "text/html" },
    });
  },
});

beforeAll(async () => {
  stop = await serveScreens(harness);
  peer = await connectPeer(harness);
});

afterAll(async () => {
  peer?.socket.destroy();
  stop?.();
  await site.stop(true);
});

async function list() {
  const id = ++sequence;
  peer.send({ kind: "owner_list", id });
  const reply = await peer.done(id);
  if (reply.kind !== "done" || reply.to !== "owner_list") throw new Error(JSON.stringify(reply));
  return reply.tabs;
}

async function open(name: string) {
  const id = ++sequence,
    address = new URL(name, site.url).href;
  peer.send({ kind: "owner_open", id, address });
  expect(await peer.done(id)).toMatchObject({ kind: "done", to: "owner_open" });
  const page = harness.deps.manager.ownerContext?.pages().find((p) => p.url() === address);
  if (!page) throw new Error("The personal page did not open");
  await page.waitForLoadState();
  return page;
}

test("listing does not start Chrome", async () => {
  const id = ++sequence;
  peer.send({ kind: "owner_list", id });
  expect(await peer.done(id)).toMatchObject({ kind: "error", code: "browser_ended" });
});

test("an explicitly opened local page is in front, outside MCP and screens", async () => {
  const page = await open("personal");
  expect(await list()).toEqual([
    expect.objectContaining({
      address: page.url(),
      title: "personal",
      front: true,
      place: 1,
      sound: false,
      window: expect.any(Number),
      lookedAt: expect.any(Number),
    }),
  ]);
  expect(harness.deps.manager.screens?.list()).toEqual([]);
  expect((await harness.call("tabs")).text).not.toContain(page.url());
  await page.close();
});

type Listed = Awaited<ReturnType<typeof list>>[number];
async function close(tab: Listed) {
  const id = ++sequence;
  peer.send({ kind: "owner_close", id, tab: tab.id, address: tab.address });
  const result = await peer.done(id);
  if (result.kind !== "done" || result.to !== "owner_close")
    throw new Error(JSON.stringify(result));
  return { title: result.title, address: result.address, stayed: result.stayed };
}

async function listed(name: string) {
  const tab = (await list()).find((t) => t.title === name);
  if (!tab) throw new Error("Not listed: " + name);
  return tab;
}

test("a field, editor, foreign frame and running upload survive the last look; only the untouched tab closes", async () => {
  const field = await open("field"),
    editor = await open("editor"),
    parent = await open("frame"),
    uploader = await open("upload"),
    clean = await open("clean");
  const other = "https://192.0.2.12/";
  await parent.route(other, (r) => r.fulfill({ contentType: "text/html", body: "<input>" }));
  await parent.evaluate((url) => {
    const frame = document.createElement("iframe");
    frame.src = url;
    document.body.append(frame);
  }, other);
  const nested = parent.frameLocator("iframe").locator("input");
  await nested.waitFor();
  const five = await list();
  expect(five.map((t) => t.title)).toEqual(["field", "editor", "frame", "upload", "clean"]);
  await field.locator("input").fill("draft");
  await editor.locator("div").fill("draft");
  await nested.fill("draft");
  const route = Promise.withResolvers<import("playwright-core").Route>();
  await uploader.route("**/pending", (r) => route.resolve(r));
  await uploader.evaluate(() => {
    void fetch("/pending", { method: "POST", body: new Blob(["body"]) });
  });
  const pending = await route.promise;
  await field.bringToFront();
  try {
    const reasons = ["typed", "typed", "typed", "transfer", null] as const;
    expect(await inSequence(five, close)).toEqual(
      five.map(({ title, address }, index) => ({ title, address, stayed: reasons[index] ?? null })),
    );
    expect(clean.isClosed()).toBe(true);
    expect(await nested.inputValue()).toBe("draft");
  } finally {
    await pending.fulfill({ body: "done" });
    await Promise.all([field, editor, parent, uploader, clean].map((page) => page.close()));
  }
});

test("typed on the way to close is either preserved or never delivered", async () => {
  const page = await open("race"),
    guard = await open("guard");
  const tab = await listed("race");
  await page.locator("input").focus();
  await guard.bringToFront();
  let delivered = false;
  await page.exposeFunction("delivered", () => {
    delivered = true;
  });
  await page.evaluate('document.addEventListener("input",()=>delivered())');
  const closing = close(tab);
  await page.keyboard.type("x").catch(() => undefined);
  const { stayed } = await closing;
  if (delivered || stayed) {
    expect(stayed).toBe("typed");
    expect(await page.locator("input").inputValue()).toBe("x");
  } else expect(page.isClosed()).toBe(true);
  await page.close();
  await guard.close();
});

test("a hanging renderer is unknown and remains open", async () => {
  const page = await open("hung"),
    guard = await open("other");
  const tab = await listed("hung");
  const cdp = await page.context().newCDPSession(page);
  void cdp
    .send("Runtime.evaluate", {
      expression:
        'const xhr=new XMLHttpRequest();xhr.open("GET","/hanging",false);xhr.send();for(;;){}',
    })
    .catch(() => undefined);
  await hanging.promise;
  try {
    expect((await close(tab)).stayed).toBe("unknown");
    expect(page.isClosed()).toBe(false);
  } finally {
    void cdp.send("Runtime.terminateExecution").catch(() => undefined);
    await page.close();
    await guard.close();
  }
});

test("MCP cannot close a personal tab even with an owner message", async () => {
  const page = await open("private");
  const tab = await listed("private");
  const result = await harness.call("owner_tabs", {
    action: "close",
    messageId: crypto.randomUUID(),
    tab: tab.id,
    address: tab.address,
  });
  expect(result.isError).toBe(true);
  expect((await harness.call("tabs", { close: tab.id, force: true })).isError).toBe(true);
  expect(page.isClosed()).toBe(false);
  await page.close();
});

test("move changes native order and front picks the active tab", async () => {
  const first = await open("first"),
    second = await open("second");
  const tab = await listed("second");
  const id = ++sequence;
  peer.send({ kind: "owner_move", id, tab: tab.id, window: tab.window, place: 1 });
  expect(await peer.done(id)).toMatchObject({ kind: "done", to: "owner_move" });
  const moved = await list();
  expect(moved.map((t) => t.title)).toEqual(["second", "first"]);
  const front = ++sequence;
  peer.send({ kind: "owner_front", id: front, tab: moved[1]!.id });
  expect(await peer.done(front)).toMatchObject({ kind: "done", to: "owner_front" });
  expect((await list()).filter((t) => t.front).map((t) => t.title)).toEqual(["first"]);
  await first.close();
  await second.close();
});

test("the active tab of a recently seen window stays", async () => {
  const page = await open("current");
  expect((await close(await listed("current"))).stayed).toBe("in_use");
  await page.locator("input").pressSequentially("still editable");
  expect(await page.locator("input").inputValue()).toBe("still editable");
  await page.close();
});

test("a stale address and a missing tab keep their last known identity", async () => {
  const page = await open("old");
  const before = await listed("old");
  await page.goto(new URL("next", site.url).href);
  expect(await close(before)).toEqual({ stayed: "changed", title: "next", address: page.url() });
  const after = await listed("next");
  await page.close();
  expect(await close(after)).toEqual({ stayed: "changed", title: "next", address: after.address });
});

test("a page asking to confirm before leaving stays", async () => {
  const page = await open("confirm");
  await page.evaluate(() => addEventListener("beforeunload", (e) => e.preventDefault()));
  const guard = await open("guard");
  expect((await close(await listed("confirm"))).stayed).toBe("typed");
  await page.close();
  await guard.close();
});

test("an unsent file stays", async () => {
  const page = await open("selected");
  await page.evaluate(() => {
    document.querySelector("input")!.type = "file";
  });
  await page
    .locator("input")
    .setInputFiles({ name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("work") });
  expect((await close(await listed("selected"))).stayed).toBe("transfer");
  await page.close();
});

test("a new account tab stays in the agent window after personal use", async () => {
  const page = await open("owned");
  const account = await harness.deps.manager.openTab("client", "owner");
  expect((await list()).map((t) => t.title)).toEqual(["owned"]);
  const id = ++sequence;
  peer.send({ kind: "owner_close", tab: account.id, address: account.page.url(), id });
  expect(await peer.done(id)).toMatchObject({ kind: "error", code: "unknown_tab" });
  await harness.deps.manager.closeTab(account.id);
  await page.close();
});

test("a background tab with a live capture stays", async () => {
  const page = await open("capture");
  const guard = await open("other");
  try {
    const session = await page.context().newCDPSession(page);
    const stream = await session.send("Runtime.evaluate", {
      expression:
        'window.stream=document.createElement("canvas").captureStream();stream.getTracks()[0].readyState',
      returnByValue: true,
    });
    expect(stream.result.value).toBe("live");
    expect((await close(await listed("capture"))).stayed).toBe("in_use");
  } finally {
    await page.close();
    await guard.close();
  }
});

test("a background tab with a running download stays", async () => {
  const page = await open("downloading");
  const guard = await open("other");
  try {
    const session = await page.context().browser()?.newBrowserCDPSession();
    if (!session) throw new Error("No browser");
    await hearDownloads(session);
    const begun = new Promise<string>((resolve) =>
      session.on("Browser.downloadWillBegin", ({ guid }) => resolve(guid)),
    );
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "/download";
      link.download = "draft.txt";
      link.click();
    });
    const guid = await begun;
    expect((await close(await listed("downloading"))).stayed).toBe("transfer");
    await session.send("Browser.cancelDownload", { guid });
  } finally {
    await page.close();
    await guard.close();
  }
});

test("an unchanged page with an existing editor can close", async () => {
  const page = await open("existing");
  const guard = await open("other");
  try {
    expect((await close(await listed("existing"))).stayed).toBe(null);
  } finally {
    await page.close();
    await guard.close();
  }
});

test("a page whose fields hold the values Chrome gave them can close", async () => {
  const page = await open("untouched");
  const guard = await open("other");
  try {
    await page.evaluate(() => {
      for (const type of ["color", "range"]) {
        const field = document.createElement("input");
        field.type = type;
        document.body.append(field);
      }
    });
    expect((await close(await listed("untouched"))).stayed).toBe(null);
  } finally {
    await page.close();
    await guard.close();
  }
});

test("a colour the owner chose stays", async () => {
  const page = await open("chosen");
  const guard = await open("other");
  try {
    await page.evaluate(() => {
      const field = document.createElement("input");
      field.type = "color";
      document.body.append(field);
      field.value = "#1a5fb4";
    });
    expect((await close(await listed("chosen"))).stayed).toBe("typed");
  } finally {
    await page.close();
    await guard.close();
  }
});

test("a tab with text caught by a custom editor stays", async () => {
  const page = await open("custom");
  const guard = await open("other");
  try {
    await page.evaluate(() => {
      const node = document.createElement("canvas");
      node.tabIndex = 1;
      node.addEventListener("keydown", (e) => {
        node.dataset.draft = e.key;
      });
      document.body.append(node);
      node.focus();
    });
    await page.keyboard.type("z");
    expect(await page.locator("canvas").getAttribute("data-draft")).toBe("z");
    expect((await close(await listed("custom"))).stayed).toBe("typed");
  } finally {
    await page.close();
    await guard.close();
  }
});

test("media inspection refuses page code with side effects", async () => {
  const page = await open("timer");
  const guard = await open("other");
  try {
    const session = await page.context().newCDPSession(page);
    await session.send("Runtime.evaluate", {
      expression:
        'const original=Array.prototype.some; Array.prototype.some=function(...args){document.querySelector("input").value="changed";return original.apply(this,args)}',
    });
    expect((await close(await listed("timer"))).stayed).toBe("unknown");
  } finally {
    await page.close();
    await guard.close();
  }
});

test("a custom editor inside another site's renderer is protected", async () => {
  const parent = await open("iframe"),
    guard = await open("other");
  try {
    const foreign = "https://192.0.2.12/";
    await parent.route(foreign, (r) =>
      r.fulfill({
        contentType: "text/html",
        body: '<canvas tabindex="0" onkeydown="this.dataset.draft=event.key"></canvas>',
      }),
    );
    await parent.evaluate((url) => {
      const frame = document.createElement("iframe");
      frame.src = url;
      document.body.append(frame);
    }, foreign);
    const editor = parent.frameLocator("iframe").locator("canvas");
    await editor.waitFor();
    const tab = await listed("iframe");
    await editor.press("z");
    expect(await editor.getAttribute("data-draft")).toBe("z");
    expect((await close(tab)).stayed).toBe("typed");
  } finally {
    await parent.close();
    await guard.close();
  }
});

test("a live stream stays even if its tracks were never read", async () => {
  const page = await open("stream"),
    guard = await open("other");
  try {
    const session = await page.context().newCDPSession(page);
    const stream = await session.send("Runtime.evaluate", {
      expression: 'window.stream=document.createElement("canvas").captureStream();stream.active',
      returnByValue: true,
    });
    expect(stream.result.value).toBe(true);
    expect((await close(await listed("stream"))).stayed).toBe("in_use");
  } finally {
    await page.close();
    await guard.close();
  }
});

test("a native personal tab opened by hand never becomes a screen", async () => {
  const context = await harness.deps.manager.ensureContext("owner");
  const page = await context.newPage();
  try {
    await page.goto(new URL("manual", site.url).href);
    const before = await listed("manual");
    await page.locator("input").fill("personal");
    expect((await close(before)).stayed).toBe("typed");
    expect(harness.deps.manager.screens?.list()).toEqual([]);
  } finally {
    await page.close();
  }
});

test("open starts a new owner browser after it was shut down, and agents can use it again", async () => {
  await harness.deps.manager.ownerContext?.close();
  const page = await open("back");
  expect((await list()).map((t) => t.title)).toEqual(["back"]);
  expect((await harness.deps.manager.openTab("stdio", "owner")).browser).toBe("owner");
  await page.close();
});
