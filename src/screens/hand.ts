import type { Frame } from "playwright-core";
import type { Tab } from "../browser/tab.ts";
import {
  ScreenError,
  type Answer,
  type RequestOf,
  type ScreenContext,
  type Send,
} from "./request.ts";

type Expect = RequestOf<"expect">;

const LOOK_MS = 300;
const REST_PER_LOOK = 9;
const connections = new WeakMap<AbortSignal, Map<string, Expected>>();

const pathOf = (url: URL) => url.pathname.replace(/\/+$/, "");

function addressHolds(wanted: URL, address: string) {
  const present = URL.parse(address);
  if (!present || present.protocol !== wanted.protocol || present.host !== wanted.host)
    return false;
  const base = pathOf(wanted);
  const at = pathOf(present);
  if (at !== base && !at.startsWith(`${base}/`)) return false;
  if (wanted.hash && wanted.hash !== present.hash) return false;
  return [...wanted.searchParams].every(([name, value]) => present.searchParams.has(name, value));
}

class Expected {
  private readonly tab: Tab;
  private readonly question: string;
  private readonly send: Send;
  private readonly over: () => void;
  private readonly holds: (frame: Frame) => boolean | Promise<boolean>;
  private readonly looking = new Set<Frame>();
  private readonly restsUntil = new WeakMap<Frame, number>();
  private readonly timer: NodeJS.Timeout;

  constructor(tab: Tab, { question, when }: Expect, send: Send, over: () => void) {
    this.tab = tab;
    this.question = question;
    this.send = send;
    this.over = over;
    if (when.type === "address") {
      const wanted = URL.parse(when.address);
      if (!wanted) throw new ScreenError("invalid", "This is no address.");
      this.holds = (frame) => frame === tab.page.mainFrame() && addressHolds(wanted, frame.url());
    } else
      this.holds = (frame) =>
        frame.getByText(when.text).filter({ visible: true }).first().isVisible();
    tab.page.on("framenavigated", this.lookAnew);
    tab.page.once("close", this.end);
    this.timer = setInterval(() => {
      for (const frame of tab.page.frames()) this.look(frame);
    }, LOOK_MS);
    setImmediate(() => {
      for (const frame of tab.page.frames()) this.look(frame);
    });
  }

  private readonly lookAnew = (frame: Frame) => {
    this.restsUntil.delete(frame);
    this.look(frame);
  };

  private look(frame: Frame) {
    const startedAt = performance.now();
    if (this.looking.has(frame) || startedAt < (this.restsUntil.get(frame) ?? 0)) return;
    this.looking.add(frame);
    void Promise.resolve(this.holds(frame))
      .then((holds) => {
        if (holds) this.tell();
      })
      .catch(() => undefined)
      .finally(() => {
        const endedAt = performance.now();
        this.restsUntil.set(frame, endedAt + (endedAt - startedAt) * REST_PER_LOOK);
        this.looking.delete(frame);
      });
  }

  private tell() {
    if (this.tab.page.isClosed() || !this.end()) return;
    if (!this.tab.screen?.secret)
      this.send({ kind: "happened", tab: this.tab.id, question: this.question });
  }

  private ended = false;

  readonly end = () => {
    if (this.ended) return false;
    this.ended = true;
    clearInterval(this.timer);
    this.tab.page.off("framenavigated", this.lookAnew);
    this.tab.page.off("close", this.end);
    this.over();
    return true;
  };
}

function expectationsOf(signal: AbortSignal) {
  const known = connections.get(signal);
  if (known) return known;
  const expected = new Map<string, Expected>();
  connections.set(signal, expected);
  signal.addEventListener(
    "abort",
    () => {
      for (const one of expected.values()) one.end();
    },
    { once: true },
  );
  return expected;
}

export function hand(
  { manager, send, signal }: ScreenContext,
  request: RequestOf<"expect" | "forget">,
): Answer {
  const { id, question } = request;
  const expected = expectationsOf(signal);
  if (request.kind === "expect") {
    const tab = manager.peekTab(request.tab);
    if (!tab?.screen || tab.id !== request.tab || tab.closingByTool)
      throw new ScreenError("unknown_tab", "This tab is not open.");
    if (tab.screen.secret) throw new ScreenError("secret", "Nothing is told of a secret tab.");
    const one = new Expected(tab, request, send, () => {
      if (expected.get(question) === one) expected.delete(question);
    });
    expected.get(question)?.end();
    expected.set(question, one);
  } else expected.get(question)?.end();
  return { message: { kind: "done", to: request.kind, id } };
}
