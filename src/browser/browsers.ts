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

const plainHost = (hostname: string) => hostname.replace(/^\[|\]$|\.$/g, "");

function webHost(input: string) {
  const url = URL.parse(input);
  return url && /^https?:$/.test(url.protocol) ? plainHost(url.hostname) : undefined;
}

export function localName(hostname: string) {
  const host = plainHost(hostname);
  if (localAddress(host)) return true;
  if (isIP(host)) return false;
  return !host.includes(".") || /\.(test|local|internal|home\.arpa)$/.test(host);
}

async function addressesOf(host: string) {
  if (isIP(host)) return [host];
  const found = await lookup(host, { all: true }).catch(() => []);
  return found.map(({ address }) => address);
}

async function publicAddress(input: string) {
  const host = webHost(input);
  if (host === undefined || localName(host)) return false;
  const addresses = await addressesOf(host);
  return addresses.length > 0 && !addresses.some(localAddress);
}

export async function localPage(input: string) {
  const host = webHost(input);
  if (host === undefined) return false;
  return localName(host) || (await addressesOf(host)).some(localAddress);
}

export async function checkAddress(browser: BrowserName, url: string, selfMade = false) {
  if (browser === "owner" && (selfMade || !(await publicAddress(url))))
    throw new ToolError(
      "Use the agents' browser for local, self-made or test pages. The owner's browser requires a public web address.",
    );
}

export async function guardDocuments(session: CDPSession, managed: (id: string) => boolean) {
  async function personalTab(targetId: string) {
    if (managed(targetId)) return false;
    const info = await session.send("Target.getTargetInfo", { targetId }).catch(() => undefined);
    return info?.targetInfo.type === "page" && !info.targetInfo.openerId;
  }
  session.on("Fetch.requestPaused", ({ requestId, request, frameId }) => {
    void publicAddress(request.url)
      .then((allowed) => allowed || personalTab(frameId))
      .then((allowed) =>
        allowed
          ? session.send("Fetch.continueRequest", { requestId })
          : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }),
      )
      .catch(() => undefined);
  });
  await session.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] });
}

export function stopPopupDocument() {
  if (
    window === window.top &&
    /^(blob|file|data):$/.test(location.protocol) &&
    window.opener &&
    "pounceAccountPage" in window.opener
  ) {
    window.stop();
    window.close();
  }
}

function protectAccountPage() {
  Object.defineProperty(window, "pounceAccountPage", { value: true });
  if (window === window.top && /^(blob|file|data):$/.test(location.protocol)) {
    window.stop();
    window.close();
    return;
  }
  const protocols = new Set(["http:", "https:"]);
  function allowed(url: string | URL | undefined) {
    if (!url) return true;
    const address = URL.parse(url, document.baseURI);
    return address !== null && (address.href === "about:blank" || protocols.has(address.protocol));
  }
  const open = window.open;
  window.open = (url, target, features) =>
    allowed(url) ? open.call(window, url, target, features) : null;
  window.addEventListener(
    "click",
    (event) => {
      const link = event
        .composedPath()
        .find((entry): entry is HTMLAnchorElement => entry instanceof HTMLAnchorElement);
      if (link && !link.hasAttribute("download") && !allowed(link.href)) event.preventDefault();
    },
    true,
  );
  Object.defineProperty(navigator, "clipboard", { value: undefined });
  for (const type of ["copy", "cut", "paste"])
    window.addEventListener(type, (event) => event.preventDefault(), true);
}

export async function protectAccountTab(session: CDPSession) {
  await session.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "(" + protectAccountPage.toString() + ")()",
    runImmediately: true,
  });
}
