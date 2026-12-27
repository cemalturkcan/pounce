import { unlessDialog } from "../browser/dialogs.ts";
import type { Browser, Worker } from "playwright-core";
import { z } from "zod";
import { AgentDisplay, nextFrame, type AgentScreen } from "../browser/foreground.ts";
import { agentDisplays } from "../browser/launch.ts";
import type { BrowserManager } from "../browser/manager.ts";
import { type Tab, UNCLAIMED_OWNER } from "../browser/tab.ts";
import { repeatUntil } from "../shared/async.ts";
import { decodePng, encodePng } from "../visual/png.ts";
import { extensionWorker, soundExtension } from "./extension/index.ts";
import { heldTab, trackPress } from "./holder.ts";
import { ScreenError, type RequestOf, type ScreenContext } from "./request.ts";

const places = z.array(
  z.object({
    id: z.number(),
    window: z.number(),
    target: z.string().optional(),
    active: z.boolean(),
    opener: z.number().optional(),
    normal: z.boolean(),
    focused: z.boolean(),
  }),
);
type Place = z.infer<typeof places>[number];
type Bounds = Awaited<ReturnType<AgentDisplay["focused"]>>;
type Frame = (bytes: Buffer<ArrayBuffer>, document: string) => void;
type Action = RequestOf<"input">["action"];
const windows = new WeakMap<Browser, Set<JobWindow>>();
const order = new WeakMap<Browser, Promise<void>>();
function inDisplay<T>(browser: Browser, work: () => Promise<T>) {
  const ready = order.get(browser) ?? Promise.resolve();
  const result = ready.then(work);
  order.set(
    browser,
    result.then(
      () => undefined,
      () => undefined,
    ),
  );
  return result;
}
function forJob(tab: Tab) {
  const browser = tab.page.context().browser();
  return (
    browser &&
    Array.from(windows.get(browser) ?? []).find((w) => w.tab.owner === tab.owner && !w.ended)
  );
}
export function hasOtherWindow(browser: Browser, session: string) {
  return Array.from(windows.get(browser) ?? []).some((w) => w.tab.owner !== session);
}

export async function nativeTab(manager: BrowserManager, tab: Tab) {
  const browser = tab.page.context().browser();
  if (
    !browser ||
    tab.browser !== "agents" ||
    tab.owner !== UNCLAIMED_OWNER ||
    !/^chrome:\/\/(newtab|new-tab-page)\//.test(tab.page.url())
  )
    return;
  const candidates = Array.from(windows.get(browser) ?? []).filter(
    (job) =>
      job.tab.page.context() === tab.page.context() && job.tab.screen?.holder?.state === "held",
  );
  await Promise.all(candidates.map((job) => job.claim(manager, tab)));
}

export async function agentFront(tab: Tab) {
  const job = forJob(tab);
  if (job) job.lastAgent = tab;
  else await tab.page.bringToFront();
}
export function windowOpened(tab: Tab) {
  const origin = tab.screen?.opened;
  if (!origin || origin.by === "owner") return;
  const job = forJob(tab);
  if (!job) return;
  if (
    origin.by === "page" &&
    origin.opener === job.tab.id &&
    job.tab.screen?.holder?.state === "held"
  )
    job.follow(tab);
  else if (!tab.screen?.holder) job.lastAgent = tab;
}

const closing = new WeakMap<Tab, JobWindow>();
export function ownerClosing(tab: Tab) {
  return (closing.get(tab) ?? forJob(tab))?.closingTabs.has(tab);
}
export function windowClosed(tab: Tab) {
  const job = closing.get(tab) ?? forJob(tab);
  if (job?.tab === tab) job.closed();
  closing.delete(tab);
}

async function inspect(worker: Worker) {
  return places.parse(
    await worker.evaluate(`(async()=>{
      const [targets,tabs,focused,normal]=await Promise.all([
        chrome.debugger.getTargets(), chrome.tabs.query({}),
        chrome.tabs.query({active:true,lastFocusedWindow:true}), chrome.tabs.query({windowType:"normal"})
      ]);
      const byId=new Map(targets.filter(t=>t.type==="page").map(t=>[t.tabId,t.id]));
      const regular=new Set(normal.map(t=>t.id));
      return tabs.map(t=>({
        id:t.id, window:t.windowId, opener:t.openerTabId, active:t.active,
        normal:regular.has(t.id), focused:t.id===focused[0]?.id, target:byId.get(t.id)
      }));
    })()`),
  );
}

