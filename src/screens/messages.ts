import { z } from "zod";
import { parseJson } from "../shared/decode.ts";

export const PROTOCOL_VERSION = 1;

const positive = z.int().positive();
const time = z.int().min(0);
const share = z.number().min(0).max(1);
const name = z.string().min(1);
const size = z.strictObject({ width: positive, height: positive });
const modifiers = z.array(z.enum(["alt", "control", "meta", "shift"]));

const holder = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("taking") }),
  z.strictObject({ state: z.literal("held"), hold: positive }),
]);

const origin = z.discriminatedUnion("by", [
  z.strictObject({ by: z.literal("agent") }),
  z.strictObject({ by: z.literal("page"), opener: name }),
  z.strictObject({ by: z.literal("owner") }),
]);

const screenTab = z.strictObject({
  id: name,
  session: name,
  opened: origin,
  browser: z.enum(["agents", "owner"]),
  title: z.string(),
  address: z.string(),
  width: positive,
  height: positive,
  document: name,
  privateTyped: z.boolean(),
  kept: z.boolean(),
  secret: z.boolean(),
  holder: holder.nullable(),
});

const ownerTab = z.strictObject({
  id: name,
  title: z.string(),
  address: z.string(),
  window: positive,
  place: positive,
  front: z.boolean(),
  sound: z.boolean(),
  lookedAt: time.nullable(),
});

export const ask = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("dialog"),
    dialog: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
    message: z.string(),
    value: z.string(),
  }),
  z.strictObject({
    type: z.literal("file"),
    accept: z.array(name),
    multiple: z.boolean(),
    folder: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("list"),
    multiple: z.boolean(),
    options: z.array(
      z.strictObject({
        label: z.string(),
        group: z.string().nullable(),
        disabled: z.boolean(),
        chosen: z.boolean(),
      }),
    ),
  }),
  z.strictObject({
    type: z.literal("date"),
    field: z.enum(["date", "datetime-local", "month", "time", "week"]),
    value: z.string(),
    min: z.string().nullable(),
    max: z.string().nullable(),
  }),
  z.strictObject({ type: z.literal("colour"), value: name }),
  z.strictObject({
    type: z.literal("permission"),
    wants: z.array(z.enum(["camera", "microphone", "location", "notifications"])).min(1),
  }),
  z.strictObject({ type: z.literal("passkey") }),
  z.strictObject({ type: z.literal("app"), link: name }),
]);

const answer = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("dialog"),
    accept: z.boolean(),
    text: z.string().nullable(),
  }),
  z.strictObject({ type: z.literal("file"), paths: z.array(name) }),
  z.strictObject({ type: z.literal("list"), chosen: z.array(z.int().min(0)) }),
  z.strictObject({ type: z.literal("date"), value: z.string() }),
  z.strictObject({ type: z.literal("colour"), value: name }),
]);

const action = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("pointer"),
    phase: z.enum(["move", "down", "up"]),
    x: share,
    y: share,
    button: z.enum(["none", "left", "middle", "right"]),
    clicks: z.int().min(0),
    modifiers,
  }),
  z.strictObject({
    type: z.literal("wheel"),
    x: share,
    y: share,
    deltaX: z.number(),
    deltaY: z.number(),
    modifiers,
  }),
  z.strictObject({
    type: z.literal("key"),
    phase: z.enum(["down", "up"]),
    key: name,
    code: z.string(),
    repeat: z.boolean(),
    modifiers,
  }),
  z.strictObject({ type: z.literal("text"), text: name }),
]);

const mark = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("point"), x: share, y: share }),
  z.strictObject({ type: z.literal("area"), x: share, y: share, width: share, height: share }),
  z.strictObject({ type: z.literal("lines"), from: positive, to: positive }),
]);

const surface = z.enum(["page", "window"]);

const hello = z.strictObject({ kind: z.literal("hello"), version: positive });

