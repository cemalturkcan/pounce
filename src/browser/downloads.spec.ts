import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CDPSession } from "playwright-core";
import type { ServerMessage } from "../screens/messages.ts";
import type { Tab } from "./tab.ts";
import {
  arrivingDownloads,
  Arrivals,
  downloadFolder,
  Downloads,
  reserveDownload,
  saveArriving,
} from "./downloads.ts";

let home = "";

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "downloads-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function folders() {
  return {
    profileDir: path.join(home, "profile"),
    homeDir: home,
    userDirsFile: path.join(home, ".config", "user-dirs.dirs"),
  };
}

async function writePreferences(text: string) {
  await mkdir(path.join(home, "profile", "Default"), { recursive: true });
  await writeFile(path.join(home, "profile", "Default", "Preferences"), text);
}

async function writeUserDirs(text: string) {
  await mkdir(path.join(home, ".config"), { recursive: true });
  await writeFile(path.join(home, ".config", "user-dirs.dirs"), text);
}

test("the folder is Chrome's download directory from the profile preferences", async () => {
  await writePreferences(JSON.stringify({ download: { default_directory: "/data/chrome-saves" } }));
  expect(await downloadFolder(folders())).toBe("/data/chrome-saves");
});

test("the folder is the XDG download directory when Chrome has none set", async () => {
  await writePreferences(JSON.stringify({ download: { prompt_for_download: false } }));
  await writeUserDirs('XDG_DESKTOP_DIR="$HOME/Desktop"\nXDG_DOWNLOAD_DIR="$HOME/İndirilenler"\n');
  expect(await downloadFolder(folders())).toBe(path.join(home, "İndirilenler"));
});

test("the folder is the XDG download directory when the preferences are not JSON", async () => {
  await writePreferences("{ not json");
  await writeUserDirs('XDG_DOWNLOAD_DIR="/srv/inbox"\n');
  expect(await downloadFolder(folders())).toBe("/srv/inbox");
});

test("the folder is Downloads in the home folder when neither is set", async () => {
  expect(await downloadFolder(folders())).toBe(path.join(home, "Downloads"));
});

test("a download keeps its suggested name in a free folder", async () => {
  const target = await reserveDownload(path.join(home, "Downloads"), "report.csv");
  expect(target).toBe(path.join(home, "Downloads", "report.csv"));
});

test("a taken name gets a number before the extension like Chrome", async () => {
  const folder = path.join(home, "Downloads");
  await reserveDownload(folder, "report.csv");
  await reserveDownload(folder, "report.csv");
  expect(path.basename(await reserveDownload(folder, "report.csv"))).toBe("report (2).csv");
});

test("a taken name without an extension gets the number at its end", async () => {
  const folder = path.join(home, "Downloads");
  await reserveDownload(folder, "LICENSE");
  expect(path.basename(await reserveDownload(folder, "LICENSE"))).toBe("LICENSE (1)");
});

test("downloads that start together get different names", async () => {
  const folder = path.join(home, "Downloads");
  await Promise.all([1, 2, 3].map(() => reserveDownload(folder, "a.txt")));
  expect((await readdir(folder)).toSorted()).toEqual(["a (1).txt", "a (2).txt", "a.txt"]);
});

test("a suggested name with folders in it stays inside the download folder", async () => {
  const folder = path.join(home, "Downloads");
  expect(await reserveDownload(folder, "../../etc/passwd")).toBe(path.join(folder, "passwd"));
});

type Told = Extract<ServerMessage, { kind: "download" }>;

const NAME = "report.csv";

function browserWith(tab: () => Promise<Tab>) {
  // SAFETY: the arrivals only listen to the session and send it a cancel
  const session = Object.assign(new EventEmitter(), {
    send: async (method: string, { guid }: { guid: string }) => void asked.push([method, guid]),
  }) as EventEmitter & CDPSession;
  const asked: string[][] = [];
  const told: Told[] = [];
  const downloads = new Downloads((message) => told.push(message));
  const folder = arrivingDownloads({ dataDir: home });
  const arrivals = new Arrivals(session, { dataDir: home }, async (arriving) => {
    const from = await tab();
    const saving = saveArriving(Promise.resolve(path.join(home, "Downloads")), arriving);
    downloads.begin(from, arriving, saving);
    await saving.catch(() => undefined);
  });
  return {
    arrivals,
    downloads,
    asked,
    told,
    async begins(guid: string) {
      session.emit("Browser.downloadWillBegin", {
        guid,
        suggestedFilename: NAME,
        frameId: "frame",
        url: "https://files.example/report.csv",
      });
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, guid), guid);
    },
    moves: (guid: string, receivedBytes: number, totalBytes: number, state = "inProgress") =>
      session.emit("Browser.downloadProgress", { guid, receivedBytes, totalBytes, state }),
    raw: () => readdir(folder),
  };
}

// SAFETY: the list reads only the id, the owner and the screen of a tab
const tabOf = (id: string) => ({ id, owner: "one" }) as Tab;

test("two downloads of one name in one tab tell each its own progress", async () => {
  const { downloads, begins, moves } = browserWith(async () => tabOf("t1"));
  await begins("first");
  await begins("second");
  moves("second", 20, 200);
  moves("first", 10, 100);
  expect(downloads.list().map(({ received, size }) => [received, size])).toEqual([
    [10, 100],
    [20, 200],
  ]);
});

test("a download whose tab is found late has the progress made until then", async () => {
  const found = Promise.withResolvers<Tab>();
  const { told, begins, moves } = browserWith(() => found.promise);
  await begins("late");
  moves("late", 4096, 8192);
  found.resolve(tabOf("t1"));
  await Bun.sleep(0);
  expect(told).toMatchObject([{ received: 4096, size: 8192 }]);
});

test("a complete download has its content under its name", async () => {
  const { arrivals, begins, moves } = browserWith(async () => tabOf("t1"));
  await begins("whole");
  moves("whole", 5, 5, "completed");
  await Promise.all(arrivals.saving);
  expect(await readFile(path.join(home, "Downloads", NAME), "utf8")).toBe("whole");
});

test("a cancelled download asks the browser to end that one", async () => {
  const { downloads, asked, begins, moves } = browserWith(async () => tabOf("t1"));
  await begins("first");
  await begins("second");
  const entry = downloads.get(downloads.list()[1]?.download ?? "");
  if (!entry) throw new Error("No second download");
  const cancelling = downloads.cancel(entry);
  moves("second", 0, 0, "canceled");
  expect(await cancelling).toBe("cancelled");
  expect(asked).toEqual([["Browser.cancelDownload", "second"]]);
});

test("a download that runs when its browser ends is broken", async () => {
  const { arrivals, downloads, begins } = browserWith(async () => tabOf("t1"));
  await begins("running");
  await arrivals.end();
  expect(downloads.list()).toMatchObject([{ state: "broken", path: null }]);
});

test("the end of a browser leaves none of its unnamed files", async () => {
  const { arrivals, begins, moves, raw } = browserWith(async () => tabOf("t1"));
  await begins("whole");
  moves("whole", 5, 5, "completed");
  await arrivals.end();
  expect(await raw()).toEqual([]);
});
