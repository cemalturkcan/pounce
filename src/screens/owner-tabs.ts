import type { BrowserContext, CDPSession, Page, Request, Download, Frame } from "playwright-core";
import { z } from "zod";
import { downloadFolder, saveDownload } from "../browser/downloads.ts";
import { ACTION_TIMEOUT_MS, type BrowserManager } from "../browser/manager.ts";
import type { OwnerWindow } from "../browser/foreground.ts";
import { ownerDisplays } from "../browser/launch.ts";
import { runCommand } from "../cli/process.ts";
import { currentPage } from "./native-tabs.ts";
import { pageSession } from "../browser/page-session.ts";
import { repeatUntil, withDeadline, TIMED_OUT, withTimeout } from "../shared/async.ts";
import { parseJson, parseJsonOrThrow } from "../shared/decode.ts";
import { logEvent } from "../log/logger.ts";
import { ScreenError, type Answer, type RequestOf, type ScreenContext } from "./request.ts";

const chromeTab = z.object({
  id: z.int(),
  windowId: z.int(),
  index: z.int(),
  title: z.string(),
  url: z.string(),
  active: z.boolean(),
  audible: z.boolean(),
  lastAccessed: z.number().optional(),
  discarded: z.boolean(),
  frozen: z.boolean(),
  status: z.string(),
  pendingUrl: z.string().optional(),
});
const chromeWindows = z.array(
  z.object({
    id: z.int(),
    focused: z.boolean(),
    type: z.string(),
    tabs: z.array(chromeTab),
  }),
);
type Native = z.infer<typeof chromeTab>;
type Listed = Extract<Answer["message"], { to: "owner_list" }>["tabs"][number];
type Stayed = Extract<Answer["message"], { to: "owner_close" }>["stayed"];
type Personal = { tab: Listed; native: Native; page?: Page };
const contexts = new WeakMap<BrowserContext, PersonalBrowser>();
const OVERLAY_CHECK_MS = 1000;
const commandReply = z.object({
  id: z.int(),
  result: z
    .object({
      result: z.object({ value: z.unknown().optional() }),
      exceptionDetails: z.object({}).optional(),
    })
    .optional(),
});
async function controls(context: BrowserContext) {
  const browser = context.browser();
  if (!browser) throw ended();
  const session = await browser.newBrowserCDPSession();
  const { targetId } = await session.send("Target.createTarget", {
    hidden: true,
    background: true,
    url: "chrome://bookmarks/strings.js",
  });
  const { sessionId } = await session.send("Target.attachToTarget", { targetId });
  let sequence = 0;
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
  session.on("Target.receivedMessageFromTarget", (event) => {
    if (event.sessionId !== sessionId) return;
    const reply = parseJson(event.message, commandReply);
    if (!reply.success) return;
    const { id, result } = reply.data;
    if (result?.exceptionDetails)
      pending.get(id)?.reject(new ScreenError("failed", "Chrome refused the tab operation."));
    else if (result) pending.get(id)?.resolve(result.result.value);
    else pending.get(id)?.reject(ended());
  });
  session.once("close", () => {
    for (const wait of pending.values()) wait.reject(ended());
  });
  async function evaluate(expression: string) {
    const id = ++sequence;
    const wait = Promise.withResolvers<unknown>();
    pending.set(id, wait);
    try {
      const message = JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      });
      const [, result] = await withTimeout(
        Promise.all([
          session.send("Target.sendMessageToTarget", { sessionId, message }),
          wait.promise,
        ]),
        ACTION_TIMEOUT_MS,
        ended,
      );
      return result;
    } finally {
      pending.delete(id);
    }
  }
  return { session, evaluate };
}

function ended() {
  return new ScreenError("browser_ended", "The owner's browser is not running.");
}
function missing() {
  return new ScreenError("unknown_tab", "This is not an open personal tab.");
}

const transfers = new WeakMap<Page, Set<Request | Download>>();
function started(page: Page, item: Request | Download) {
  const pending = transfers.get(page) ?? new Set<Request | Download>();
  pending.add(item);
  transfers.set(page, pending);
  return () => {
    pending.delete(item);
  };
}

