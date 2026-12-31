import { runCommand } from "../cli/process.ts";
import { once } from "node:events";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { pipeline, Transform } from "node:stream";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { logEvent } from "../log/logger.ts";
import { TIMED_OUT, withDeadline } from "../shared/async.ts";
import { messageOf, ToolError } from "../shared/errors.ts";
import {
  COOKIE_NAME,
  copyAuthority,
  displaySocket,
  freeDisplay,
  leftBehind,
  privateFile,
} from "./displays.ts";
import { UNCLAIMED_OWNER } from "./tab.ts";

const WORLD = "web-agent-foreground";
const VISIBILITY_CHECK_MS = 1000;

async function shownInItsWindow(page: Pick<Page, "evaluate">) {
  const state = await withDeadline(
    page.evaluate(() => document.visibilityState),
    VISIBILITY_CHECK_MS,
  ).catch((): typeof TIMED_OUT => TIMED_OUT);
  return state !== "hidden";
}

export async function belongsElsewhere(tab: {
  owner: string;
  page: Pick<Page, "evaluate"> & { opener(): Promise<object | null> };
}) {
  if (await tab.page.opener().catch(() => null)) return true;
  return tab.owner === UNCLAIMED_OWNER && (await shownInItsWindow(tab.page));
}

type FrameListener = (event: { sessionId: number }) => void;

type ScreencastParams = {
  format?: "jpeg";
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
  sessionId?: number;
};

type RenderSession = {
  on(event: "Page.screencastFrame", listener: FrameListener): void;
  off(event: "Page.screencastFrame", listener: FrameListener): void;
  send(
    method: "Page.startScreencast" | "Page.stopScreencast" | "Page.screencastFrameAck",
    params?: ScreencastParams,
  ): Promise<Record<string, never>>;
};

type RenderedTab = {
  id: string;
  session: Promise<RenderSession>;
  page: Pick<Page, "isClosed">;
};

type Rendering = {
  holds: number;
  onFrame?: FrameListener;
  drawn: boolean;
  settled: Promise<void>;
};

export class RenderKeeper {
  private readonly renderings = new WeakMap<RenderedTab, Rendering>();

  hold(tab: RenderedTab) {
    const rendering = this.renderings.get(tab) ?? {
      holds: 0,
      drawn: false,
      settled: Promise.resolve(),
    };
    this.renderings.set(tab, rendering);
    rendering.holds += 1;
    this.settle(tab, rendering);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      rendering.holds -= 1;
      this.settle(tab, rendering);
    };
  }

  started(tab: RenderedTab) {
    return this.renderings.get(tab)?.settled ?? Promise.resolve();
  }

  drew(tab: RenderedTab) {
    const rendering = this.renderings.get(tab);
    if (rendering?.onFrame) rendering.drawn = true;
  }

  drawing(tab: RenderedTab) {
    const rendering = this.renderings.get(tab);
    return rendering?.onFrame !== undefined && rendering.drawn;
  }

  private settle(tab: RenderedTab, rendering: Rendering) {
    rendering.settled = rendering.settled
      .then(() => applyRendering(tab, rendering))
      .catch((cause: unknown) =>
        logEvent("keep_rendering_failed", { tab: tab.id, error: messageOf(cause) }, "debug"),
      );
  }
}

async function applyRendering(tab: RenderedTab, rendering: Rendering) {
  const wanted = rendering.holds > 0 && !tab.page.isClosed();
  if (wanted === (rendering.onFrame !== undefined)) return;
  const session = await tab.session;
  const running = rendering.onFrame;
  rendering.drawn = false;
  if (running) {
    rendering.onFrame = undefined;
    session.off("Page.screencastFrame", running);
    if (!tab.page.isClosed()) await session.send("Page.stopScreencast");
    return;
  }
  const onFrame: FrameListener = (event) => {
    rendering.drawn = true;
    void session
      .send("Page.screencastFrameAck", { sessionId: event.sessionId })
      .catch(() => undefined);
  };
  session.on("Page.screencastFrame", onFrame);
  rendering.onFrame = onFrame;
  try {
    await session.send("Page.startScreencast", {
      format: "jpeg",
      quality: 1,
      maxWidth: 8,
      maxHeight: 8,
      everyNthFrame: 1000,
    });
  } catch (cause) {
    rendering.onFrame = undefined;
    session.off("Page.screencastFrame", onFrame);
    throw cause;
  }
}

