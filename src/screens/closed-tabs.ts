import { ToolError } from "../shared/errors.ts";
import type { Browser, BrowserContext } from "playwright-core";
import type { BrowserManager } from "../browser/manager.ts";
import type { Tab } from "../browser/tab.ts";
import { activeLogger } from "../log/logger.ts";

export const SECRET_TAB = "A secret tab is closed to tools.";
export const OWNER_HAS_TAB = "The owner has this tab in hand.";
const RELATED = "This tab is related to a tab the owner has in hand or marked secret.";
const INTERNAL = "Internal browser pages are closed to tools while screens are served.";

export async function settledGroup(tab: Tab): Promise<Tab[]> {
  const group = [...(tab.group ?? [])].filter((other) => !other.page.isClosed());
  const opening = group.find((other) => other.birth);
  if (!opening) return [...new Set([tab, ...group])];
  await opening.birth?.promise;
  return settledGroup(tab);
}

export function internalAddress(
  address: string,
  kind: "navigation" | "document" = "navigation",
): boolean {
  if (
    kind === "document" &&
    (address === "chrome-error://chromewebdata/" || address === "about:srcdoc")
  )
    return false;
  let url = URL.parse(address);
  while (url?.protocol === "view-source:") url = URL.parse(url.pathname);
  if (!url) return true;
  if (url.protocol === "about:") return url.pathname.toLowerCase() !== "blank";
  return !["http:", "https:", "data:", "blob:", "file:"].includes(url.protocol);
}

export function checkNavigation(manager: BrowserManager, address: string) {
  if (manager.screens && internalAddress(address)) throw new ToolError(INTERNAL);
}

function direct(tab: Tab) {
  if (tab.screen?.secret) return SECRET_TAB;
  if (tab.screen?.holder) return OWNER_HAS_TAB;
  return undefined;
}

export function refusal(tab: Tab, operation?: string) {
  const reason = direct(tab) ?? (tab.birth && !tab.group ? SECRET_TAB : undefined);
  if (reason) return reason;
  for (const other of tab.group ?? []) if (!other.page.isClosed() && direct(other)) return RELATED;
  if (
    operation !== "navigate" &&
    operation !== "tabs" &&
    (tab.screen || tab.group) &&
    internalAddress(tab.page.url(), "document")
  )
    return INTERNAL;
  return undefined;
}

export function reachRefusal(manager: BrowserManager, target: BrowserContext | Browser) {
  if (!manager.screens) return undefined;
  for (const tab of manager.listTabs()) {
    const context = tab.page.context();
    if (target !== context && target !== context.browser()) continue;
    const reason = direct(tab);
    if (reason) return reason;
  }
  return undefined;
}

const families = new WeakMap<Tab, { root: Tab; children: Set<Tab> }>();

export function hiddenTab(tab: Tab) {
  const reason = refusal(tab);
  return !!reason && reason !== OWNER_HAS_TAB;
}

export function closedToAgents(tab: Tab) {
  return !!refusal(tab);
}

export function seal(tab: Tab, opener?: Tab) {
  if (!tab.screen || families.has(tab)) return;
  tab.screen.secret = true;
  tab.handoff?.abort();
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
