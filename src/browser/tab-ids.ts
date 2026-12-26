import {
  closeSync,
  fsyncSync,
  openSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJson, parseJsonOrThrow } from "../shared/decode.ts";
import { shownUrl } from "../shared/output.ts";

const TAB_COUNTER_FILE = "tab-counter.json";
export const RANDOM_BASE_MIN = 100_000;
const RANDOM_BASE_SPAN = 900_000;
const DEFAULT_BLOCK = 50;

type CounterOptions = { block?: number; random?: () => number };

const counterFile = z.object({ reserved: z.int().min(0) });

const TAB_ENDS = ["closed", "closed-outside", "restart"] as const;
const knownTab = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string().optional(),
  end: z.enum(TAB_ENDS),
});
const historyFile = z.object({
  tabs: z.array(knownTab.optional().catch(undefined)).catch([]),
});

type StateFile = z.infer<typeof counterFile> | z.infer<typeof historyFile>;

function writeJsonAtomic(file: string, value: StateFile) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flush: "reserved" in value });
  renameSync(temporary, file);
  if ("reserved" in value) {
    const directory = openSync(path.dirname(file), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
}

function readText(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function readReserved(file: string) {
  try {
    return parseJsonOrThrow(readFileSync(file, "utf8"), counterFile).reserved;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  }
}

export class TabCounter {
  private readonly file: string;
  private readonly block: number;
  private readonly random: () => number;
  private last?: number;
  private reserved = 0;

  constructor(dataDir: string, options: CounterOptions = {}) {
    this.file = path.join(dataDir, TAB_COUNTER_FILE);
    this.block = Math.max(1, options.block ?? DEFAULT_BLOCK);
    this.random = options.random ?? Math.random;
  }

  next() {
    if (this.last === undefined || this.last === this.reserved) {
      const saved = readReserved(this.file);
      const base = saved ?? RANDOM_BASE_MIN + Math.floor(this.random() * RANDOM_BASE_SPAN);
      const { reserved } = counterFile.parse({
        reserved: Math.max(base, this.reserved) + this.block,
      });
      writeJsonAtomic(this.file, { reserved });
      this.last = reserved - this.block;
      this.reserved = reserved;
    }
    this.last += 1;
    return `t${this.last}`;
  }
}

const TAB_HISTORY_FILE = "tab-history.json";
const HISTORY_LIMIT = 200;
const HISTORY_SAVE_DELAY_MS = 1000;

type TabEnd = (typeof TAB_ENDS)[number];
type TabSighting = { id: string; url: string; title?: string };
type KnownTab = TabSighting & { end: TabEnd };

const END_TEXT = {
  closed: "it was closed",
  "closed-outside": "it was closed outside this session",
  restart: "it was open before the daemon restarted, and tab ids are never reused",
} satisfies Record<TabEnd, string>;

export function describeMissingTab(id: string, known: KnownTab | undefined) {
  if (!known) return `Tab ${id} is not open.`;
  const title = known.title ? ` ${JSON.stringify(known.title)}` : "";
  return `Tab ${id} is not open (it was at ${shownUrl(known.url)}${title}); ${END_TEXT[known.end]}.`;
}

type HistoryOptions = { limit?: number; delayMs?: number };

export class TabHistory {
  private readonly file: string;
  private readonly limit: number;
  private readonly delayMs: number;
  private readonly live: () => TabSighting[];
  private entries?: Map<string, KnownTab>;
  private timer?: NodeJS.Timeout;

  constructor(dataDir: string, live: () => TabSighting[], options: HistoryOptions = {}) {
    this.file = path.join(dataDir, TAB_HISTORY_FILE);
    this.live = live;
    this.limit = Math.max(1, options.limit ?? HISTORY_LIMIT);
    this.delayMs = options.delayMs ?? HISTORY_SAVE_DELAY_MS;
  }

  find(id: string) {
    return this.loaded().get(id);
  }

  closed(tab: TabSighting, end: TabEnd) {
    const entries = this.loaded();
    entries.delete(tab.id);
    entries.set(tab.id, { id: tab.id, url: tab.url, title: tab.title || undefined, end });
    while (entries.size > this.limit) entries.delete(entries.keys().next().value ?? "");
    this.changed();
  }

  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.delayMs);
    this.timer.unref();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const open = this.live().map((tab): KnownTab => ({
      id: tab.id,
      url: tab.url,
      title: tab.title || undefined,
      end: "restart",
    }));
    const openIds = new Set(open.map((tab) => tab.id));
    const closed = [...this.loaded().values()].filter((entry) => !openIds.has(entry.id));
    try {
      writeJsonAtomic(this.file, { tabs: [...closed, ...open].slice(-this.limit) });
    } catch {
      return;
    }
  }

  private loaded() {
    if (this.entries) return this.entries;
    this.entries = new Map();
    const text = readText(this.file);
    const parsed = text === undefined ? undefined : parseJson(text, historyFile);
    const tabs = parsed?.success ? parsed.data.tabs.filter((tab) => tab !== undefined) : [];
    for (const tab of tabs.slice(-this.limit))
      this.entries.set(tab.id, { id: tab.id, url: tab.url, title: tab.title, end: tab.end });
    return this.entries;
  }
}
