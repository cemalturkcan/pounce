import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { z } from "zod";
import { PACKAGE_DIR } from "../src/config/version.ts";
import {
  encodeMessage,
  fromServer,
  fromTurp,
  PROTOCOL_VERSION,
  serverReader,
  type ServerMessage,
  type TurpMessage,
} from "../src/screens/messages.ts";
import { repeatUntil } from "../src/shared/async.ts";
import { parseJsonOrThrow } from "../src/shared/decode.ts";
import { type McpHarness, useMcpHarness } from "../tests/mcpHarness.ts";
import { connectPeer, type Peer, serveScreens, takeTab } from "./screens-peer.ts";

const SAMPLES = path.join(PACKAGE_DIR, "tests", "screens-socket");
const SHOP = "https://shop.example/";
const NEWS = "https://news.example/";
const NEVER_SAID = "server-error-not_there_yet.json";

const bytes = z
  .base64()
  .transform((text) => new Uint8Array(Buffer.from(text, "base64")))
  .default(new Uint8Array());
const fromEither = z.discriminatedUnion("from", [
  z.strictObject({ from: z.literal("turp"), message: fromTurp, bytes }),
  z.strictObject({ from: z.literal("server"), message: fromServer, bytes }),
]);
const samples = readdirSync(SAMPLES).map((file) => ({
  file,
  sample: parseJsonOrThrow(readFileSync(path.join(SAMPLES, file), "utf8"), fromEither),
}));
const requests = samples.flatMap(({ file, sample }) =>
  sample.from === "turp" && sample.message.kind !== "hello"
    ? [{ file, message: sample.message, bytes: sample.bytes }]
    : [],
);
const answers = samples.flatMap(({ file, sample }) =>
  sample.from === "server" ? [{ file, message: sample.message }] : [],
);
const confirmed = (file: string) =>
  file.startsWith("server-done-") && !file.startsWith("server-done-owner_close");

const quiet = useMcpHarness({ name: "samples" });
const headed = useMcpHarness({ name: "samples-headed", env: { WEB_AGENT_HEADLESS: "false" } });
const stops: ((() => void) | undefined)[] = [];
const peers = new Set<Peer>();
const surroundings = { ...process.env };
let site: Bun.Server<undefined>;
let release = Promise.withResolvers<void>();
let last = 100;
const next = () => (last += 1);

const PAGE = `<!doctype html><title>Shop</title><meta charset="utf-8">
<style>body{height:4000px}</style><p id="account">Signed in as Ada</p>
<textarea id="text">Çay, 2 kg</textarea><input id="password" type="password">
<button id="prompt" onclick="prompt('Your name?', 'Ada')">Name</button>
<input id="file" type="file" accept="image/*,.pdf">
<select id="list"><option>Small</option><optgroup label="More"><option>Large</option></optgroup></select>
<input id="date" type="date" min="2026-01-01">
<button id="show" onclick="document.getElementById('date').showPicker()">Pick a day</button>
<input id="colour" type="color">
<button id="camera" onclick="navigator.mediaDevices.getUserMedia({video:true,audio:true}).catch(()=>{})">Camera</button>
<button id="passkey" onclick="navigator.credentials.get({publicKey:{challenge:new Uint8Array(16),userVerification:'discouraged'}}).catch(()=>{})">Passkey</button>
<a id="app" href="zoommtg://zoom.example/join?confno=1">Join</a>
<a id="quick" href="/quick">Quick file</a><a id="slow" href="/slow">Slow file</a>`;
const html = { headers: { "content-type": "text/html" } };
const attachment = {
  headers: {
    "content-type": "application/octet-stream",
    "content-disposition": 'attachment; filename="invoice.pdf"',
  },
};

