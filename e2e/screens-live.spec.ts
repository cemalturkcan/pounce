import { inSequence } from "../src/shared/async.ts";
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { createConnection, type Socket } from "node:net";
import { jpegSize } from "../src/browser/recording.ts";
import {
  encodeMessage,
  PROTOCOL_VERSION,
  serverReader,
  type ServerMessage,
  type TurpMessage,
} from "../src/screens/messages.ts";
import type { RequestOf } from "../src/screens/request.ts";
import { startScreens } from "../src/screens/socket.ts";
import type { Page } from "playwright-core";
import { decodePng } from "../src/visual/png.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";

const harness = useMcpHarness({ name: "live" });
let stop: (() => void) | undefined;
const connections = new Set<Socket>();

beforeAll(async () => {
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = harness.workDir;
  try {
    stop = await startScreens(harness.deps.manager, () => true);
  } finally {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
  }
});
afterEach(async () => {
  for (const socket of connections) socket.destroy();
  connections.clear();
  const manager = harness.deps.manager;
  await Promise.all(manager.listTabs().map((tab) => manager.closeTab(tab.id, { reason: "turp" })));
});
afterAll(() => stop?.());

type Picture = Extract<ServerMessage, { kind: "picture" }>;
type Action = RequestOf<"input">["action"];
type RequestOfInput = Omit<RequestOf<"input">, "id">;
type Command =
  | Omit<RequestOf<"watch">, "id">
  | Omit<RequestOf<"whole" | "unwatch">, "id">
  | Omit<RequestOf<"take" | "give">, "id">
  | Omit<RequestOf<"input">, "id">
  | Omit<RequestOf<"copy">, "id">
  | Omit<RequestOf<"go">, "id">;
async function connect() {
  const { screens } = harness.deps.manager;
  if (!screens) throw new Error("No socket");
  const socket = createConnection(screens.path);
  connections.add(socket);
  const reader = serverReader();
  const frames: { message: Picture; bytes: Buffer }[] = [];
  let changed = Promise.withResolvers<void>();
  const queue = new ReadableStream<ServerMessage>({
    start(controller) {
      socket.on("data", (data: Buffer) => {
        for (const item of reader.push(data)) {
          if (item.refusal) throw new Error(item.refusal.message);
          if (item.message.kind === "picture") {
            frames.push({ message: item.message, bytes: Buffer.from(item.bytes) });
            changed.resolve();
            changed = Promise.withResolvers<void>();
          } else controller.enqueue(item.message);
        }
      });
      socket.on("close", () => controller.close());
    },
  }).getReader();
  function send(message: TurpMessage) {
    socket.write(encodeMessage(message));
  }
  async function next(accept: (message: ServerMessage) => boolean): Promise<ServerMessage> {
    const { value } = await queue.read();
    if (!value) throw new Error("Connection closed");
    return accept(value) ? value : next(accept);
  }
  send({ kind: "hello", version: PROTOCOL_VERSION });
  await next((m) => m.kind === "tabs");
  let id = 0;
  function request(command: Command) {
    const seq = ++id;
    send({ ...command, id: seq });
    return next((m) => (m.kind === "done" || m.kind === "error") && m.id === seq);
  }
  async function done(command: Command) {
    const answer = await request(command);
    expect(answer).toMatchObject({ kind: "done", to: command.kind });
    if (answer.kind !== "done") throw new Error("No confirmation");
    return answer;
  }
  async function frame(view = 1, number = 1): Promise<{ message: Picture; bytes: Buffer }> {
    const found = frames.find((f) => f.message.view === view && f.message.number >= number);
    if (found) return found;
    await changed.promise;
    return frame(view, number);
  }
  async function watch(
    tab: string,
    format: Picture["format"] = "png",
    width: number | null = null,
    view = 1,
  ) {
    for (let i = frames.length - 1; i >= 0; --i)
      if (frames[i]?.message.view === view) frames.splice(i, 1);
    await done({ kind: "watch", tab, view, surface: "page", format, width });
    return frame(view);
  }
  return { request, done, frame, frames, watch, socket, next };
}

