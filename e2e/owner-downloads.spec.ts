import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, stat } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { inSequence, repeatUntil } from "../src/shared/async.ts";
import {
  type HarnessSetup,
  type McpHarness,
  setDownloadPreferences,
  startMcpHarness,
} from "../tests/mcpHarness.ts";
import { ownDesktop, windowNames } from "./desktop.ts";
import { connectPeer, serveScreens, type Peer } from "./screens-peer.ts";
import { openedTab } from "./tools-harness.ts";

const PACKAGE_DIR = path.dirname(import.meta.dir);
const PUBLIC = "192.0.2.10";
const WHOLE = Buffer.alloc(4_000_000, "x");
const LONG = `${"ş".repeat(126)}.pdf`;
const net = { up: true };
let rest = Promise.withResolvers<void>();

const attached = (name: string) => ({
  "content-type": "application/octet-stream",
  "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
});

function sendWithRanges(request: http.IncomingMessage, response: http.ServerResponse) {
  if (!net.up) return void request.socket.destroy();
  const from = Number(/bytes=(\d+)-/.exec(request.headers.range ?? "")?.[1] ?? 0);
  const range = `bytes ${from}-${WHOLE.length - 1}/${WHOLE.length}`;
  if (from) response.setHeader("content-range", range);
  response.writeHead(from ? 206 : 200, {
    ...attached("drop.bin"),
    etag: '"one"',
    "accept-ranges": "bytes",
    "content-length": WHOLE.length - from,
  });
  if (from) return void response.end(WHOLE.subarray(from));
  response.write(WHOLE.subarray(0, 1_500_000));
  void rest.promise.then(() => {
    if (net.up) response.end(WHOLE.subarray(1_500_000));
    else request.socket.destroy();
  });
}

const site = http.createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://site");
  if (pathname === "/drop") return void sendWithRanges(request, response);
  if (pathname === "/long") return void response.writeHead(200, attached(LONG)).end("text");
  if (pathname === "/file") return void response.writeHead(200, attached("real.bin")).end("text");
  response.writeHead(200, { "content-type": "text/html" }).end(
    `<title>Files</title>
    <p><a id="file" href="/file">file</a>
    <p><a id="long" href="/long">long</a>
    <p><a id="drop" href="/drop">drop</a>`,
  );
});
let port = 0;
let siteUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => void site.listen(0, "127.0.0.1", resolve));
  // SAFETY: a server that listens on a port has an address with it
  ({ port } = site.address() as AddressInfo);
  siteUrl = `http://127.0.0.1:${port}/`;
});

afterAll(() => {
  site.closeAllConnections();
  site.close();
});

type Setup = Pick<HarnessSetup, "env" | "prepare">;

async function withPounce(use: (harness: McpHarness) => Promise<void>, setup: Setup = {}) {
  rest = Promise.withResolvers();
  net.up = true;
  const harness = await startMcpHarness({
    name: "owner-downloads",
    ...setup,
    env: {
      WEB_AGENT_DEFAULT_LAUNCH_ARGS: `--host-resolver-rules=MAP ${PUBLIC} 127.0.0.1:${port} --unsafely-treat-insecure-origin-as-secure=http://${PUBLIC}`,
      ...setup.env,
    },
  });
  try {
    await use(harness);
  } finally {
    await harness.close();
  }
}

const folderOf = ({ workDir }: McpHarness) => path.join(workDir, "Downloads");

async function filesIn(folder: string) {
  const names = await readdir(folder).catch(() => []);
  const sizes = await Promise.all(
    names.map(async (name) => {
      const found = await stat(path.join(folder, name)).catch(() => undefined);
      return found?.isFile() ? `${name}:${found.size}` : [];
    }),
  );
  return sizes.flat().toSorted();
}

const soon = <Found>(look: () => Promise<Found | undefined>) =>
  repeatUntil(look, { delayMs: () => 100, giveUp: (made) => made >= 100 });

const arrives = (harness: McpHarness, entry: string) =>
  soon(async () => (await filesIn(folderOf(harness))).includes(entry) || undefined);

function ownerContext({ deps }: McpHarness): BrowserContext {
  const context = deps.manager.ownerContext;
  if (!context) throw new Error("The owner's browser does not run");
  return context;
}