beforeAll(async () => {
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/quick") return new Response("quick bytes", attachment);
      if (pathname !== "/slow") return new Response(PAGE, html);
      const { promise } = release;
      const slow = new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array(4096));
          await promise;
          controller.close();
        },
      });
      return new Response(slow, attachment);
    },
  });
  Object.assign(process.env, {
    PULSE_SERVER: `unix:${headed.workDir}/no-sound`,
    PIPEWIRE_RUNTIME_DIR: `${headed.workDir}/no-sound`,
  });
  stops.push(await serveScreens(quiet), await serveScreens(headed));
});

afterEach(async () => {
  release.resolve();
  release = Promise.withResolvers();
  for (const peer of peers) peer.socket.destroy();
  peers.clear();
  await Promise.all(
    [quiet, headed].flatMap(({ deps: { manager } }) =>
      manager
        .listTabs()
        .filter((tab) => tab.screen)
        .map((tab) => manager.closeTab(tab.id, { reason: "turp" }).catch(() => undefined)),
    ),
  );
  await Promise.all((quiet.deps.manager.ownerContext?.pages() ?? []).map(closePersonal));
});

afterAll(async () => {
  for (const stop of stops) stop?.();
  await site.stop(true);
  process.env = surroundings;
});

const closePersonal = (page: Page) => (page.url().startsWith("about:") ? undefined : page.close());

async function connect(harness: McpHarness = quiet) {
  const peer = await connectPeer(harness);
  peers.add(peer);
  return peer;
}

const routed = new WeakSet<BrowserContext>();
async function route(context: BrowserContext) {
  if (routed.has(context)) return;
  routed.add(context);
  await context.route(/^https:\/\/\w+\.example\/|^http:\/\/127\.0\.0\.1:5173\//, (request) =>
    request.fulfill({ contentType: "text/html", body: PAGE }),
  );
}

async function open(harness: McpHarness = quiet, session = "stdio") {
  const { manager } = harness.deps;
  await route(await manager.ensureContext());
  const peer = await connect(harness);
  const target = await manager.openTab(session);
  await target.page.goto(SHOP);
  return { peer, target, page: target.page, tab: target.id };
}

async function openLocal() {
  const address = site.url.href;
  const { manager } = quiet.deps;
  const peer = await connect();
  const { page, id: tab } = await manager.openTab("stdio", "agents", "agent", { address });
  await page.goto(address);
  return { peer, page, tab };
}

async function held(harness: McpHarness = quiet) {
  const opened = await open(harness);
  return { ...opened, hold: await takeTab(opened.peer, opened.tab, next()) };
}

type Watch = Extract<TurpMessage, { kind: "watch" }>;
async function watched(harness: McpHarness, change: Partial<Watch> = {}) {
  const opened = await held(harness);
  const { peer, tab } = opened;
  const view = change.view ?? 90;
  peer.send({
    kind: "watch",
    id: next(),
    tab,
    surface: "page",
    format: "png",
    width: null,
    ...change,
    view,
  });
  const picture = await peer.next((m) => m.kind === "picture" && m.view === view);
  if (picture.kind !== "picture") throw new Error(JSON.stringify(picture));
  return { ...opened, document: picture.document, picture };
}

type Asks = Extract<ServerMessage, { kind: "asks" }>;
async function asked(type: Asks["asks"]["type"], button: string) {
  const opened = await held();
  const { peer, page, tab, hold } = opened;
  void page.click(button).catch(() => undefined);
  const message = await peer.next((m) => m.kind === "asks" && m.asks.type === type);
  if (message.kind !== "asks") throw new Error(JSON.stringify(message));
  return { ...opened, change: { tab, hold, ask: message.ask } };
}

type State = Extract<ServerMessage, { kind: "download" }>["state"];
async function downloading(link: string, state: State) {
  const opened = await openLocal();
  await opened.page.click(link);
  const message = await opened.peer.next((m) => m.kind === "download" && m.state === state);
  if (message.kind !== "download") throw new Error(JSON.stringify(message));
  return { ...opened, download: message.download };
}