export function watchPersonalTabs(
  context: BrowserContext,
  manager: BrowserManager,
  account: OwnerWindow,
) {
  const personal = new PersonalBrowser(context, account);
  contexts.set(context, personal);
  const uploads = new WeakMap<Request, () => void>();
  context.on("request", (request) => {
    if (request.serviceWorker() || ["GET", "HEAD", "OPTIONS"].includes(request.method())) return;
    try {
      uploads.set(request, started(request.frame().page(), request));
    } catch {
      return;
    }
  });
  const finish = (request: Request) => uploads.get(request)?.();
  context.on("requestfinished", finish);
  context.on("requestfailed", finish);
  const watch = (page: Page) => {
    if (manager.tabOf(page)) return;
    const target = personal.targetOf(page);
    const watching = target
      .then(async (own) => own && observeEdits(await pageSession(page)))
      .catch(() => undefined);
    personal.watching.set(page, watching);
    const watched = new WeakSet<Frame>();
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() || watched.has(frame)) return;
      void target
        .then(async (own) => {
          if (!own) return;
          const session = await context.newCDPSession(frame);
          watched.add(frame);
          session.once("close", () => watched.delete(frame));
          await observeEdits(session);
        })
        .catch(() => undefined);
    });
    page.on("download", (download) => {
      if (manager.tabOf(page)) return;
      const saving = downloadFolder(manager.config)
        .then((folder) => saveDownload(folder, download))
        .catch(({ code }: NodeJS.ErrnoException) =>
          logEvent("personal_download_failed", { code }, "warn"),
        )
        .finally(() => personal.saving.delete(saving))
        .finally(started(page, download));
      personal.saving.add(saving);
    });
  };
  context.on("page", watch);
  for (const page of context.pages()) watch(page);
}

export async function openPersonalTab(context: BrowserContext) {
  const state = contexts.get(context);
  if (!state) throw ended();
  return state.newTab();
}

export const personalSaves = (context: BrowserContext) => [
  ...(contexts.get(context)?.saving ?? []),
];

export async function lendWindow(page: Page) {
  await contexts.get(page.context())?.lend(page);
}

export async function takeBackWindow(page: Page) {
  await contexts.get(page.context())?.takeBack(page);
}

export async function openAccountTab(context: BrowserContext, windowId: number, marker: string) {
  const state = contexts.get(context);
  if (!state?.control) return false;
  const { evaluate } = await state.control;
  await evaluate(
    `chrome.tabs.create(${JSON.stringify({ windowId, active: false, url: marker })}).then(t=>t.id)`,
  );
  return true;
}

