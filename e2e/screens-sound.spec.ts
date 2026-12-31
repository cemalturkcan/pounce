import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import type { Tab } from "../src/browser/tab.ts";
import {
  encodeMessage,
  PROTOCOL_VERSION,
  serverReader,
  type Received,
  type ServerMessage,
} from "../src/screens/messages.ts";
import { soundExtension } from "../src/screens/extension/index.ts";
import { startScreens } from "../src/screens/socket.ts";
import { inSequence, repeatUntil } from "../src/shared/async.ts";
import { startMcpHarness, type McpHarness } from "../tests/mcpHarness.ts";

let harness: McpHarness;
const connections = new Set<Socket>();
const processes: Bun.Subprocess[] = [];
const previous = { ...process.env };
let stop: (() => void) | undefined;
let site: Bun.Server<undefined>;
let first: Tab;
let second: Tab;

function pulse(...args: string[]) {
  const result = Bun.spawnSync(["pactl", ...args], { env: process.env });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

async function start(name: string, path: string) {
  const child = Bun.spawn([name], { env: process.env, stderr: "ignore" });
  processes.push(child);
  await repeatUntil(
    async () => {
      if (child.exitCode !== null) throw new Error(name + " exited");
      return existsSync(path) ? true : undefined;
    },
    { delayMs: () => 20, giveUp: (i) => i > 100 },
  );
  expect(existsSync(path), path).toBe(true);
}

const PAGE = { contentType: "text/html", body: "<title>Sound</title>" };

async function tone(hz: number) {
  const tab = await harness.deps.manager.openTab("stdio");
  await tab.page.route("https://sound.example/", (route) => route.fulfill(PAGE));
  await tab.page.goto("https://sound.example/");
  await play(tab, hz);
  return tab;
}

async function localTone(hz: number) {
  const address = site.url.href;
  const tab = await harness.deps.manager.openTab("stdio", "agents", "agent", { address });
  await tab.page.goto(address);
  await play(tab, hz);
  return tab;
}

async function play(tab: Tab, hz: number) {
  await tab.page.evaluate((frequency) => {
    const context = new AudioContext({ sampleRate: 48000 });
    const wave = context.createOscillator();
    wave.frequency.value = frequency;
    wave.connect(context.destination);
    wave.start();
    document.body.addEventListener("click", () => void context.resume());
  }, hz);
  await tab.page.mouse.click(10, 10);
}

beforeAll(async () => {
  harness = await startMcpHarness({ name: "sound", env: { WEB_AGENT_HEADLESS: "false" } });
  const dir = harness.workDir;
  Object.assign(process.env, {
    HOME: dir,
    XDG_RUNTIME_DIR: dir,
    XDG_CONFIG_HOME: dir,
    XDG_STATE_HOME: dir,
    XDG_CACHE_HOME: dir,
    XDG_DATA_HOME: dir,
    PIPEWIRE_RUNTIME_DIR: dir,
    PULSE_SERVER: "unix:" + dir + "/pulse/native",
    DBUS_SESSION_BUS_ADDRESS: "disabled:",
  });
  await start("pipewire", dir + "/pipewire-0");
  await start("pipewire-pulse", dir + "/pulse/native");
  expect(
    pulse("list", "short", "sinks")
      .split("\n")
      .map((row) => row.split("\t")[1]),
  ).toEqual(["auto_null"]);
  stop = await startScreens(harness.deps.manager, () => true);
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("<title>Sound</title>", { headers: { "Content-Type": "text/html" } }),
  });
  first = await tone(750);
  second = await tone(1500);
});
afterEach(() => {
  for (const socket of connections) socket.destroy();
  connections.clear();
});
afterAll(async () => {
  stop?.();
  await site?.stop(true);
  await inSequence(processes.toReversed(), async (child) => {
    child.kill();
    await child.exited;
  });
  await harness?.close();
  process.env = previous;
});

