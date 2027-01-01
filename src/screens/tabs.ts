import { EventEmitter, once } from "node:events";
import { captureAgain } from "./picture.ts";
import { windowOpened, windowClosed, ownerClosing } from "./window.ts";
import { closePopups, rootGone, seal } from "./closed-tabs.ts";
import { z } from "zod";
import { parseJson } from "../shared/decode.ts";
import { isDeepStrictEqual } from "node:util";
import { Downloads } from "../browser/downloads.ts";
import type { Redactor } from "../shared/output.ts";
import { Asks } from "./asks.ts";
import { Covers } from "./covers.ts";
import { stopAgents } from "./holder.ts";
import { checkAddress } from "../browser/browsers.ts";
import type { BrowserManager } from "../browser/manager.ts";
import type { CloseReason, ScreenTab, Tab } from "../browser/tab.ts";
import type { CDPSession } from "playwright-core";
import { unlessDialog } from "../browser/dialogs.ts";
import {
  ScreenError,
  type Answer,
  type RequestOf,
  type ScreenContext,
  type Send,
} from "./request.ts";

const pageSize = z.object({ width: z.int().positive(), height: z.int().positive() });
const details = pageSize.extend({ title: z.string() });

function observeScreen(report: (text: string) => void) {
  if (window !== window.top) return;
  let previous: string | undefined;
  function update() {
    const title = document.title;
    if (title === previous) return;
    previous = title;
    report(JSON.stringify({ title, width: innerWidth, height: innerHeight }));
  }
  new MutationObserver(update).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  addEventListener("resize", () => {
    previous = undefined;
    update();
  });
  update();
}

export class ScreenTabs {
  private readonly current = new Map<string, ScreenTab>();
  private lastHold = 0;

  readonly path: string;
  readonly hasSession: (session: string) => boolean;
  readonly broadcast: Send;
  readonly asks: Asks;
  readonly covers: Covers;
  readonly downloads: Downloads;
  private readonly shown = new Map<Send, ReadonlySet<string>>();
  private readonly lines = new EventEmitter().setMaxListeners(0);

  constructor(
    path: string,
    hasSession: (session: string) => boolean,
    broadcast: Send,
    redactor: Redactor,
  ) {
    this.path = path;
    this.hasSession = hasSession;
    this.broadcast = broadcast;
    this.asks = new Asks(broadcast);
    this.covers = new Covers(redactor, (tab) => this.privateTyped(tab));
    this.downloads = new Downloads(broadcast);
  }

  show(program: Send, sessions: string[]) {
    this.shown.set(program, new Set(sessions));
  }

  shows(session: string) {
    return [...this.shown.values()].some((sessions) => sessions.has(session));
  }

  left(program: Send) {
    if (this.shown.delete(program)) this.lines.emit("lost");
  }

  stopped() {
    this.shown.clear();
  }

  async unshown(session: string, signal: AbortSignal): Promise<void> {
    await once(this.lines, "lost", { signal });
    if (this.shows(session)) await this.unshown(session, signal);
  }

  list() {
    return [...this.current.values()];
  }

  hold() {
    this.lastHold += 1;
    return { state: "held", hold: this.lastHold } as const;
  }

  async opened(manager: BrowserManager, tab: Tab, source: "agent" | "owner" | Tab) {
    if (tab.screen || tab.page.isClosed()) return;
    const parent = source === "agent" || source === "owner" ? undefined : source.screen;
    const opened: ScreenTab["opened"] =
      source === "agent" || source === "owner" ? { by: source } : { by: "page", opener: source.id };
    tab.screen = {
      opened,
      kept: parent?.kept ?? false,
      holder:
        source === "owner" || parent?.holder?.state === "held"
          ? this.hold()
          : (parent?.holder ?? null),
      privateTyped: false,
      document: crypto.randomUUID(),
      secret: parent?.secret ?? false,
    };
    if (tab.screen.secret && source !== "agent" && source !== "owner") {
      seal(tab, source);
      if (rootGone(tab)) {
        await manager.closeTab(tab.id, { reason: "turp" }).catch(() => undefined);
        if (tab.page.isClosed()) return;
      }
    }
    if (tab.screen.holder || tab.screen.secret) await stopAgents(tab, "tab");
    const known = source === "agent" || source === "owner" ? undefined : source.screenSize;
    let assumed = false;
    const asking = () => {
      if (tab.screenSize || !known) return;
      assumed = true;
      tab.screenSize = known;
      this.changed(tab);
    };
    const watching = async () => {
      await this.asks.watch(tab, manager);
      await this.observe(tab, await tab.session);
      if (assumed || !tab.screenSize) await this.measure(tab);
    };
    tab.dialogWatchers.add(asking);
    if (tab.dialog) asking();
    const watched = watching().finally(() => tab.dialogWatchers.delete(asking));
    await unlessDialog(tab, watched);
  }