export const fromTurp = z.discriminatedUnion("kind", [
  hello,
  z.strictObject({
    kind: z.literal("watch"),
    id: positive,
    view: positive,
    tab: name,
    surface,
    format: z.enum(["png", "jpeg", "h264"]),
    width: positive.nullable(),
  }),
  z.strictObject({ kind: z.literal("unwatch"), id: positive, view: positive }),
  z.strictObject({ kind: z.literal("whole"), id: positive, view: positive }),
  z.strictObject({ kind: z.literal("listen"), id: positive, tab: name, on: z.boolean() }),
  z.strictObject({ kind: z.literal("take"), id: positive, tab: name }),
  z.strictObject({ kind: z.literal("give"), id: positive, tab: name }),
  z.strictObject({
    kind: z.literal("input"),
    id: positive,
    tab: name,
    hold: positive,
    document: name,
    number: positive,
    surface,
    action,
  }),
  z.strictObject({
    kind: z.literal("answer"),
    id: positive,
    tab: name,
    hold: positive,
    ask: positive,
    answer,
  }),
  z.strictObject({
    kind: z.literal("go"),
    id: positive,
    tab: name,
    hold: positive,
    to: z.enum(["back", "reload"]),
  }),
  z.strictObject({
    kind: z.literal("fit"),
    id: positive,
    tab: name,
    hold: positive,
    size: size.nullable(),
  }),
  z.strictObject({ kind: z.literal("copy"), id: positive, tab: name, hold: positive }),
  z.strictObject({ kind: z.literal("keep"), id: positive, tab: name, kept: z.boolean() }),
  z.strictObject({ kind: z.literal("close"), id: positive, tab: name }),
  z.strictObject({
    kind: z.literal("open"),
    id: positive,
    session: name,
    browser: z.enum(["agents", "owner"]),
    address: name,
  }),
  z.strictObject({ kind: z.literal("move"), id: positive, tab: name, session: name }),
  z.strictObject({ kind: z.literal("secret"), id: positive, tab: name }),
  z.strictObject({ kind: z.literal("shows"), id: positive, sessions: z.array(name) }),
  z.strictObject({
    kind: z.literal("expect"),
    id: positive,
    tab: name,
    question: name,
    when: z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("address"), address: name }),
      z.strictObject({ type: z.literal("text"), text: name }),
    ]),
  }),
  z.strictObject({ kind: z.literal("forget"), id: positive, question: name }),
  z.strictObject({ kind: z.literal("cancel_download"), id: positive, download: name }),
  z.strictObject({ kind: z.literal("collect_download"), id: positive, download: name }),
  z
    .strictObject({
      kind: z.literal("draw"),
      id: positive,
      content: z.enum(["html", "svg", "image"]),
      width: positive.nullable(),
      height: positive.nullable(),
      part: z.enum(["whole", "close"]),
      mark: mark.nullable(),
    })
    .refine(({ part, mark: place }) => part === "whole" || place !== null, {
      message: "A close picture needs a mark.",
    }),
  z.strictObject({ kind: z.literal("owner_list"), id: positive }),
  z.strictObject({ kind: z.literal("owner_open"), id: positive, address: name }),
  z.strictObject({ kind: z.literal("owner_front"), id: positive, tab: name }),
  z.strictObject({
    kind: z.literal("owner_move"),
    id: positive,
    tab: name,
    window: positive,
    place: positive,
  }),
  z.strictObject({ kind: z.literal("owner_close"), id: positive, tab: name, address: name }),
]);

const plainDone = z.strictObject({
  kind: z.literal("done"),
  id: positive,
  to: z.enum([
    "watch",
    "unwatch",
    "whole",
    "listen",
    "give",
    "input",
    "answer",
    "go",
    "fit",
    "keep",
    "close",
    "move",
    "secret",
    "shows",
    "expect",
    "forget",
    "cancel_download",
    "collect_download",
    "owner_open",
    "owner_front",
    "owner_move",
  ]),
});

