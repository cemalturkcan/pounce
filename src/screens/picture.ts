import { watchWindow } from "./window.ts";
import type { BrowserManager } from "../browser/manager.ts";
import type { ScreencastFrame } from "../browser/recording.ts";
import type { CDPSession } from "playwright-core";
import { unlessDialog } from "../browser/dialogs.ts";
import { emulatedSize, restoreSize } from "../browser/page-display.ts";
import { imageSize, JPEG_QUALITY } from "../ask/model-images.ts";
import type { Tab } from "../browser/tab.ts";
import {
  ScreenError,
  type Answer,
  type RequestOf,
  type ScreenContext,
  type Send,
} from "./request.ts";
import { Video } from "./video.ts";

type Watch = RequestOf<"watch">;
type View = {
  source: Source;
  send: Send;
  watch: Watch;
  remove: () => void;
  current?: Captured;
  whole: boolean;
  draining: boolean;
  number: number;
  last: number | null;
  document?: string;
};
const connections = new WeakMap<AbortSignal, Map<number, View>>();
const sources = { page: new WeakMap<Tab, Source>(), window: new WeakMap<Tab, Source>() };

export function showing(signal: AbortSignal, tab: Tab, surface: Watch["surface"]) {
  return Array.from(connections.get(signal)?.values() ?? []).some(
    (view) =>
      view.watch.surface === surface &&
      view.source.tab === tab &&
      view.document &&
      view.document === tab.screen?.document,
  );
}

function still(bytes: Buffer<ArrayBuffer>, format: "jpeg" | "png") {
  const size = imageSize(bytes);
  if (!size) throw new Error("No picture.");
  return { bytes, format, ...size, codec: null, whole: true };
}

type Captured = {
  bytes: Buffer<ArrayBuffer>;
  format: "png" | "jpeg";
  document: string;
  at: number;
  jpeg?: Promise<Buffer<ArrayBuffer>>;
};
type Output = Watch["format"] | number;

const QUICK_MS = 100;
const QUICK_IN_A_ROW = 3;
const LARGE_GAP_MS = 30;
const SMALL_GAP_MS = 250;
const STILL_MS = 200;

function jpeg(capture: Captured) {
  if (capture.format === "jpeg") return capture.bytes;
  return (capture.jpeg ??= new Bun.Image(capture.bytes)
    .jpeg()
    .bytes()
    .then((bytes) => Buffer.from(bytes)));
}

type Size = { width: number; height: number };
type Frame = ScreencastFrame & { metadata: { deviceWidth: number; deviceHeight: number } };

const LEAST_ZOOM = 0.25;

const alike = (one: Size, other: Size) =>
  Math.abs(one.width * other.height - one.height * other.width) <=
  Math.max(one.width, one.height, other.width, other.height);

const fills = (room: Size, page: Size) =>
  alike(room, page) && room.width + 1 >= page.width * LEAST_ZOOM;

class Source {
  readonly tab: Tab;
  private readonly views = new Set<View>();
  private readonly video = new Video();
  private session?: CDPSession;
  private timer?: NodeJS.Timeout;
  private latest?: Captured;
  private mode?: { format: "png" | "jpeg"; maxWidth?: number };
  private busy = false;
  private quick = 0;
  private moving = false;
  private behind = false;
  private rest?: NodeJS.Timeout;
  private acknowledged = 0;
  private starting = false;
  private refitting = false;
  private room?: Size;
  private misfit?: NodeJS.Timeout;

  private readonly surface: Watch["surface"];
  private readonly window?: ReturnType<typeof watchWindow>;
  constructor(manager: BrowserManager, tab: Tab, surface: Watch["surface"]) {
    this.tab = tab;
    this.surface = surface;
    if (surface === "window")
      this.window = watchWindow(
        manager,
        tab,
        (bytes, document) => {
          this.latest = { bytes, document, at: Date.now(), format: "png" };
          this.schedule();
        },
        (cause) => this.silent(cause),
        () => {
          sources.window.delete(tab);
          this.latest = undefined;
          for (const view of this.views) {
            view.document = undefined;
            view.current = undefined;
          }
        },
      );
    tab.page.once("close", this.close);
  }

  private async start() {
    const { page } = this.tab;
    const session = await page.context().newCDPSession(page);
    if (!this.views.size) return session.detach();
    this.session = session;
    session.on("Page.screencastFrame", this.received);
    session.once("close", () => {
      this.session = undefined;
      this.silent(new Error("Capture ended."));
    });
    this.configure();
  }

  private configure() {
    if (this.window) return;
    const { session } = this;
    if (!this.views.size) return;
    if (!session) {
      if (!this.starting) {
        this.starting = true;
        void this.start()
          .catch((cause: Error) => this.silent(cause))
          .finally(() => {
            this.starting = false;
          });
      }
      return;
    }
    const watches = [...this.views].map((v) => v.watch);
    const sharp = !this.behind && this.isLarge() && watches.some((w) => w.format === "png");
    const format = sharp ? "png" : "jpeg";
    const maxWidth = this.isLarge() ? undefined : Math.max(...watches.map((w) => w.width ?? 0));
    if (this.mode?.format === format && this.mode.maxWidth === maxWidth) return;
    this.mode = { format, maxWidth };
    this.latest = undefined;
    this.capture();
  }