export async function nextFrame(session: CDPSession) {
  const { frameTree } = await session.send("Page.getFrameTree");
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: WORLD,
  });
  await session.send("Runtime.evaluate", {
    expression: "new Promise((resolve) => requestAnimationFrame(() => resolve(true)))",
    contextId: executionContextId,
    awaitPromise: true,
  });
}

export type OwnerWindow = { keeper: Page; windowId: number; contextId?: string };

export async function ownerWindow(context: BrowserContext, session: CDPSession) {
  const marker = "about:blank#" + crypto.randomUUID();
  const opened = context.waitForEvent("page", (page) => page.url() === marker);
  const [keeper, { targetId }] = await Promise.all([
    opened,
    session.send("Target.createTarget", {
      url: marker,
      newWindow: true,
      windowState: "minimized",
      background: true,
      focus: false,
    }),
  ]);
  const { windowId } = await session.send("Browser.getWindowForTarget", { targetId });
  await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
  const { targetInfo } = await session.send("Target.getTargetInfo", { targetId });
  return { keeper, windowId, contextId: targetInfo.browserContextId };
}

const X_INTERN_ATOM = 16;
const X_CHANGE_PROPERTY = 18;
const X_SEND_EVENT = 25;
const X_SET_INPUT_FOCUS = 42;
const X_NO_OPERATION = 127;
const X_CLIENT_MESSAGE = 33;
const X_GENERIC_EVENT = 35;
const X_REPLY = 1;
const ACTIVE_WINDOW = "_NET_ACTIVE_WINDOW";
const USER_TIME = "_NET_WM_USER_TIME";
const padded = (bytes: number) => Math.ceil(bytes / 4) * 4;

function packets(frame: (data: Buffer) => number) {
  let pending: Buffer = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (bytes.length) {
        const length = frame(bytes);
        if (!length) break;
        this.push(bytes.subarray(0, length));
        bytes = bytes.subarray(length);
      }
      pending = bytes;
      done();
    },
  });
}

function windowConnection(client: Socket, display: string, acting: () => boolean) {
  const upstream = connect(display);
  const names = new Map<number, string>();
  const atoms = new Map<number, string>();
  let sequence = 0;
  let started = false;
  let ready = false;
  const requests = packets((bytes) => {
    if (!started) {
      if (bytes.length < 12) return 0;
      const size = 12 + padded(bytes.readUInt16LE(6)) + padded(bytes.readUInt16LE(8));
      if (bytes.length < size) return 0;
      started = true;
      return size;
    }
    if (bytes.length < 4) return 0;
    const words = bytes.readUInt16LE(2);
    if (!words && bytes.length < 8) return 0;
    const length = 4 * (words || bytes.readUInt32LE(4));
    if (bytes.length < length) return 0;
    sequence = (sequence + 1) & 65535;
    const op = bytes[0];
    if (op === X_INTERN_ATOM && length >= 8) {
      const name = bytes.toString("ascii", 8, 8 + bytes.readUInt16LE(4));
      if (name === ACTIVE_WINDOW || name === USER_TIME) names.set(sequence, name);
    }
    if (
      op === X_SEND_EVENT &&
      length === 44 &&
      bytes[12] === X_CLIENT_MESSAGE &&
      atoms.get(bytes.readUInt32LE(20)) === ACTIVE_WINDOW &&
      acting()
    )
      bytes[0] = X_NO_OPERATION;
    if (op === X_SET_INPUT_FOCUS && acting()) bytes[0] = X_NO_OPERATION;
    if (
      op === X_CHANGE_PROPERTY &&
      length === 28 &&
      atoms.get(bytes.readUInt32LE(8)) === USER_TIME &&
      acting()
    )
      bytes.writeUInt32LE(0, 24);
    return length;
  });
  const replies = packets((bytes) => {
    if (bytes.length < 8) return 0;
    if (!ready) {
      const size = 8 + 4 * bytes.readUInt16LE(6);
      if (bytes.length < size) return 0;
      ready = true;
      return size;
    }
    const code = bytes.readUInt8(0);
    const variable = code === X_REPLY || (code & 127) === X_GENERIC_EVENT;
    const length = 32 + (variable ? 4 * bytes.readUInt32LE(4) : 0);
    if (bytes.length < length) return 0;
    if (code === X_REPLY) {
      const id = bytes.readUInt16LE(2);
      const name = names.get(id);
      if (name) {
        atoms.set(bytes.readUInt32LE(8), name);
        names.delete(id);
      }
    }
    return length;
  });
  pipeline(client, requests, upstream, () => upstream.destroy());
  pipeline(upstream, replies, client, () => client.destroy());
}