async function open() {
  const peer = await connect();
  const target = await harness.deps.manager.openTab("stdio");
  const { page, id: tab } = target;
  await page.setViewportSize({ width: 640, height: 400 });
  await page.setContent(
    "<style>body {background:#5a29e3;} textarea {position:fixed; inset:25%;width:50%;height:50%}</style>Live<textarea></textarea>",
  );
  return { peer, target, tab, page };
}

async function held() {
  const opened = await open();
  const { peer, tab } = opened;
  const {
    message: { document },
  } = await peer.watch(tab);
  const confirmation = await peer.done({ kind: "take", tab });
  if (!("hold" in confirmation)) throw new Error("No hold");
  const { hold } = confirmation;
  let number = 0;
  function command(action: RequestOf<"input">["action"]) {
    return {
      kind: "input",
      tab,
      hold,
      number: ++number,
      surface: "page",
      document,
      action,
    } as const;
  }
  const input = (action: RequestOf<"input">["action"]) => peer.done(command(action));
  return { ...opened, input, hold, command };
}

test("the first unscaled PNG has exactly the pixels of a page screenshot", async () => {
  const { page, peer, tab, target } = await open();
  await page.setViewportSize({ width: 641, height: 399 });
  const original = await decodePng(await page.screenshot());
  const { message, bytes } = await peer.watch(tab);
  expect(message).toMatchObject({
    format: "png",
    whole: true,
    number: 1,
    document: target.screen?.document,
    tab,
    width: original.width,
    height: original.height,
  });
  expect(Buffer.from((await decodePng(bytes)).data).equals(original.data)).toBe(true);
});

test("a changed thumbnail arrives as a sized JPEG at most once a second", async () => {
  const { page, peer, tab } = await open();
  const first = await peer.watch(tab, "jpeg", 160);
  expect(jpegSize(first.bytes)).toEqual({ width: 160, height: 100 });
  await page.evaluate(() => {
    document.body.style.background = "red";
  });
  const second = await peer.frame(1, 2);
  expect(second.message.time - first.message.time).toBeGreaterThanOrEqual(1000);
  expect(second.bytes.equals(first.bytes)).toBe(false);
});

test("whole sends a fresh Annex B random access picture on a still page", async () => {
  const { page, peer, tab } = await open();
  const first = await peer.watch(tab, "h264");
  expect(first.message).toMatchObject({
    format: "h264",
    codec: expect.stringMatching(/^avc1\.[a-f0-9]{6}$/i),
    whole: true,
  });
  await page.evaluate(() => {
    document.querySelector("textarea")?.remove();
  });
  const second = await peer.frame(1, 2);
  await peer.done({ kind: "whole", view: 1 });
  const whole = await peer.frame(1, second.message.number + 1);
  expect(whole.message.whole).toBe(true);
  for (const frames of [[first, second], [whole]]) {
    const decoded = Bun.spawnSync(
      ["ffmpeg", "-loglevel", "error", "-f", "h264", "-i", "pipe:0", "-f", "framecrc", "pipe:1"],
      { stdin: Buffer.concat(frames.map((f) => f.bytes)) },
    );
    expect(decoded.stderr.toString()).toBe("");
    expect(decoded.stdout.toString().match(/^0,/gm)).toHaveLength(frames.length);
  }
});

test("H.264 of a page with odd sides has the size of the page and decodes to one that holds it", async () => {
  const { page, peer, tab } = await open();
  await page.setViewportSize({ width: 641, height: 399 });
  await page.screenshot();
  const { message, bytes } = await peer.watch(tab, "h264");
  const decoded = Bun.spawnSync(
    ["ffmpeg", "-loglevel", "error", "-f", "h264", "-i", "pipe:0", "-f", "framecrc", "pipe:1"],
    { stdin: bytes },
  );

  expect([message.width, message.height]).toEqual([641, 399]);
  expect(decoded.stdout.toString()).toContain("#dimensions 0: 642x400");
});