function connect(source = harness) {
  const { screens } = source.deps.manager;
  if (!screens) throw new Error("No socket");
  const socket = createConnection(screens.path);
  connections.add(socket);
  const reader = serverReader();
  const queue = new ReadableStream<Received<ServerMessage>>({
    start(controller) {
      socket.on("data", (chunk: Buffer) => {
        for (const item of reader.push(chunk)) controller.enqueue(item);
      });
      socket.on("close", () => controller.close());
    },
  }).getReader();
  async function receive() {
    const { value } = await queue.read();
    if (!value || value.refusal) throw new Error("Missing sound response");
    return value;
  }
  socket.write(encodeMessage({ kind: "hello", version: PROTOCOL_VERSION }));
  let id = 0;
  async function listen(tab: Pick<Tab, "id">, on: boolean) {
    socket.write(encodeMessage({ kind: "listen", id: ++id, tab: tab.id, on }));
    return repeatUntil(async () => {
      const { message } = await receive();
      if (message.kind === "done" || message.kind === "error") return message;
    });
  }
  async function hear(tab: Tab) {
    expect(await listen(tab, true)).toMatchObject({ kind: "done", to: "listen" });
    return audio(tab);
  }
  async function audio(tab: Tab) {
    const packets: number[][] = [];
    await repeatUntil(async () => {
      const { message, bytes } = await receive();
      if (message.kind !== "sound") return;
      expect(message).toMatchObject({ tab: tab.id, format: "opus", rate: 48000, channels: 2 });
      packets.push(Array.from(bytes));
      return packets.length === 16 ? true : undefined;
    });
    return tab.page.evaluate(async (chunks) => {
      const loud = new Set<number>();
      let frames = 0;
      const decoder = new AudioDecoder({
        error: (error) => {
          throw error;
        },
        output: (data) => {
          const pcm = new Float32Array(data.numberOfFrames);
          data.copyTo(pcm, { planeIndex: 0, format: "f32-planar" });
          data.close();
          frames++;
          for (const hz of [750, 1500]) {
            let x = 0,
              y = 0;
            for (const [i, sample] of pcm.entries()) {
              const angle = (2 * Math.PI * i * hz) / 48000;
              x += sample * Math.cos(angle);
              y += sample * Math.sin(angle);
            }
            if ((2 * Math.hypot(x, y)) / pcm.length > 0.1) loud.add(hz);
          }
        },
      });
      decoder.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 });
      for (const [index, bytes] of chunks.entries())
        decoder.decode(
          new EncodedAudioChunk({
            type: "key",
            timestamp: index * 20000,
            data: Uint8Array.from(bytes),
          }),
        );
      await decoder.flush();
      decoder.close();
      if (frames !== chunks.length) throw new Error("Missing decoded sound frames");
      return [...loud];
    }, packets);
  }
  return { socket, listen, hear, audio, receive };
}

test("only the selected tab reaches the listener, including after a switch", async () => {
  const peer = connect();
  expect(await peer.hear(first)).toEqual([750]);
  expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
  expect(await peer.hear(second)).toEqual([1500]);
  expect(await peer.listen(second, false)).toMatchObject({ kind: "done" });
});

function soundWorker() {
  const url = soundExtension(harness.config.dataDir).url + "worker.js";
  const worker = first.page
    .context()
    .serviceWorkers()
    .find((entry) => entry.url() === url);
  if (!worker) throw new Error("No sound worker");
  return worker;
}

async function captured(count: number) {
  const worker = soundWorker();
  return repeatUntil(
    async () => {
      const active = await worker.evaluate<number>(
        "chrome.tabCapture.getCapturedTabs().then(tabs => tabs.filter(tab => ['pending','active'].includes(tab.status)).length)",
      );
      return active === count ? active : undefined;
    },
    { delayMs: () => 20, giveUp: (i) => i > 100 },
  );
}

test("one listen off ends capture even after a repeated listen on", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  expect(await captured(1)).toBe(1);
  expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
  expect(await captured(0)).toBe(0);
});

test("two connections share capture until the last disconnect", async () => {
  const a = connect(),
    b = connect();
  expect(await a.listen(first, true)).toMatchObject({ kind: "done" });
  expect(await b.listen(first, true)).toMatchObject({ kind: "done" });
  expect(await captured(1)).toBe(1);
  a.socket.destroy();
  expect(await b.audio(first)).toEqual([750]);
  b.socket.destroy();
  expect(await captured(0)).toBe(0);
});