const clientsSchema = z.array(
  z.object({
    class: z.string(),
    address: z.string().regex(/^0x[0-9a-f]+$/i),
    title: z.string(),
    workspace: z.object({ name: z.string() }),
  }),
);
class PersonalBrowser {
  private readonly context: BrowserContext;
  private readonly keeper: Page;
  private readonly accountWindow: number;
  private readonly contextId?: string;
  private readonly foreign = new WeakSet<Page>();
  private readonly focusedAt = new Map<number, number>();
  readonly last = new Map<string, Listed>();
  readonly saving = new Set<Promise<unknown>>();
  readonly watching = new WeakMap<Page, Promise<unknown>>();
  control?: ReturnType<typeof controls>;
  constructor(context: BrowserContext, { windowId, keeper, contextId }: OwnerWindow) {
    this.context = context;
    this.accountWindow = windowId;
    this.keeper = keeper;
    this.contextId = contextId;
  }
  private start() {
    return (this.control ??= controls(this.context));
  }
  private async windows() {
    const { evaluate } = await this.start();
    const open = chromeWindows.parse(await evaluate("chrome.windows.getAll({populate:true})"));
    const focused = open.find((win) => win.focused);
    if (focused) this.focusedAt.set(focused.id, Date.now());
    const overlays = await this.picturesInPicture();
    return open.filter((win) => !overlays.has(win.id));
  }
  async targetOf(page: Page) {
    if (this.foreign.has(page)) return;
    const session = await pageSession(page);
    const { targetInfo } = await session.send("Target.getTargetInfo");
    if (targetInfo.browserContextId === this.contextId) return targetInfo.targetId;
    this.foreign.add(page);
    await session.detach();
  }
  private async picturesInPicture() {
    const blank = this.context.pages().filter((page) => page.url() === "about:blank");
    const windows = await Promise.all(
      blank.map(async (page) => {
        try {
          if (!(await this.targetOf(page))) return;
          const above = await withDeadline(
            page.evaluate(() => matchMedia("(display-mode: picture-in-picture)").matches),
            OVERLAY_CHECK_MS,
          );
          if (above !== true) return;
          return (await (await pageSession(page)).send("Browser.getWindowForTarget")).windowId;
        } catch {
          return;
        }
      }),
    );
    return new Set(windows);
  }
  private readonly windowsById = new Map<number, string>();
  private readonly lent = new Map<number, Set<Page>>();
  private moving: Promise<unknown> = Promise.resolve();
  private get desktop() {
    const browser = this.context.browser();
    return browser && ownerDisplays.get(browser);
  }
  private inTurn(work: () => Promise<void>) {
    const turn = this.moving.then(() => withTimeout(work(), ACTION_TIMEOUT_MS, ended));
    this.moving = turn.catch(() => undefined);
    return turn;
  }
  lend(page: Page) {
    return this.inTurn(async () => {
      const session = await pageSession(page);
      const { windowId } = await session.send("Browser.getWindowForTarget");
      const pages = this.lent.get(windowId) ?? new Set<Page>();
      this.lent.set(windowId, pages);
      if (!pages.has(page))
        page.once("close", () => void this.takeBack(page).catch(() => undefined));
      pages.add(page);
      await session.send("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "normal" },
      });
      await page.bringToFront();
      if (!this.desktop) return;
      const title = await page.title();
      try {
        await this.raise(page, windowId);
      } finally {
        await page.evaluate((text) => {
          document.title = text;
        }, title);
      }
    });
  }
  takeBack(page: Page) {
    return this.inTurn(async () => {
      const [windowId, pages] = [...this.lent].find(([, lent]) => lent.has(page)) ?? [];
      if (windowId === undefined || !pages) return;
      pages.delete(page);
      if (pages.size) return;
      this.lent.delete(windowId);
      const { desktop } = this;
      const address = this.windowsById.get(windowId);
      if (desktop && address)
        await runCommand([
          "hyprctl",
          "-i",
          desktop.signature,
          "eval",
          `hl.dispatch(hl.dsp.window.move({window="address:${address}",workspace="special:${desktop.name}",follow=false}))`,
        ]);
      const { session } = await this.start();
      await session.send("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "minimized" },
      });
    });
  }
  private async show(page: Page, title?: string) {
    if (!this.desktop) return;
    const { windowId } = await (await pageSession(page)).send("Browser.getWindowForTarget");
    if (windowId === this.accountWindow) throw missing();
    await this.raise(page, windowId, title);
  }
  private async raise(page: Page, windowId: number, title?: string) {
    const { desktop } = this;
    if (!desktop) return;
    const known = this.windowsById.get(windowId);
    const marker = title ?? crypto.randomUUID();
    if (title === undefined && !known)
      await page.evaluate((text) => {
        document.title = text;
      }, marker);
    const run = (...args: string[]) => runCommand(["hyprctl", "-i", desktop.signature, ...args]);
    const until = Date.now() + ACTION_TIMEOUT_MS;
    const found = await repeatUntil(
      async () => {
        const clients = parseJsonOrThrow((await run("-j", "clients")).stdout, clientsSchema);
        const matches = clients.filter(
          (c) =>
            c.class === desktop.name && (known ? c.address === known : c.title.startsWith(marker)),
        );
        return matches.length === 1 ? matches[0] : undefined;
      },
      { delayMs: () => 20, giveUp: () => Date.now() > until },
    );
    if (!found) throw missing();
    this.windowsById.set(windowId, found.address);
    const window = `window="address:${found.address}"`;
    const move = found.workspace.name === "special:" + desktop.name;
    const workspace = move
      ? parseJsonOrThrow((await run("-j", "activeworkspace")).stdout, z.object({ id: z.int() })).id
      : undefined;
    const bring = move
      ? `hl.dispatch(hl.dsp.window.move({${window},workspace="${workspace}"}));`
      : "";
    const result = await run("eval", bring + `hl.dispatch(hl.dsp.focus({${window}}))`);
    if (result.code !== 0 || result.stdout.trim() !== "ok")
      throw new ScreenError("failed", "Could not bring the personal window forward.");
  }
  async newTab() {
    const page = await this.openTab();
    await this.watching.get(page);
    return page;
  }
  private async openTab() {
    if (!this.context.pages().length) {
      const browser = this.context.browser();
      if (!browser) throw ended();
      const session = await browser.newBrowserCDPSession();
      try {
        const marker = "about:blank#" + crypto.randomUUID();
        const [page] = await Promise.all([
          this.context.waitForEvent("page", (p) => p.url() === marker),
          session.send("Target.createTarget", { url: marker, newWindow: true }),
        ]);
        await this.show(page);
        return page;
      } finally {
        await session.detach();
      }
    }
    const windows = (await this.windows()).filter(
      (w) => w.id !== this.accountWindow && w.type === "normal",
    );
    const selected =
      windows.find((w) => w.focused) ??
      windows.toSorted(
        (a, b) =>
          Math.max(...b.tabs.map((t) => t.lastAccessed ?? 0)) -
          Math.max(...a.tabs.map((t) => t.lastAccessed ?? 0)),
      )[0];
    const { evaluate } = await this.start();
    const url = "about:blank#" + crypto.randomUUID();
    const opened = this.context.waitForEvent("page", (page) => page.url() === url);
    const [page] = await Promise.all([
      opened,
      evaluate(
        selected
          ? `chrome.tabs.create(${JSON.stringify({ windowId: selected.id, active: true, url })})`
          : `chrome.windows.create(${JSON.stringify({ url, focused: true })})`,
      ),
    ]);
    await page.bringToFront();
    await this.show(page);
    return page;
  }
  async move(personal: Personal, windowId: number, place: number) {
    if (
      windowId === this.accountWindow ||
      !(await this.windows()).some((w) => w.id === windowId && w.type === "normal")
    )
      throw new ScreenError("refused", "The destination must be a personal window.");
    const { evaluate } = await this.start();
    const moved = chromeTab.parse(
      await evaluate(
        `chrome.tabs.move(${personal.native.id},${JSON.stringify({ windowId, index: place - 1 })})`,
      ),
    );
    if (moved.windowId !== windowId || moved.index !== place - 1)
      throw new ScreenError("failed", "Chrome could not move the tab there.");
  }
  async front(personal: Personal) {
    const { evaluate } = await this.start();
    await evaluate(
      `chrome.tabs.update(${personal.native.id},{active:true}).then(t=>chrome.windows.update(t.windowId,{focused:true}))`,
    );
    if (personal.page) await this.show(personal.page, personal.tab.title);
  }
  async list(manager: BrowserManager) {
    const { session } = await this.start();
    const windows = await this.windows();
    const { targetInfos } = await session.send("Target.getTargets", { filter: [{ type: "tab" }] });
    const own = targetInfos.filter((info) => info.browserContextId === this.contextId);
    const pages = new Map(
      await Promise.all(
        this.context
          .pages()
          .map(async (page) => [await this.targetOf(page).catch(() => undefined), page] as const),
      ),
    );
    const verified = await this.windows();
    const matches = await Promise.all(
      own.map(async (info) => {
        const position = z.int().nonnegative().safeParse(info.embedderData?.tabStripIndex);
        if (!position.success) return;
        const index = position.data;
        const { targetId: id } = info;
        const place = await session
          .send("Browser.getWindowForTarget", { targetId: id })
          .catch(() => undefined);
        const win = windows.find((w) => w.id === place?.windowId);
        const native = win?.tabs.find((t) => t.index === index);
        if (
          !win ||
          !native ||
          verified.find((w) => w.id === win.id)?.tabs.find((t) => t.index === index)?.id !==
            native.id
        )
          return;
        const child = await currentPage(session, id).catch(() => undefined);
        const page = child ? pages.get(child) : undefined;
        if (
          (page && (page === this.keeper || manager.tabOf(page))) ||
          (!page && (!native.discarded || win.id === this.accountWindow))
        )
          return;
        const lookedAt = Math.max(
          native.active ? (this.focusedAt.get(win.id) ?? 0) : 0,
          Math.round(native.lastAccessed ?? 0),
        );
        const tab = {
          id,
          title: native.title,
          address: native.url,
          window: win.id,
          place: index + 1,
          front: native.active,
          sound: native.audible,
          lookedAt: lookedAt || null,
        };
        this.last.set(id, tab);
        return { tab, native, page };
      }),
    );
    return matches
      .filter((item) => item !== undefined)
      .toSorted((a, b) => a.tab.window - b.tab.window || a.tab.place - b.tab.place);
  }
  inUse(tab: Listed) {
    return tab.sound || (tab.front && Date.now() - (tab.lookedAt ?? 0) < 60_000);
  }
}

