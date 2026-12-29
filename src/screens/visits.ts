import type { BrowserContext } from "playwright-core";
import type { BrowserManager } from "../browser/manager.ts";
import type { Tab } from "../browser/tab.ts";
import { screenWorker } from "./extension/index.ts";
import { nativeId } from "./native-tabs.ts";

export async function finishVisits(context: BrowserContext, dataDir: string) {
  const worker = await screenWorker(context, dataDir);
  await worker.evaluate("finishVisits()");
}

export async function hideVisits(manager: BrowserManager, tab: Tab) {
  if (tab.browser !== "agents") return;
  const context = tab.page.context();
  if (context !== (await manager.ensureContext("agents"))) return;
  const worker = await screenWorker(context, manager.config.dataDir);
  const id = await nativeId(tab, worker);
  await worker.evaluate("hideVisits(" + id + ")");
}