test("the first press focuses the field and committed Turkish text arrives whole", async () => {
  const { input, page } = await held();
  await inSequence(["down", "up"] as const, (phase) =>
    input({
      type: "pointer",
      phase,
      button: "left",
      clicks: 1,
      x: 0.5,
      y: 0.5,
      modifiers: [],
    }),
  );
  const text = "İğne Şışı Çözüğü";
  await input({ type: "text", text });
  expect(await page.locator("textarea").inputValue()).toBe(text);
});

test("replaying an input number after a new connection is stale", async () => {
  const { peer, tab, page, command } = await held();
  await page.locator("textarea").focus();
  const event = command({ type: "text", text: "once" });
  await peer.done(event);
  peer.socket.destroy();
  const other = await connect();
  await other.watch(tab);
  expect(await other.request(event)).toMatchObject({ kind: "error", code: "stale" });
  expect(await page.locator("textarea").inputValue()).toBe("once");
});

test("a fresh hold excludes input from the preceding holder", async () => {
  const { peer, tab, command } = await held();
  await peer.done({ kind: "take", tab });
  expect(await peer.request(command({ type: "text", text: "previous" }))).toMatchObject({
    kind: "error",
    code: "stale",
  });
});

test("a reload excludes input made on the previous document", async () => {
  const { peer, tab, hold, command } = await held();
  const event = command({ type: "text", text: "previous" });
  await peer.done({ kind: "go", tab, hold, to: "reload" });
  expect(await peer.request(event)).toMatchObject({ kind: "error", code: "stale" });
});

test("a wheel in CSS pixels keeps its modifiers", async () => {
  const { input, page } = await held();
  await page.evaluate(() =>
    window.addEventListener(
      "wheel",
      (ev) => (document.title = [ev.clientX, ev.clientY, ev.deltaX, ev.deltaY, ev.shiftKey].join()),
      { once: true },
    ),
  );
  await input({ type: "wheel", x: 0.25, y: 0.75, deltaX: -2, deltaY: 42, modifiers: ["shift"] });
  await page.waitForFunction(() => document.title.length > 0);
  expect(await page.title()).toBe("160,300,-2,42,true");
});

async function busyPage(page: Page) {
  await page.evaluate(() => {
    const taken = { mousemove: 0, wheel: 0, turned: 0, at: 0, pressed: 0 };
    const tell = (count = 0) => {
      const until = performance.now() + (count === 1 ? 300 : 0);
      while (performance.now() < until);
      document.title = JSON.stringify(taken);
    };
    window.addEventListener("mousemove", (ev) => {
      taken.at = ev.clientX;
      taken.mousemove++;
      tell(taken.mousemove);
    });
    window.addEventListener("wheel", (ev) => {
      taken.turned += ev.deltaY;
      taken.wheel++;
      tell(taken.wheel);
    });
    window.addEventListener("mousedown", (ev) => {
      taken.pressed = ev.clientX;
      tell();
    });
  });
}

function pointer(phase: "down" | "move" | "up", x: number, y = 0.1): Action {
  const button = phase === "move" ? "none" : "left";
  return { type: "pointer", phase, button, clicks: 1, x, y, modifiers: [] };
}

function sendAtOnce({ socket }: { socket: Socket }, commands: RequestOfInput[]) {
  for (const command of commands)
    socket.write(encodeMessage({ ...command, id: 1000 + command.number }));
}

test("moves a busy page has not taken yet reach it as one, before the press behind them", async () => {
  const { peer, page, command } = await held();
  await busyPage(page);
  const moves = Array.from({ length: 20 }, (_, i) => command(pointer("move", (i + 1) / 40)));
  sendAtOnce(peer, moves);
  await peer.done(command(pointer("down", 0.5)));
  await page.waitForFunction(() => document.title.includes('"at":320,"pressed":320'));
  expect(JSON.parse(await page.title()).mousemove).toBeLessThan(moves.length);
});

