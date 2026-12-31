import { access, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CDPSession } from "playwright-core";
import { z } from "zod";
import type { Config } from "../config/config.ts";
import { logEvent } from "../log/logger.ts";
import type { ServerMessage } from "../screens/messages.ts";
import { parseJson } from "../shared/decode.ts";
import type { Tab } from "./tab.ts";

type DownloadFolders = Pick<Config, "profileDir" | "homeDir" | "userDirsFile">;

const chromePreferences = z.object({
  download: z
    .object({ default_directory: z.string().optional().catch(undefined) })
    .optional()
    .catch(undefined),
});

async function chromeDownloadDir(profileDir: string) {
  const text = await readFile(path.join(profileDir, "Default", "Preferences"), "utf8").catch(
    () => undefined,
  );
  if (text === undefined) return undefined;
  return parseJson(text, chromePreferences).data?.download?.default_directory?.trim() || undefined;
}

async function xdgDownloadDir(userDirsFile: string, home: string) {
  const text = await readFile(userDirsFile, "utf8").catch(() => "");
  const value = /^XDG_DOWNLOAD_DIR="(.*)"\s*$/m.exec(text)?.[1]?.replace(/^\$HOME(?=\/|$)/, home);
  return value && path.isAbsolute(value) ? value : path.join(home, "Downloads");
}

export async function downloadFolder(folders: DownloadFolders) {
  return (
    (await chromeDownloadDir(folders.profileDir)) ??
    xdgDownloadDir(folders.userDirsFile, folders.homeDir)
  );
}

function numberedName(name: string, index: number) {
  if (index === 0) return name;
  const extension = path.extname(name);
  return `${name.slice(0, name.length - extension.length)} (${index})${extension}`;
}

function plainName(suggested: string) {
  const name = path.basename(suggested.replaceAll("\\", "/"));
  return name === "" || name === "." || name === ".." ? "download" : name;
}

async function claimFree(folder: string, name: string, index: number): Promise<string> {
  const target = path.join(folder, numberedName(name, index));
  const claimed = await writeFile(target, "", { flag: "wx" }).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return false;
      throw error;
    },
  );
  return claimed ? target : claimFree(folder, name, index + 1);
}

export async function reserveDownload(folder: string, suggested: string) {
  await mkdir(folder, { recursive: true });
  return claimFree(folder, plainName(suggested), 0);
}

export const arrivingDownloads = ({ dataDir }: Pick<Config, "dataDir">) =>
  path.join(dataDir, "downloads");

type DownloadMessage = Extract<ServerMessage, { kind: "download" }>;
type Entry = {
  message: DownloadMessage;
  tab: Tab;
  arriving?: Arriving;
  stopped?: "cancelled" | "broken";
  settled: Promise<void>;
  toldAt: number;
  timer?: NodeJS.Timeout;
};

export async function followDownloads(
  session: CDPSession,
  config: Pick<Config, "dataDir">,
  browserContextId?: string,
) {
  await session.send("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    downloadPath: arrivingDownloads(config),
    browserContextId,
    eventsEnabled: true,
  });
}

type Progress = { receivedBytes: number; totalBytes: number; state: string };

export class Arriving {
  readonly at = Date.now();
  readonly name: string;
  readonly file: Promise<string>;
  contextId?: string;
  received = 0;
  size: number | null = null;
  progressed?: () => void;
  private readonly session: CDPSession;
  private readonly guid: string;
  private readonly raw: string;
  private readonly ended = Promise.withResolvers<string>();

  constructor(session: CDPSession, folder: string, guid: string, name: string) {
    this.session = session;
    this.guid = guid;
    this.name = name;
    this.raw = path.join(folder, guid);
    this.file = this.ended.promise;
    this.file.catch(() => undefined);
  }

  advance({ receivedBytes, totalBytes, state }: Progress) {
    this.received = receivedBytes;
    this.size = totalBytes || null;
    this.progressed?.();
    if (state === "completed") this.ended.resolve(this.raw);
    else if (state === "canceled") this.fail("canceled");
  }

  fail(reason: string) {
    this.ended.reject(new Error(reason));
  }

  async cancel() {
    await this.session
      .send("Browser.cancelDownload", { guid: this.guid, browserContextId: this.contextId })
      .catch(() => undefined);
  }

  async discard() {
    await rm(this.raw, { force: true });
  }
}

