import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Download } from "playwright-core";
import type { ServerMessage } from "../screens/messages.ts";
import type { Tab } from "./tab.ts";
import { downloadFolder, Downloads, reserveDownload } from "./downloads.ts";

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

const URL_OF_FILE = "https://files.example/report.csv";
const NAME = "report.csv";

// SAFETY: the list reads only the id, the owner and the screen of a tab
const tabOf = (id: string) => ({ id, owner: "one" }) as Tab;

function downloadsOfOneUrl() {
  const told: Told[] = [];
  const downloads = new Downloads((message) => told.push(message));
  const mine = tabOf("t1");
  const progress = (guid: string, receivedBytes: number, totalBytes: number, state: string) =>
    downloads.arrived({ guid, receivedBytes, totalBytes, state });
  return {
    downloads,
    mine,
    progress,
    announce: (guid: string, from: Promise<Tab | undefined> = Promise.resolve(mine)) =>
      downloads.arriving({ guid, url: URL_OF_FILE, suggestedFilename: NAME }, from),
    begin(tab = mine) {
      // SAFETY: the list reads only the address and the name of a download and calls its cancel
      const download = {
        url: () => URL_OF_FILE,
        suggestedFilename: () => NAME,
        cancel: async () => undefined,
      } as Download;
      downloads.begin(tab, download, new Promise(() => undefined));
      return told.at(-1)?.download ?? "";
    },
    shown: (id: string) => {
      const message = downloads.get(id)?.message;
      return [message?.received, message?.size];
    },
  };
}

test("a download of a name that was collected before starts without its progress", async () => {
  const { downloads, announce, progress, begin, shown } = downloadsOfOneUrl();
  await announce("first");
  const first = downloads.get(begin());
  progress("first", 13, 13, "inProgress");
  if (first) void downloads.collect(first);
  await announce("second");
  const second = begin();
  progress("second", 4096, 8192, "inProgress");
  expect(shown(second)).toEqual([4096, 8192]);
});

test("a download does not take the progress of one that comes from no tab of an agent", async () => {
  const { announce, progress, begin, shown } = downloadsOfOneUrl();
  await announce("elsewhere", Promise.resolve(undefined));
  progress("elsewhere", 13, 130, "inProgress");
  await announce("mine");
  const id = begin();
  progress("mine", 4096, 8192, "inProgress");
  expect(shown(id)).toEqual([4096, 8192]);
});

test("a download does not take the progress of one that comes from another tab", async () => {
  const { mine, announce, progress, begin, shown } = downloadsOfOneUrl();
  const other = tabOf("t2");
  await announce("other", Promise.resolve(other));
  await announce("mine");
  const ids = [begin(mine), begin(other)];
  progress("other", 10, 100, "inProgress");
  progress("mine", 20, 200, "inProgress");
  expect(ids.map(shown)).toEqual([
    [20, 200],
    [10, 100],
  ]);
});

test("a download whose tab is found late has the progress made until then", async () => {
  const { mine, announce, progress, begin, shown } = downloadsOfOneUrl();
  const found = Promise.withResolvers<Tab>();
  const announced = announce("late", found.promise);
  const id = begin();
  progress("late", 4096, 8192, "inProgress");
  found.resolve(mine);
  await announced;
  expect(shown(id)).toEqual([4096, 8192]);
});

test("a download has no progress when it cannot be told where it comes from", async () => {
  const { announce, progress, begin, shown } = downloadsOfOneUrl();
  await announce("lost", Promise.reject(new Error("The target closed.")));
  const id = begin();
  progress("lost", 4096, 8192, "inProgress");
  expect(shown(id)).toEqual([0, null]);
});

test("two downloads of one name in one tab tell each its own progress", async () => {
  const { announce, progress, begin, shown } = downloadsOfOneUrl();
  await announce("first");
  await announce("second");
  const ids = [begin(), begin()];
  progress("second", 20, 200, "inProgress");
  progress("first", 10, 100, "inProgress");
  expect(ids.map(shown)).toEqual([
    [10, 100],
    [20, 200],
  ]);
});