  private capture() {
    const { session, mode } = this;
    if (!session || !mode) return;
    void session.send("Page.stopScreencast").catch(() => undefined);
    void session
      .send("Page.startScreencast", { ...mode, quality: JPEG_QUALITY })
      .catch((cause: Error) => this.silent(cause));
  }

  captureAgain() {
    this.capture();
    this.compare();
  }

  private compare() {
    clearTimeout(this.misfit);
    const { room, tab } = this;
    if (
      !room ||
      !tab.screenSize ||
      tab.dialog ||
      emulatedSize(tab.page) ||
      fills(room, tab.screenSize)
    )
      return;
    this.misfit = setTimeout(() => this.captureAgain(), STILL_MS);
  }

  private refit() {
    if (this.refitting) return;
    this.refitting = true;
    void unlessDialog(this.tab, restoreSize(this.tab.page))
      .then(() => this.capture())
      .catch((cause: Error) => this.silent(cause))
      .finally(() => {
        this.refitting = false;
      });
  }

  private isLarge() {
    return [...this.views].some((v) => v.watch.width === null);
  }

  private acknowledge(sessionId: number) {
    const gap = this.isLarge() ? LARGE_GAP_MS : SMALL_GAP_MS;
    const wait = this.moving ? this.acknowledged + gap - performance.now() : 0;
    this.acknowledged = performance.now() + Math.max(0, wait);
    const send = () =>
      void this.session?.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
    if (wait > 0) setTimeout(send, wait);
    else send();
  }

  private moved(since: number, lag: number) {
    this.quick = since < QUICK_MS ? this.quick + 1 : 0;
    if (!this.moving && this.quick < QUICK_IN_A_ROW) return;
    this.moving = true;
    clearTimeout(this.rest);
    this.rest = setTimeout(
      () => {
        const { mode } = this;
        this.stands();
        this.configure();
        if (this.mode === mode) this.capture();
      },
      this.isLarge() ? STILL_MS : 2 * SMALL_GAP_MS,
    );
    if (this.mode?.format !== "png" || lag <= Math.max(since, LARGE_GAP_MS)) return;
    this.behind = true;
    this.configure();
  }

  private stands() {
    clearTimeout(this.rest);
    this.moving = false;
    this.behind = false;
    this.quick = 0;
  }

  private readonly received = ({ data, metadata, sessionId }: Frame) => {
    this.acknowledge(sessionId);
    const document = this.tab.screen?.document;
    const at = metadata.timestamp === undefined ? Date.now() : metadata.timestamp * 1000;
    if (!document || !this.views.size || at < (this.tab.documentAt ?? 0)) return;
    const bytes = Buffer.from(data, "base64");
    const format = bytes[0] === 0x89 ? "png" : "jpeg";
    const size = imageSize(bytes);
    if (!size) return this.silent(new Error("No picture."));
    const room = { width: metadata.deviceWidth, height: metadata.deviceHeight };
    const emulated = emulatedSize(this.tab.page);
    const fits =
      alike(size, room) &&
      (!emulated || (emulated.width === room.width && emulated.height === room.height));
    if (!fits && !this.tab.dialog) return this.refit();
    this.room = room;
    this.compare();
    const last = this.latest;
    if (last?.document === document && (at < last.at || last.bytes.equals(bytes))) return;
    this.latest = { bytes, format, document, at };
    this.schedule();
    this.moved(last?.document === document ? at - last.at : Infinity, Date.now() - at);
  };

  private readonly close = () => {
    for (const view of this.views) view.remove();
  };

  private silent(cause: Error, views = this.views) {
    if (views === this.views) {
      this.latest = undefined;
      this.mode = undefined;
      this.stands();
      this.video.close();
    }
    for (const view of views) {
      if (!this.views.has(view)) continue;
      if (views === this.views) view.current = undefined;
      view.document = undefined;
      view.whole = true;
      view.send({
        kind: "silent",
        tab: this.tab.id,
        view: view.watch.view,
        last: view.last,
        reason: /protect|prohibit|not allowed/i.test(cause.message) ? "protected" : "source",
      });
    }
  }

  refresh(view: View) {
    this.views.add(view);
    view.whole = true;
    view.current = undefined;
    this.configure();
    this.schedule();
  }

  remove(view: View) {
    this.views.delete(view);
    if (![...this.views].some((v) => v.watch.format === "h264")) this.video.close();
    if (this.views.size) return this.configure();
    clearTimeout(this.timer);
    clearTimeout(this.misfit);
    this.stands();
    this.window?.stop();
    if (sources[this.surface].get(this.tab) === this) sources[this.surface].delete(this.tab);
    this.tab.page.off("close", this.close);
    this.session?.off("Page.screencastFrame", this.received);
    void this.session?.detach().catch(() => undefined);
  }

