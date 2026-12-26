import { runCommand } from "../cli/process.ts";
import { once } from "node:events";
import { chmodSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { pipeline, Transform } from "node:stream";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { logEvent } from "../log/logger.ts";
import { TIMED_OUT, withDeadline } from "../shared/async.ts";
import { messageOf, ToolError } from "../shared/errors.ts";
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
  return { keeper, windowId };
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
  display: string | undefined,
  number: number,
  acting: () => boolean,
) {
  const source = /^:(\d+)(?:\.\d+)?$/.exec(display ?? "")?.[1];
  if (!source) throw new ToolError("The owner's window needs a local X11 display.");
  const path = `/tmp/.X11-unix/X${number}`;
  const server = createServer((client) =>
    windowConnection(client, `/tmp/.X11-unix/X${source}`, acting),
  );
  const ready = once(server, "listening");
  server.listen(path);
  await ready;
  try {
    chmodSync(path, 0o600);
  } catch (cause) {
    server.close();
    throw cause;
  }
  return { display: `:${number}`, stop: () => server.close() };
}

export async function hyprlandWindow(signature: string) {
  const name = "pounce-" + crypto.randomUUID();
  const handle = "_G[" + JSON.stringify(name) + "]";
  const apply = async (code: string) => {
    const result = await runCommand(["hyprctl", "-i", signature, "eval", code]);
    return result.code === 0 && result.stdout.trim() === "ok";
  };
  const created = await apply(
    `${handle}=hl.window_rule({name="${name}", match={class="^${name}$"},workspace="special:${name} silent",float=true})`,
  );
  if (!created)
    throw new ToolError("Could not put the owner's browser on a background workspace in Hyprland.");
  return {
    name,
    stop: async () => {
      const disabled = await apply(
        `if ${handle} then ${handle}:set_enabled(false); ${handle}=nil end`,
      );
      if (!disabled) logEvent("hyprland_rule_disable_failed", { name }, "warn");
    },
  };
}