export async function backgroundDisplay(
  env: Record<string, string>,
  folder: string,
  acting: () => boolean,
) {
  const source = /^:(\d+)(?:\.\d+)?$/.exec(env.DISPLAY ?? "")?.[1];
  if (!source) throw new ToolError("The owner's window needs a local X11 display.");
  const number = freeDisplay();
  const path = displaySocket(number);
  const authority = copyAuthority(env, source, folder, number);
  const server = createServer((client) =>
    windowConnection(client, displaySocket(Number(source)), acting),
  );
  const stop = () => {
    server.close();
    rmSync(authority.file, { force: true });
  };
  try {
    const ready = once(server, "listening");
    server.listen(path);
    await ready;
    chmodSync(path, 0o600);
  } catch (cause) {
    stop();
    throw cause;
  }
  return {
    display: `:${number}`,
    authority: authority.entries.length ? authority.file : undefined,
    stop,
  };
}

async function inHyprland(signature: string, code: string) {
  const result = await runCommand(["hyprctl", "-i", signature, "eval", code]);
  return result.code === 0 && result.stdout.trim() === "ok";
}

const ruleHandle = (name: string) => "_G[" + JSON.stringify(name) + "]";

async function disableRule(signature: string, name: string) {
  const handle = ruleHandle(name);
  const disabled = await inHyprland(
    signature,
    `if ${handle} then ${handle}:set_enabled(false); ${handle}=nil end`,
  );
  if (!disabled) logEvent("hyprland_rule_disable_failed", { name }, "warn");
  return disabled;
}

export async function clearHyprlandRules(folder: string, current: string | undefined) {
  await Promise.all(
    leftBehind(folder, "hyprland").map(async ({ id, file }) => {
      const signature = readFileSync(file, "utf8");
      if ((await disableRule(signature, "pounce-" + id)) || signature !== current)
        rmSync(file, { force: true });
    }),
  );
}

export async function hyprlandWindow(signature: string, folder: string) {
  const id = crypto.randomUUID();
  const name = "pounce-" + id;
  const record = privateFile(folder, "hyprland-" + id, signature);
  const created = await inHyprland(
    signature,
    `${ruleHandle(name)}=hl.window_rule({name="${name}", match={class="^${name}$"},workspace="special:${name} silent",float=true})`,
  );
  if (!created) {
    rmSync(record, { force: true });
    throw new ToolError("Could not put the owner's browser on a background workspace in Hyprland.");
  }
  return {
    name,
    stop: async () => {
      if (await disableRule(signature, name)) rmSync(record, { force: true });
    },
  };
}

