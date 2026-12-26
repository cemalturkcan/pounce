import type { BrowserContext, CDPSession } from "playwright-core";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Config } from "../config/config.ts";
import { ToolError } from "../shared/errors.ts";
import { ConsoleHookScript, consoleHookMode } from "./page-hooks.ts";
import { isLocalNetworkHost, ProfileSettings } from "./profile-settings.ts";

export const BROWSERS = ["agents", "owner"] as const;
export type BrowserName = (typeof BROWSERS)[number];

export class BrowserLife {
  readonly name: BrowserName;
  readonly config: Config;
  readonly profile = new ProfileSettings();
  readonly consoleHook: ConsoleHookScript;
  context?: BrowserContext;
  starting?: Promise<BrowserContext>;
  launches = 0;
  windowClosed = false;
  windowId?: number;
  readonly otherProfileDir: string;

  constructor(name: BrowserName, config: Config) {
    this.name = name;
    this.otherProfileDir = name === "agents" ? config.profileDir : config.agentsProfileDir;
    this.config = name === "agents" ? { ...config, profileDir: config.agentsProfileDir } : config;
    this.consoleHook = new ConsoleHookScript(consoleHookMode(config));
  }

  checkWindow() {
    if (this.windowClosed)
      throw new ToolError(
        "The agents' window was closed in the owner's browser. It will not be reopened automatically.",
      );
  }
}

function localAddress(address: string): boolean {
  const mapped = /^::ffff:([a-f\d]+):([a-f\d]+)$/i.exec(address);
  if (mapped) {
    const octets = mapped.slice(1).flatMap((pair) => {
      const n = Number.parseInt(pair, 16);
      return [n >> 8, n & 255];
    });
    return localAddress(octets.join("."));
  }
  return (
    isLocalNetworkHost(address) ||
    address === "::" ||
    /^0\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|^fe[89ab][a-f\d]:/i.test(address)
  );
}

async function publicAddress(input: string) {
  const url = URL.parse(input);
  if (!url || !/^https?:$/.test(url.protocol)) return false;
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
  if (localAddress(host)) return false;
  if (isIP(host)) return true;
  if (!host.includes(".") || /\.(test|local|internal|home\.arpa)$/.test(host)) return false;
  const addresses = await lookup(host, { all: true }).catch(() => []);
  return addresses.length > 0 && addresses.every(({ address }) => !localAddress(address));
}

export async function checkAddress(browser: BrowserName, url: string, selfMade = false) {
  if (browser === "owner" && (selfMade || !(await publicAddress(url))))
    throw new ToolError(
      "Use the agents' browser for local, self-made or test pages. The owner's browser requires a public web address.",
    );
}

export async function guardPopups(context: BrowserContext) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    if (!request.isNavigationRequest()) return route.fallback();
    try {
      request.frame();
      return route.fallback();
    } catch {
      return (await publicAddress(request.url()))
        ? route.fallback()
        : route.abort("blockedbyclient");
    }
  });
}

function backgroundLinks(openTab: (url: string) => void) {
  const same = /^_(self|parent|top)$/i;
  const original = window.open.bind(window);
  window.open = (url, target, features) => {
    if (target && same.test(target)) return original(url, target, features);
    openTab(url ? new URL(url, document.baseURI).href : "about:blank");
    return null;
  };
  window.addEventListener("click", (event) => {
    if (event.defaultPrevented) return;
    const anchor = event
      .composedPath()
      .find((element): element is HTMLAnchorElement => element instanceof HTMLAnchorElement);
    if (!anchor || !anchor.href || anchor.hasAttribute("download")) return;
    const target = anchor.target || document.querySelector("base")?.target;
    if (!target || same.test(target)) return;
    event.preventDefault();
    openTab(anchor.href);
  });
  Object.defineProperty(navigator, "clipboard", { value: undefined });
  for (const type of ["copy", "cut", "paste"])
    window.addEventListener(type, (event) => event.preventDefault(), true);
}

export async function guardDocuments(session: CDPSession, open: (url: string) => void) {
  const binding = "open_" + crypto.randomUUID();
  session.on("Runtime.bindingCalled", ({ name, payload }) => {
    if (name === binding) open(payload);
  });
  await session.send("Runtime.enable");
  await session.send("Runtime.addBinding", { name: binding });
  await session.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${backgroundLinks.toString()})(url => window[${JSON.stringify(binding)}](url))`,
  });
  session.on("Fetch.requestPaused", ({ requestId, request }) => {
    void publicAddress(request.url)
      .then((allowed) =>
        allowed
          ? session.send("Fetch.continueRequest", { requestId })
          : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }),
      )
      .catch(() => undefined);
  });
  await session.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] });
}