const WORLD = "pounce-owner-close";
async function observeEdits(session: CDPSession) {
  await session.send("Page.enable");
  await session.send("Page.addScriptToEvaluateOnNewDocument", {
    worldName: WORLD,
    source: "(" + watchEdits.toString() + ")()",
    runImmediately: true,
  });
}
function watchEdits() {
  if (globalThis.ownerEdited) return;
  const editors = new WeakMap<Element, string>();
  const remember = () => {
    for (const editor of document.querySelectorAll("[contenteditable]"))
      editors.set(editor, editor.innerHTML);
  };
  let typed = false;
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", remember, { once: true });
  addEventListener(
    "input",
    (event) => {
      if (event.target instanceof HTMLInputElement && event.target.type === "file") return;
      if (event.isTrusted) typed = true;
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (
        event.isTrusted &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key.length === 1 &&
        !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
      )
        typed = true;
    },
    true,
  );
  Object.assign(globalThis, {
    ownerEdited: () => typed,
    ownerInitial: (node: Element) => editors.get(node),
  });
}

declare global {
  var ownerEdited: (() => boolean) | undefined;
  var ownerInitial: ((node: Element) => string | undefined) | undefined;
}

function edits() {
  let changed = globalThis.ownerEdited?.() ?? false;
  function visit(root: Document | ShadowRoot): boolean {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot && visit(element.shadowRoot)) return true;
      if (element instanceof HTMLInputElement) {
        if (element.files?.length) return true;
        if (element.type === "radio" || element.type === "checkbox")
          changed ||= element.checked !== element.defaultChecked;
        else if (!["submit", "button", "reset", "image", "hidden", "file"].includes(element.type)) {
          const fresh = document.createElement("input");
          for (const name of ["type", "min", "max", "step", "value"]) {
            const value = element.getAttribute(name);
            if (value !== null) fresh.setAttribute(name, value);
          }
          changed ||= element.value !== fresh.value;
        }
      }
      if (element instanceof HTMLTextAreaElement)
        changed ||= element.value !== element.defaultValue;
      if (
        element instanceof HTMLOptionElement &&
        element.defaultSelected !== element.selected &&
        (element.defaultSelected || element.index > 0)
      )
        changed = true;
      if (
        element instanceof HTMLElement &&
        element.isContentEditable &&
        !element.parentElement?.isContentEditable
      ) {
        changed ||= element.innerHTML !== (globalThis.ownerInitial?.(element) ?? "");
      }
    }
    return false;
  }
  if (visit(document)) return "transfer";
  return changed ? "typed" : null;
}

