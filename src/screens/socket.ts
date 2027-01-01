import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import path from "node:path";
import type { BrowserManager } from "../browser/manager.ts";
import { untilAborted } from "../shared/async.ts";
import { logEvent } from "../log/logger.ts";
import { writeStderr } from "../log/stderr.ts";
import {
  encodeMessage,
  PROTOCOL_VERSION,
  turpReader,
  type Received,
  type TurpMessage,
} from "./messages.ts";
import {
  ScreenError,
  type Request,
  type ScreenContext,
  type Answer,
  type Send,
} from "./request.ts";
import { ScreenTabs, tabs } from "./tabs.ts";
import { drawCopy } from "./draw-copy.ts";
import { holder, interruptTake } from "./holder.ts";
import { picture } from "./picture.ts";
import { input } from "./input.ts";
import { sound } from "./sound.ts";
import { sizes } from "./sizes.ts";
import { answerAsks } from "./asks.ts";
import { hand } from "./hand.ts";
import { secret } from "./secret.ts";
import { ownerTabs } from "./owner-tabs.ts";

function dispatch(context: ScreenContext, request: Request): Answer | Promise<Answer> {
  switch (request.kind) {
    case "open":
    case "keep":
    case "close":
    case "move":
      return tabs(context, request);
    case "draw":
      return drawCopy(context, request);
    case "take":
    case "give":
      return holder(context, request);
    case "watch":
    case "unwatch":
    case "whole":
      return picture(context, request);
    case "input":
    case "go":
    case "copy":
      return input(context, request);
    case "listen":
      return sound(context, request);
    case "fit":
      return sizes(context, request);
    case "answer":
    case "cancel_download":
    case "collect_download":
      return answerAsks(context, request);
    case "expect":
    case "forget":
      return hand(context, request);
    case "secret":
      return secret(context, request);
    case "shows":
      context.screens.show(context.send, request.sessions);
      return { message: { kind: "done", to: "shows", id: request.id } };
    case "owner_list":
    case "owner_open":
    case "owner_front":
    case "owner_move":
    case "owner_close":
      return ownerTabs(context, request);
  }
}

type Queued = {
  context: ScreenContext;
  request: Request;
  passed: AbortController;
  earlier: number[];
  before?: Promise<void>;
  finish?: () => void;
  work?: Promise<void>;
};

type Input = Extract<Request, { kind: "input" }>;

const isMove = ({ action }: Input) => action.type === "pointer" && action.phase === "move";

const letsOthersPass = (request: Request) =>
  request.kind === "input" &&
  request.surface === "page" &&
  (isMove(request) || request.action.type === "wheel");

function joinedInput(before: Input, next: Input): Input | undefined {
  if (next.surface !== "window" || before.surface !== "window") return;
  if (before.hold !== next.hold || before.document !== next.document) return;
  if (isMove(before) && isMove(next)) return next;
  const [first, second] = [before.action, next.action];
  if (first.type !== "wheel" || second.type !== "wheel") return;
  if (first.modifiers.join() !== second.modifiers.join()) return;
  const deltaX = first.deltaX + second.deltaX;
  const deltaY = first.deltaY + second.deltaY;
  return { ...next, action: { ...second, deltaX, deltaY } };
}

function joined(before: Request, next: Request) {
  if (before.kind === "input" && next.kind === "input") return joinedInput(before, next);
  if (before.kind !== "fit" || next.kind !== "fit" || before.hold !== next.hold) return;
  return before.size && next.size ? next : undefined;
}

function orderView(views: Map<number, Promise<void>>, view: number) {
  const before = views.get(view);
  const { promise, resolve } = Promise.withResolvers<void>();
  views.set(view, promise);
  return {
    before,
    finish() {
      if (views.get(view) === promise) views.delete(view);
      resolve();
    },
  };
}

async function answer({ context, request, before }: Queued) {
  if (before) await before;
  if ("view" in request && context.signal.aborted) return;
  return dispatch(context, request);
}

