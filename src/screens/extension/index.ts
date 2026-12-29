import type { BrowserContext, CDPSession, Worker } from "playwright-core";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import manifest from "./manifest.json" with { type: "json" };
import capture from "./capture.extension.js" with { type: "text" };
import workerScript from "./worker.extension.js" with { type: "text" };

export const ownTabSound = `if (!globalThis.startSound) { ${capture} }`;

const files = {
  "manifest.json": JSON.stringify(manifest),
  "capture.html": '<!doctype html><title>Tab sound</title><script src="capture.js"></script>',
  "capture.js": capture,
  "worker.js": workerScript,
};

export function soundExtension(dataDir: string) {
  const path = resolve(dataDir, "tab-sound");
  const id = createHash("sha256")
    .update(path)
    .digest("hex")
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
  return { path, id, url: "chrome-extension://" + id + "/" };
}

export async function installSoundExtension(dataDir: string) {
  const { path, id } = soundExtension(dataDir);
  await mkdir(path, { recursive: true, mode: 0o700 });
  await Promise.all(
    Object.entries(files).map(([name, contents]) => writeFile(join(path, name), contents)),
  );
  return id;
}

async function loadWorker(
  context: BrowserContext,
  session: CDPSession,
  extension: ReturnType<typeof soundExtension>,
) {
  const { url, path } = extension;
  const soundWorker = (worker: Worker) => worker.url() === url + "worker.js";
  if (!context.serviceWorkers().some(soundWorker)) {
    const { id } = await session.send("Extensions.loadUnpacked", { path, enableInIncognito: true });
    if (id !== extension.id) throw new Error("Unexpected tab sound extension.");
  }
  const worker =
    context.serviceWorkers().find(soundWorker) ??
    (await context.waitForEvent("serviceworker", soundWorker));
  return worker;
}

const workers = new WeakMap<BrowserContext, Promise<Worker>>();

export function extensionWorker(
  context: BrowserContext,
  session: CDPSession,
  extension: ReturnType<typeof soundExtension>,
) {
  const existing = workers.get(context);
  if (existing) return existing;
  const opening = loadWorker(context, session, extension);
  workers.set(context, opening);
  const forget = () => workers.delete(context);
  void opening.then((worker) => worker.once("close", forget), forget);
  return opening;
}

export async function screenWorker(context: BrowserContext, dataDir: string) {
  const browser = context.browser();
  if (!browser) throw new Error("No browser.");
  const session = await browser.newBrowserCDPSession();
  try {
    return await extensionWorker(context, session, soundExtension(dataDir));
  } finally {
    await session.detach();
  }
}