test("no stream reaches the private PipeWire sink with or without a listener", async () => {
  const peer = connect();
  expect(pulse("list", "short", "sink-inputs")).toBe("");
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  expect(await captured(1)).toBe(1);
  expect(pulse("list", "short", "sink-inputs")).toBe("");
  expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
  expect(await captured(0)).toBe(0);
  expect(pulse("list", "short", "sink-inputs")).toBe("");
});

test("a tab with the local cookies of its job is heard, alone and beside a shared one", async () => {
  const tab = await localTone(1500);
  const [local, shared] = await Promise.all([connect().hear(tab), connect().hear(first)]);
  expect([local, shared]).toEqual([[1500], [750]]);
});

test("a tab with the local cookies of its job is heard again after it goes off and on", async () => {
  const tab = await localTone(1500);
  const peer = connect();
  expect(await peer.hear(tab)).toEqual([1500]);
  expect(await peer.listen(tab, false)).toMatchObject({ kind: "done" });
  expect(await peer.hear(tab)).toEqual([1500]);
});

test("a tab with the local cookies of its job is still heard on its next page", async () => {
  const tab = await localTone(1500);
  const peer = connect();
  expect(await peer.hear(tab)).toEqual([1500]);
  await tab.page.goto(site.url.href + "next");
  await play(tab, 750);
  expect(
    await repeatUntil(async () => ((await peer.audio(tab)).includes(750) ? "heard" : undefined), {
      giveUp: (i) => i > 20,
    }),
  ).toBe("heard");
});

async function waiting(tab: Tab) {
  await tab.page.evaluate(() => void setTimeout(() => confirm("Sure?")));
  return repeatUntil(async () => tab.dialog?.dialog, { delayMs: () => 20, giveUp: () => false });
}

test("a tab with the local cookies of its job is heard once its dialog is answered", async () => {
  const tab = await localTone(1500);
  const peer = connect();
  const dialog = await waiting(tab);
  expect(await peer.listen(tab, true)).toMatchObject({ kind: "done" });
  await dialog?.dismiss();
  expect(await peer.audio(tab)).toEqual([1500]);
});

test("a listen that ends while the page waits at a dialog leaves no capture behind", async () => {
  const tab = await localTone(1500);
  const session = await tab.page.context().newCDPSession(tab.page);
  const { frameTree } = await session.send("Page.getFrameTree");
  const { executionContextId: contextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "pounce-sound",
  });
  const inWorld = async (expression: string) =>
    (await session.send("Runtime.evaluate", { contextId, expression, returnByValue: true })).result
      .value;
  await inWorld(`globalThis.tracks = [];
    const show = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = async (options) => {
      const stream = await show(options);
      tracks.push(...stream.getAudioTracks());
      return stream;
    };`);
  const peer = connect();
  const dialog = await waiting(tab);
  expect(await peer.listen(tab, true)).toMatchObject({ kind: "done" });
  expect(await peer.listen(tab, false)).toMatchObject({ kind: "done" });
  await dialog?.dismiss();

  expect(await peer.hear(tab)).toEqual([1500]);
  expect(await peer.listen(tab, false)).toMatchObject({ kind: "done" });

  const states = await inWorld("tracks.map((track) => track.readyState).join()");
  expect(states).toMatch(/^ended(,ended)*$/);
});

test("the size of a page stays when somebody listens to it", async () => {
  const tab = await localTone(1500);
  const size = () => tab.page.evaluate(() => [innerWidth, innerHeight]);
  const before = await size();
  await connect().hear(tab);
  expect(await size()).toEqual(before);
});

test("closing a sounding tab releases its capture", async () => {
  const tab = await tone(750);
  const peer = connect();
  expect(await peer.listen(tab, true)).toMatchObject({ kind: "done" });
  expect(await captured(1)).toBe(1);
  await tab.page.close();
  expect(await captured(0)).toBe(0);
  expect(await peer.listen(tab, true)).toMatchObject({ code: "unknown_tab" });
});

