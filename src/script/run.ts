import { agentFront } from "../screens/window.ts";
import { closedToAgents, hiddenTab, noteTrace, SECRET_TAB } from "../screens/closed-tabs.ts";
import { AgentWork, INTERRUPTED, OWNER_HAS_TAB, trackPress } from "../screens/holder.ts";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { type BrowserManager, checkAgentClose, DRAW_WAIT_MS } from "../browser/manager.ts";
import { visibleRequests } from "../browser/network.ts";
import { BROWSERS, checkAddress } from "../browser/browsers.ts";
import { recordedSelectors } from "../shared/call-scope.ts";
import { logEvent } from "../log/logger.ts";
import { describeError, describeScriptMessage, messageOf, ToolError } from "../shared/errors.ts";
import { extractPage } from "../page/extract.ts";
import type { OutputStore, Redactor } from "../shared/output.ts";
import { issuingSnapshot, pageLinks, pageText, shownTitle } from "../page/page.ts";
import { registerSecret, type SecretField, type SecretStore } from "../shared/secrets.ts";
import { interactiveOnly } from "../page/snapshot.ts";
import { type CompareOptions, compareDesign } from "../visual/compare.ts";
import type { ScriptWatch, Tab } from "../browser/tab.ts";
import type { AskAdapterSource } from "../ask/adapter-source.ts";
import { CheckedRefs, type GivenRefs } from "./checked-refs.ts";
import { mainWorldMember } from "./main-world.ts";
import { callMember, ScriptHost, type ScriptOutcome, ThrownByScript } from "./host.ts";
import { z } from "zod";
import { isText, scriptFrames, wireError } from "./wire.ts";
import { dialogStatus } from "../browser/dialogs.ts";

export type ScriptDeps = {
  manager: BrowserManager;
  store: OutputStore;
  secrets: SecretStore;
  redactor: Redactor;
  ask?: AskAdapterSource;
};

type ScriptOptions = {
  given?: GivenRefs;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
};

type ScriptResult = ScriptOutcome & { logs: string[] };

export const scriptError = wireError.pick({ name: true, message: true, stack: true });

export type ScriptError = z.infer<typeof scriptError>;

export function scriptErrorOf(cause: unknown): ScriptError {
  const carried = scriptError.safeParse(cause instanceof ToolError ? cause.data?.error : undefined);
  return carried.success ? carried.data : { name: "Error", message: describeError(cause) };
}

type Selectors = ReadonlyMap<string, string> | undefined;

const rawMessage = (cause: unknown) =>
  cause instanceof ThrownByScript ? cause.thrown.message : messageOf(cause);

function describedThrow(cause: unknown, selectors: Selectors): ScriptError {
  if (!(cause instanceof ThrownByScript))
    return { name: "Error", message: describeError(cause, selectors) };
  const { name } = cause.thrown;
  const message = describeScriptMessage(cause.thrown.message, cause.quoted, selectors);
  if (!("cause" in cause) || cause.thrown.message.includes(rawMessage(cause.cause).trimEnd()))
    return { name, message };
  const inner = describedThrow(cause.cause, selectors);
  const shown =
    cause.cause instanceof ThrownByScript && inner.name
      ? `${inner.name}: ${inner.message}`
      : inner.message;
  return { name, message: `${message}\nCaused by: ${shown}` };
}

function scriptFailure(cause: unknown, code: string, logs: string[]) {
  const selectors = recordedSelectors();
  const logLines = logs.length ? ["Logs before the error:", ...logs] : [];
  if (cause instanceof ThrownByScript) {
    const { stack } = cause.thrown;
    const { name, message } = describedThrow(cause, selectors);
    const frames = scriptFrames(stack, code);
    const framed = frames ? frames.split("\n").map((frame) => `    ${frame}`) : [];
    return new ToolError(
      [`${name}: ${message}`, ...framed, ...logLines].join("\n"),
      undefined,
      { error: frames ? { name, message, stack: frames } : { name, message } },
      { cause },
    );
  }
  const error = describedThrow(cause, selectors);
  if (cause instanceof ToolError)
    return new ToolError(cause.message, cause.hint, { error }, { cause });
  return new ToolError([error.message, ...logLines].join("\n"), undefined, { error }, { cause });
}