test("turns of the wheel a busy page has not taken yet reach it together and whole", async () => {
  const { peer, page, command } = await held();
  await busyPage(page);
  const wheel: Action = { type: "wheel", x: 0.5, y: 0.1, deltaX: 0, deltaY: 10, modifiers: [] };
  const turns = Array.from({ length: 20 }, () => command(wheel));
  sendAtOnce(peer, turns);
  await page.waitForFunction(() => document.title.includes('"turned":200'));
  expect(JSON.parse(await page.title()).wheel).toBeLessThan(turns.length);
});

test("text sent right behind a press goes to the field the press chose", async () => {
  const { peer, page, command } = await held();
  await page.evaluate(() => {
    addEventListener("mousedown", () => {
      const until = performance.now() + 200;
      while (performance.now() < until);
    });
  });
  const press = (["move", "down", "up"] as const).map((phase) => pointer(phase, 0.5, 0.5));
  sendAtOnce(peer, press.map(command));
  await peer.done(command({ type: "text", text: "chosen" }));
  expect(await page.locator("textarea").inputValue()).toBe("chosen");
});

test("loss of a connection releases its held keys and buttons", async () => {
  const { peer, page, input } = await held();
  await page.evaluate(() => {
    window.addEventListener("keyup", (ev) => (document.title += ev.key), { once: true });
    window.addEventListener("mouseup", (ev) => (document.title += ev.button), { once: true });
  });
  await input({
    type: "key",
    phase: "down",
    key: "Shift",
    code: "ShiftLeft",
    modifiers: ["shift"],
    repeat: false,
  });
  await input({
    type: "pointer",
    phase: "down",
    button: "left",
    clicks: 1,
    x: 0.5,
    y: 0.5,
    modifiers: ["shift"],
  });
  peer.socket.destroy();
  await page.waitForFunction(() => document.title.length >= 6);
  expect(await page.title()).toMatch(/^(0Shift|Shift0)$/);
});

test("editing keys and copy use the focused field's selection", async () => {
  const { page, input, peer, tab, hold } = await held();
  await page.locator("textarea").focus();
  await input({ type: "text", text: "abc" });
  await inSequence(["down", "up"] as const, (phase) =>
    input({
      type: "key",
      phase,
      key: "Backspace",
      code: "Backspace",
      modifiers: [],
      repeat: false,
    }),
  );
  await page.evaluate(() => document.querySelector("textarea")?.setSelectionRange(1, 2));
  expect(await peer.done({ kind: "copy", tab, hold })).toMatchObject({ text: "b" });
  expect(await page.locator("textarea").inputValue()).toBe("ab");
});

test("a mobile viewport gets a touch instead of a mouse press", async () => {
  const { tab, peer, page } = await open();
  await harness.ok("emulate", { tab, viewport: { width: 360, height: 600, mobile: true } });
  await page.evaluate(() =>
    window.addEventListener("pointerdown", (ev) => (document.title = ev.pointerType), {
      once: true,
    }),
  );
  const {
    message: { document: current },
  } = await peer.watch(tab);
  const answer = await peer.done({ kind: "take", tab });
  if (!("hold" in answer)) throw new Error("No hold");
  await peer.done({
    kind: "input",
    tab,
    document: current,
    surface: "page",
    hold: answer.hold,
    number: 1,
    action: {
      type: "pointer",
      phase: "down",
      button: "left",
      x: 0.5,
      y: 0.5,
      clicks: 1,
      modifiers: [],
    },
  });
  expect(await page.title()).toBe("touch");
});

test("a hidden view stays stopped through an ongoing page animation", async () => {
  const { tab, peer, page } = await open();
  await peer.watch(tab);
  await peer.done({ kind: "unwatch", view: 1 });
  await page.evaluate(() =>
    document.body
      .animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100, iterations: 2 })
      .finished.then(() => true),
  );
  expect(await peer.request({ kind: "whole", view: 1 })).toMatchObject({ code: "unknown_view" });
  expect(peer.frames).toHaveLength(1);
});

