import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import type { Arriving } from "./downloads.ts";

type Load = { arriving: Arriving; copy: Promise<string>; url: string };

class Download {
  private readonly from: Page;
  private readonly load: Load;

  constructor(from: Page, load: Load) {
    this.from = from;
    this.load = load;
  }

  page() {
    return this.from;
  }

  url() {
    return this.load.url;
  }

  suggestedFilename() {
    return this.load.arriving.name;
  }

  path() {
    return this.load.copy;
  }

  async saveAs(target: string) {
    const file = await this.load.arriving.file;
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(file, target);
  }

  failure() {
    return this.load.arriving.file.then(
      () => null,
      ({ message }: Error) => message,
    );
  }

  cancel() {
    return this.load.arriving.cancel();
  }
}

type Emitter = { emit(event: "download", download: Download): boolean };

export function tellScripts(page: Page, load: Load) {
  const download = new Download(page, load);
  for (const heard of [page, page.context()])
    // SAFETY: Playwright's client Page and BrowserContext extend its EventEmitter, which has Node's emit method; only the type declarations leave it out.
    (heard as (BrowserContext | Page) & Emitter).emit("download", download);
}