function scriptInput<Owner extends object>(
  manager: BrowserManager,
  object: Owner,
  method: "down" | "up",
) {
  for (const candidate of manager.listTabs()) {
    const { keyboard, mouse } = candidate.page;
    if (object === keyboard)
      return async (...args: unknown[]) => {
        const key = z.string().parse(args[0]);
        await keyboard[method](key);
        trackPress(candidate, "key:" + key, method === "down" ? () => keyboard.up(key) : undefined);
      };
    if (object === mouse)
      return async (...args: unknown[]) => {
        const { button } = z
          .object({ button: z.enum(["left", "middle", "right"]).default("left") })
          .parse(args[0] ?? {});
        await callMember(mouse, method, args);
        trackPress(
          candidate,
          "button:" + button,
          method === "down" ? () => mouse.up({ button }) : undefined,
        );
      };
  }

  return undefined;
}

export async function runScript(
  deps: ScriptDeps,
  owner: string,
  tab: Tab | undefined,
  code: string,
  options: ScriptOptions = {},
): Promise<ScriptResult> {
  const { manager, store, secrets, redactor } = deps;
  const refs = new CheckedRefs(manager, options.given ?? manager.givenRefs());
  const context = tab?.page.context() ?? (await manager.ensureContext("agents"));
  const scriptContext = <Owner extends object>(object: Owner) => {
    if (object === context) return context;
    if (object === manager.ownerContext) return manager.ownerContext;
    if (manager.screens)
      return context
        .browser()
        ?.contexts()
        .find((candidate) => candidate === object);
  };
  const logs: string[] = [];
  const opened = new Set<Tab>();
  const driven = new Set<Tab>();
  const rendering = new Map<Tab, () => void>();
  const log = (line: string) => {
    logs.push(line);
    options.onLog?.(line);
  };
  const watch: ScriptWatch = {
    owner,
    log,
    end: () =>
      void host.halt({
        reason: "cancelled",
        message: "The script was stopped because its session's tabs were closed.",
      }),
  };
  let finished = false;
  const keepRendering = (target: Tab) => {
    if (!finished && !rendering.has(target)) rendering.set(target, manager.holdRendering(target));
  };
  const drawChecks = new Set<Promise<void>>();
  const keepReached = (target: Tab) => {
    if (finished || rendering.has(target)) return;
    keepRendering(target);
    const check = manager.untilDrawn(target).then((drawn) => {
      if (!drawn)
        log(
          `Note: ${target.id} had not drawn a frame within ${DRAW_WAIT_MS / 1000} s after the script reached it, so it may have missed the script's first action there; check that action's effect.`,
        );
    });
    drawChecks.add(check);
  };
  const keepIfScripts = async (target: Tab, method?: string) => {
    if (target.owner === owner || method === "newPage") return keepReached(target);
    const opener = await target.page.opener().catch(() => null);
    const parent = opener ? manager.tabOf(opener) : undefined;
    if (parent && (parent.owner === owner || rendering.has(parent))) keepReached(target);
  };
  const work = new AgentWork(() => void host.halt({ reason: "cancelled", message: INTERRUPTED }));
  const drive = (target: Tab) => {
    work.enter(target);
    (target.scripts ??= new Set()).add(watch);
    driven.add(target);
    keepRendering(target);
    return target;
  };
  if (tab) drive(tab);

  const pageOf = (candidate?: Page | string) => {
    if (isText(candidate)) return drive(manager.getTab(candidate));
    const found = candidate ? manager.tabOf(candidate) : tab;
    if (!found)
      throw new ToolError(
        "This script has no default tab.",
        "Pass tab to run_script, or call openTab(url) inside the script.",
      );
    return drive(found);
  };

  const openTab = async (url?: string, choice = "agents", beside?: BrowserContext) => {
    const chosen = z.enum([...BROWSERS, "clean"]).parse(choice);
    const browser = chosen === "clean" ? "agents" : chosen;
    await checkAddress(browser, url ?? "about:blank");
    const place = { address: url, clean: chosen === "clean", beside };
    const created = drive(await manager.openTab(owner, browser, "agent", place));
    opened.add(created);
    if (url) await created.page.goto(url, { waitUntil: "domcontentloaded" });
    if (!(await manager.untilDrawn(created)))
      log(
        `Note: ${created.id} had not drawn a frame within ${DRAW_WAIT_MS / 1000} s after openTab, so it may miss the first action; check that action's effect.`,
      );
    return created.page;
  };

  const scope = {
    tab: (id: string) => drive(manager.getTab(id)).page,
    tabId: (page: Page) => manager.tabOf(page)?.id,
    openTab: (url?: string, choice?: string) => openTab(url, choice),
    closeTab: (candidate: Page | string) => manager.closeTab(pageOf(candidate).id),
    ref: (ref: string, page?: Page | string) => refs.locate(pageOf(page), ref),
    snapshot: async (
      page?: Page | string,
      snapshotOptions: { interactive?: boolean; target?: string; depth?: number } = {},
    ) => {
      const target = pageOf(page);
      const { text, issued } = await issuingSnapshot(manager, target, snapshotOptions);
      refs.take(target, issued);
      return snapshotOptions.interactive ? interactiveOnly(text) : text;
    },
    text: (page?: Page | string, textScope: "main" | "page" = "main") =>
      pageText(pageOf(page).page, textScope),
    links: (page?: Page | string, limit: number = 300) => pageLinks(pageOf(page).page, limit),
    extract: (page?: Page | string) => extractPage(pageOf(page).page),
    compareDesign: async (
      page: Page | string | undefined,
      referencePath: string,
      compareOptions: Omit<CompareOptions, "signal"> = {},
    ) => {
      const { ask } = deps;
      if (!ask) throw new ToolError("compareDesign is not available in this script context.");
      const compared = pageOf(page);
      const { target } = compareOptions;
      const { text, ...report } = await compareDesign(
        { manager, store, ask },
        compared,
        referencePath,
        {
          ...compareOptions,
          target: isText(target) ? await refs.resolve(compared, target) : target,
          signal: host.controller.signal,
        },
      );
      return { ...report, summary: text };
    },
    save: (name: string, content: string | Buffer) =>
      store.write(
        "scripts",
        store.uniqueName(
          name,
          /\.[a-z0-9]{1,8}$/i.test(name) ? (name.split(".").pop() ?? "txt") : "txt",
        ),
        content,
      ),
    secretsList: (query?: string) => secrets.list(query),
    secretsFill: async (
      target: Locator | string,
      name: string,
      field: SecretField = "password",
    ) => {
      const value = await secrets.get(name, field);
      registerSecret(redactor, name, field, value);
      const locator = isText(target) ? await refs.resolve(pageOf(), target) : target;
      const fill = refs.replacement(locator, "fill");
      await (fill ? fill(value) : locator.fill(value));
    },
  };

  const host = new ScriptHost(
    code,
    { page: tab?.page, context, scope },
    {
      onLog: log,
      onPending: (pending) => work.retain(pending),
      onCallbackError: (label, cause) =>
        log(`Error in a ${label} callback: ${describedThrow(cause, recordedSelectors()).message}`),
      onUnhandledRejection: (cause) =>
        log(`Unhandled rejection: ${describedThrow(cause, recordedSelectors()).message}`),
      onCallFailedAfterEnd: (cause) => {
        const { message } = describedThrow(cause, recordedSelectors());
        log(`A browser call the script did not await failed after it ended: ${message}`);
        logEvent("script_call_after_end", { session: owner, error: message });
      },
      onExport: (object, method) => {
        const reached = manager.tabOf(object);
        if (reached) {
          work.enter(reached);
          void keepIfScripts(reached, method);
        }
      },
      replacement: (object, method) => {
        const ownerContext = manager.ownerContext;
        if (manager.screens && (method === "startTracing" || method === "stopTracing")) {
          const browser = context.browser();
          if (object === browser && browser)
            return async (...args: unknown[]) => {
              const result = await callMember(browser, method, args);
              noteTrace(browser, method === "startTracing");
              return result;
            };
        }
        const browserContext = scriptContext(object);
        if (browserContext && (manager.screens || browserContext === ownerContext)) {
          if (method === "pages")
            return () =>
              browserContext.pages().filter((page) => {
                const candidate = manager.tabOf(page);
                return candidate
                  ? !closedToAgents(candidate)
                  : !manager.screens && object !== ownerContext;
              });
          if (manager.screens && method !== "newPage") {
            const browser = browserContext.browser();
            if (browser && (method === "browser" || method === "newCDPSession")) {
              if (
                manager
                  .listTabs()
                  .some(
                    (candidate) =>
                      candidate.page.context().browser() === browser && hiddenTab(candidate),
                  )
              )
                throw new ToolError(SECRET_TAB);
              work.enter(browser);
            }
            if (
              manager
                .listTabs()
                .some(
                  (candidate) => candidate.page.context() === object && closedToAgents(candidate),
                )
            )
              throw new ToolError(OWNER_HAS_TAB);
            work.enter(browserContext);
          }
        }
        if (manager.screens && (method === "down" || method === "up")) {
          const input = scriptInput(manager, object, method);
          if (input) return input;
        }
        if (object === ownerContext) {
          if (
            [
              "newPage",
              "browser",
              "newCDPSession",
              "close",
              "grantPermissions",
              "clearPermissions",
              "route",
              "unroute",
              "unrouteAll",
              "routeFromHAR",
            ].includes(method)
          )
            return () => {
              throw new ToolError(
                "Use the agents' browser for browser-wide actions, or openTab(url, 'owner') for another account page.",
              );
            };
        }
        if (manager.screens && browserContext && method === "newPage")
          return () => openTab(undefined, "agents", browserContext);
        const ownerTab = manager.tabOf(object);
        if (ownerTab?.screen && method === "requests") return () => visibleRequests(ownerTab);
        if (manager.screens && method === "close") {
          if (ownerTab?.screen)
            return (...args: unknown[]) => {
              checkAgentClose(ownerTab);
              ownerTab.closeReason = "agent";
              return callMember(ownerTab.page, method, args);
            };
          if (object === context || object === context.browser())
            return (...args: unknown[]) => {
              for (const candidate of manager.listTabs())
                if (candidate.page.context() === context) checkAgentClose(candidate);
              return callMember(object, method, args);
            };
        }
        if (ownerTab?.browser === "agents" && method === "bringToFront")
          return () => agentFront(ownerTab);
        if (ownerTab?.browser === "owner") {
          if (["setContent", "bringToFront", "route", "routeFromHAR"].includes(method))
            return () => {
              throw new ToolError("Use the agents' browser for this action.");
            };
          if (method === "goto")
            return async (...args: unknown[]) => {
              await checkAddress("owner", z.string().parse(args[0]));
              return callMember(ownerTab.page, method, args);
            };
        }
        if (ownerTab && object === ownerTab.page && method === "goto")
          return async (...args: unknown[]) => {
            if (await manager.sharesCookiesWithLocal(ownerTab, z.string().parse(args[0])))
              throw new ToolError(
                "This tab has the cookies all sessions share, and local addresses have cookies of their own for each session.",
                "Open the address with openTab(url).",
              );
            return callMember(ownerTab.page, method, args);
          };
        const checked = refs.replacement(object, method);
        if (checked) return checked;
        const main =
          manager.config.engine === "patchright" ? mainWorldMember(object, method) : undefined;
        if (main) return main;
        const reached = method === "title" ? manager.tabOf(object) : undefined;
        return reached && (() => shownTitle(reached.page));
      },
    },
  );
  let timer: NodeJS.Timeout | undefined;
  if (options.timeoutMs !== undefined) {
    const { timeoutMs } = options;
    timer = setTimeout(
      () =>
        void host.halt({
          reason: "timeout",
          message: `run_script timed out after ${timeoutMs} ms.`,
        }),
      timeoutMs,
    );
  }
  const onCancel = () =>
    void host.halt({
      reason: "cancelled",
      message:
        options.signal?.reason instanceof ToolError && options.signal.reason.message === INTERRUPTED
          ? INTERRUPTED
          : "The script was cancelled.",
    });
  if (options.signal?.aborted) onCancel();
  options.signal?.addEventListener("abort", onCancel, { once: true });

  try {
    const outcome = await host.outcome;
    await Promise.all(drawChecks);
    return { ...outcome, logs };
  } catch (cause) {
    const stop = host.stop;
    if (stop) {
      const leftOpen = [...driven]
        .flatMap((candidate) =>
          candidate.dialog && !candidate.page.isClosed()
            ? [`\n${candidate.id} has a ${dialogStatus(candidate.dialog)}.`]
            : [],
        )
        .join("");
      await Promise.allSettled(
        [...opened]
          .filter((candidate) => !candidate.page.isClosed())
          .map((candidate) => manager.closeTab(candidate.id)),
      );
      const closed = opened.size ? ` Closed ${opened.size} tab(s) it opened.` : "";
      const hint = "Browser calls already in flight were left to finish.";
      const advice =
        stop.reason === "timeout"
          ? `${hint} Raise timeout_ms, split the work, or run it with background: true.`
          : hint;
      throw new ToolError(
        `${stop.message}${closed}${leftOpen}${logs.length ? `\nLogs so far:\n${logs.join("\n")}` : ""}`,
        advice,
        { error: { name: "Error", message: stop.message } },
      );
    }
    throw scriptFailure(cause, code, logs);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCancel);
    for (const target of driven) target.scripts?.delete(watch);
    finished = true;
    for (const releaseRendering of rendering.values()) releaseRendering();
    await host.halt({
      reason: "ended",
      message: "The script has already ended; browser objects from it can no longer be used.",
    });
    await host.release();
    work.end();
  }
}