async function personalPage(harness: McpHarness, address = siteUrl) {
  await harness.deps.manager.openForUser(address);
  const page = ownerContext(harness)
    .pages()
    .findLast((open) => open.url() === address);
  if (!page) throw new Error("The personal page did not open");
  return page;
}

const listed = (page: Page) =>
  page.locator("downloads-item").evaluateAll((items) =>
    items.map((item) =>
      [...(item.shadowRoot?.querySelectorAll<HTMLElement>("*") ?? [])]
        .filter((part) => part.offsetWidth && !part.children.length && part.textContent?.trim())
        .map((part) => part.textContent?.trim())
        .join(" / "),
    ),
  );

async function listShows(page: Page, text: string) {
  return soon(async () => (await listed(page)).find((entry) => entry.includes(text)));
}

async function resume(list: Page) {
  await list.locator("downloads-item #more-actions").first().click();
  await list.locator(".dropdown-item", { hasText: "Resume" }).first().click();
}

async function endOf(harness: McpHarness) {
  await ownerContext(harness).close();
  await Bun.sleep(500);
}

async function chromeProcess(context: BrowserContext) {
  const session = await context.browser()?.newBrowserCDPSession();
  const { processInfo } = (await session?.send("SystemInfo.getProcessInfo")) ?? { processInfo: [] };
  const id = processInfo.find(({ type }) => type === "browser")?.id;
  if (!id) throw new Error("No browser process");
  return id;
}

test("a file the owner resumes after the network was gone is whole in their folder and stays", () =>
  withPounce(async (harness) => {
    const page = await personalPage(harness);
    await page.click("#drop");
    const list = await personalPage(harness, "chrome://downloads/");
    await listShows(list, "drop.bin");
    net.up = false;
    rest.resolve();
    await listShows(list, "Failed");
    net.up = true;
    await resume(list);
    expect(await arrives(harness, `drop.bin:${WHOLE.length}`)).toBe(true);
    await endOf(harness);
    expect(await filesIn(folderOf(harness))).toEqual([`drop.bin:${WHOLE.length}`]);
  }));

test("Chrome's list names a finished file and has it", () =>
  withPounce(async (harness) => {
    const page = await personalPage(harness);
    await page.click("#file");
    await arrives(harness, "real.bin:4");
    await Bun.sleep(500);
    const list = await personalPage(harness, "chrome://downloads/");
    const entry = await listShows(list, "real.bin");
    expect(entry).toBeDefined();
    expect(entry).not.toContain("Deleted");
  }));

test("every file of a frame that goes away at once lies whole under its name in the owner's folder", () =>
  withPounce(async (harness) => {
    const url = `http://${PUBLIC}/`;
    const id = openedTab(await harness.ok("navigate", { browser: "owner", url }));
    const { page } = harness.deps.manager.getTab(id);
    await inSequence(
      Array.from({ length: 12 }, (_, turn) => turn),
      async (turn) => {
        await page.evaluate(
          (ms) => {
            const frame = document.createElement("iframe");
            frame.src = "/file";
            document.body.append(frame);
            setTimeout(() => frame.remove(), ms);
          },
          5 + turn * 2,
        );
        await Bun.sleep(80);
      },
    );
    await Bun.sleep(3000);
    const files = await filesIn(folderOf(harness));
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => /^real( \(\d+\))?\.bin:4$/.test(file))).toBe(true);
    await endOf(harness);
    expect(await filesIn(folderOf(harness))).toEqual(files);
  }));

async function goesOnAfter(harness: McpHarness) {
  const left = await filesIn(folderOf(harness));
  expect(left).toContain("real.bin:4");
  expect(left.some((file) => file.includes(".crdownload:"))).toBe(true);
  rest.resolve();
  const list = await personalPage(harness, "chrome://downloads/");
  await listShows(list, "drop.bin");
  await resume(list);
  expect(await arrives(harness, `drop.bin:${WHOLE.length}`)).toBe(true);
}

const loads = (harness: McpHarness) =>
  soon(async () =>
    (await filesIn(folderOf(harness))).find((file) => file.includes(".crdownload:")),
  );

