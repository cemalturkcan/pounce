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

export async function relatedTabs(manager: BrowserManager, tab: Tab) {
  const { targetInfos } = await (await tab.session).send("Target.getTargets");
  const tabs = manager.listTabs().filter((t) => t.page.context() === tab.page.context());
  const byId = new Map(tabs.map((t) => [t.targetId, t]));
  const links = new Map<Tab, Set<Tab>>();
  for (const { targetId, openerId, openerFrameId, canAccessOpener } of targetInfos) {
    if (!openerId) continue;
    const child = byId.get(targetId),
      parent = byId.get(openerId);
    if (!child || !parent) continue;
    const throughFrame =
      openerFrameId &&
      openerFrameId !== openerId &&
      child.openerId &&
      !manager.peekTab(child.openerId);
    if (!canAccessOpener && !throughFrame) continue;
    const family = links.get(parent) ?? new Set([parent]);
    links.set(parent, family);
    for (const member of links.get(child) ?? [child]) {
      family.add(member);
      links.set(member, family);
    }
  }
  for (const candidate of tabs) {
    const group = links.get(candidate);
    if (group) groups.set(candidate, group);
    else groups.delete(candidate);
  }
  return [...(links.get(tab) ?? [tab])];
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
  if (tab.screen?.secret || checking.has(tab)) return SECRET_TAB;
  if (tab.screen?.holder) return OWNER_HAS_TAB;
  return undefined;
}

export function refusal(tab: Tab, operation?: string) {
  const reason = direct(tab);
  if (reason) return reason;
  for (const other of groups.get(tab) ?? [])
    if (!other.page.isClosed() && direct(other)) return RELATED;
  if (
    operation !== "navigate" &&
    operation !== "tabs" &&
    (tab.screen || observed.has(tab)) &&
    internalAddress(tab.page.url(), "document")
  )
    return INTERNAL;
  return undefined;
}

export function checkReach(manager: BrowserManager, target: BrowserContext | Browser) {
  if (!manager.screens) return;
  for (const tab of manager.listTabs()) {
    const context = tab.page.context();
    if (target !== context && target !== context.browser()) continue;
    const reason = direct(tab);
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
