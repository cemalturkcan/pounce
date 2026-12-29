import { ToolError } from "../shared/errors.ts";
import type { Browser, BrowserContext } from "playwright-core";
import type { BrowserManager } from "../browser/manager.ts";
import type { Tab } from "../browser/tab.ts";
import { activeLogger } from "../log/logger.ts";

export const SECRET_TAB = "A secret tab is closed to tools.";
export const OWNER_HAS_TAB = "The owner has this tab in hand.";
const RELATED = "This tab is related to a tab the owner has in hand or marked secret.";
const INTERNAL = "Internal browser pages are closed to tools while screens are served.";
const observed = new WeakSet<Tab>();
const groups = new WeakMap<Tab, Set<Tab>>();

export function relatedTabs(tab: Tab) {
  return [...(groups.get(tab) ?? [tab])].filter((other) => !other.page.isClosed());
}

export function joinOpener(tab: Tab, opener: Tab) {
  const group = groups.get(opener) ?? new Set([opener]);
  if (!groups.has(opener)) opener.page.once("close", () => groups.get(opener)?.delete(opener));
  if (!groups.has(tab)) tab.page.once("close", () => groups.get(tab)?.delete(tab));
  groups.set(opener, group);
  for (const child of groups.get(tab) ?? [tab]) {
    group.add(child);
    groups.set(child, group);
  }
}

export function internalAddress(address: string) {
  const url = address
    .replace(/[\t\n\r]/g, "")
    .trim()
    .replace(/^(?:view-source:)+/i, "")
    .trim();
  return (
    /^(?:chrome(?:-extension|-untrusted|-search)?|devtools):/i.test(url) ||
    (/^about:/i.test(url) && !/^about:blank(?:$|[?#])/i.test(url))
  );
}

export function checkNavigation(manager: BrowserManager, address: string) {
  if (manager.screens && internalAddress(address)) throw new ToolError(INTERNAL);
}

function direct(tab: Tab) {
  if (tab.screen?.secret || checking.has(tab)) return SECRET_TAB;
  if (tab.screen?.holder) return OWNER_HAS_TAB;
  if ((tab.screen || observed.has(tab)) && internalAddress(tab.page.url())) return INTERNAL;
  return undefined;
}

export function refusal(tab: Tab) {
  return direct(tab) ?? (groups.get(tab) && relatedTabs(tab).some(direct) ? RELATED : undefined);
}

export function checkReach(manager: BrowserManager, target: BrowserContext | Browser) {
  if (!manager.screens) return;
  for (const tab of manager.listTabs()) {
    const context = tab.page.context();
    if (target !== context && target !== context.browser()) continue;
    const reason = refusal(tab);
    if (reason) throw new ToolError(reason);
  }
}

const checking = new WeakMap<Tab, { promise: Promise<void>; resolve: () => void }>();
const families = new WeakMap<Tab, { root: Tab; children: Set<Tab> }>();

export function checkingOpener(tab: Tab, pending: boolean) {
  if (pending) {
    observed.add(tab);
    checking.set(tab, Promise.withResolvers<void>());
    return;
  }
  checking.get(tab)?.resolve();
  checking.delete(tab);
}

export async function openerKnown(tab: Tab) {
  await checking.get(tab)?.promise;
}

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