const result = z.enum(["typed", "transfer"]).nullable();
async function inspectFrame(
  session: CDPSession,
  frameId: string,
  contextId: number,
  observer?: number,
): Promise<Stayed> {
  const executionContextId =
    observer ??
    (await session.send("Page.createIsolatedWorld", { frameId, worldName: WORLD }))
      .executionContextId;
  const answer = await session.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: "(" + edits.toString() + ")()",
    returnByValue: true,
  });
  const edited = result.parse(answer.result.value);
  if (edited) return edited;

  const media = await Promise.all([
    activeMedia(session, contextId, "MediaStream"),
    activeMedia(session, contextId, "MediaStreamTrack"),
  ]);
  return media.includes("in_use")
    ? "in_use"
    : media.includes("unknown") || !observer
      ? "unknown"
      : null;
}

async function activeMedia(
  session: CDPSession,
  contextId: number,
  kind: "MediaStream" | "MediaStreamTrack",
): Promise<Stayed> {
  const prototype = await session.send("Runtime.evaluate", {
    contextId,
    expression: kind + ".prototype",
    throwOnSideEffect: true,
  });
  const prototypeObjectId = prototype.result.objectId;
  if (!prototypeObjectId || prototype.exceptionDetails) return "unknown";
  const { objects } = await session.send("Runtime.queryObjects", { prototypeObjectId });
  const tracks = await session.send("Runtime.callFunctionOn", {
    objectId: objects.objectId,
    throwOnSideEffect: true,
    functionDeclaration: `function(){return this.some(track=>track !== track.constructor.prototype && ${kind === "MediaStream" ? "track.active" : "track.readyState==='live'"})}`,
    returnByValue: true,
  });
  return tracks.result.value === false ? null : tracks.result.value === true ? "in_use" : "unknown";
}