test("a tab in the owner's separate browser refuses audio", async () => {
  const owner = await startMcpHarness({ name: "account" });
  process.env.XDG_RUNTIME_DIR = owner.workDir;
  const end = await startScreens(owner.deps.manager, () => true);
  try {
    const tab = await owner.deps.manager.openTab("stdio", "owner");
    expect(await connect(owner).listen(tab, true)).toMatchObject({
      kind: "error",
      code: "refused",
    });
  } finally {
    end?.();
    await owner.close();
    process.env.XDG_RUNTIME_DIR = harness.workDir;
  }
});

test("two panels can hear different tabs without mixing", async () => {
  const a = connect(),
    b = connect();
  const result = await Promise.all([a.hear(first), b.hear(second)]);
  expect(result).toEqual([[750], [1500]]);
  expect(await captured(2)).toBe(2);
  a.socket.destroy();
  b.socket.destroy();
  expect(await captured(0)).toBe(0);
});

test("the same profile can capture again after the browser closes", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  await first.page.context().close();
  first = await tone(750);
  second = await tone(1500);
  expect(await peer.hear(second)).toEqual([1500]);
  expect(await peer.listen(second, false)).toMatchObject({ kind: "done" });
});

test("after the capture document ends a new listen gets sound", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  expect(await captured(1)).toBe(1);
  await soundWorker().evaluate("chrome.offscreen.closeDocument()");
  expect(await captured(0)).toBe(0);
  expect(await peer.hear(first)).toEqual([750]);
  expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
});

test("two subscriptions on one socket stop independently", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  expect(await peer.listen(second, true)).toMatchObject({ kind: "done" });
  const heard = new Set<string>();
  await repeatUntil(async () => {
    const { message } = await peer.receive();
    if (message.kind === "sound") heard.add(message.tab);
    return heard.size === 2 ? true : undefined;
  });
  expect(heard).toEqual(new Set([first.id, second.id]));
  expect(await peer.listen(second, false)).toMatchObject({ kind: "done" });
  expect(await captured(1)).toBe(1);
  expect((await peer.receive()).message).toMatchObject({ kind: "sound", tab: first.id });
  expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
  expect(await captured(0)).toBe(0);
});

test("an immediate off and on can reuse the same tab", async () => {
  const peer = connect();
  await inSequence(Array.from({ length: 12 }), async () => {
    expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
    expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
  });
  expect(await peer.hear(first)).toEqual([750]);
  expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
});

test("a new listener replaces a disconnected capture document", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  const worker = soundWorker();
  await worker.evaluate("chrome.offscreen.closeDocument()");
  await worker.evaluate(
    "chrome.offscreen.createDocument({url:'capture.html',reasons:['USER_MEDIA'],justification:'Previous connection'})",
  );
  expect(await peer.hear(first)).toEqual([750]);
  expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
});

test("a script cannot obtain the sound worker", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  try {
    const result = await harness.call("run_script", {
      code: 'return context.serviceWorkers().filter(w=>w.url().startsWith("chrome-extension:")).length',
    });
    expect(result.structured?.value).toBe(0);
  } finally {
    await peer.listen(first, false);
  }
});

test("the sound worker has no debugger", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  try {
    expect(await soundWorker().evaluate("typeof chrome.debugger")).toBe("undefined");
  } finally {
    await peer.listen(first, false);
  }
});

test("listening never opens the extension's capture page to agents", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  try {
    const url = soundExtension(harness.config.dataDir).url + "capture.html";
    const result = await harness.call("navigate", { url });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/browser pages/i);
  } finally {
    await peer.listen(first, false);
  }
});

test("listen checks again when the preceding tab disappears", async () => {
  const peer = connect();
  expect(await peer.listen(first, true)).toMatchObject({ kind: "done" });
  expect(await peer.listen(first, false)).toMatchObject({ kind: "done" });
  const before = await tone(750);
  const selected = await tone(1500);
  const worker = soundWorker();
  const evaluate = worker.evaluate.bind(worker);
  const shift = spyOn(worker, "evaluate").mockImplementationOnce(async (expression: string) => {
    const result = await evaluate(expression);
    await before.page.close();
    return result;
  });
  try {
    expect(await peer.hear(selected)).toEqual([1500]);
  } finally {
    shift.mockRestore();
    await selected.page.close();
    await before.page.close();
  }
});