async function personal(address: string) {
  const { manager } = quiet.deps;
  const context = await manager.ensurePersonalContext();
  await route(context);
  const peer = await connect();
  async function visit(url: string) {
    const id = next();
    peer.send({ kind: "owner_open", id, address: url });
    expect(await peer.done(id)).toMatchObject({ to: "owner_open" });
    const page = context.pages().find((one) => one.url() === url);
    if (!page) throw new Error("No personal page");
    await page.waitForLoadState();
    return page;
  }
  const page = await visit(address);
  await visit(`${NEWS}front`);
  const id = next();
  peer.send({ kind: "owner_list", id });
  const listed = await peer.done(id);
  if (listed.kind !== "done" || listed.to !== "owner_list") throw new Error("No list");
  const tab = listed.tabs.find((one) => one.address === address);
  if (!tab) throw new Error("Not listed");
  return { peer, page, tab };
}

type Change = Partial<
  Record<"tab" | "document" | "download", string> & Record<"hold" | "ask" | "window", number>
> & { answer?: Extract<TurpMessage, { kind: "answer" }>["answer"] };
type Prepared = { peer: Peer; change?: Change };
const onTab = async (harness: McpHarness = quiet): Promise<Prepared> => {
  const { peer, tab } = await open(harness);
  return { peer, change: { tab } };
};
const onHeld = async (): Promise<Prepared> => {
  const { peer, tab, hold } = await held();
  return { peer, change: { tab, hold } };
};
const onPersonal = async (): Promise<Prepared> => {
  const { peer, tab } = await personal(`${NEWS}today?page=2`);
  return { peer, change: { tab: tab.id } };
};
const onView = async (view: number): Promise<Prepared> => {
  const { peer } = await watched(quiet, { view });
  return { peer };
};
const onPicture = async (harness: McpHarness = quiet, change: Partial<Watch> = {}) => {
  const { peer, page, tab, hold, document } = await watched(harness, change);
  await page.focus("#text");
  return { peer, change: { tab, hold, document } };
};
const nothing = async (): Promise<Prepared> => ({ peer: await connect() });

const preparations = {
  "turp-answer-colour.json": () => asked("colour", "#colour"),
  "turp-answer-date.json": () => asked("date", "#show"),
  "turp-answer-dialog.json": () => asked("dialog", "#prompt"),
  "turp-answer-file.json": async () => {
    const photo = path.join(quiet.workDir, "photo.jpg");
    await writeFile(photo, "photo");
    const { peer, change } = await asked("file", "#file");
    return { peer, change: { ...change, answer: { type: "file" as const, paths: [photo] } } };
  },
  "turp-answer-list.json": () => asked("list", "#list"),
  "turp-cancel_download.json": async () => {
    const { peer, download } = await downloading("#slow", "running");
    return { peer, change: { download } };
  },
  "turp-close.json": onTab,
  "turp-collect_download.json": async () => {
    const { peer, download } = await downloading("#quick", "complete");
    return { peer, change: { download } };
  },
  "turp-copy.json": async () => {
    const { peer, page, tab, hold } = await held();
    await page.locator("#text").selectText();
    return { peer, change: { tab, hold } };
  },
  "turp-shows.json": nothing,
  "turp-draw-html.json": nothing,
  "turp-draw-image.json": nothing,
  "turp-draw-report.json": nothing,
  "turp-draw-svg.json": nothing,
  "turp-expect-address.json": onTab,
  "turp-expect-text.json": onTab,
  "turp-fit-back.json": onHeld,
  "turp-fit.json": onHeld,
  "turp-forget.json": async () => {
    const { peer, tab } = await open();
    const when = { type: "text", text: "never there" } as const;
    const id = next();
    peer.send({ kind: "expect", id, tab, question: "q-17", when });
    await peer.done(id);
    return { peer };
  },
  "turp-give.json": onHeld,
  "turp-go.json": async () => {
    const { peer, page, tab, hold } = await held();
    await page.goto(`${SHOP}cart`);
    return { peer, change: { tab, hold } };
  },
  "turp-input-key.json": onPicture,
  "turp-input-pointer.json": onPicture,
  "turp-input-text.json": onPicture,
  "turp-input-wheel.json": () => onPicture(headed, { surface: "window" }),
  "turp-keep.json": onTab,
  "turp-listen.json": () => onTab(headed),
  "turp-move.json": async () => {
    const { peer, tab } = await open(quiet, "ended-job");
    peer.send({ kind: "keep", id: next(), tab, kept: true });
    await peer.next((m) => m.kind === "changed" && m.tab.kept);
    return { peer, change: { tab } };
  },
  "turp-open.json": async () => {
    await route(await quiet.deps.manager.ensureContext());
    return nothing();
  },
  "turp-owner_close.json": onPersonal,
  "turp-owner_front.json": onPersonal,
  "turp-owner_list.json": onPersonal,
  "turp-owner_move.json": async () => {
    const { peer, tab } = await personal(`${NEWS}today?page=2`);
    return { peer, change: { tab: tab.id, window: tab.window } };
  },
  "turp-owner_open.json": async () => {
    await route(await quiet.deps.manager.ensurePersonalContext());
    return nothing();
  },
  "turp-secret.json": onTab,
  "turp-take.json": onTab,
  "turp-unwatch.json": () => onView(2),
  "turp-watch-page.json": onTab,
  "turp-watch-small.json": onTab,
  "turp-watch-window.json": () => onTab(headed),
  "turp-whole.json": () => onView(3),
};
const prepare = new Map<string, () => Promise<Prepared>>(Object.entries(preparations));