async function asksBeforeLeaving(session: CDPSession, contextId: number) {
  const {
    result: { objectId },
  } = await session.send("Runtime.evaluate", { contextId, expression: "window" });
  if (!objectId) throw new Error("Unreadable window");
  const { listeners } = await session.send("DOMDebugger.getEventListeners", { objectId });
  return listeners.some((listener) => listener.type === "beforeunload");
}

const frameContext = z.object({ isDefault: z.boolean(), frameId: z.string() });
async function pause(session: CDPSession, main: boolean) {
  const documents = new Map<string, number>();
  const worlds = new Set<number>();
  const observers = new Map<string, number>();
  session.on("Runtime.executionContextDestroyed", ({ executionContextId }) =>
    worlds.delete(executionContextId),
  );
  session.on("Runtime.executionContextCreated", ({ context }) => {
    const data = frameContext.safeParse(context.auxData);
    if (data.success) {
      worlds.add(context.id);
      if (context.name === WORLD) observers.set(data.data.frameId, context.id);
      if (data.data.isDefault) documents.set(data.data.frameId, context.id);
    }
  });
  await session.send("Runtime.enable");
  if (main) await session.send("Input.setIgnoreInputEvents", { ignore: true });
  await session.send("Debugger.enable");
  const stopped = Promise.withResolvers<void>();
  session.once("Debugger.paused", () => stopped.resolve());
  void session
    .send("Runtime.evaluate", { expression: "debugger" })
    .then(() => stopped.reject(new Error("Renderer did not pause")), stopped.reject);
  await stopped.promise;
  const prompts = await Promise.all(
    [...worlds].map((contextId) => asksBeforeLeaving(session, contextId)),
  );
  return [...documents].map(([frameId, contextId]) => ({
    session,
    frameId,
    contextId,
    prompt: prompts.includes(true),
    observer: observers.get(frameId),
  }));
}

