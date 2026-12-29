import type { Browser, BrowserContext, CDPSession } from "playwright-core";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { BrowserManager } from "../browser/manager.ts";
import type { Tab } from "../browser/tab.ts";
import type { AgentWork } from "../screens/holder.ts";
import { checkNavigation, internalAddress, reachRefusal } from "../screens/closed-tabs.ts";
import { ToolError } from "../shared/errors.ts";
import { callMember } from "./host.ts";
import { type Callable, isCallable, isText } from "./wire.ts";

const pageDomains = new Set([
  "Accessibility",
  "Ads",
  "Animation",
  "Audits",
  "Autofill",
  "BluetoothEmulation",
  "CSS",
  "CacheStorage",
  "Console",
  "CrashReportContext",
  "DOM",
  "DOMDebugger",
  "DOMSnapshot",
  "DOMStorage",
  "Debugger",
  "DeviceAccess",
  "DeviceOrientation",
  "DigitalCredentials",
  "Emulation",
  "EventBreakpoints",
  "FedCm",
  "Fetch",
  "FindInPage",
  "HeadlessExperimental",
  "HeapProfiler",
  "IndexedDB",
  "Input",
  "Inspector",
  "LayerTree",
  "Log",
  "Media",
  "Memory",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "PerformanceTimeline",
  "Preload",
  "Profiler",
  "Runtime",
  "Schema",
  "Security",
  "SmartCardEmulation",
  "WebAudio",
  "WebAuthn",
  "WebMCP",
]);
const pageStorage = new Set(["Storage.getStorageKey", "Storage.getStorageKeyForFrame"]);

const initialGuard =
  "if ((" +
  internalAddress.toString() +
  ")(location.href,'document')) { window.stop(); throw new Error('Internal browser page'); }\n";

export const guardedInit: Callable<Promise<string>> = async (source, arg) => {
  if (isCallable(source))
    return initialGuard + "(" + String(source) + ")(" + (JSON.stringify(arg) ?? "") + ")";
  if (isText(source)) return initialGuard + source;
  const spec = z
    .object({ content: z.string().optional(), path: z.string().optional() })
    .parse(source);
  return initialGuard + (spec.content ?? (await readFile(z.string().parse(spec.path), "utf8")));
};

const stream = z.object({
  stream: z.string().optional(),
  resource: z.object({ stream: z.string().optional() }).optional(),
});
const address = z.object({ url: z.string() });
const handles = z.object({ handle: z.string() });

export class ScreenSessions {
  private readonly sessions = new Map<object, { tab?: Tab; streams: Set<string> }>();
  private ended = false;
  private readonly manager: BrowserManager;
  private readonly work: AgentWork;
  constructor(manager: BrowserManager, work: AgentWork) {
    this.manager = manager;
    this.work = work;
  }

  async attach<Target>(context: BrowserContext, target: Target) {
    const tab = this.manager
      .listTabs()
      .find(({ page }) => page === target || page.frames().some((frame) => frame === target));
    if (!tab || tab.browser !== "agents" || tab.page.context() !== context)
      throw new ToolError("Choose an open page in this context.");
    this.work.enter(tab);
    const frame = tab.page.frames().find((candidate) => candidate === target);
    return this.track(await context.newCDPSession(frame ?? tab.page), tab);
  }

  async browser(browser: Browser) {
    this.work.reach(this.manager, browser);
    return this.track(await browser.newBrowserCDPSession());
  }

  private async track(session: CDPSession, tab?: Tab) {
    if (this.ended) await session.detach();
    else this.sessions.set(session, { tab, streams: new Set() });
    return session;
  }

  sender<Session extends object>(session: Session): Callable<Promise<unknown>> | undefined {
    const scope = this.sessions.get(session);
    if (!scope) return;
    const { tab, streams } = scope;
    return async (name, params) => {
      const method = z.string().parse(name);
      const domain = method.split(".")[0] ?? "";
      const unavailable = () => new ToolError(method + " is not available to this session.");
      if (tab) {
        this.work.enter(tab);
        if (domain === "IO") {
          const handle = handles.safeParse(params);
          if (!handle.success || !streams.has(handle.data.handle)) throw unavailable();
          if (method === "IO.close") streams.delete(handle.data.handle);
        } else if (
          !(pageDomains.has(domain) || pageStorage.has(method)) ||
          method === "DOM.setFileInputFiles"
        )
          throw unavailable();
        if (/cookie/i.test(method)) {
          const context = tab.page.context();
          if (reachRefusal(this.manager, context)) throw unavailable();
          this.work.reach(this.manager, context);
        }
      } else if (
        domain === "Extensions" ||
        (domain === "Target" &&
          ![
            "Target.getTargets",
            "Target.getTargetInfo",
            "Target.getBrowserContexts",
            "Target.createTarget",
            "Target.closeTarget",
            "Target.activateTarget",
          ].includes(method))
      )
        throw unavailable();
      if (
        method === "Page.navigate" ||
        method === "Target.createTarget" ||
        method === "Network.loadNetworkResource"
      )
        checkNavigation(this.manager, address.parse(params).url);
      if (method === "Page.navigateToHistoryEntry" && tab) {
        const { entryId } = z.object({ entryId: z.int() }).parse(params);
        const { entries } = await (await tab.session).send("Page.getNavigationHistory");
        checkNavigation(this.manager, entries.find((e) => e.id === entryId)?.url ?? "");
      }
      if (
        method === "Page.addScriptToEvaluateOnNewDocument" ||
        method === "Page.addScriptToEvaluateOnLoad"
      ) {
        const input = z.looseObject({ source: z.string() }).parse(params);
        input.source = initialGuard + input.source;
        params = input;
      }
      const value = await callMember(session, "send", [method, params]);
      const info = stream.safeParse(value).data;
      const handle = info?.stream ?? info?.resource?.stream;
      if (handle) streams.add(handle);
      return value;
    };
  }

  async release() {
    this.ended = true;
    await Promise.allSettled(
      [...this.sessions.keys()].map((session) => callMember(session, "detach", [])),
    );
  }
}