function request(opcode: number, size: number, detail = 0) {
  const data = Buffer.alloc(size);
  data[0] = opcode;
  data[1] = detail;
  data.writeUInt16LE(size / 4, 2);
  return data;
}

const KEY_DOWN = 2;
const KEY_UP = 3;
const BUTTON_DOWN = 4;
const BUTTON_UP = 5;
const MOTION = 6;
const keySymbols = new Map(
  Object.entries({
    Backspace: 0xff08,
    Tab: 0xff09,
    Enter: 0xff0d,
    Escape: 0xff1b,
    Home: 0xff50,
    ArrowLeft: 0xff51,
    ArrowUp: 0xff52,
    ArrowRight: 0xff53,
    ArrowDown: 0xff54,
    PageUp: 0xff55,
    PageDown: 0xff56,
    End: 0xff57,
    Insert: 0xff63,
    Delete: 0xffff,
    Shift: 0xffe1,
    Control: 0xffe3,
    Alt: 0xffe9,
    Meta: 0xffeb,
  }),
);

export type AgentScreen = { number: number; cookie: Buffer };

function paddedBytes(bytes: Buffer) {
  return Buffer.concat([bytes, Buffer.alloc(padded(bytes.length) - bytes.length)]);
}

export class AgentDisplay {
  private readonly cookie: Buffer;
  private readonly socket: Socket;
  private readonly stream: AsyncIterator<Buffer>;
  private pending: Buffer = Buffer.alloc(0);
  private root = 0;
  private width = 0;
  private height = 0;
  private xtest = 0;
  private readonly keys = new Map<number, { code: number; shift: boolean }>();
  private answered: Promise<unknown> = Promise.resolve();

  private constructor({ number, cookie }: AgentScreen) {
    this.cookie = cookie;
    this.socket = connect(displaySocket(number));
    this.stream = this.socket[Symbol.asyncIterator]();
  }

  static async open(screen: AgentScreen) {
    const client = new AgentDisplay(screen);
    try {
      await client.start();
      return client;
    } catch (cause) {
      client.close();
      throw cause;
    }
  }

  close() {
    void this.ask(request(43, 4))
      .catch(() => undefined)
      .then(() => this.socket.destroy());
  }

  private async read(
    count: number,
    bytes = Buffer.allocUnsafe(count),
    offset = 0,
  ): Promise<Buffer<ArrayBuffer>> {
    if (!this.pending.length) {
      const next = await this.stream.next();
      if (next.done) throw new Error("The agents' display closed.");
      this.pending = next.value;
    }
    const copied = this.pending.copy(bytes, offset);
    this.pending = this.pending.subarray(copied);
    return offset + copied === count ? bytes : this.read(count, bytes, offset + copied);
  }

  private async start() {
    await once(this.socket, "connect");
    const setup = Buffer.alloc(12);
    setup[0] = 0x6c;
    setup.writeUInt16LE(11, 2);
    const name = Buffer.from(COOKIE_NAME);
    setup.writeUInt16LE(name.length, 6);
    setup.writeUInt16LE(this.cookie.length, 8);
    this.socket.write(Buffer.concat([setup, paddedBytes(name), paddedBytes(this.cookie)]));
    const prefix = await this.read(8);
    if (prefix[0] !== X_REPLY) throw new Error("The agents' display refused the connection.");
    const info = await this.read(4 * prefix.readUInt16LE(6));
    const screen = 32 + padded(info.readUInt16LE(16)) + 8 * info.readUInt8(21);
    this.root = info.readUInt32LE(screen);
    this.width = info.readUInt16LE(screen + 20);
    this.height = info.readUInt16LE(screen + 22);
    const query = request(98, 16);
    query.writeUInt16LE(5, 4);
    query.write("XTEST", 8);
    this.xtest = (await this.ask(query)).readUInt8(9);
    if (!this.xtest) throw new Error("No input on the agents' display.");
    const first = info.readUInt8(26);
    const last = info.readUInt8(27);
    const mapping = request(101, 8);
    mapping[4] = first;
    mapping[5] = last - first + 1;
    const keys = await this.ask(mapping);
    for (let code = first; code <= last; code++) {
      const offset = 32 + 4 * keys.readUInt8(1) * (code - first);
      for (const shift of [false, true]) {
        const symbol = keys.readUInt32LE(offset + (shift ? 4 : 0));
        if (symbol && !this.keys.has(symbol)) this.keys.set(symbol, { code, shift });
      }
    }
  }