test("a still page has no second frame until explicitly refreshed", async () => {
  const { peer, tab, page } = await open();
  await page.screenshot();
  await peer.watch(tab);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(peer.frames.map((f) => f.message.format)).toEqual(["png"]);
  await peer.done({ kind: "whole", view: 1 });
  const second = await peer.frame(1, 2);
  expect(second.message).toMatchObject({ number: 2, format: "png" });
  expect(peer.frames).toHaveLength(2);
});

test("two H.264 viewers stay decodable after one asks for a whole picture", async () => {
  const { peer, tab, page } = await open();
  const other = await connect();
  await page.screenshot();
  await peer.watch(tab, "h264");
  await other.watch(tab, "h264");
  await other.done({ kind: "whole", view: 1 });
  await other.frame(1, 2);
  await page.evaluate(() => {
    document.body.style.background = "green";
  });
  const last = await other.frame(1, 3);
  const shared = await peer.frame(1, 4);
  expect(shared.bytes.equals(last.bytes)).toBe(true);
  expect(peer.frames.at(-2)?.message.whole).toBe(true);
});

test("nine of 300 tabs of seven sessions have live capture sessions, shared until the last viewer leaves", async () => {
  const { manager } = harness.deps;
  const tabs = await inSequence(
    Array.from({ length: 300 }, (_, i) => String(i % 7)),
    (owner) => manager.openTab(owner),
  );
  const peer = await connect();
  expect(tabs).toHaveLength(300);
  expect(new Set(tabs.map((t) => t.owner)).size).toBe(7);
  const context = await manager.ensureContext();
  const attach = context.newCDPSession.bind(context);
  const active = new Set<Awaited<ReturnType<typeof attach>>>();
  const monitor = spyOn(context, "newCDPSession").mockImplementation(async (page) => {
    const session = await attach(page);
    active.add(session);
    session.once("close", () => active.delete(session));
    return session;
  });
  try {
    const named = tabs.slice(0, 9);
    const current = await inSequence(named, ({ id }, i) => peer.watch(id, "jpeg", 160, i + 1));
    expect(current.map((f) => f.message.tab)).toEqual(named.map((t) => t.id));
    expect(active.size).toBe(9);
    const another = await connect();
    const before = tabs[0],
      next = tabs[9];
    if (!before || !next) throw new Error("Missing screen");
    await another.watch(before.id);
    expect(active.size).toBe(9);
    expect((await peer.watch(next.id, "jpeg", 160)).message).toMatchObject({
      number: 1,
      tab: next.id,
      whole: true,
    });
    expect(active.size).toBe(10);
    await another.done({ kind: "unwatch", view: 1 });
    await inSequence(named, (_, i) => peer.done({ kind: "unwatch", view: i + 1 }));
    await before.page.evaluate(() => (document.title = "still alive"));
    expect(active.size).toBe(0);
    expect(await before.page.title()).toBe("still alive");
  } finally {
    monitor.mockRestore();
  }
}, 120000);

test("a closed source reports the last picture and input resumes only with a new picture", async () => {
  const context = await harness.deps.manager.ensureContext();
  const attach = context.newCDPSession.bind(context);
  let capture: Awaited<ReturnType<typeof attach>> | undefined;
  const monitor = spyOn(context, "newCDPSession").mockImplementation(async (page) => {
    capture = await attach(page);
    return capture;
  });
  const { peer, tab, command } = await held();
  monitor.mockRestore();
  if (!capture) throw new Error("No source");
  await capture.detach();
  expect(await peer.next((m) => m.kind === "silent")).toMatchObject({
    view: 1,
    tab,
    last: peer.frames.at(-1)?.message.time,
    reason: "source",
  });
  expect(await peer.request(command({ type: "text", text: "stale" }))).toMatchObject({
    code: "stale",
  });
  const number = peer.frames.length + 1;
  await peer.done({ kind: "whole", view: 1 });
  expect((await peer.frame(1, number)).message.whole).toBe(true);
  await peer.done(command({ type: "text", text: "resumed" }));
});