async function run(item: Queued) {
  const { context, request, passed, finish } = item;
  try {
    const done = await untilAborted(
      answer(item),
      passed.signal,
      () => new ScreenError("cancelled", "The tab is closing."),
    );
    if (done) {
      for (const id of item.earlier) context.send({ ...done.message, id });
      context.send(done.message, done.bytes);
    }
  } catch (cause) {
    const { code, message } =
      cause instanceof ScreenError
        ? cause
        : new ScreenError("failed", "The browser could not complete this request.");
    for (const id of item.earlier) context.send({ kind: "error", id, code, message });
    context.send({ kind: "error", id: request.id, code, message });
  } finally {
    finish?.();
  }
}

const answersDialog = ({ screens }: ScreenContext, request: Request) =>
  request.kind === "answer" && screens.asks.get(request.ask)?.message.asks.type === "dialog";

const TAKE_ENDS_MS = 1000;

class Requests {
  private readonly pending = new Map<string, Queued[]>();

  queue(context: ScreenContext, request: Request, views: Map<number, Promise<void>>) {
    const item: Queued = { context, request, passed: new AbortController(), earlier: [] };
    if ("view" in request) Object.assign(item, orderView(views, request.view));
    if (!("tab" in request) || request.kind === "expect" || answersDialog(context, request))
      return void run(item);
    const key = request.tab;
    const line = this.pending.get(key);
    if (line) {
      const last = line.at(-1);
      const both =
        last && !last.work && last.context.send === context.send && joined(last.request, request);
      if (both) {
        last.earlier.push(last.request.id);
        last.request = both;
        return;
      }
      line.push(item);
      this.interrupt(key, line);
      this.begin(line);
    } else {
      const queue = [item];
      this.pending.set(key, queue);
      void this.drain(key, queue);
    }
  }

  private begin(line: Queued[]) {
    for (const item of line) {
      if (item !== line[0] && item.request.kind !== "input") return;
      item.work ??= run(item);
      if (!letsOthersPass(item.request)) return;
    }
  }

  private interrupt(key: string, line: Queued[]) {
    const [first] = line;
    if (!first || first.request.kind === "close") return;
    const begun = line.filter((item) => item.work);
    const taking = first.request.kind === "take";
    const passes = taking ? ["give", "take", "close"] : ["close"];
    const at = line.findIndex(({ request, work }) => !work && passes.includes(request.kind));
    if (at < 0) return;
    line.splice(begun.length, 0, ...line.splice(at, 1));
    const closing = line[begun.length]?.request.kind === "close";
    const tab = first.context.manager.peekTab(key);
    if (taking && tab) interruptTake(tab, closing);
    if (closing && taking) setTimeout(() => first.passed.abort(), TAKE_ENDS_MS);
    else if (closing) for (const item of begun) item.passed.abort();
  }

  private async drain(key: string, line: Queued[]): Promise<void> {
    if (line[0]) {
      this.begin(line);
      this.interrupt(key, line);
      await line[0].work;
      line.shift();
      return this.drain(key, line);
    }
    this.pending.delete(key);
  }
}

function serve(
  socket: Socket,
  manager: BrowserManager,
  screens: ScreenTabs,
  listeners: Set<Send>,
  requests: Requests,
) {
  const reader = turpReader();
  const controller = new AbortController();
  const seen = new Set<number>();
  const views = new Map<number, Promise<void>>();
  const send: Send = (message, bytes) => {
    if (!socket.writable || socket.write(encodeMessage(message, bytes)) || send.blocked) return;
    send.blocked = new Promise<void>((resolve) => {
      socket.once("drain", () => {
        send.blocked = undefined;
        resolve();
      });
    });
  };
  const { serverName: name, serverVersion: version } = manager.config;
  send({ kind: "hello", version: PROTOCOL_VERSION, server: { name, version } });
  const invalid = (id: number | null) =>
    send({ kind: "error", id, code: "invalid", message: "Invalid request." });
  function receive(received: Received<TurpMessage>) {
    if (received.refusal) {
      const { id, code } = received.refusal;
      send({
        kind: "error",
        id,
        code,
        message: code === "unknown_kind" ? "Unknown request kind." : "Invalid request.",
      });
      return;
    }
    const { message, bytes } = received;
    if (message.kind === "hello") {
      if (listeners.has(send)) return invalid(null);
      if (message.version !== PROTOCOL_VERSION) {
        send({ kind: "error", id: null, code: "version", message: "Unsupported screens version." });
        socket.end();
        return;
      }
      listeners.add(send);
      send({ kind: "tabs", tabs: screens.list() });
      for (const told of [...screens.downloads.list(), ...screens.asks.list()]) send(told);
      return;
    }
    if (!listeners.has(send) || seen.has(message.id)) return invalid(message.id);
    seen.add(message.id);
    requests.queue({ manager, screens, bytes, send, signal: controller.signal }, message, views);
  }
  socket.on("data", (chunk: Buffer) => {
    try {
      for (const item of reader.push(chunk)) {
        if (!socket.writable) break;
        receive(item);
      }
    } catch {
      socket.destroy();
    }
  });
  socket.on("error", () => socket.destroy());
  socket.once("close", () => {
    listeners.delete(send);
    screens.left(send);
    controller.abort();
  });
}