async function tryClose(
  state: PersonalBrowser,
  manager: BrowserManager,
  item: Personal,
  signal: AbortSignal,
): Promise<Stayed> {
  const { page: target, tab, native } = item;
  if (!target || native.frozen || native.discarded) return "unknown";
  const page = target;
  const sessions: CDPSession[] = [];
  const frames = page.frames();
  let finished = false;
  let expired = false;
  let changed = false;
  const invalidate = () => {
    changed = true;
  };
  page.on("frameattached", invalidate);
  page.on("framedetached", invalidate);
  page.on("framenavigated", invalidate);
  async function inspect(): Promise<Stayed> {
    const renderers = await Promise.all(
      frames.map(async (frame) => {
        const main = frame === page.mainFrame();
        const session = await page
          .context()
          .newCDPSession(frame)
          .catch(() => undefined);
        if (!session) return [];
        if (finished) {
          await session.detach();
          return [];
        }
        sessions.push(session);
        session.on("Debugger.resumed", invalidate);
        session.on("close", invalidate);
        return pause(session, main);
      }),
    );
    const documents = renderers.flat();
    const states = await Promise.all(
      documents.map((d) => inspectFrame(d.session, d.frameId, d.contextId, d.observer)),
    );
    if (states.includes("transfer") || transfers.get(page)?.size) return "transfer";
    if (states.includes("typed") || documents.some((d) => d.prompt)) return "typed";
    if (states.includes("in_use")) return "in_use";
    if (documents.length !== frames.length || states.includes("unknown")) return "unknown";
    const current = (await state.list(manager)).find((p) => p.tab.id === tab.id);
    if (!current || current.tab.address !== tab.address) return "changed";
    if (
      current.page !== page ||
      current.native.id !== native.id ||
      current.native.status !== "complete" ||
      current.native.pendingUrl
    )
      return "unknown";
    if (state.inUse(current.tab)) return "in_use";
    return null;
  }
  try {
    const decision = await withDeadline(inspect(), ACTION_TIMEOUT_MS);
    if (decision === TIMED_OUT) {
      expired = true;
      return "unknown";
    }
    if (decision) return decision;
    if (page.isClosed() || page.url() !== tab.address) return "changed";
    if (changed || signal.aborted || manager.tabOf(page)) return "unknown";
    if (transfers.get(page)?.size) return "transfer";
    await page.close();
    return null;
  } catch {
    return page.isClosed() ? "changed" : "unknown";
  } finally {
    finished = true;
    page.off("frameattached", invalidate);
    page.off("framedetached", invalidate);
    page.off("framenavigated", invalidate);
    const release = Promise.all(sessions.map((s) => s.detach().catch(() => undefined)));
    if (!expired) await release;
  }
}

export async function ownerTabs(
  { manager, signal }: ScreenContext,
  request: RequestOf<"owner_list" | "owner_open" | "owner_front" | "owner_move" | "owner_close">,
): Promise<Answer> {
  const { id, kind } = request;
  const context =
    kind === "owner_open" ? await manager.ensurePersonalContext() : manager.ownerContext;
  const state = context && contexts.get(context);
  if (!state) throw ended();
  if (kind === "owner_open") {
    const page = await state.newTab();
    await page.goto(request.address, { waitUntil: "commit" });
    return { message: { kind: "done", id, to: kind } };
  }
  if ("tab" in request && manager.peekTab(request.tab)) throw missing();
  const listed = await state.list(manager);
  if (kind === "owner_list")
    return { message: { kind: "done", id, to: kind, tabs: listed.map((p) => p.tab) } };
  const item = listed.find((p) => p.tab.id === request.tab);
  if (kind === "owner_close") {
    const known = item?.tab ?? state.last.get(request.tab);
    if (!known) throw missing();
    const stayed =
      !item || known.address !== request.address
        ? "changed"
        : await tryClose(state, manager, item, signal);
    const { title, address } = state.last.get(request.tab) ?? known;
    return { message: { kind: "done", id, to: kind, title, address, stayed } };
  }
  if (!item) throw missing();
  if (kind === "owner_move") await state.move(item, request.window, request.place);
  else await state.front(item);
  return { message: { kind: "done", id, to: kind } };
}