const done = z.discriminatedUnion("to", [
  plainDone,
  z.strictObject({
    kind: z.literal("done"),
    id: positive,
    to: z.literal("take"),
    hold: positive,
  }),
  z.strictObject({
    kind: z.literal("done"),
    id: positive,
    to: z.literal("copy"),
    text: z.string(),
  }),
  z.strictObject({
    kind: z.literal("done"),
    id: positive,
    to: z.literal("open"),
    tab: name,
    hold: positive,
  }),
  z.strictObject({
    kind: z.literal("done"),
    id: positive,
    to: z.literal("draw"),
    format: z.literal("png"),
    width: positive,
    height: positive,
  }),
  z.strictObject({
    kind: z.literal("done"),
    id: positive,
    to: z.literal("owner_list"),
    tabs: z.array(ownerTab),
  }),
  z.strictObject({
    kind: z.literal("done"),
    id: positive,
    to: z.literal("owner_close"),
    title: z.string(),
    address: z.string(),
    stayed: z.enum(["typed", "transfer", "in_use", "unknown", "changed"]).nullable(),
  }),
]);

export const ERROR_CODES = [
  "version",
  "invalid",
  "unknown_kind",
  "not_there_yet",
  "unknown_tab",
  "unknown_session",
  "unknown_view",
  "unknown_download",
  "stale",
  "cancelled",
  "secret",
  "refused",
  "browser_ended",
  "download_complete",
  "failed",
] as const;

export const fromServer = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("hello"),
    version: positive,
    server: z.strictObject({ name, version: name }),
  }),
  done,
  z.strictObject({
    kind: z.literal("error"),
    id: positive.nullable(),
    code: z.enum(ERROR_CODES),
    message: name,
  }),
  z.strictObject({ kind: z.literal("tabs"), tabs: z.array(screenTab) }),
  z.strictObject({ kind: z.literal("opened"), tab: screenTab }),
  z.strictObject({ kind: z.literal("changed"), tab: screenTab }),
  z.strictObject({
    kind: z.literal("closed"),
    tab: name,
    reason: z.enum(["page", "agent", "owner", "turp", "session_ended", "crashed", "browser_ended"]),
  }),
  z.strictObject({ kind: z.literal("typed"), tab: name, document: name }),
  z.strictObject({ kind: z.literal("happened"), tab: name, question: name }),
  z.strictObject({ kind: z.literal("front"), from: name, tab: name }),
  z.strictObject({ kind: z.literal("asks"), tab: name, document: name, ask: positive, asks: ask }),
  z.strictObject({ kind: z.literal("asked"), tab: name, ask: positive }),
  z.strictObject({
    kind: z.literal("download"),
    download: name,
    tab: name,
    session: name,
    name,
    state: z.enum(["running", "complete", "broken", "cancelled"]),
    received: z.int().min(0),
    size: z.int().min(0).nullable(),
    path: name.nullable(),
    held: z.boolean(),
    secret: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("picture"),
    view: positive,
    tab: name,
    number: positive,
    document: name,
    format: z.enum(["png", "jpeg", "h264"]),
    codec: name.nullable(),
    width: positive,
    height: positive,
    time,
    whole: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("silent"),
    view: positive,
    tab: name,
    last: time.nullable(),
    reason: z.enum(["source", "protected"]),
  }),
  z.strictObject({
    kind: z.literal("sound"),
    tab: name,
    format: z.literal("opus"),
    rate: positive,
    channels: positive,
    time,
  }),
]);

export type TurpMessage = z.infer<typeof fromTurp>;
export type ServerMessage = z.infer<typeof fromServer>;

export const TURP_KINDS = [
  "hello",
  "watch",
  "unwatch",
  "whole",
  "listen",
  "take",
  "give",
  "input",
  "answer",
  "go",
  "fit",
  "copy",
  "keep",
  "close",
  "open",
  "move",
  "secret",
  "shows",
  "expect",
  "forget",
  "cancel_download",
  "collect_download",
  "draw",
  "owner_list",
  "owner_open",
  "owner_front",
  "owner_move",
  "owner_close",
] as const satisfies readonly TurpMessage["kind"][];

