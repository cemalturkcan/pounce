import { OWNER_HAS_TAB, reachRefusal, refusal, settledGroup, stopTraces } from "./closed-tabs.ts";
import type { Browser, BrowserContext } from "playwright-core";
import { stopConsent } from "../overlays/consent.ts";
import { inSequence } from "../shared/async.ts";
import { pauseConsole, resumeConsole } from "../browser/page-hooks.ts";
import { clearRules, finishInterceptions } from "../browser/network.ts";
import { finishRecording } from "../browser/recording.ts";
import type { Tab } from "../browser/tab.ts";
import { ToolError } from "../shared/errors.ts";
import { unlessDialog } from "../browser/dialogs.ts";
import { pushEvent } from "../browser/tab.ts";
import { downloadSavedEvent } from "../browser/tab-watch.ts";
import { existsSync } from "node:fs";
import { unfit } from "./sizes.ts";
import { ScreenError, type Answer, type RequestOf, type ScreenContext } from "./request.ts";
import type { BrowserManager } from "../browser/manager.ts";

export const INTERRUPTED =
  OWNER_HAS_TAB +
  " The action may have been cut short. Its result is unknown; look again before continuing.";

const active = new WeakMap<Tab | BrowserContext | Browser, Set<AgentWork>>();

export class AgentWork {
  private readonly groups = new Set<Set<AgentWork>>();
  private readonly finished = Promise.withResolvers<void>();
  readonly done = this.finished.promise;
  readonly interrupt: () => void;
  private pending = 1;

  constructor(interrupt: () => void) {
    this.interrupt = interrupt;
  }

  enter(target: Tab, operation?: string) {
    const reason = refusal(target, operation);
    if (reason) throw new ToolError(reason);
    this.track(target);
  }

  reach(manager: BrowserManager, target: BrowserContext | Browser) {
    const reason = reachRefusal(manager, target);
    if (reason) throw new ToolError(reason);
    this.track(target);
  }

  private track(target: Tab | BrowserContext | Browser) {
    if (!this.pending) return;
    const group = active.get(target) ?? new Set<AgentWork>();
    active.set(target, group);
    group.add(this);
    this.groups.add(group);
  }

  retain(work: Promise<unknown>) {
    if (!this.pending) return;
    this.pending += 1;
    void work.then(this.end, this.end);
  }

  readonly end = () => {
    this.pending -= 1;
    if (this.pending) return;
    for (const group of this.groups) group.delete(this);
    this.finished.resolve();
  };
}

export const interruptedGroup = new WeakSet<Tab>();

const pressed = new WeakMap<Tab, Map<string, () => Promise<void>>>();

export function trackPress(tab: Tab, key: string, release?: () => Promise<void>) {
  const down = pressed.get(tab) ?? new Map<string, () => Promise<void>>();
  if (release) down.set(key, release);
  else down.delete(key);
  pressed.set(tab, down);
}

async function releaseInput(tab: Tab) {
  const down = pressed.get(tab);
  if (!down) return;
  await inSequence([...down].toReversed(), async ([key, release]) => {
    await release();
    down.delete(key);
  });
}

export async function stopAgents(tab: Tab, scope: "tab" | "group", signal?: AbortSignal) {
  const context = tab.page.context();
  const browser = context.browser();
  const work = new Set([
    ...(active.get(tab) ?? []),
    ...(active.get(context) ?? []),
    ...((browser && active.get(browser)) || []),
  ]);
  for (const action of work) action.interrupt();
  const group = scope === "group" ? await settledGroup(tab) : [tab];
  signal?.throwIfAborted();
  for (const other of group) {
    if (other === tab) continue;
    for (const action of active.get(other) ?? []) {
      interruptedGroup.add(other);
      if (!work.has(action)) action.interrupt();
      work.add(action);
    }
  }
  const stopped = Promise.all([
    ...group.flatMap((other) => [stopConsent(other), finishInterceptions(other)]),
    ...[...work].map((action) => action.done),
  ]);
  if (tab.screen?.secret) await stopped;
  else await unlessDialog(tab, stopped);
  signal?.throwIfAborted();
  await Promise.all([
    stopTraces(tab),
    unlessDialog(tab, pauseConsole(tab)),
    ...group.map(async (other) => {
      const affected = other.rules.length;
      const [recording] = await Promise.all([finishRecording(other), clearRules(other)]);
      if (other !== tab && (affected || recording)) interruptedGroup.add(other);
    }),
  ]);
  signal?.throwIfAborted();
  await Promise.all(
    group
      .filter((other) => other === tab || !other.screen?.holder)
      .map((other) => unlessDialog(other, releaseInput(other))),
  );
}

export async function agentsDone(tab: Tab) {
  await Promise.all([...(active.get(tab) ?? [])].map((work) => work.done));
}

