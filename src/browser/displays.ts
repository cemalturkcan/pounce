import { randomBytes, randomInt } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import path from "node:path";

export const COOKIE_NAME = "MIT-MAGIC-COOKIE-1";
const COOKIE_BYTES = 16;
const FAMILY_LOCAL = 256;
const FAMILY_WILD = 65535;

export const displaySocket = (number: number) => `/tmp/.X11-unix/X${number}`;
export const displayLock = (number: number) => `/tmp/.X${number}-lock`;
export const displaysFolder = (dataDir: string) => path.join(dataDir, "displays");

export function freeDisplay(): number {
  const number = randomInt(100, 60000);
  return existsSync(displayLock(number)) || existsSync(displaySocket(number))
    ? freeDisplay()
    : number;
}

type Entry = { family: number; address: Buffer; number: string; name: Buffer; data: Buffer };

function sized(bytes: Buffer) {
  const size = Buffer.alloc(2);
  size.writeUInt16BE(bytes.length);
  return Buffer.concat([size, bytes]);
}

function encode({ family, address, number, name, data }: Entry) {
  const kind = Buffer.alloc(2);
  kind.writeUInt16BE(family);
  return Buffer.concat([kind, ...[address, Buffer.from(number), name, data].map(sized)]);
}

function decode(bytes: Buffer) {
  const entries: Entry[] = [];
  let at = 0;
  const field = () => {
    const start = at + 2;
    at = start + bytes.readUInt16BE(at);
    if (at > bytes.length) throw new RangeError("The entry is cut off.");
    return bytes.subarray(start, at);
  };
  while (at < bytes.length) {
    const family = bytes.readUInt16BE(at);
    at += 2;
    const [address, number, name, data] = [field(), field(), field(), field()];
    entries.push({ family, address, number: number.toString("latin1"), name, data });
  }
  return entries;
}

export function privateFile(folder: string, name: string, content: Buffer | string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const file = path.join(folder, name);
  rmSync(file, { force: true });
  writeFileSync(file, content, { mode: 0o600, flag: "wx" });
  return file;
}

export function newAuthority(folder: string, name: string, number: number) {
  const cookie = randomBytes(COOKIE_BYTES);
  const entry = {
    family: FAMILY_WILD,
    address: Buffer.alloc(0),
    number: String(number),
    name: Buffer.from(COOKIE_NAME),
    data: cookie,
  };
  return { cookie, file: privateFile(folder, name, encode(entry)) };
}

function sessionEntries(env: Record<string, string>, source: string) {
  const file = env.XAUTHORITY || (env.HOME && path.join(env.HOME, ".Xauthority"));
  if (!file) return [];
  try {
    return decode(readFileSync(file)).filter(
      ({ family, number }) =>
        (family === FAMILY_LOCAL || family === FAMILY_WILD) && (!number || number === source),
    );
  } catch {
    return [];
  }
}

export function copyAuthority(
  env: Record<string, string>,
  source: string,
  folder: string,
  number: number,
) {
  const entries = sessionEntries(env, source).map((entry) =>
    encode({ ...entry, number: String(number) }),
  );
  return { file: privateFile(folder, "owner-" + number, Buffer.concat(entries)), entries };
}

export function leftBehind(folder: string, kind: "agents" | "owner" | "hyprland") {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.startsWith(kind + "-"))
    .map((name) => ({ id: name.slice(kind.length + 1), file: path.join(folder, name) }));
}

async function answers(socket: string) {
  const probe = connect(socket);
  try {
    await once(probe, "connect");
    return true;
  } catch {
    return false;
  } finally {
    probe.destroy();
  }
}

function endServer(number: number, file: string) {
  try {
    const pid = Number(readFileSync(displayLock(number), "utf8"));
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    if (args.includes(file)) process.kill(pid);
  } catch {}
}

export function clearAgentDisplays(folder: string) {
  for (const { id, file } of leftBehind(folder, "agents")) {
    endServer(Number(id), file);
    rmSync(file, { force: true });
  }
}

export async function clearOwnerDisplays(folder: string) {
  await Promise.all(
    leftBehind(folder, "owner").map(async ({ id, file }) => {
      const socket = displaySocket(Number(id));
      const info = lstatSync(socket, { throwIfNoEntry: false });
      if (info?.isSocket() && info.uid === process.getuid?.()) {
        if (await answers(socket)) return;
        rmSync(socket, { force: true });
      }
      rmSync(file, { force: true });
    }),
  );
}