export const SERVER_KINDS = [
  "hello",
  "done",
  "error",
  "tabs",
  "opened",
  "changed",
  "closed",
  "typed",
  "happened",
  "front",
  "asks",
  "asked",
  "download",
  "picture",
  "silent",
  "sound",
] as const satisfies readonly ServerMessage["kind"][];

const LENGTH_BYTES = 4;
const NO_BYTES = new Uint8Array();

const envelope = z.object({
  kind: z.string(),
  id: positive.nullable().catch(null).default(null),
});
const carrier = z.union([
  z.object({ kind: z.enum(["draw", "picture", "sound"]) }),
  z.object({ kind: z.literal("done"), to: z.literal("draw") }),
]);

function carriesBytes(message: TurpMessage | ServerMessage) {
  return carrier.safeParse(message).success;
}

export function encodeMessage(message: TurpMessage | ServerMessage, bytes = NO_BYTES) {
  const json = Buffer.from(JSON.stringify(message), "utf8");
  const head = Buffer.alloc(2 * LENGTH_BYTES);
  head.writeUInt32BE(LENGTH_BYTES + json.length + bytes.length, 0);
  head.writeUInt32BE(json.length, LENGTH_BYTES);
  return Buffer.concat([head, json, bytes]);
}

export class FramingError extends Error {}

type Refusal = { id: number | null; code: "invalid" | "unknown_kind"; message: string };

export type Received<Message> =
  | { message: Message; bytes: Uint8Array; refusal?: undefined }
  | { refusal: Refusal };

class MessageReader<Message extends TurpMessage | ServerMessage> {
  private readonly schema: z.ZodType<Message>;
  private readonly kinds: ReadonlySet<string>;
  private chunks: Uint8Array[] = [];
  private waiting = 0;
  private needed = LENGTH_BYTES;

  constructor(schema: z.ZodType<Message>, kinds: readonly Message["kind"][]) {
    this.schema = schema;
    this.kinds = new Set(kinds);
  }

  push(chunk: Uint8Array): Received<Message>[] {
    this.chunks.push(chunk);
    this.waiting += chunk.length;
    if (this.waiting < this.needed) return [];
    let rest = Buffer.concat(this.chunks);
    const received: Received<Message>[] = [];
    this.needed = LENGTH_BYTES;
    while (rest.length >= LENGTH_BYTES) {
      const end = LENGTH_BYTES + rest.readUInt32BE(0);
      if (rest.length < end) {
        this.needed = end;
        break;
      }
      received.push(this.read(rest.subarray(LENGTH_BYTES, end)));
      rest = rest.subarray(end);
    }
    this.chunks = [rest];
    this.waiting = rest.length;
    return received;
  }

  private read(content: Buffer): Received<Message> {
    const jsonEnd =
      content.length < LENGTH_BYTES ? Infinity : LENGTH_BYTES + content.readUInt32BE(0);
    if (jsonEnd > content.length)
      throw new FramingError("The length of the JSON is greater than its message.");
    const text = content.toString("utf8", LENGTH_BYTES, jsonEnd);
    const bytes = content.subarray(jsonEnd);
    const head = parseJson(text, envelope);
    const id = head.success ? head.data.id : null;
    if (head.success && !this.kinds.has(head.data.kind))
      return {
        refusal: { id, code: "unknown_kind", message: `Unknown kind ${head.data.kind}.` },
      };
    const parsed = parseJson(text, this.schema);
    if (!parsed.success)
      return { refusal: { id, code: "invalid", message: z.prettifyError(parsed.error) } };
    if (carriesBytes(parsed.data) !== bytes.length > 0)
      return {
        refusal: { id, code: "invalid", message: "Bytes are missing, or there are some too many." },
      };
    return { message: parsed.data, bytes };
  }
}

export const turpReader = () => new MessageReader<TurpMessage>(fromTurp, TURP_KINDS);
export const serverReader = () => new MessageReader<ServerMessage>(fromServer, SERVER_KINDS);
