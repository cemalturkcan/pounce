import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import manifest from "./manifest.json" with { type: "json" };
import capture from "./capture.extension.js" with { type: "text" };
import worker from "./worker.extension.js" with { type: "text" };

export const ownTabSound = `if (!globalThis.startSound) { ${capture} }`;

const files = {
  "manifest.json": JSON.stringify(manifest),
  "capture.html": '<!doctype html><title>Tab sound</title><script src="capture.js"></script>',
  "capture.js": capture,
  "worker.js": worker,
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