  private blocked(view: View) {
    if (view.draining) return true;
    if (!view.send.blocked) return false;
    view.draining = true;
    void view.send.blocked.then(() => {
      view.draining = false;
      if (this.views.has(view)) {
        view.current = undefined;
        view.whole = view.watch.width === null;
        this.schedule();
      }
    });
    return true;
  }

  private schedule() {
    const capture = this.latest;
    if (this.busy || !capture || capture.document !== this.tab.screen?.document || !this.views.size)
      return;
    clearTimeout(this.timer);
    const groups = new Map<Output, View[]>();
    const now = Date.now();
    let delay = Infinity;
    for (const view of this.views) {
      if (view.current === capture || this.blocked(view)) continue;
      const { width, format } = view.watch;
      const wait = view.last && width && !view.whole ? view.last + 1000 - now : 0;
      if (wait > 0) {
        delay = Math.min(delay, wait);
        continue;
      }
      const key = width ?? (format === "png" ? capture.format : format);
      const group = groups.get(key) ?? [];
      group.push(view);
      groups.set(key, group);
    }
    if (!groups.size) {
      if (Number.isFinite(delay)) this.timer = setTimeout(() => this.schedule(), delay);
      return;
    }
    if (groups.has("h264"))
      groups.set(
        "h264",
        [...this.views].filter((v) => v.watch.format === "h264" && !this.blocked(v)),
      );
    this.busy = true;
    void Promise.all(
      [...groups].map(([key, views]) =>
        this.deliver(capture, key, views).catch((cause: Error) =>
          this.silent(cause, new Set(views)),
        ),
      ),
    ).finally(() => {
      this.busy = false;
      this.schedule();
    });
  }

  private async deliver(capture: Captured, key: Output, views: View[]) {
    const { document } = capture;
    const whole = views.some((v) => v.whole || v.document !== document);
    for (const view of views) view.current = capture;
    const frame = await this.render(capture, key, whole);
    if (!frame) return;
    if (this.tab.screen?.document !== document) return;
    const { bytes, ...details } = frame;
    const recipients = views.filter(
      (view) => view.current === capture && this.views.has(view) && !this.blocked(view),
    );
    for (const view of recipients) {
      view.last = Date.now();
      view.document = document;
      view.whole = false;
      view.send(
        {
          kind: "picture",
          view: view.watch.view,
          tab: this.tab.id,
          number: ++view.number,
          document,
          time: view.last,
          ...details,
        },
        bytes,
      );
    }
  }

  private async render(capture: Captured, key: Output, whole: boolean) {
    switch (key) {
      case "h264": {
        const source = await jpeg(capture);
        if (![...this.views].some((v) => v.watch.format === "h264")) return;
        return this.video.encode(source, whole);
      }
      case "png":
        return still(capture.bytes, key);
      case "jpeg":
        return still(await jpeg(capture), key);
      default:
        if (capture.format === "jpeg" && imageSize(capture.bytes)?.width === key)
          return still(capture.bytes, "jpeg");
        return still(
          Buffer.from(await new Bun.Image(capture.bytes).resize(key).jpeg().bytes()),
          "jpeg",
        );
    }
  }
}

export const captureAgain = (tab: Tab) => sources.page.get(tab)?.captureAgain();

function watch({ manager, send, signal }: ScreenContext, request: Watch) {
  const tab = manager.peekTab(request.tab);
  if (!tab?.screen || tab.id !== request.tab || tab.closingByTool)
    throw new ScreenError("unknown_tab", "This tab is not open.");
  const views = connections.get(signal) ?? new Map<number, View>();
  if (!connections.has(signal)) {
    connections.set(signal, views);
    signal.addEventListener(
      "abort",
      () => {
        for (const view of views.values()) view.remove();
      },
      { once: true },
    );
  }
  views.get(request.view)?.remove();
  const group = sources[request.surface];
  const source = group.get(tab) ?? new Source(manager, tab, request.surface);
  group.set(tab, source);
  const view: View = {
    source,
    send,
    watch: request.width === null ? request : { ...request, format: "jpeg" },
    number: 0,
    last: null,
    whole: true,
    draining: false,
    remove() {
      views.delete(request.view);
      source.remove(view);
    },
  };
  views.set(request.view, view);
  source.refresh(view);
}

export function picture(
  context: ScreenContext,
  request: RequestOf<"watch" | "unwatch" | "whole">,
): Answer {
  if (request.kind === "watch") watch(context, request);
  else {
    const view = connections.get(context.signal)?.get(request.view);
    if (!view) throw new ScreenError("unknown_view", "This view is not open.");
    if (request.kind === "unwatch") view.remove();
    else view.source.refresh(view);
  }
  return { message: { kind: "done", to: request.kind, id: request.id } };
}