test("every request of the samples is prepared", () => {
  expect([...prepare.keys()].toSorted()).toEqual(requests.map(({ file }) => file).toSorted());
});

test.each(requests)(
  "the request of $file is confirmed",
  async ({ file, message, bytes: content }) => {
    const ready = await prepare.get(file)?.();
    if (!ready) throw new Error("Not prepared");
    const { peer, change } = ready;
    const asAsked = Object.fromEntries(
      Object.entries(change ?? {}).filter(([field]) => field in message),
    );
    const live = fromTurp.parse({ ...message, ...asAsked });
    peer.socket.write(encodeMessage(live, content));
    const answer = await peer.done(message.id);
    const sample = answers.find((one) => one.file === `server-done-${message.kind}.json`);
    expect(answer).toMatchObject({ kind: "done", id: message.id, to: message.kind });
    expect(Object.keys(answer).toSorted()).toEqual(Object.keys(sample?.message ?? {}).toSorted());
  },
  60_000,
);

function meaning(message: ServerMessage) {
  switch (message.kind) {
    case "asks":
      return [message.kind, message.asks.type];
    case "changed":
      return [message.kind, message.tab.holder?.state, message.tab.secret];
    case "closed":
      return [message.kind, message.reason];
    case "done":
      return [message.kind, message.to, "stayed" in message ? message.stayed : undefined];
    case "download":
      return [message.kind, message.state];
    case "error":
      return [message.kind, message.code, message.id === null];
    case "opened":
      return [message.kind, message.tab.opened.by];
    case "picture":
      return [message.kind, message.format, message.whole];
    case "silent":
      return [message.kind, message.reason, message.last === null];
    case "tabs":
      return [message.kind, message.tabs.length > 0];
    default:
      return [message.kind];
  }
}

function raw(json: string) {
  const text = Buffer.from(json);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(4 + text.length, 0);
  head.writeUInt32BE(text.length, 4);
  return Buffer.concat([head, text]);
}

async function says(json: string) {
  const peer = await connect();
  peer.socket.write(raw(json));
  return peer;
}

type Unnumbered<Message> = Message extends { id: number } ? Omit<Message, "id"> : never;
async function told(message: Unnumbered<TurpMessage>, harness: McpHarness = quiet) {
  const peer = await connect(harness);
  peer.send(fromTurp.parse({ ...message, id: next() }));
  return peer;
}

