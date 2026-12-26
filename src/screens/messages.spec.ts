import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PACKAGE_DIR } from "../config/version.ts";
import { parseJsonOrThrow } from "../shared/decode.ts";
import {
  encodeMessage,
  ERROR_CODES,
  FramingError,
  fromServer,
  fromTurp,
  PROTOCOL_VERSION,
  SERVER_KINDS,
  serverReader,
  TURP_KINDS,
  turpReader,
} from "./messages.ts";

const SAMPLE_DIR = path.join(PACKAGE_DIR, "tests", "screens-socket");
const DOCUMENT = readFileSync(path.join(PACKAGE_DIR, "docs", "screens-socket.md"), "utf8");

const bytes = z
  .base64()
  .transform((text) => new Uint8Array(Buffer.from(text, "base64")))
  .default(new Uint8Array());
const sample = z.discriminatedUnion("from", [
  z.strictObject({ from: z.literal("turp"), message: fromTurp, bytes }),
  z.strictObject({ from: z.literal("server"), message: fromServer, bytes }),
]);

const samples = readdirSync(SAMPLE_DIR).map((file) => ({
  file,
  text: readFileSync(path.join(SAMPLE_DIR, file), "utf8"),
}));
const read = (text: string) => parseJsonOrThrow(text, sample);
const readerFor = (from: "turp" | "server") => (from === "turp" ? turpReader() : serverReader());

const TAKE = { kind: "take", id: 8, tab: "t100001" } as const;
const GIVE = { kind: "give", id: 9, tab: "t100001" } as const;
const DRAW = {
  kind: "draw",
  id: 7,
  content: "svg",
  width: null,
  height: null,
  part: "whole",
  mark: null,
} as const;
const NOTHING = Buffer.alloc(0);

function frame(json: string, extra = new Uint8Array()) {
  const text = Buffer.from(json);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(4 + text.length + extra.length, 0);
  head.writeUInt32BE(text.length, 4);
  return Buffer.concat([head, text, extra]);
}

test.each(samples)("the sample $file arrives over the socket as it was sent", ({ text }) => {
  const { from, message, bytes: content } = read(text);
  const [received] = readerFor(from).push(encodeMessage(message, content));
  expect<unknown>(received).toEqual({ message, bytes: Buffer.from(content) });
});

test.each(samples)("the sample $file is named after its side and its kind", ({ file, text }) => {
  const { from, message } = read(text);
  expect(file).toStartWith(`${from}-${message.kind}`);
});

function sampledKinds(from: "turp" | "server") {
  const kinds = samples
    .map(({ text }) => read(text))
    .flatMap((one) => (one.from === from ? [one.message.kind] : []));
  return [...new Set<string>(kinds)].toSorted();
}

test("every kind Turp sends has a sample", () => {
  expect(sampledKinds("turp")).toEqual(TURP_KINDS.toSorted());
});

test("every kind the server sends has a sample", () => {
  expect(sampledKinds("server")).toEqual(SERVER_KINDS.toSorted());
});

test("every request has a sample of its confirmation", () => {
  const confirmed = samples
    .map(({ text }) => read(text).message)
    .flatMap((message) => (message.kind === "done" ? [message.to] : []));
  const requests = TURP_KINDS.filter((kind) => kind !== "hello");
  expect([...new Set<string>(confirmed)].toSorted()).toEqual(requests.toSorted());
});

test("every error code has a sample", () => {
  const codes = samples
    .map(({ text }) => read(text).message)
    .flatMap((message) => (message.kind === "error" ? [message.code] : []));
  expect(new Set(codes)).toEqual(new Set(ERROR_CODES));
});

test.each([...new Set([...TURP_KINDS, ...SERVER_KINDS, ...ERROR_CODES])])(
  "the document describes %s",
  (word) => {
    expect(DOCUMENT).toContain(`\`${word}\``);
  },
);

test("the document names the version of the types", () => {
  expect(DOCUMENT).toContain(`The version is ${PROTOCOL_VERSION}.`);
});

test("a message is its length, the length of its JSON, the JSON and the bytes", () => {
  const content = new Uint8Array([1, 2]);
  expect(encodeMessage(DRAW, content)).toEqual(frame(JSON.stringify(DRAW), content));
});

test("a message that arrives byte by byte is read once it is whole", () => {
  const reader = turpReader();
  const received = [...encodeMessage(TAKE)].map((byte) => reader.push(new Uint8Array([byte])));
  expect(received.flat()).toEqual([{ message: TAKE, bytes: NOTHING }]);
});

test("two messages in one piece are read in their order", () => {
  const received = turpReader().push(Buffer.concat([encodeMessage(TAKE), encodeMessage(GIVE)]));
  expect(received).toEqual([
    { message: TAKE, bytes: NOTHING },
    { message: GIVE, bytes: NOTHING },
  ]);
});

test("the start of a second message waits for its end", () => {
  const reader = turpReader();
  const both = Buffer.concat([encodeMessage(TAKE), encodeMessage(GIVE)]);
  reader.push(both.subarray(0, -3));
  expect(reader.push(both.subarray(-3))).toEqual([{ message: GIVE, bytes: NOTHING }]);
});

test("a kind nobody knows is refused with the id it came with", () => {
  const received = turpReader().push(frame('{"kind":"dance","id":7}'));
  expect(received).toEqual([
    { refusal: { id: 7, code: "unknown_kind", message: "Unknown kind dance." } },
  ]);
});

test.each([
  ["a field is missing", '{"kind":"take","id":7}', 7],
  ["a field is not in the document", '{"kind":"take","id":7,"tab":"t1","force":true}', 7],
  ["the id is no number", '{"kind":"take","id":"7","tab":"t1"}', null],
  ["a close picture has no mark", JSON.stringify({ ...DRAW, part: "close" }), 7],
  ["it is no JSON", '{"kind"', null],
])("a message is invalid when %s", (_when, json, id) => {
  const received = turpReader().push(frame(json));
  expect(received).toMatchObject([{ refusal: { id, code: "invalid" } }]);
});

test.each([
  ["a copy to draw without its bytes", encodeMessage(DRAW)],
  ["bytes behind a message that has none", encodeMessage(TAKE, new Uint8Array([1]))],
])("%s is invalid", (_what, sent) => {
  expect(turpReader().push(sent)).toMatchObject([{ refusal: { code: "invalid" } }]);
});

test("a message after an invalid one is still read", () => {
  const received = turpReader().push(
    Buffer.concat([frame('{"kind":"take","id":7}'), encodeMessage(GIVE)]),
  );
  expect(received.at(1)).toEqual({ message: GIVE, bytes: NOTHING });
});

test.each([
  ["reaches beyond its message", Buffer.from([0, 0, 0, 4, 0, 0, 0, 9])],
  ["does not fit into it", Buffer.from([0, 0, 0, 2, 0, 0])],
])("a length of the JSON that %s breaks the connection", (_how, sent) => {
  expect(() => turpReader().push(sent)).toThrow(FramingError);
});