test("a slow socket drops changes without holding up a second socket", async () => {
  const { peer, page, tab } = await open();
  const slow = await connect();
  await page.setContent("<style>body{margin:0}</style><canvas width=640 height=400></canvas>");
  await page.screenshot();
  await peer.watch(tab, "jpeg");
  await slow.watch(tab, "jpeg");
  slow.socket.pause();
  const paint = async (index: number) => {
    await page.evaluate((n) => {
      const ctx = document.querySelector("canvas")?.getContext("2d");
      if (!ctx) throw new Error("No canvas");
      const img = ctx.createImageData(640, 400);
      for (let i = 0; i < img.data.length; i += 4) {
        img.data[i] = Math.random() * 255;
        img.data[i + 1] = Math.random() * 255;
        img.data[i + 2] = n * 20;
        img.data[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    }, index);
    return peer.frame(1, index + 2);
  };
  const changes = await inSequence(
    Array.from({ length: 12 }, (_, n) => n),
    paint,
  );
  slow.socket.resume();
  const last = changes.at(-1);
  if (!last) throw new Error("No change");
  const catchUp = async (n: number): Promise<number> => {
    const current = await slow.frame(1, n);
    return current.bytes.equals(last.bytes) ? current.message.number : catchUp(n + 1);
  };
  expect(await catchUp(2)).toBeLessThan(last.message.number);
});

async function drawNoise(frames: number) {
  const ctx = document.querySelector("canvas")?.getContext("2d");
  if (!ctx) throw new Error("No canvas");
  const img = ctx.createImageData(ctx.canvas.width, ctx.canvas.height);
  for (let i = 0; i < img.data.length; i++) img.data[i] = i % 4 === 3 ? 255 : Math.random() * 255;
  await new Promise<void>((resolve) => {
    const tick = (n: number) => {
      ctx.putImageData(img, n, 0);
      if (n === frames) resolve();
      else requestAnimationFrame(() => tick(n + 1));
    };
    tick(0);
  });
}

test("PNG falls behind film and gets the still page back in PNG", async () => {
  const { peer, page, tab } = await open();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.setContent("<style>body{margin:0}</style><canvas width=1920 height=1080></canvas>");
  await page.screenshot();
  await peer.watch(tab);
  await page.evaluate(drawNoise, 50);
  async function firstAfter(format: Picture["format"], number: number): Promise<Picture> {
    const { message } = await peer.frame(1, number + 1);
    return message.format === format ? message : firstAfter(format, message.number);
  }
  const moving = await firstAfter("jpeg", 1);
  const still = await firstAfter("png", moving.number);
  expect(still).toMatchObject({ width: 1920, height: 1080, whole: true });
});

test("a page that stops moving stands in PNG with exactly its pixels", async () => {
  const { peer, page, tab } = await open();
  await peer.watch(tab);
  await page.evaluate(async () => {
    const turn = (left: number): Promise<void> =>
      new Promise((done) => {
        document.body.style.background = `rgb(${left * 4}, 20, 90)`;
        requestAnimationFrame(() => done(left ? turn(left - 1) : undefined));
      });
    await turn(60);
  });
  const original = await decodePng(await page.screenshot());
  async function standing(number: number): Promise<Picture> {
    const { message, bytes } = await peer.frame(1, number);
    const isLast =
      message.format === "png" && Buffer.from((await decodePng(bytes)).data).equals(original.data);
    return isLast ? message : standing(message.number + 1);
  }
  const still = await standing(2);
  await peer.done({ kind: "whole", view: 1 });
  expect((await peer.frame(1, still.number + 1)).message.format).toBe("png");
});

test("film that stops for a moment stays in JPEG until it stands", async () => {
  const { peer, page, tab } = await open();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.setContent("<style>body{margin:0}</style><canvas width=1920 height=1080></canvas>");
  await page.screenshot();
  await peer.watch(tab);
  await inSequence([30, 30, 30], async (frames) => {
    await page.evaluate(drawNoise, frames);
    await Bun.sleep(80);
  });
  const stood = async (number: number): Promise<number> => {
    const { message } = await peer.frame(1, number);
    return message.format === "jpeg" ? number : stood(number + 1);
  };
  const moving = await stood(1);
  const still = async (number: number): Promise<number> =>
    (await peer.frame(1, number)).message.format === "png" ? number : still(number + 1);
  await still(moving + 1);
  const formats = peer.frames.map(({ message }) => message.format);
  expect(formats.filter((format, i) => format !== formats[i - 1])).toEqual(["png", "jpeg", "png"]);
});

test("a queued watch and its unwatch cannot overtake a pending take", async () => {
  const { peer, tab } = await open();
  const messages: TurpMessage[] = [
    { kind: "take", tab, id: 1 },
    { kind: "watch", view: 1, tab, id: 2, format: "png", surface: "page", width: null },
    { kind: "unwatch", id: 3, view: 1 },
    { kind: "give", tab, id: 4 },
  ];
  peer.socket.write(Buffer.concat(messages.map((m) => encodeMessage(m))));
  const replies = await inSequence(messages, () =>
    peer.next((m) => m.kind === "done" || m.kind === "error"),
  );
  expect(replies).toMatchObject([
    { id: 1, code: "cancelled" },
    { id: 4, to: "give" },
    { id: 2, to: "watch" },
    { id: 3, to: "unwatch" },
  ]);
});

test("the first pointer action is refused while the agent still has the tab", async () => {
  const { peer, tab, page } = await open();
  const { message } = await peer.watch(tab);
  await page.evaluate(() => {
    document.title = "untouched";
    window.addEventListener("pointerdown", () => (document.title = "pressed"));
  });

  expect(
    await peer.request({
      kind: "input",
      tab,
      hold: 1,
      document: message.document,
      number: 1,
      surface: "page",
      action: {
        type: "pointer",
        phase: "down",
        button: "left",
        x: 0.5,
        y: 0.5,
        clicks: 1,
        modifiers: [],
      },
    }),
  ).toMatchObject({ code: "stale" });
  expect(await page.title()).toBe("untouched");
});

test("a hold does not authorize another tab", async () => {
  const { peer, command } = await held();
  const other = await harness.deps.manager.openTab("other");
  const { message } = await peer.watch(other.id, "jpeg", null, 2);
  await peer.done({ kind: "take", tab: other.id });
  expect(
    await peer.request({
      ...command({ type: "text", text: "other" }),
      tab: other.id,
      document: message.document,
    }),
  ).toMatchObject({ code: "stale" });
});

test("a document reached by Back has a whole picture of its own", async () => {
  const { peer, page, tab } = await open();
  await page.goto("data:text/html,<title>First</title>one");
  await page.goto("data:text/html,<title>Second</title>two");
  const { message } = await peer.watch(tab);
  const taken = await peer.done({ kind: "take", tab });
  if (!("hold" in taken)) throw new Error("No hold");
  await peer.done({ kind: "go", to: "back", tab, hold: taken.hold });
  const navigated = async (n: number): Promise<Picture> => {
    const current = await peer.frame(1, n);
    return current.message.document === message.document ? navigated(n + 1) : current.message;
  };
  expect((await navigated(2)).whole).toBe(true);
  expect(await page.title()).toBe("First");
});

test("two views on one connection get the same large H.264 picture", async () => {
  const { peer, page, tab } = await open();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.setContent("<style>body{margin:0}</style><canvas width=1024 height=768></canvas>");
  await page.evaluate(drawNoise, 0);
  await page.screenshot();
  await peer.watch(tab, "h264");
  const second = await peer.watch(tab, "h264", null, 2);
  expect(second.bytes.equals((await peer.frame(1, 2)).bytes)).toBe(true);
});