function stale(): never {
  throw new ScreenError("stale", "The window has changed.");
}

export function watchWindow(
  manager: BrowserManager,
  tab: Tab,
  frame: Frame,
  silent: (cause: Error) => void,
  freeze: () => void,
) {
  const browser = tab.page.context().browser();
  const display = browser && agentDisplays.get(browser);
  if (tab.browser !== "agents" || !browser || !display)
    throw new ScreenError("refused", "The window is not available.");
  const all = windows.get(browser) ?? new Set<JobWindow>();
  windows.set(browser, all);
  const previous = forJob(tab);
  const job = new JobWindow(manager, tab, browser, display, frame, silent, freeze);
  if (previous) {
    job.lastAgent = previous.lastAgent;
    previous.freeze();
    previous.stop(false);
  }
  all.add(job);
  job.start();
  return job;
}

export async function windowInput(
  context: ScreenContext,
  tab: Tab,
  request: RequestOf<"input">,
  onPage: (action: Action) => Promise<void>,
) {
  const job = forJob(tab);
  if (!job || job.tab !== tab) stale();
  return inDisplay(job.browser, () => job.input(context, request, onPage));
}

const ROW = 40;
const CELL = 232;
type Strip = { signature: string; tabs: Tab[]; height: number; data: Uint8Array };

async function drawStrip({
  titles,
  width,
  height,
  cell,
  row,
}: {
  titles: string[];
  width: number;
  height: number;
  cell: number;
  row: number;
}) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No tab strip.");
  ctx.fillStyle = "#202124";
  ctx.fillRect(0, 0, width, height);
  ctx.font = "14px sans-serif";
  ctx.textBaseline = "middle";
  const columns = Math.floor(width / cell);
  titles.forEach((title, i) => {
    const x = (i % columns) * cell;
    const y = Math.floor(i / columns) * row;
    ctx.fillStyle = "#35363a";
    ctx.fillRect(x + 2, y + 2, cell - 4, row - 4);
    ctx.fillStyle = "#f1f3f4";
    ctx.fillText(title, x + 12, y + row / 2, cell - 50);
    ctx.fillText("×", x + cell - 24, y + row / 2);
  });
  const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
  return bytes.toBase64();
}

