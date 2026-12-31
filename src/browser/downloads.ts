import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CDPSession, Download } from "playwright-core";
import { z } from "zod";
import type { Config } from "../config/config.ts";
import type { ServerMessage } from "../screens/messages.ts";
import { parseJson } from "../shared/decode.ts";
import { pushBounded, type Tab } from "./tab.ts";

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

export async function saveDownload(folder: string, download: Download) {
  const target = await reserveDownload(folder, download.suggestedFilename());
  try {
    await download.saveAs(target);
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
  return target;
}

export const arrivingDownloads = ({ dataDir }: Pick<Config, "dataDir">) =>
  path.join(dataDir, "downloads");

type DownloadMessage = Extract<ServerMessage, { kind: "download" }>;
type Arrival = {
  guid: string;
  url: string;
  name: string;
  tab?: Tab;
  received: number;
  size: number | null;
};
type Entry = {
  message: DownloadMessage;
  tab: Tab;
  download?: Pick<Download, "cancel" | "url" | "suggestedFilename">;
  arrival?: Arrival;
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

const PROGRESS_MS = 1000;
const ARRIVALS = 100;

export class Downloads {
  private readonly tell: (message: DownloadMessage) => void;
  private readonly entries = new Map<string, Entry>();
  private readonly arrivals: Arrival[] = [];

  constructor(tell: (message: DownloadMessage) => void) {
    this.tell = tell;
  }

  list() {
    return [...this.entries.values()].map(({ message }) => message);
  }

  get(id: string) {
    return this.entries.get(id);
  }

  async arriving(
    { guid, url, suggestedFilename }: Record<"guid" | "url" | "suggestedFilename", string>,
    from: Promise<Tab | undefined>,
  ) {
    const arrival: Arrival = { guid, url, name: suggestedFilename, received: 0, size: null };
    pushBounded(this.arrivals, arrival, ARRIVALS);
    arrival.tab = await from.catch(() => undefined);
    if (!arrival.tab) this.retire(arrival);
    for (const entry of this.entries.values()) this.match(entry);
  }

  arrived(progress: { guid: string; receivedBytes: number; totalBytes: number; state: string }) {
    const isIt = ({ guid }: Arrival) => guid === progress.guid;
    const entry = [...this.entries.values()].find(({ arrival }) => arrival && isIt(arrival));
    const arrival = entry?.arrival ?? this.arrivals.find(isIt);
    if (!arrival) return;
    arrival.received = progress.receivedBytes;
    arrival.size = progress.totalBytes || null;
    if (entry) this.advance(entry);
    else if (progress.state !== "inProgress") this.retire(arrival);
  }

  private retire(arrival: Arrival) {
    const index = this.arrivals.indexOf(arrival);
    if (index !== -1) this.arrivals.splice(index, 1);
  }

  begin(tab: Tab, download: Download, saving: Promise<string>) {
    const entry = this.add(tab, download.suggestedFilename());
    entry.download = download;
    this.match(entry);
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
    await entry.download?.cancel().catch(() => undefined);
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

  private match(entry: Entry) {
    const { download } = entry;
    if (!download || entry.arrival || entry.message.state !== "running") return;
    const arrival = this.arrivals.find(
      ({ url, name, tab }) =>
        url === download.url() &&
        name === download.suggestedFilename() &&
        (!tab || tab === entry.tab),
    );
    if (!arrival?.tab) return;
    entry.arrival = arrival;
    this.retire(arrival);
    this.advance(entry);
  }

  private advance(entry: Entry) {
    const { arrival, message } = entry;
    if (!arrival || message.state !== "running") return;
    const { received, size } = arrival;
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