const taking = new WeakMap<Tab, AbortController>();
const leaders = new WeakMap<object, Tab>();

export function interruptTake(tab: Tab, closing: boolean) {
  taking.get(tab)?.abort(closing ? "close" : "superseded");
}

async function give({ manager, screens }: ScreenContext, tab: Tab) {
  const screen = tab.screen;
  if (!screen?.holder) return;
  if (screen.holder.state === "held") {
    await unlessDialog(tab, releaseInput(tab));
    await unfit(screens, tab);
    await unlessDialog(tab, screens.covers.cover(tab));
    await Promise.all([tab.page.clearConsoleMessages(), tab.page.clearPageErrors()]);
    tab.loads += 1;
    const current = tab.documents.find((document) => document.id === tab.currentDocument);
    if (current?.url === "") current.url = tab.page.url();
    tab.refs.clear();
    tab.lastSnapshot = undefined;
    tab.lastSeenUrl = undefined;
    tab.humanInput = undefined;
  }
  if (!screen.secret && !tab.page.isClosed()) await unlessDialog(tab, resumeConsole(tab));
  if (tab.closingByTool) return;
  screen.holder = null;
  for (const file of tab.heldDownloads?.splice(0) ?? [])
    if (existsSync(file)) pushEvent(tab, downloadSavedEvent(file));
  if (!screen.kept && !screens.hasSession(tab.owner))
    await manager.closeTab(tab.id, { reason: "turp" });
  else screens.changed(tab);
}

function followers({ manager }: ScreenContext, tab: Tab) {
  const state = tab.screen?.holder;
  return state?.state === "taking" && leaders.get(state) === tab
    ? manager.listTabs().filter((other) => other.screen?.holder === state)
    : [tab];
}

export function heldTab(
  { manager, signal }: ScreenContext,
  request: { tab: string; hold: number },
) {
  const tab = manager.peekTab(request.tab);
  if (!tab?.screen || tab.id !== request.tab || tab.closingByTool)
    throw new ScreenError("unknown_tab", "This tab is not open.");
  const { holder: held } = tab.screen;
  if (signal.aborted || held?.state !== "held" || held.hold !== request.hold)
    throw new ScreenError("stale", "The hold has ended.");
  return tab;
}

export async function holder(
  context: ScreenContext,
  request: RequestOf<"take" | "give">,
): Promise<Answer> {
  const { manager, screens, signal } = context;
  const { id } = request;
  const tab = manager.peekTab(request.tab);
  if (!tab?.screen || tab.id !== request.tab || tab.closingByTool)
    throw new ScreenError("unknown_tab", "This tab is not open.");
  if (request.kind === "give") {
    if (tab.screen.secret) throw new ScreenError("secret", "A secret tab cannot be given back.");
    await Promise.all(followers(context, tab).map((other) => give(context, other)));
    return { message: { kind: "done", to: "give", id } };
  }
  const previous = tab.screen.holder;
  const waiting = new AbortController();
  taking.set(tab, waiting);
  const cancel = () => waiting.abort();
  const cancelled = new ScreenError("cancelled", "The take was cancelled.");
  tab.page.once("close", cancel);
  signal.addEventListener("abort", cancel);
  try {
    if (previous?.state !== "held") {
      tab.screen.holder =
        previous && leaders.get(previous) === tab ? previous : { state: "taking" };
      leaders.set(tab.screen.holder, tab);
      screens.changed(tab);
    }
    if (signal.aborted) throw cancelled;
    const stopped = stopAgents(tab, "group", waiting.signal);
    const interrupted = new Promise<never>((_, reject) => {
      if (waiting.signal.aborted) reject(cancelled);
      else waiting.signal.addEventListener("abort", () => reject(cancelled), { once: true });
    });
    await Promise.race([stopped.catch(() => interrupted), interrupted]);
    await unfit(screens, tab);
    if (waiting.signal.aborted || tab.page.isClosed()) throw cancelled;
    const confirmed = screens.hold();
    for (const other of followers(context, tab)) {
      if (!other.screen) continue;
      other.screen.holder = other === tab ? confirmed : screens.hold();
      void screens.covers.uncover(other).catch(() => undefined);
      screens.changed(other);
    }
    return { message: { kind: "done", to: "take", id, hold: confirmed.hold } };
  } finally {
    taking.delete(tab);
    tab.page.off("close", cancel);
    signal.removeEventListener("abort", cancel);
    const closing = waiting.signal.reason === "close" || tab.page.isClosed();
    if ((signal.aborted || closing) && tab.screen.holder?.state === "taking") {
      const left = followers(context, tab).filter((other) => !closing || other !== tab);
      await Promise.all(left.map((other) => give(context, other)));
    }
  }
}
