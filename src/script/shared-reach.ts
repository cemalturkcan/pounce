import type { Browser, BrowserContext } from "playwright-core";
import type { BrowserManager } from "../browser/manager.ts";
import type { AgentWork } from "../screens/holder.ts";
import { listensTo, type PageEvents } from "./page-events.ts";
import type { Callable } from "./wire.ts";

const CONTEXT_WITHOUT_CONTENT = new Set([
  "addCookies",
  "browser",
  "clearCookies",
  "clearPermissions",
  "clock",
  "close",
  "grantPermissions",
  "isClosed",
  "newCDPSession",
  "newPage",
  "off",
  "removeListener",
  "request",
  "setDefaultNavigationTimeout",
  "setDefaultTimeout",
  "setExtraHTTPHeaders",
  "setGeolocation",
  "setHTTPCredentials",
  "setOffline",
]);
const BROWSER_WITHOUT_CONTENT = new Set([
  "browserType",
  "close",
  "contexts",
  "isConnected",
  "newContext",
  "newPage",
  "off",
  "removeListener",
  "version",
]);
const EVENTS_WITHOUT_CONTENT = new Set(["close", "context", "disconnected", "page"]);

export function reachShared(
  { manager, work, events }: { manager: BrowserManager; work: AgentWork; events: PageEvents },
  target: BrowserContext | Browser,
  method: string,
  allowed?: Callable<unknown>,
): Callable<unknown> | undefined {
  const member = allowed ?? events.member(target, method);
  const known =
    "newBrowserCDPSession" in target ? BROWSER_WITHOUT_CONTENT : CONTEXT_WITHOUT_CONTENT;
  if (listensTo(method))
    return (...args) => {
      if (!EVENTS_WITHOUT_CONTENT.has(String(args[0]))) work.reach(manager, target);
      return member?.(...args);
    };
  if (!known.has(method)) work.reach(manager, target);
  return member;
}
