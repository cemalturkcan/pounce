import type { Browser } from "playwright-core";
import type { BrowserManager } from "../browser/manager.ts";
import type { Tab } from "../browser/tab.ts";
import { activeLogger } from "../log/logger.ts";

export const SECRET_TAB = "A secret tab is closed to tools.";
const checking = new WeakSet<Tab>();
const families = new WeakMap<Tab, { root: Tab; children: Set<Tab> }>();

export function checkingOpener(tab: Tab, pending: boolean) {
  if (pending) checking.add(tab);
  else checking.delete(tab);
}

export function hiddenTab(tab: Tab) {
  return tab.screen?.secret || checking.has(tab);
}

export function closedToAgents(tab: Tab) {
  return hiddenTab(tab) || Boolean(tab.screen?.holder);
}

export function seal(tab: Tab, opener?: Tab) {
  if (!tab.screen || families.has(tab)) return;
  tab.screen.secret = true;
  activeLogger()?.silenceTab(tab.id);
  const family = (opener && families.get(opener)) ?? { root: tab, children: new Set<Tab>() };
  families.set(tab, family);
  if (family.root !== tab) {
    family.children.add(tab);
    tab.page.once("close", () => family.children.delete(tab));
  }
}

export function rootGone(tab: Tab) {
  return families.get(tab)?.root.page.isClosed();
}

export async function closePopups(manager: BrowserManager, tab: Tab) {
  const family = families.get(tab);
  if (!family || tab !== family.root) return;
  const results = await Promise.allSettled(
    [...family.children].map((child) => manager.closeTab(child.id, { reason: "turp" })),
  );
  if (results.some((result) => result.status === "rejected") && family.children.size)
    throw new Error("A secret popup could not be closed.");
}

const traces = new WeakMap<Browser, () => Promise<void>>();

export function noteTrace(browser: Browser, running: boolean) {
  if (!running) return void traces.delete(browser);
  let ending: Promise<void> | undefined;
  traces.set(
    browser,
    () =>
      (ending ??= browser.stopTracing().then(() => {
        traces.delete(browser);
      })),
  );
}

export async function stopTraces(tab: Tab) {
  const context = tab.page.context();
  const browser = context.browser();
  await Promise.all([context.tracing.stop(), browser && traces.get(browser)?.()]);
}
