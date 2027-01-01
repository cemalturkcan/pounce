import { expect } from "bun:test";
import { createConnection } from "node:net";
import {
  encodeMessage,
  PROTOCOL_VERSION,
  serverReader,
  type ServerMessage,
  type TurpMessage,
} from "../src/screens/messages.ts";
import { startScreens } from "../src/screens/socket.ts";
import type { McpHarness } from "../tests/mcpHarness.ts";

type Picture = Extract<ServerMessage, { kind: "picture" }>;

export async function serveScreens(harness: McpHarness) {
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = harness.workDir;
  try {
    return await startScreens(harness.deps.manager, (session) => !session.startsWith("ended"));
  } finally {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
  }
}

export async function connectPeer(harness: McpHarness) {
  const { screens } = harness.deps.manager;
  if (!screens) throw new Error("No socket");
  return connectSocket(screens.path);
}

export async function connectSocket(path: string) {
  const socket = createConnection(path);
  const reader = serverReader();
  const seen: ServerMessage[] = [];
  const pictures: { message: Picture; bytes: Buffer }[] = [];
  const queue = new ReadableStream<ServerMessage>({
    start(controller) {
      socket.on("data", (data: Buffer) => {
        for (const item of reader.push(data)) {
          if (item.refusal) throw new Error(item.refusal.message);
          seen.push(item.message);
          if (item.message.kind === "picture")
            pictures.push({ message: item.message, bytes: Buffer.from(item.bytes) });
          controller.enqueue(item.message);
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
    if (value.kind === "error" || accept(value)) return value;
    return next(accept);
  }
  send({ kind: "hello", version: PROTOCOL_VERSION });
  const snapshot = await next((m) => m.kind === "tabs");
  if (snapshot.kind !== "tabs") throw new Error("No tabs");
  const done = (id: number) => next((m) => m.kind === "done" && m.id === id);
  const state = (tab: string, expected: "held" | "taking" | undefined) =>
    next((m) => m.kind === "changed" && m.tab.id === tab && m.tab.holder?.state === expected);
  return { socket, send, next, done, state, seen, pictures, tabs: snapshot.tabs };
}

export type Peer = Awaited<ReturnType<typeof connectPeer>>;

export async function takeTab(peer: Peer, tab: string, id: number) {
  peer.send({ kind: "take", id, tab });
  const answer = await peer.done(id);
  expect(answer).toMatchObject({ kind: "done", to: "take", id });
  if (!("hold" in answer)) throw new Error("No hold");
  return answer.hold;
}