async function closing(reason: (page: Page) => Promise<void>, address = `${NEWS}today`) {
  const { peer, page, tab } = await personal(address);
  await reason(page);
  peer.send({ kind: "owner_close", id: next(), tab: tab.id, address: tab.address });
  return peer;
}

async function taking() {
  const { peer, page, tab } = await open();
  const working = quiet.call("evaluate", {
    tab,
    expression:
      'new Promise((resolve) => { document.title = "Busy"; addEventListener("release", () => resolve(1), { once: true }); })',
  });
  await page.waitForFunction(() => document.title === "Busy");
  peer.send({ kind: "take", id: next(), tab });
  await peer.state(tab, "taking");
  return { peer, page, tab, ended: working };
}

async function popup(harness: McpHarness = quiet) {
  const opened = await open(harness);
  const child = opened.page.waitForEvent("popup");
  await opened.page.evaluate(() => void window.open("about:blank"));
  return { ...opened, child: await child };
}

async function capturing(change: Partial<Watch>, ended?: Error) {
  const context = await quiet.deps.manager.ensureContext();
  const attach = context.newCDPSession.bind(context);
  const sessions: CDPSession[] = [];
  const monitor = spyOn(context, "newCDPSession").mockImplementation(async (page) => {
    const session = await attach(page);
    sessions.push(session);
    const send = session.send.bind(session);
    if (ended)
      spyOn(session, "send").mockImplementation((method, params) =>
        method === "Page.startScreencast" ? Promise.reject(ended) : send(method, params),
      );
    return session;
  });
  const { peer, tab } = await open();
  peer.send({
    kind: "watch",
    id: next(),
    view: 1,
    tab,
    surface: "page",
    format: "png",
    width: null,
    ...change,
  });
  await peer.next((m) => m.kind === "picture" || m.kind === "silent");
  monitor.mockRestore();
  return { peer, detach: () => Promise.all(sessions.map((session) => session.detach())) };
}

const press = (button: string, type: Asks["asks"]["type"]) => async () =>
  (await asked(type, button)).peer;
const picture = (format: Watch["format"]) => async () => (await watched(quiet, { format })).peer;