test("a file on its way when Chrome is killed goes on at the next start", () =>
  withPounce(async (harness) => {
    const page = await personalPage(harness);
    await page.click("#file");
    await arrives(harness, "real.bin:4");
    await page.click("#drop");
    await loads(harness);
    await Bun.sleep(1500);
    const context = ownerContext(harness);
    const gone = context.waitForEvent("close");
    process.kill(await chromeProcess(context), "SIGKILL");
    await gone;
    await goesOnAfter(harness);
  }));

test("a finished file stays, in the folder and in Chrome's list, when pounce is killed", () =>
  withPounce(async (harness) => {
    const pounce = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { BrowserManager } = await import("${PACKAGE_DIR}/src/browser/manager.ts");
         const { loadConfig } = await import("${PACKAGE_DIR}/src/config/config.ts");
         const manager = new BrowserManager(loadConfig(process.env));
         await manager.openForUser("${siteUrl}");
         const page = manager.ownerContext.pages().find((open) => open.url() === "${siteUrl}");
         await page.click("#file");
         await page.click("#drop");
         setInterval(() => undefined, 1000);`,
      ],
      {
        env: {
          ...process.env,
          HOME: harness.workDir,
          WEB_AGENT_DATA_DIR: harness.workDir,
          WEB_AGENT_HEADLESS: "true",
          WEB_AGENT_PASSWORD_STORE: "basic",
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    await loads(harness);
    await arrives(harness, "real.bin:4");
    await Bun.sleep(1500);
    pounce.kill("SIGKILL");
    await pounce.exited;
    await Bun.sleep(2000);
    expect(await filesIn(folderOf(harness))).toEqual(["real.bin:4"]);
    const list = await personalPage(harness, "chrome://downloads/");
    expect(await listShows(list, "real.bin")).not.toContain("Deleted");
  }));

async function toldOf(peer: Peer, state: "running" | "complete" | "cancelled") {
  const message = await peer.next((heard) => heard.kind === "download" && heard.state === state);
  if (message.kind !== "download") throw new Error(JSON.stringify(message));
  return message;
}

const savedIn = (text: string) => /download saved to (.+)$/m.exec(text)?.[1];

async function told(harness: McpHarness, tab: string, target: string) {
  const clicked = savedIn(await harness.ok("click", { tab, target }));
  const later = async () => savedIn(await harness.ok("press", { tab, key: "Shift" }));
  return clicked ?? (await soon(later));
}

const CASES = {
  agents: { address: () => siteUrl, own: [] },
  owner: { address: () => `http://${PUBLIC}/`, own: ["real.bin:4"] },
};

test.each(["agents", "owner"] as const)(
  "a file an agent loads in browser %s comes to its folder, and what Chrome saved stays",
  (browser) =>
    withPounce(async (harness) => {
      const { address, own } = CASES[browser];
      const tab = openedTab(await harness.ok("navigate", { browser, url: address() }));
      const file = path.join(folderOf(harness), "agent", "real.bin");
      expect(await told(harness, tab, "#file")).toBe(file);
      expect(await readFile(file, "utf8")).toBe("text");
      await harness.deps.manager.getTab(tab).page.context().close();
      await Bun.sleep(500);
      expect(await filesIn(folderOf(harness))).toEqual(own);
    }),
);

async function agentsPage(harness: McpHarness) {
  const tab = openedTab(await harness.ok("navigate", { browser: "agents", url: siteUrl }));
  return { tab, page: harness.deps.manager.getTab(tab).page };
}

test("a file resumed in the agents' browser after the network was gone comes to its session", () =>
  withPounce(async (harness) => {
    const { tab, page } = await agentsPage(harness);
    await page.click("#drop");
    const list = await page.context().newPage();
    await list.goto("chrome://downloads/");
    await listShows(list, "drop.bin");
    net.up = false;
    rest.resolve();
    await listShows(list, "Failed");
    net.up = true;
    await resume(list);
    const file = path.join(folderOf(harness), "agent", "drop.bin");
    expect(await soon(async () => savedIn(await harness.ok("press", { tab, key: "Shift" })))).toBe(
      file,
    );
    expect((await stat(file)).size).toBe(WHOLE.length);
  }));

test("a file that cannot be saved for an agent is kept and told, also after the end of its browser", () =>
  withPounce(async (harness) => {
    const { tab, page } = await agentsPage(harness);
    await mkdir(folderOf(harness), { recursive: true });
    await chmod(folderOf(harness), 0o555);
    const file = await told(harness, tab, "#file");
    await chmod(folderOf(harness), 0o755);
    expect(file).toBe(path.join(harness.workDir, "downloads", "unsaved", "real.bin"));
    await page.context().close();
    await Bun.sleep(500);
    expect(await readFile(file ?? "", "utf8")).toBe("text");
  }));

test("a name longer than the file system takes is shortened for an agent", () =>
  withPounce(async (harness) => {
    const { tab } = await agentsPage(harness);
    const file = await told(harness, tab, "#long");
    expect(path.basename(file ?? "")).toBe(`${"ş".repeat(125)}.pdf`);
    expect(await readFile(file ?? "", "utf8")).toBe("text");
  }));

async function loading(
  use: (loaded: { harness: McpHarness; peer: Peer; tab: string }) => Promise<void>,
) {
  await withPounce(async (harness) => {
    const stop = await serveScreens(harness);
    const peer = await connectPeer(harness);
    try {
      const url = `http://${PUBLIC}/`;
      const tab = openedTab(await harness.ok("navigate", { browser: "owner", url }));
      await harness.deps.manager.getTab(tab).page.click("#drop");
      await loads(harness);
      await use({ harness, peer, tab });
    } finally {
      peer.socket.destroy();
      stop?.();
    }
  });
}

const finishes = async (harness: McpHarness) => {
  await Bun.sleep(500);
  rest.resolve();
  return arrives(harness, `drop.bin:${WHOLE.length}`);
};

test.each([
  ["by hand", ({ deps }: McpHarness, tab: string) => deps.manager.getTab(tab).page.close()],
  ["by its session", (harness: McpHarness) => harness.ok("close_session_tabs")],
])(
  "a file an agent loads in the owner's browser comes whole after its tab is closed %s",
  (_who, close) =>
    loading(async ({ harness, peer, tab }) => {
      await close(harness, tab);
      expect(await finishes(harness)).toBe(true);
      expect(await toldOf(peer, "complete")).toMatchObject({
        path: path.join(folderOf(harness), "agent", "drop.bin"),
      });
    }),
);

test.each(["cancel_download", "collect_download"] as const)(
  "%s leaves a file on its way in the owner's browser to Chrome and makes no copy",
  (kind) =>
    loading(async ({ harness, peer }) => {
      const { download } = await toldOf(peer, "running");
      peer.send({ kind, id: 1, download });
      expect(await peer.done(1)).toMatchObject({ kind: "done", to: kind });
      expect(await finishes(harness)).toBe(true);
      await Bun.sleep(500);
      expect(await filesIn(path.join(folderOf(harness), "agent"))).toEqual([]);
    }),
);

test("a cancelled download in the owner's browser is told as cancelled", () =>
  loading(async ({ peer }) => {
    const { download } = await toldOf(peer, "running");
    peer.send({ kind: "cancel_download", id: 1, download });
    expect(await toldOf(peer, "cancelled")).toMatchObject({ path: null });
  }));

test("the owner's browser waits with its last window for a file whose download Turp cancelled", () =>
  loading(async ({ harness, peer }) => {
    const { download } = await toldOf(peer, "running");
    peer.send({ kind: "cancel_download", id: 1, download });
    await peer.done(1);
    const context = ownerContext(harness);
    const gone = context.waitForEvent("close", { timeout: 20_000 });
    await inSequence(context.pages(), (open) => open.close());
    expect(await finishes(harness)).toBe(true);
    await gone;
  }));

test("a file that begins while an agent only looks stays with the owner's browser", () =>
  withPounce(async (harness) => {
    const url = `http://${PUBLIC}/`;
    const id = openedTab(await harness.ok("navigate", { browser: "owner", url }));
    const tab = harness.deps.manager.getTab(id);
    tab.browse = { dismissDialogs: true, blockDownloads: true };
    await tab.page.click("#drop");
    await loads(harness);
    expect(await finishes(harness)).toBe(true);
  }));

test("a script cannot cancel a download in the owner's browser", () =>
  withPounce(async (harness) => {
    const url = `http://${PUBLIC}/`;
    const tab = openedTab(await harness.ok("navigate", { browser: "owner", url }));
    const { text } = await harness.call("run_script", {
      tab,
      code: `const [download] = await Promise.all([page.waitForEvent("download"), page.click("#drop")]);
        await download.cancel();`,
    });
    expect(text).toContain("download.cancel is not a function");
    expect(await finishes(harness)).toBe(true);
  }));

test("a script hears of a download in the owner's browser and reads its file", () =>
  withPounce(async (harness) => {
    const url = `http://${PUBLIC}/`;
    const tab = openedTab(await harness.ok("navigate", { browser: "owner", url }));
    const target = path.join(harness.workDir, "copies", "mine.bin");
    const result = await harness.ok("run_script", {
      tab,
      code: `const [download] = await Promise.all([page.waitForEvent("download"), page.click("#file")]);
        await download.saveAs(${JSON.stringify(target)});
        return [download.suggestedFilename(), download.url(), await download.failure(), await download.path()].join(" ");`,
    });
    expect(result).toContain(
      `real.bin ${url}file  ${path.join(folderOf(harness), "agent", "real.bin")}`,
    );
    expect(await readFile(target, "utf8")).toBe("text");
    expect(await filesIn(folderOf(harness))).toEqual(["real.bin:4"]);
  }));

const onDesktop =
  (use: (harness: McpHarness, page: Page) => Promise<void>, setup: Setup = {}) =>
  async () => {
    const desktop = await ownDesktop();
    try {
      await withPounce(
        async (harness) => {
          const page = await personalPage(harness);
          await page.bringToFront();
          await Bun.sleep(1000);
          await use(harness, page);
        },
        { ...setup, env: { WEB_AGENT_HEADLESS: "false" } },
      );
    } finally {
      await desktop.close();
    }
  };

const keys = async (...pressed: string[]) =>
  void (await Bun.spawn(["xdotool", "key", ...pressed], { env: process.env }).exited);

const windowOf = (name: string) =>
  soon(async () => (await windowNames()).find((title) => title.startsWith(name)));

test(
  "Ctrl+S opens Chrome's own window",
  onDesktop(async (_harness, page) => {
    await page.mouse.click(400, 400);
    await keys("ctrl+s");
    expect(await windowOf("Save File")).toBe("Save File");
  }),
);

test(
  '"Save link as" opens Chrome\'s own window',
  onDesktop(async (_harness, page) => {
    await page.click("#file", { button: "right" });
    await Bun.sleep(500);
    await keys("k");
    expect(await windowOf("Save File")).toBe("Save File");
  }),
);

test.each([
  ["a name longer than the file system takes", "#long", 0o755],
  ["a file for a folder that cannot be written", "#file", 0o555],
])("%s makes Chrome ask where to save", (_case, link, mode) =>
  onDesktop(async (harness, page) => {
    await mkdir(folderOf(harness), { recursive: true });
    await chmod(folderOf(harness), mode);
    await page.click(link);
    expect(await windowOf("Save File")).toBe("Save File");
    await chmod(folderOf(harness), 0o755);
  })(),
);

test(
  "a click asks where to save when the owner has set Chrome so",
  onDesktop(
    async (_harness, page) => {
      await page.click("#file");
      expect(await windowOf("Save File")).toBe("Save File");
    },
    {
      prepare: async (config) => {
        await setDownloadPreferences(config, {
          default_directory: path.join(config.homeDir, "Downloads"),
          prompt_for_download: true,
        });
      },
    },
  ),
);

test(
  "a file from an incognito window asks as Chrome does there and leaves the owner's others alone",
  onDesktop(async (harness, page) => {
    await page.click("#file");
    await arrives(harness, "real.bin:4");
    const opened = ownerContext(harness).waitForEvent("page");
    await keys("ctrl+shift+n");
    const incognito = await opened;
    await incognito.goto(siteUrl);
    await incognito.click("#file");
    expect(await windowOf("Save File")).toBe("Save File");
    expect(await filesIn(folderOf(harness))).toContain("real.bin:4");
  }),
);