function preparePath(runtime: string, override: string | undefined) {
  const folder = path.resolve(runtime);
  const file = override ?? path.join(folder, "pounce", "screens.sock");
  if (!path.isAbsolute(file) || path.resolve(file) !== file || !file.startsWith(folder + path.sep))
    throw new Error("The screens socket must be below XDG_RUNTIME_DIR.");
  const uid = process.getuid?.();
  const home = path.dirname(file);
  const steps = path.relative(folder, home).split(path.sep).filter(Boolean);
  for (const depth of [folder, ...steps].keys()) {
    const dir = path.join(folder, ...steps.slice(0, depth));
    if (depth > 0) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== uid)
      throw new UnusableFolder(`${dir} is not a folder of this user`);
    if (info.mode & (dir === home ? 0o077 : 0o022))
      throw new UnusableFolder(
        `other users can ${dir === home ? "reach" : "write to"} the folder ${dir}`,
      );
  }
  return file;
}

class UnusableFolder extends Error {}

function unusable(cause: Error) {
  if (cause instanceof UnusableFolder) return true;
  return "code" in cause && cause.code !== "EADDRINUSE";
}

async function reclaim(file: string) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isSocket() || info.uid !== process.getuid?.())
    throw new Error("The screens socket path is occupied.");
  const probe = createConnection(file);
  try {
    await once(probe, "connect");
    throw new Error(
      `Another pounce serves the screens socket ${file}. Give this one its own with WEB_AGENT_SCREENS_SOCKET.`,
    );
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ECONNREFUSED")) throw cause;
    if (lstatSync(file).ino !== info.ino) throw new Error("The screens socket changed.", { cause });
    unlinkSync(file);
  } finally {
    probe.destroy();
  }
}

export async function startScreens(
  manager: BrowserManager,
  hasSession: (session: string) => boolean,
) {
  const { XDG_RUNTIME_DIR: runtime } = process.env;
  if (!runtime || !path.isAbsolute(runtime)) return;
  try {
    return await listen(runtime, manager, hasSession);
  } catch (cause) {
    if (!(cause instanceof Error) || !unusable(cause)) throw cause;
    writeStderr(`pounce runs without its screens socket: ${cause.message}`);
    logEvent("screens_unavailable", { error: cause.message }, "warn");
  }
}

async function listen(
  runtime: string,
  manager: BrowserManager,
  hasSession: (session: string) => boolean,
) {
  const file = preparePath(runtime, manager.config.screensSocket);
  await reclaim(file);
  const listeners = new Set<Send>();
  const sockets = new Set<Socket>();
  const requests = new Requests();
  const screens = new ScreenTabs(
    file,
    hasSession,
    (message, bytes) => {
      for (const send of listeners) send(message, bytes);
    },
    manager.redactor,
  );
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    serve(socket, manager, screens, listeners, requests);
  });
  const ready = once(server, "listening");
  server.listen(file);
  await ready;
  chmodSync(file, 0o600);
  manager.screens = screens;
  return () => {
    screens.stopped();
    for (const socket of sockets) socket.destroy();
    server.close();
    rmSync(file, { force: true });
  };
}