const provocations = {
  "server-asked.json": async () => {
    const { peer, change } = await asked("dialog", "#prompt");
    const answer = { type: "dialog", accept: true, text: "Ada" } as const;
    peer.send({ kind: "answer", id: next(), ...change, answer });
    return peer;
  },
  "server-asks-app.json": press("#app", "app"),
  "server-asks-colour.json": press("#colour", "colour"),
  "server-asks-date.json": press("#show", "date"),
  "server-asks-dialog.json": press("#prompt", "dialog"),
  "server-asks-file.json": press("#file", "file"),
  "server-asks-list.json": press("#list", "list"),
  "server-asks-passkey.json": async () => {
    const { peer, page } = await open();
    const devtools = await page.context().newCDPSession(page);
    await devtools.send("WebAuthn.enable", { enableUI: false });
    await page.click("#passkey");
    return peer;
  },
  "server-asks-permission.json": press("#camera", "permission"),
  "server-changed-held.json": async () => (await held()).peer,
  "server-changed-secret.json": async () => {
    const { peer, tab } = await held();
    peer.send({ kind: "secret", id: next(), tab });
    return peer;
  },
  "server-changed-taking.json": async () => {
    const { peer, page, ended } = await taking();
    await page.evaluate(() => dispatchEvent(new Event("release")));
    await ended;
    return peer;
  },
  "server-closed-agent.json": async () => {
    const { peer, tab } = await open();
    await quiet.ok("tabs", { close: [tab] });
    return peer;
  },
  "server-closed-browser_ended.json": async () => {
    const { peer } = await open();
    await (await quiet.deps.manager.ensureContext()).close();
    return peer;
  },
  "server-closed-crashed.json": async () => {
    const { peer, page } = await open();
    void page.goto("chrome://kill").catch(() => undefined);
    return peer;
  },
  "server-closed-owner.json": async () => {
    const {
      peer,
      tab,
      hold,
      document,
      picture: seen,
    } = await watched(headed, {
      surface: "window",
    });
    for (const [number, phase] of (["down", "up"] as const).entries())
      peer.send({
        kind: "input",
        id: next(),
        tab,
        hold,
        document,
        number: number + 1,
        surface: "window",
        action: {
          type: "pointer",
          phase,
          x: 256 / seen.width,
          y: 20 / seen.height,
          button: "left",
          clicks: 1,
          modifiers: [],
        },
      });
    return peer;
  },
  "server-closed-page.json": async () => {
    const { peer, child } = await popup();
    await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
    void child.evaluate(() => window.close()).catch(() => undefined);
    return peer;
  },
  "server-closed-session_ended.json": async () => {
    const { peer } = await open(quiet, "job");
    await quiet.deps.manager.endTabsOf("job");
    return peer;
  },
  "server-closed-turp.json": async () => {
    const { peer, tab } = await open();
    peer.send({ kind: "close", id: next(), tab });
    return peer;
  },
  "server-done-owner_close.json": () => closing(async () => {}),
  "server-done-owner_close-changed.json": () =>
    closing(async (page) => {
      await page.goto(`${NEWS}other`);
    }),
  "server-done-owner_close-in_use.json": () => closing((page) => page.bringToFront()),
  "server-done-owner_close-transfer.json": () =>
    closing((page) =>
      page.setInputFiles("#file", {
        name: "photo.jpg",
        mimeType: "image/jpeg",
        buffer: Buffer.from("photo"),
      }),
    ),
  "server-done-owner_close-typed.json": () => closing((page) => page.fill("#text", "draft")),
  "server-done-owner_close-unknown.json": () =>
    closing(async (page) => {
      const devtools = await page.context().newCDPSession(page);
      await devtools.send("Runtime.evaluate", {
        expression:
          "const some = Array.prototype.some; Array.prototype.some = function (...args) { document.title = 'read'; return some.apply(this, args); }",
      });
    }),
  "server-download-broken.json": async () => {
    const { peer, tab } = await downloading("#slow", "running");
    peer.send({ kind: "close", id: next(), tab });
    return peer;
  },
  "server-download-cancelled.json": async () => {
    const { peer, download } = await downloading("#slow", "running");
    peer.send({ kind: "cancel_download", id: next(), download });
    return peer;
  },
  "server-download-complete.json": async () => (await downloading("#quick", "complete")).peer,
  "server-download-running.json": async () => (await downloading("#slow", "running")).peer,
  "server-error-browser_ended.json": () => told({ kind: "owner_list" }, headed),
  "server-error-cancelled.json": async () => {
    const { peer, page, tab, ended } = await taking();
    peer.send({ kind: "give", id: next(), tab });
    await peer.next((m) => m.kind === "error");
    await page.evaluate(() => dispatchEvent(new Event("release")));
    await ended;
    return peer;
  },
  "server-error-download_complete.json": async () => {
    const { peer, download } = await downloading("#quick", "complete");
    peer.send({ kind: "cancel_download", id: next(), download });
    return peer;
  },
  "server-error-failed.json": async () => {
    const peer = await connect();
    const mark = { type: "lines", from: 90, to: 91 } as const;
    peer.socket.write(
      encodeMessage(
        {
          kind: "draw",
          id: next(),
          content: "html",
          width: 640,
          height: null,
          part: "close",
          mark,
        },
        Buffer.from('<p data-source="1-2">One</p>'),
      ),
    );
    return peer;
  },
  "server-error-invalid.json": () => says('{"kind"'),
  "server-error-refused.json": () =>
    told({ kind: "open", session: "stdio", browser: "owner", address: "http://localhost/" }),
  "server-error-secret.json": async () => {
    const { peer, tab } = await open();
    peer.send({ kind: "secret", id: next(), tab });
    peer.send({ kind: "give", id: next(), tab });
    return peer;
  },
  "server-error-stale.json": async () => {
    const { peer, tab, hold } = await held();
    peer.send({ kind: "fit", id: next(), tab, hold: hold + 1, size: null });
    return peer;
  },
  "server-error-unknown_download.json": () => told({ kind: "collect_download", download: "d0" }),
  "server-error-unknown_kind.json": () => says('{"kind":"dance","id":9}'),
  "server-error-unknown_session.json": () =>
    told({ kind: "open", session: "ended-job", browser: "agents", address: SHOP }),
  "server-error-unknown_tab.json": () => told({ kind: "take", tab: "t0" }),
  "server-error-unknown_view.json": () => told({ kind: "unwatch", view: 99 }),
  "server-error-version.json": async () => {
    const { screens } = quiet.deps.manager;
    if (!screens) throw new Error("No socket");
    const socket = createConnection(screens.path);
    const reader = serverReader();
    const seen: ServerMessage[] = [];
    socket.on("data", (data: Buffer) => {
      for (const one of reader.push(data)) if (!one.refusal) seen.push(one.message);
    });
    socket.write(encodeMessage({ kind: "hello", version: PROTOCOL_VERSION + 1 }));
    return { seen };
  },
  "server-front.json": async () => {
    const { peer, page } = await watched(headed, { surface: "window" });
    await page.evaluate(() => void window.open("about:blank"));
    return peer;
  },
  "server-happened.json": async () => {
    const { peer, tab } = await open();
    const when = { type: "text", text: "Signed in as Ada" } as const;
    peer.send({ kind: "expect", id: next(), tab, question: "q-17", when });
    return peer;
  },
  "server-hello.json": () => connect(),
  "server-opened.json": async () => (await popup()).peer,
  "server-picture-h264.json": picture("h264"),
  "server-picture-h264-next.json": async () => {
    const { peer, page } = await watched(quiet, { format: "h264" });
    await page.evaluate(() => {
      document.body.style.background = "green";
    });
    return peer;
  },
  "server-picture-jpeg.json": picture("jpeg"),
  "server-picture-png.json": picture("png"),
  "server-silent-protected.json": async () =>
    (await capturing({}, new Error("Capture is not allowed."))).peer,
  "server-silent-source.json": async () => {
    const { peer, detach } = await capturing({});
    await detach();
    return peer;
  },
  "server-sound.json": async () => {
    const { peer, tab } = await open(headed);
    peer.send({ kind: "listen", id: next(), tab, on: true });
    return peer;
  },
  "server-tabs.json": async () => {
    await open();
    return connect();
  },
  "server-tabs-none.json": () => connect(),
  "server-typed.json": async () => {
    const { peer, page, tab, hold, document } = await watched(quiet);
    await page.focus("#password");
    const action = { type: "text", text: "hunter2" } as const;
    peer.send({
      kind: "input",
      id: next(),
      tab,
      hold,
      document,
      number: 1,
      surface: "page",
      action,
    });
    return peer;
  },
};

const scenes = new Map<string, () => Promise<Pick<Peer, "seen">>>(Object.entries(provocations));
const provoked = answers.filter(({ file }) => !confirmed(file) && file !== NEVER_SAID);

test("every message of the samples is provoked", () => {
  expect([...scenes.keys()].toSorted()).toEqual(provoked.map(({ file }) => file).toSorted());
});

test.each(provoked)(
  "the message of $file is sent",
  async ({ file, message }) => {
    const peer = await scenes.get(file)?.();
    if (!peer) throw new Error("Not provoked");
    const wanted = JSON.stringify(meaning(message));
    const sent = () => peer.seen.map((one) => JSON.stringify(meaning(one)));
    await repeatUntil(async () => sent().includes(wanted) || undefined, {
      delayMs: () => 50,
      giveUp: (made) => made >= 400,
    });
    expect(sent()).toContain(wanted);
  },
  60_000,
);