  private ask(data: Buffer) {
    const answer = this.answered.then(() => this.reply(data));
    this.answered = answer.catch(() => undefined);
    return answer;
  }

  private async reply(data?: Buffer): Promise<Buffer<ArrayBuffer>> {
    if (data) this.socket.write(data);
    const header = await this.read(32);
    if (header[0] === 0) throw new Error("The display rejected a request.");
    if (header[0] !== X_REPLY) return this.reply();
    const size = header.readUInt32LE(4) * 4;
    return size ? Buffer.concat([header, await this.read(size)]) : header;
  }

  async focused() {
    const id = (await this.ask(request(43, 4))).readUInt32LE(8);
    if (id <= 1) throw new Error("No focused window.");
    const query = request(14, 8);
    query.writeUInt32LE(id, 4);
    const bounds = await this.ask(query);
    return {
      id,
      x: bounds.readInt16LE(12),
      y: bounds.readInt16LE(14),
      width: bounds.readUInt16LE(16),
      height: bounds.readUInt16LE(18),
    };
  }

  inside({ x, y, width, height }: { x: number; y: number; width: number; height: number }) {
    return x >= 0 && y >= 0 && x + width <= this.width && y + height <= this.height;
  }

  corner({ width, height }: { width: number; height: number }) {
    return {
      left: 0,
      top: 0,
      width: Math.min(width, this.width),
      height: Math.min(height, this.height),
    };
  }

  async pixels({ x, y, width, height }: { x: number; y: number; width: number; height: number }) {
    const image = request(73, 20, 2);
    image.writeUInt32LE(this.root, 4);
    image.writeInt16LE(x, 8);
    image.writeInt16LE(y, 10);
    image.writeUInt16LE(width, 12);
    image.writeUInt16LE(height, 14);
    image.writeUInt32LE(0xffffffff, 16);
    const data = (await this.ask(image)).subarray(32);
    if (data.length !== width * height * 4) throw new Error("Unexpected window image.");
    for (let i = 0; i < data.length; i += 4) {
      const blue = data.readUInt8(i);
      data[i] = data.readUInt8(i + 2);
      data[i + 2] = blue;
      data[i + 3] = 255;
    }
    return data;
  }

  private event(type: number, detail: number) {
    const event = request(this.xtest, 36, 2);
    event[4] = type;
    event[5] = detail;
    return event;
  }

  move(x: number, y: number) {
    const event = this.event(MOTION, 0);
    event.writeUInt32LE(this.root, 12);
    event.writeInt16LE(x, 24);
    event.writeInt16LE(y, 26);
    this.socket.write(event);
  }

  button(button: number, down: boolean) {
    this.socket.write(this.event(down ? BUTTON_DOWN : BUTTON_UP, button));
  }

  key(key: string, down: boolean) {
    const sym =
      keySymbols.get(key) ??
      (/^F\d+$/.test(key) ? 0xffbd + Number(key.slice(1)) : key.codePointAt(0));
    const mapped = sym && this.keys.get(sym);
    if (!mapped) throw new Error("No such key on the display.");
    if (down && mapped.shift) this.key("Shift", true);
    this.socket.write(this.event(down ? KEY_DOWN : KEY_UP, mapped.code));
    if (!down && mapped.shift) this.key("Shift", false);
  }
}
