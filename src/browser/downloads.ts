import { copyFile, link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { type FSWatcher, watch } from "node:fs";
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

const NAME_BYTES = 255;

const cut = (text: string, bytes: number) =>
  new TextDecoder().decode(Buffer.from(text).subarray(0, bytes), { stream: true });

function numberedName(name: string, index: number) {
  const number = index === 0 ? "" : ` (${index})`;
  const found = path.extname(name);
  const extension = Buffer.byteLength(number + found) < NAME_BYTES ? found : "";
  const ending = number + extension;
  const stem = name.slice(0, name.length - extension.length);
  return cut(stem, NAME_BYTES - Buffer.byteLength(ending)) + ending;
}

function plainName(suggested: string) {
  const name = path.basename(suggested.replaceAll("\\", "/"));
  return name === "" || name === "." || name === ".." ? "download" : name;
}

type Claim = (target: string) => Promise<void>;

const claimEmpty: Claim = (target) => writeFile(target, "", { flag: "wx" });

async function claimFree(
  folder: string,
  name: string,
  claim: Claim,
  index: number,
): Promise<string> {
  const target = path.join(folder, numberedName(name, index));
  const claimed = await claim(target).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return false;
      throw error;
    },
  );
  return claimed ? target : claimFree(folder, name, claim, index + 1);
}

export async function reserveDownload(folder: string, suggested: string, claim = claimEmpty) {
  await mkdir(folder, { recursive: true });
  return claimFree(folder, plainName(suggested), claim, 0);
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

export async function hearDownloads(session: CDPSession) {
  const { browserContextId } = await session.send("Target.createBrowserContext");
  await session.send("Browser.setDownloadBehavior", {
    behavior: "default",
    browserContextId,
    eventsEnabled: true,
  });
  await session.send("Target.disposeBrowserContext", { browserContextId });
}

type Progress = { receivedBytes: number; totalBytes: number; state: string; filePath?: string };

type Named = { guid: string; name: string };

export class Arriving {
  readonly at = Date.now();
  readonly guid: string;
  readonly name: string;
  readonly file: Promise<string>;
  readonly wanted: Promise<string>;
  contextId?: string;
  received = 0;
  size: number | null = null;
  failed = false;
  progressed?: () => void;
  private readonly session: CDPSession;
  private readonly leftToChrome: boolean;
  private readonly ended = Promise.withResolvers<string>();
  private readonly dropped = Promise.withResolvers<never>();

  constructor(session: CDPSession, leftToChrome: boolean, { guid, name }: Named) {
    this.session = session;
    this.leftToChrome = leftToChrome;
    this.guid = guid;
    this.name = name;
    this.file = this.ended.promise;
    this.wanted = Promise.race([this.file, this.dropped.promise]);
    this.wanted.catch(() => undefined);
  }

  advance({ receivedBytes, totalBytes, state, filePath }: Progress) {
    this.received = receivedBytes;
    this.size = totalBytes || null;
    this.progressed?.();
    if (state === "completed" && filePath) this.ended.resolve(filePath);
    else if (state !== "inProgress")
      this.fail(state === "canceled" ? state : "Chrome named no file");
  }

  fail(reason: string) {
    this.failed = true;
    this.ended.reject(new Error(reason));
  }

  async cancel() {
    if (this.leftToChrome)
      return this.dropped.reject(new Error("no longer wanted here; Chrome loads it for the owner"));
    await this.session
      .send("Browser.cancelDownload", { guid: this.guid, browserContextId: this.contextId })
      .catch(() => undefined);
  }
}

export async function saveArriving(folder: Promise<string>, arriving: Arriving) {
  const [place, raw] = await Promise.all([folder, arriving.wanted]);
  const target = await reserveDownload(place, arriving.name);
  try {
    await copyFile(raw, target);
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
  return target;
}

export async function copyForAgent(folder: Promise<string>, arriving: Arriving) {
  const file = await arriving.wanted;
  return saveArriving(folder, arriving).catch(({ message }: Error) => {
    throw new Error(`no copy for the agents (${message}); Chrome saved it to ${file}`);
  });
}

type WholeFile = { guid: string; file: string; size: number };

export class CaughtFiles {
  private readonly folder: string;
  private readonly saved = new Set<string>();
  private watcher?: FSWatcher;

  constructor(config: Pick<Config, "dataDir">) {
    this.folder = arrivingDownloads(config);
  }

  follow(whole: (found: WholeFile) => void) {
    this.watcher = watch(this.folder, (_event, guid) => {
      if (!guid) return;
      const file = path.join(this.folder, guid);
      void stat(file).then(
        (found) => found.isFile() && whole({ guid, file, size: found.size }),
        () => undefined,
      );
    });
    this.watcher.on("error", ({ message }) =>
      logEvent("download_watch_failed", { error: message }, "warn"),
    );
  }

  async save(folder: Promise<string>, arriving: Arriving) {
    const target = await saveArriving(folder, arriving).catch((error: NodeJS.ErrnoException) =>
      this.keep(arriving, error),
    );
    this.saved.add(arriving.guid);
    return target;
  }

  async clear() {
    this.watcher?.close();
    const saved = [...this.saved];
    this.saved.clear();
    await Promise.all(saved.map((guid) => rm(path.join(this.folder, guid), { force: true })));
  }

  private async keep(arriving: Arriving, error: NodeJS.ErrnoException) {
    const raw = await arriving.file;
    const kept = await reserveDownload(path.join(this.folder, "unsaved"), arriving.name, (target) =>
      link(raw, target),
    ).catch(() => {
      throw error;
    });
    logEvent("download_kept_apart", { code: error.code }, "warn");
    return kept;
  }
}

type Begun = { guid: string; suggestedFilename: string; frameId: string; url: string };

export class Arrivals {
  readonly saving = new Set<Promise<void | boolean>>();
  private readonly loads = new Map<string, { begun: Begun; arriving: Arriving }>();
  private readonly session: CDPSession;
  private readonly receive: (arriving: Arriving, begun: Begun) => Promise<void>;
  private readonly leftToChrome: boolean;
  private ending?: Promise<void>;

  constructor(
    session: CDPSession,
    leftToChrome: boolean,
    receive: (arriving: Arriving, begun: Begun) => Promise<void>,
  ) {
    this.session = session;
    this.leftToChrome = leftToChrome;
    this.receive = receive;
    session.on("Browser.downloadWillBegin", (begun) => {
      if (!this.loads.has(begun.guid)) this.begin(begun);
    });
    session.on("Browser.downloadProgress", (progress) =>
      this.loads.get(progress.guid)?.arriving.advance(progress),
    );
  }

  resumed({ guid, file, size }: WholeFile) {
    const load = this.loads.get(guid);
    if (!load?.arriving.failed) return;
    this.begin(load.begun).advance({
      receivedBytes: size,
      totalBytes: size,
      state: "completed",
      filePath: file,
    });
  }

  private begin(begun: Begun) {
    const arriving = new Arriving(this.session, this.leftToChrome, {
      guid: begun.guid,
      name: begun.suggestedFilename,
    });
    this.loads.set(begun.guid, { begun, arriving });
    const saving = this.receive(arriving, begun)
      .catch(({ code }: NodeJS.ErrnoException) => logEvent("download_failed", { code }, "warn"))
      .finally(() => this.saving.delete(saving));
    this.saving.add(saving);
    return arriving;
  }

  end() {
    return (this.ending ??= this.finish());
  }

  private async finish() {
    for (const { arriving } of this.loads.values()) arriving.fail("the browser ended");
    this.loads.clear();
    await Promise.all(this.saving);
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
    if (tab.browser === "owner") return;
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