class JobWindow {
  readonly manager: BrowserManager;
  readonly browser: Browser;
  readonly tab: Tab;
  readonly display: AgentScreen;
  readonly frame: Frame;
  readonly silent: (cause: Error) => void;
  readonly freeze: () => void;
  lastAgent?: Tab;
  ended = false;
  private worker?: Worker;
  private x?: AgentDisplay;
  private geometry?: Bounds;
  private windowId?: number;
  private timer?: NodeJS.Timeout;
  private pixels?: Buffer;
  private strip?: Strip;
  private document?: string;
  private toolbar = false;
  private outside = new Set<string>();
  readonly closingTabs = new Set<Tab>();
  private readonly pressed = new Map<string, () => void>();
  constructor(
    manager: BrowserManager,
    tab: Tab,
    browser: Browser,
    display: AgentScreen,
    frame: Frame,
    silent: (cause: Error) => void,
    freeze: () => void,
  ) {
    this.manager = manager;
    this.tab = tab;
    this.browser = browser;
    this.display = display;
    this.toolbar = tab.screen?.opened.by === "owner" && tab.page.url().startsWith("chrome://");
    this.frame = frame;
    this.silent = silent;
    this.freeze = freeze;
  }
  start() {
    const tick = async () => {
      try {
        await inDisplay(this.browser, () => this.capture());
      } catch (cause) {
        if (!this.ended) {
          this.pixels = undefined;
          this.silent(cause instanceof Error ? cause : new Error("Window closed."));
        }
      }
      if (!this.ended) this.timer = setTimeout(() => void tick(), 1000 / 60);
    };
    void tick();
  }
  stop(restore = true) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    windows.get(this.browser)?.delete(this);
    this.release();
    this.worker?.off("close", this.disconnected);
    this.x?.close();
    if (this.tab.page.isClosed()) closing.set(this.tab, this);
    const last = this.lastAgent;
    if (restore && last && !this.tab.page.isClosed())
      void inDisplay(this.browser, async () => {
        if (!forJob(last) && !last.page.isClosed() && !last.screen?.holder)
          await last.page.bringToFront();
      }).catch(() => undefined);
  }
  private release() {
    for (const lift of this.pressed.values()) lift();
  }
  private family() {
    return this.manager
      .listTabs()
      .filter(
        (t) =>
          t.browser === "agents" && t.screen && t.owner === this.tab.owner && !t.page.isClosed(),
      );
  }
  private match(place: Place | undefined) {
    return place?.target ? this.family().find((t) => t.targetId === place.target) : undefined;
  }
  follow(next: Tab) {
    if (this.ended || next === this.tab || !this.family().includes(next)) return;
    this.freeze();
    this.stop(false);
    this.manager.screens?.broadcast({ kind: "front", from: this.tab.id, tab: next.id });
  }
  closed() {
    const remaining = this.family();
    const { worker, windowId } = this;
    const announce = (next: Tab | undefined) => {
      if (next && !next.page.isClosed())
        this.manager.screens?.broadcast({ kind: "front", from: this.tab.id, tab: next.id });
    };
    this.stop(false);
    if (!remaining.length) return;
    if (!worker) return announce(remaining[0]);
    void inspect(worker).then(
      (list) =>
        announce(this.match(list.find((p) => p.active && p.window === windowId)) ?? remaining[0]),
      () => announce(remaining[0]),
    );
  }
  private async connect() {
    const context = await this.manager.ensureContext("agents");
    const session = await this.browser.newBrowserCDPSession();
    try {
      this.worker = await extensionWorker(
        context,
        session,
        soundExtension(this.manager.config.dataDir),
      );
    } finally {
      await session.detach();
    }
    const x = await AgentDisplay.open(this.display);
    if (this.ended) {
      x.close();
      return;
    }
    this.x = x;
    this.worker.once("close", this.disconnected);
    const previous = this.match((await inspect(this.worker)).find((p) => p.focused));
    if (previous && previous !== this.tab && !previous.screen?.holder) this.lastAgent = previous;
  }
  private readonly disconnected = () => {
    this.x?.close();
    this.x = undefined;
    this.worker = undefined;
  };
  async claim(manager: BrowserManager, tab: Tab) {
    if (!this.worker || !this.windowId || this.ended) return;
    const list = await inspect(this.worker);
    const opener = list.find((p) => p.target === this.tab.targetId);
    const created = list.find((p) => p.target === tab.targetId);
    if (
      !created ||
      !opener ||
      this.ended ||
      created.window !== this.windowId ||
      created.opener !== opener.id ||
      tab.page.isClosed() ||
      tab.owner !== UNCLAIMED_OWNER
    )
      return;
    tab.owner = this.tab.owner;
    await manager.screens?.opened(manager, tab, "owner");
    this.follow(tab);
  }
  private async arrange(worker: Worker, x: AgentDisplay, typing = false) {
    let list = await inspect(worker);
    const current = list.find((t) => t.target === this.tab.targetId);
    if (!current || this.ended) return;
    const family = new Map(this.family().map((t) => [t.targetId, t]));
    const own = list.filter(
      (p) =>
        p.target &&
        family.get(p.target)?.page.context() === this.tab.page.context() &&
        p.normal &&
        current.normal,
    );
    this.outside = new Set(
      list.flatMap((p) =>
        p.target && p.window !== current.window && (!current.normal || !p.normal) ? [p.target] : [],
      ),
    );
    let id = current.window;
    const pending = list.filter((p) => p.window === id && (!p.target || !family.has(p.target)));
    if (this.windowId === id && pending.length) {
      if (!typing) return;
      const displaced = pending.find((p) => p.active);
      if (displaced?.target) {
        const { targetInfo } = await (
          await this.tab.session
        ).send("Target.getTargetInfo", { targetId: displaced.target });
        if (targetInfo.openerId === this.tab.targetId) return;
      }
    }
    if (this.windowId !== id && pending.length) {
      id = z
        .number()
        .parse(
          await worker.evaluate("chrome.windows.create({tabId:" + current.id + "}).then(w=>w.id)"),
        );
    }
    const move = own.filter((p) => p.window !== id && p.id !== current.id).map((p) => p.id);
    if (move.length)
      await worker.evaluate(
        "chrome.tabs.move(" + JSON.stringify(move) + ",{windowId:" + id + ",index:-1})",
      );
    if (this.ended) return;
    if (!current.focused || !current.active || this.windowId !== id || move.length) {
      await this.tab.page.bringToFront();
      this.windowId = id;
      if (!this.tab.dialog) await unlessDialog(this.tab, nextFrame(await this.tab.session));
      list = await inspect(worker);
    }
    const front = list.find((p) => p.focused);
    if (
      !front ||
      front.target !== this.tab.targetId ||
      !front.active ||
      (!typing && list.some((p) => p.window === id && !this.match(p)))
    )
      return;
    const bounds = await x.focused();
    if (x.inside(bounds)) return bounds;
    const session = await this.tab.session;
    const { windowId } = await session.send("Browser.getWindowForTarget");
    await session.send("Browser.setWindowBounds", { windowId, bounds: x.corner(bounds) });
    return repeatUntil(
      async () => {
        const moved = await x.focused();
        return x.inside(moved) ? moved : undefined;
      },
      { delayMs: () => 20, giveUp: (made) => made >= 50 },
    );
  }
  private async otherTabs(worker: Worker, width: number) {
    const tabs = this.family().filter(
      (t) =>
        t.page.context() !== this.tab.page.context() ||
        (t.targetId && this.outside.has(t.targetId)),
    );
    if (!tabs.length) return;
    const screens = this.manager.screens?.list();
    const titles = tabs.map((t) => screens?.find((s) => s.id === t.id)?.title || t.id);
    const signature = JSON.stringify([width, titles, tabs.map((t) => t.id)]);
    if (this.strip?.signature === signature) return this.strip;
    const height = ROW * Math.ceil(tabs.length / Math.floor(width / CELL));
    const data = await worker.evaluate(drawStrip, { titles, width, height, cell: CELL, row: ROW });
    const decoded = await decodePng(Buffer.from(data, "base64"));
    return { signature, tabs, height, data: decoded.data };
  }
  private async showPage(document: string) {
    if (this.tab.dialog || this.ended) return;
    const { data } = await (
      await this.tab.session
    ).send("Page.captureScreenshot", { format: "png" });
    if (this.ended || this.tab.screen?.document !== document) return;
    const bytes = Buffer.from(data, "base64");
    if (this.pixels?.equals(bytes) && this.document === document) return;
    this.document = document;
    this.pixels = bytes;
    this.geometry = undefined;
    this.frame(bytes, document);
  }
  private async capture() {
    if (this.ended) return;
    if (!this.x) await this.connect();
    const { worker, x } = this;
    const document = this.tab.screen?.document;
    if (!worker || !x || !document || this.ended) return;
    const bounds = await this.arrange(worker, x);
    if (this.ended) return;
    if (!bounds) return this.showPage(document);
    const pixels = await x.pixels(bounds);
    const strip = await this.otherTabs(worker, bounds.width);
    const data = strip ? Buffer.concat([pixels, strip.data]) : pixels;
    if (this.ended || this.tab.screen?.document !== document) return;
    if (this.pixels?.equals(data) && this.document === document) return;
    const list = await inspect(worker);
    if (
      list.some((p) => p.window === this.windowId && !this.match(p)) ||
      list.find((p) => p.focused)?.target !== this.tab.targetId ||
      (await x.focused()).id !== bounds.id
    )
      return;
    this.pixels = data;
    this.document = document;
    const bytes = await encodePng(
      { width: bounds.width, height: bounds.height + (strip?.height ?? 0), data },
      { level: 1 },
    );
    this.geometry = bounds;
    this.strip = strip;
    if (!this.ended && this.tab.screen?.document === document) this.frame(bytes, document);
  }
  private down(key: string, fire: (down: boolean) => void) {
    this.pressed.get(key)?.();
    fire(true);
    const up = () => {
      fire(false);
      this.pressed.delete(key);
      trackPress(this.tab, key);
    };
    this.pressed.set(key, up);
    trackPress(this.tab, key, async () => up());
  }
  private async native(x: AgentDisplay, bounds: Bounds, action: Action) {
    if (action.type === "pointer" || action.type === "wheel") {
      const px = Math.min(bounds.width - 1, Math.floor(action.x * bounds.width));
      const height = bounds.height + (this.strip?.height ?? 0);
      const py = Math.min(height - 1, Math.floor(action.y * height));
      if (py >= bounds.height) {
        if (action.type === "pointer" && action.phase === "down") {
          const i =
            Math.floor((py - bounds.height) / ROW) * Math.floor(bounds.width / CELL) +
            Math.floor(px / CELL);
          const target = this.strip?.tabs[i];
          if (!target || !this.family().includes(target)) return;
          if (action.button === "middle" || px % CELL > CELL - ROW)
            await this.manager.closeTab(target.id, { reason: "owner" });
          else if (action.button === "left") this.follow(target);
        }
        return;
      }
      x.move(bounds.x + px, bounds.y + py);
      if (action.type === "wheel") {
        for (const [distance, positive, negative] of [
          [action.deltaY, 5, 4],
          [action.deltaX, 7, 6],
        ] as const) {
          if (!distance) continue;
          const button = distance > 0 ? positive : negative;
          x.button(button, true);
          x.button(button, false);
        }
      } else if (action.phase !== "move") {
        const button = { left: 1, middle: 2, right: 3, none: 0 }[action.button];
        const name = "window:button:" + button;
        if (action.phase === "down") {
          this.toolbar = py < bounds.height - (this.tab.screenSize?.height ?? 0);
          if (this.toolbar) for (const other of this.family()) this.closingTabs.add(other);
          this.down(name, (down) => x.button(button, down));
        } else this.pressed.get(name)?.();
      }
    } else if (action.type === "key") {
      const name = "window:key:" + action.code;
      if (action.phase === "down") {
        if (action.modifiers.includes("control") && action.code === "KeyL") this.toolbar = true;
        this.down(name, (down) => x.key(action.key, down));
      } else this.pressed.get(name)?.();
    } else {
      for (const key of action.text) {
        x.key(key, true);
        x.key(key, false);
      }
    }
    await x.focused();
  }
  async input(
    context: ScreenContext,
    request: RequestOf<"input">,
    onPage: (action: Action) => Promise<void>,
  ) {
    const { x, worker, tab } = this;
    if (!worker || !x || this.ended) stale();
    const { action } = request;
    const typing =
      !this.toolbar &&
      (action.type === "text" ||
        (action.type === "key" &&
          !this.pressed.has("window:key:" + action.code) &&
          !["Control", "Alt", "Meta"].includes(action.key) &&
          !action.modifiers.some((m) => m !== "shift")));
    const bounds = await this.arrange(worker, x, typing);
    if (
      !bounds ||
      (!typing &&
        (!this.geometry ||
          this.geometry.width !== bounds.width ||
          this.geometry.height !== bounds.height)) ||
      this.ended ||
      heldTab(context, request) !== tab ||
      tab.screen?.document !== request.document
    )
      stale();
    if (typing) return onPage(action);
    if ((action.type === "wheel" || action.type === "pointer") && !this.toolbar && tab.screenSize) {
      const height = bounds.height + (this.strip?.height ?? 0);
      const y = action.y * height - bounds.height + tab.screenSize.height;
      if (y >= 0 && y < tab.screenSize.height)
        return onPage({ ...action, y: y / tab.screenSize.height });
    }
    const candidates = this.family();
    await this.native(x, bounds, action);
    if (this.ended) return;
    const list = await inspect(worker);
    const front = list.find((t) => t.active && t.window === this.windowId);
    const next = this.match(front);
    if (
      next &&
      next !== tab &&
      candidates.includes(next) &&
      !this.ended &&
      list.some((p) => p.target === tab.targetId)
    )
      this.follow(next);
    if (action.type === "pointer" && action.phase === "up")
      for (const other of this.closingTabs)
        if (list.some((p) => p.target === other.targetId)) this.closingTabs.delete(other);
  }
}