export async function saveArriving(folder: Promise<string>, arriving: Arriving) {
  const [place, raw] = await Promise.all([folder, arriving.file]);
  await access(raw);
  const target = await reserveDownload(place, arriving.name);
  try {
    await copyFile(raw, target);
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
  return target;
}

type Begun = { frameId: string; url: string };

export class Arrivals {
  readonly saving = new Set<Promise<void | boolean>>();
  private readonly arriving = new Map<string, Arriving>();
  private ending?: Promise<void>;

  constructor(
    session: CDPSession,
    config: Pick<Config, "dataDir">,
    receive: (arriving: Arriving, begun: Begun) => Promise<void>,
  ) {
    session.on("Browser.downloadWillBegin", ({ guid, suggestedFilename, frameId, url }) => {
      if (this.arriving.has(guid)) return;
      const folder = arrivingDownloads(config);
      const arriving = new Arriving(session, folder, guid, suggestedFilename);
      this.arriving.set(guid, arriving);
      const saving = receive(arriving, { frameId, url })
        .catch(({ code }: NodeJS.ErrnoException) => logEvent("download_failed", { code }, "warn"))
        .finally(() => this.saving.delete(saving));
      this.saving.add(saving);
    });
    session.on("Browser.downloadProgress", (progress) =>
      this.arriving.get(progress.guid)?.advance(progress),
    );
  }

  end() {
    return (this.ending ??= this.finish());
  }

  private async finish() {
    for (const arriving of this.arriving.values()) arriving.fail("the browser ended");
    await Promise.all(this.saving);
    await Promise.all([...this.arriving.values()].map((arriving) => arriving.discard()));
    this.arriving.clear();
  }
}

const PROGRESS_MS = 1000;

export class Downloads {
  private readonly tell: (message: DownloadMessage) => void;
  private readonly entries = new Map<string, Entry>();

  constructor(tell: (message: DownloadMessage) => void) {
    this.tell = tell;
  }

  list() {
    return [...this.entries.values()].map(({ message }) => message);
  }

  get(id: string) {
    return this.entries.get(id);
  }

  begin(tab: Tab, arriving: Arriving, saving: Promise<string>) {
    const entry = this.add(tab, arriving.name);
    entry.arriving = arriving;
    entry.message = { ...entry.message, received: arriving.received, size: arriving.size };
    arriving.progressed = () => this.advance(entry);
    this.send(entry);
    entry.settled = this.settle(entry, saving);
  }

  async printed(tab: Tab, name: string, file: string) {
    const entry = this.add(tab, name);
    await this.settle(entry, Promise.resolve(file));
  }

  async cancel(entry: Entry) {
    if (entry.message.state !== "running") return entry.message.state;
    await this.stop(entry, "cancelled");
    return entry.message.state;
  }

  async collect(entry: Entry) {
    this.entries.delete(entry.message.download);
    clearTimeout(entry.timer);
    if (entry.message.state === "running") await this.stop(entry, "cancelled");
  }

  tabClosed(tab: Tab) {
    for (const entry of this.entries.values())
      if (entry.tab === tab && entry.message.state === "running") void this.stop(entry, "broken");
  }

  private async stop(entry: Entry, state: "cancelled" | "broken") {
    entry.stopped ??= state;
    await entry.arriving?.cancel();
    await entry.settled;
  }

  private add(tab: Tab, name: string) {
    const entry: Entry = {
      tab,
      message: {
        kind: "download",
        download: crypto.randomUUID(),
        tab: tab.id,
        session: tab.owner,
        name,
        state: "running",
        received: 0,
        size: null,
        path: null,
        held: tab.screen?.holder?.state === "held",
        secret: tab.screen?.secret === true,
      },
      settled: Promise.resolve(),
      toldAt: 0,
    };
    this.entries.set(entry.message.download, entry);
    return entry;
  }

  private advance(entry: Entry) {
    const { arriving, message } = entry;
    if (!arriving || message.state !== "running") return;
    const { received, size } = arriving;
    if (message.received === received && message.size === size) return;
    entry.message = { ...message, received, size };
    if (!entry.toldAt || entry.timer) return;
    const left = entry.toldAt + PROGRESS_MS - Date.now();
    entry.timer = setTimeout(() => this.send(entry), Math.max(0, left));
  }

  private async settle(entry: Entry, saving: Promise<string>) {
    try {
      const file = await saving;
      const { size } = await stat(file);
      entry.message = { ...entry.message, state: "complete", received: size, size, path: file };
    } catch {
      entry.message = { ...entry.message, state: entry.stopped ?? "broken" };
    }
    this.send(entry);
  }

  private send(entry: Entry) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.toldAt = Date.now();
    if (this.entries.get(entry.message.download) === entry) this.tell(entry.message);
  }
}