  async observe(tab: Tab, session: CDPSession) {
    const worldName = "pounce-screen";
    const name = "pounceScreen";
    session.on("Runtime.bindingCalled", (event) => {
      if (event.name !== name || !tab.screen) return;
      const parsed = parseJson(event.payload, details);
      if (!parsed.success) return;
      const { title, width, height } = parsed.data;
      tab.title = title;
      this.sized(tab, { width, height });
    });
    await session.send("Runtime.enable");
    await session.send("Runtime.addBinding", { name, executionContextName: worldName });
    await session.send("Page.addScriptToEvaluateOnNewDocument", {
      worldName,
      source: `(${observeScreen.toString()})(${name})`,
      runImmediately: true,
    });
    await this.covers.watch(tab, session);
  }

  private privateTyped(tab: Tab) {
    if (!tab.screen || tab.screen.privateTyped) return;
    tab.screen.privateTyped = true;
    this.changed(tab);
    this.broadcast({ kind: "typed", tab: tab.id, document: tab.screen.document });
  }

  async measure(tab: Tab) {
    const { result } = await (
      await tab.session
    ).send("Runtime.evaluate", {
      expression: "({ width: innerWidth, height: innerHeight })",
      returnByValue: true,
    });
    const size = pageSize.safeParse(result.value);
    if (size.success) this.sized(tab, size.data);
  }

  private sized(tab: Tab, size: z.infer<typeof pageSize>) {
    const resized = !isDeepStrictEqual(tab.screenSize, size);
    tab.screenSize = size;
    this.changed(tab);
    if (resized) captureAgain(tab);
  }

  changed(tab: Tab) {
    if (!tab.screen || !tab.screenSize || tab.page.isClosed()) return;
    const state: ScreenTab = {
      ...tab.screen,
      ...tab.screenSize,
      id: tab.id,
      session: tab.owner,
      browser: tab.browser,
      title: this.covers.redact(tab.title ?? ""),
      address: this.covers.redact(tab.page.url()),
    };
    const previous = this.current.get(tab.id);
    if (isDeepStrictEqual(previous, state)) return;
    this.current.set(tab.id, state);
    this.broadcast({ kind: previous ? "changed" : "opened", tab: state });
    if (!previous) windowOpened(tab);
    if (previous && previous.document !== state.document)
      this.asks.endWhere(tab, ({ message }) => message.document !== state.document);
  }

  closed(tab: Tab, reason: CloseReason) {
    this.asks.endWhere(tab, () => true);
    if (this.current.delete(tab.id)) {
      this.broadcast({
        kind: "closed",
        tab: tab.id,
        reason: reason === "page" && ownerClosing(tab) ? "owner" : reason,
      });
      windowClosed(tab);
    }
  }
}

function requireSession(screens: ScreenTabs, session: string) {
  if (!screens.hasSession(session))
    throw new ScreenError("unknown_session", "This session is not open.");
}

async function open(
  { screens, manager }: ScreenContext,
  request: RequestOf<"open">,
): Promise<Answer> {
  const { id, session, browser, address } = request;
  requireSession(screens, session);
  try {
    await checkAddress(browser, address);
  } catch {
    throw new ScreenError("refused", "This address cannot be opened in this browser.");
  }
  requireSession(screens, session);
  const tab = await manager.openTab(session, browser, "owner", { address });
  try {
    const holder = tab.screen?.holder;
    if (holder?.state !== "held")
      throw new ScreenError("unknown_tab", "The tab closed while opening.");
    await tab.page.goto(address, { waitUntil: "commit" });
    screens.changed(tab);
    return { message: { kind: "done", to: "open", id, tab: tab.id, hold: holder.hold } };
  } catch (cause) {
    if (!tab.page.isClosed()) await manager.closeTab(tab.id, { reason: "turp" });
    throw cause;
  }
}

export async function tabs(
  context: ScreenContext,
  request: RequestOf<"keep" | "close" | "open" | "move">,
): Promise<Answer> {
  if (request.kind === "open") return open(context, request);
  const { manager, screens } = context;
  const tab = manager.peekTab(request.tab);
  if (!tab?.screen || tab.id !== request.tab || tab.closingByTool)
    throw new ScreenError("unknown_tab", "This tab is not open.");
  switch (request.kind) {
    case "move":
      if (tab.screen.secret) throw new ScreenError("secret", "A secret tab cannot be moved.");
      requireSession(screens, request.session);
      if (screens.hasSession(tab.owner) || !(tab.screen.kept || tab.screen.holder))
        throw new ScreenError("refused", "Only a kept or held tab of an ended session can move.");
      manager.handOver(tab, request.session);
      screens.changed(tab);
      break;
    case "keep":
      if (tab.screen.secret) throw new ScreenError("secret", "A secret tab cannot be kept.");
      if (!request.kept && !tab.screen.holder && !screens.hasSession(tab.owner)) {
        await manager.closeTab(tab.id, { reason: "turp" });
      } else {
        tab.screen.kept = request.kept;
        screens.changed(tab);
      }
      break;
    case "close":
      await manager.closeTab(tab.id, { reason: "turp" });
      await closePopups(manager, tab);
      break;
  }
  return { message: { kind: "done", to: request.kind, id: request.id } };
}
