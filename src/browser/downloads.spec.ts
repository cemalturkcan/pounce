import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CDPSession } from "playwright-core";
import { repeatUntil } from "../shared/async.ts";
import type { ServerMessage } from "../screens/messages.ts";
import type { Tab } from "./tab.ts";
import {
  type Arriving,
  arrivingDownloads,
  Arrivals,
  CaughtFiles,
  copyForAgent,
  downloadFolder,
  Downloads,
  reserveDownload,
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

test("a name longer than the file system takes is cut between its letters and keeps its ending", async () => {
  const folder = path.join(home, "Downloads");
  const name = `${"ş".repeat(150)}.pdf`;
  const first = await reserveDownload(folder, name);
  const second = await reserveDownload(folder, name);
  expect([first, second].map((file) => path.basename(file))).toEqual([
    `${"ş".repeat(125)}.pdf`,
    `${"ş".repeat(123)} (1).pdf`,
  ]);
});

test("a name that is one long ending is cut too", async () => {
  const target = await reserveDownload(path.join(home, "Downloads"), `.a.${"b".repeat(300)}`);
  expect(path.basename(target)).toBe(`.a.${"b".repeat(252)}`);
});

type Told = Extract<ServerMessage, { kind: "download" }>;

const NAME = "report.csv";
const inbox = () => path.join(home, "Downloads");

type Save = (arriving: Arriving) => Promise<string>;

function browserWith(tab: () => Promise<Tab>, save?: Save) {
  // SAFETY: the arrivals only listen to the session and send it a cancel
  const session = Object.assign(new EventEmitter(), {
    send: async (method: string, { guid }: { guid: string }) => void asked.push([method, guid]),
  }) as EventEmitter & CDPSession;
  const asked: string[][] = [];
  const told: Told[] = [];
  const downloads = new Downloads((message) => told.push(message));
  const folder = arrivingDownloads({ dataDir: home });
  const caught = new CaughtFiles({ dataDir: home });
  const saveCaught: Save = (arriving) => caught.save(Promise.resolve(inbox()), arriving);
  const arrivals = new Arrivals(session, false, async (arriving) => {
    const from = await tab();
    const saving = (save ?? saveCaught)(arriving);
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
      session.emit("Browser.downloadProgress", {
        guid,
        receivedBytes,
        totalBytes,
        state,
        filePath: state === "completed" ? path.join(folder, guid) : undefined,
      }),
    follow: () => caught.follow((whole) => arrivals.resumed(whole)),
    async goesOn(guid: string) {
      await rename(path.join(folder, guid), path.join(folder, `${guid}.crdownload`));
      await rename(path.join(folder, `${guid}.crdownload`), path.join(folder, guid));
      await repeatUntil(async () => downloads.list().length > 1 || undefined, {
        delayMs: () => 10,
        giveUp: (made) => made >= 200,
      });
    },
    async settled() {
      await Promise.all(arrivals.saving);
      await Promise.all(downloads.list().map(({ download }) => downloads.get(download)?.settled));
    },
    end: () => arrivals.end().then(() => caught.clear()),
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

test("the end of the agents' browser leaves none of the files that were saved", async () => {
  const { begins, moves, end, raw } = browserWith(async () => tabOf("t1"));
  await begins("whole");
  moves("whole", 5, 5, "completed");
  await end();
  expect(await raw()).toEqual([]);
});

test("a download that goes on after it broke is saved and told as a new one", async () => {
  const { downloads, begins, moves, follow, goesOn, settled } = browserWith(async () =>
    tabOf("t1"),
  );
  await begins("resumed");
  moves("resumed", 2, 7, "canceled");
  follow();
  await goesOn("resumed");
  await settled();
  expect(downloads.list()).toMatchObject([
    { state: "broken", path: null },
    { state: "complete", path: path.join(inbox(), NAME) },
  ]);
});

test("a file that cannot be saved is kept under its name past the end of the browser", async () => {
  await writeFile(inbox(), "not a folder");
  const { downloads, begins, moves, settled, end } = browserWith(async () => tabOf("t1"));
  await begins("whole");
  moves("whole", 5, 5, "completed");
  await settled();
  await end();
  const kept = path.join(arrivingDownloads({ dataDir: home }), "unsaved", NAME);
  expect(downloads.list()).toMatchObject([{ state: "complete", path: kept }]);
  expect(await readFile(kept, "utf8")).toBe("whole");
});

test("a copy for the agents leaves the file where Chrome put it", async () => {
  const agent = path.join(inbox(), "agent");
  const { begins, moves, settled, end, raw, downloads } = browserWith(
    async () => tabOf("t1"),
    (arriving) => copyForAgent(Promise.resolve(agent), arriving),
  );
  await begins("whole");
  moves("whole", 5, 5, "completed");
  await settled();
  await end();
  expect(downloads.list()).toMatchObject([{ path: path.join(agent, NAME) }]);
  expect(await raw()).toEqual(["whole"]);
});

test("a copy that cannot be made names the file Chrome saved", async () => {
  await writeFile(inbox(), "not a folder");
  const failed = Promise.withResolvers<string>();
  const { begins, moves } = browserWith(
    async () => tabOf("t1"),
    (arriving) => {
      const copy = copyForAgent(Promise.resolve(inbox()), arriving);
      copy.catch(({ message }: Error) => failed.resolve(message));
      return copy;
    },
  );
  await begins("whole");
  moves("whole", 5, 5, "completed");
  expect(await failed.promise).toEndWith(
    `Chrome saved it to ${path.join(arrivingDownloads({ dataDir: home }), "whole")}`,
  );
});
