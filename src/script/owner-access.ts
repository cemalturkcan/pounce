import { z } from "zod";
import { checkAddress } from "../browser/browsers.ts";
import { setDisplay } from "../browser/page-display.ts";
import {
  ACTION_TIMEOUT_MS,
  type BrowserManager,
  NAVIGATION_TIMEOUT_MS,
} from "../browser/manager.ts";
import { beingRestored, type Tab } from "../browser/tab.ts";
import { closedToAgents, openerKnown } from "../screens/closed-tabs.ts";
import { TIMED_OUT, withDeadline } from "../shared/async.ts";
import { ToolError } from "../shared/errors.ts";
import { callMember, kindOf, memberOf } from "./host.ts";
import { type Callable, isCallable, isObject, isText } from "./wire.ts";

const words = (text: string) => text.trim().split(/\s+/);

const EVENTS = words("on once addListener prependListener off removeListener waitForEvent");
const FIND = words(
  "locator frameLocator getByAltText getByLabel getByPlaceholder getByRole getByTestId getByText getByTitle",
);
const ACT = words(
  "check click dblclick dispatchEvent fill focus hover press selectOption setChecked setInputFiles tap type uncheck",
);
const READ = words(
  "getAttribute innerHTML innerText inputValue isChecked isDisabled isEditable isEnabled isHidden isVisible textContent",
);
const RUN = words("evaluate evaluateHandle");
const QUERY = words("$ $$ $eval $$eval waitForSelector");
const DOCUMENT = [
  ...FIND,
  ...ACT,
  ...READ,
  ...RUN,
  ...QUERY,
  ...words(
    "addScriptTag addStyleTag content dragAndDrop goto title url waitForFunction waitForLoadState waitForNavigation waitForTimeout waitForURL",
  ),
];
const HANDLE = [...RUN, ...words("asElement dispose getProperties getProperty jsonValue")];
const MESSAGE = words(
  "allHeaders frame headers headersArray headerValue request response securityDetails serverAddr sizes timing url",
);

const NAMED = new Map([
  ["BrowserContext", new Set([...EVENTS, ...words("isClosed pages request")])],
  [
    "Page",
    new Set([
      ...EVENTS,
      ...DOCUMENT,
      ...words(
        "addInitScript addLocatorHandler ariaSnapshot ariaSnapshotJSON clearConsoleMessages clearPageErrors close consoleMessages context emulateMedia frame frames getByRef goBack goForward isClosed keyboard localStorage mainFrame mouse opener pageErrors pdf reload removeLocatorHandler request requests screenshot sessionStorage setDefaultNavigationTimeout setDefaultTimeout setExtraHTTPHeaders setViewportSize touchscreen viewportSize waitForRequest waitForResponse workers",
      ),
    ]),
  ],
  [
    "Frame",
    new Set([...DOCUMENT, ...words("childFrames frameElement isDetached name page parentFrame")]),
  ],
  [
    "Locator",
    new Set([
      ...FIND,
      ...ACT,
      ...READ,
      ...RUN,
      ...words(
        "all allInnerTexts allTextContents and ariaSnapshot ariaSnapshotJSON blur boundingBox clear contentFrame count describe description dragTo drop elementHandle elementHandles evaluateAll filter first last normalize nth or page pressSequentially screenshot scrollIntoViewIfNeeded selectText visible waitFor waitForFunction within",
      ),
    ]),
  ],
  ["FrameLocator", new Set([...FIND, ...words("first last nth owner")])],
  [
    "ElementHandle",
    new Set([
      ...HANDLE,
      ...QUERY,
      ...ACT,
      ...READ,
      ...words(
        "boundingBox contentFrame ownerFrame screenshot scrollIntoViewIfNeeded selectText waitForElementState",
      ),
    ]),
  ],
  ["JSHandle", new Set(HANDLE)],
  [
    "Request",
    new Set([
      ...MESSAGE,
      ...words(
        "existingResponse failure isNavigationRequest method postData postDataBuffer postDataJSON redirectedFrom redirectedTo resourceType",
      ),
    ]),
  ],
  [
    "Response",
    new Set([
      ...MESSAGE,
      ...words(
        "body finished fromServiceWorker headerValues httpVersion json ok status statusText text",
      ),
    ]),
  ],
  ["APIRequestContext", new Set(words("delete fetch get head patch post put"))],
  [
    "APIResponse",
    new Set(
      words(
        "body dispose headers headersArray json ok securityDetails serverAddr status statusText text timing url",
      ),
    ),
  ],
  ["Download", new Set(words("cancel delete failure page path saveAs suggestedFilename url"))],
  ["FileChooser", new Set(words("element isMultiple page setFiles"))],
  ["Dialog", new Set(words("accept defaultValue dismiss message page type"))],
  ["ConsoleMessage", new Set(words("args location page text timestamp type worker"))],
  ["WebError", new Set(words("error location page"))],
  ["WebSocket", new Set([...EVENTS, ...words("isClosed url")])],
  ["Worker", new Set([...EVENTS, ...RUN, "url"])],
  ["WebStorage", new Set(words("clear getItem items removeItem setItem"))],
  ["Keyboard", new Set(words("down insertText press type up"))],
  ["Mouse", new Set(words("click dblclick down move up wheel"))],
  ["Touchscreen", new Set(["tap"])],
  ["DisposableObject", new Set(["dispose"])],
  ["DisposableStub", new Set(["dispose"])],
]);

const COMMON = new Set(["toString"]);
const ADDING = new Set(["on", "once", "addListener", "prependListener"]);
const REMOVING = new Set(["off", "removeListener"]);

const waitOptions = z.object({ predicate: z.custom<Callable<unknown>>(isCallable).optional() });

const viewport = z.object({ width: z.number(), height: z.number() });

const media = z.object({
  media: z.enum(["screen", "print"]).nullish(),
  colorScheme: z.enum(["light", "dark", "no-preference"]).nullish(),
  reducedMotion: z.enum(["reduce", "no-preference"]).nullish(),
  forcedColors: z.enum(["active", "none"]).nullish(),
  contrast: z.enum(["more", "no-preference"]).nullish(),
});

const AGENT_SCRIPT = Symbol("agent script");
const RESTORE_WAIT_MS = 2000;

type Undo = () => Promise<void>;

type Listener = { event: string; given: unknown; heard: Callable<unknown> };

export class OwnerAccess {
  private readonly manager: BrowserManager;
  private readonly reached = new WeakSet<object>();
  private readonly listeners: Listener[] = [];
  private readonly display = Symbol("script");
  private readonly resets = new Map<Tab, Map<string, Undo>>();

  constructor(manager: BrowserManager) {
    this.manager = manager;
  }

  covers<Value extends object>(value: Value) {
    return (
      value === this.manager.ownerContext ||
      this.reached.has(value) ||
      this.manager.tabOf(value)?.browser === "owner"
    );
  }

  follow<Value extends object, Source extends object>(value: Value, source: Source | undefined) {
    if (!source || !this.covers(source)) return value;
    if (kindOf(value) === "Page" && !this.manager.tabOf(value))
      throw new ToolError("This page belongs to the owner. Agents work only in their own tabs.");
    this.reached.add(value);
    return value;
  }

  replacement<Owner extends object>(owner: Owner, method: string): Callable<unknown> | undefined {
    const tab = this.manager.tabOf(owner);
    if (tab && (method === "setViewportSize" || method === "emulateMedia"))
      return async (value) => {
        const source = tab.browser === "owner" ? this.display : AGENT_SCRIPT;
        if (tab.browser === "owner")
          this.undosFor(tab).set("display", () => setDisplay(tab.page, source));
        await setDisplay(
          tab.page,
          source,
          method === "setViewportSize"
            ? { viewport: viewport.parse(value) }
            : { media: media.parse(value ?? {}) },
        );
      };
    if (!this.covers(owner) || memberOf(owner, method) === undefined) return undefined;
    const kind = kindOf(owner);
    if (!COMMON.has(method) && !NAMED.get(kind)?.has(method))
      throw new ToolError(
        `${kind}.${method} is not open to scripts in the owner's browser.`,
        "Use the agents' browser for this action, or openTab(url, 'owner') for another account page.",
      );
    if (owner === this.manager.ownerContext) return this.contextMember(method);
    if (method === "goto")
      return async (...args) => {
        await checkAddress("owner", z.string().parse(args[0]));
        return callMember(owner, method, args);
      };
    return tab && this.pageMember(tab, method);
  }

  private undosFor(tab: Tab) {
    const undos = this.resets.get(tab) ?? new Map<string, Undo>();
    this.resets.set(tab, undos);
    return undos;
  }

  private pageMember(tab: Tab, method: string): Callable<unknown> | undefined {
    const { page } = tab;
    if (method === "opener")
      return async () => {
        const opener = await page.opener();
        return opener && this.openPage(opener) ? opener : null;
      };
    const reset = this.resetFor(tab, method);
    if (!reset) return undefined;
    return async (...args) => {
      const undo = await reset(args);
      const undos = this.undosFor(tab);
      if (method === "addLocatorHandler") undos.set(method + undos.size, undo);
      else if (!undos.has(method)) undos.set(method, undo);
      return callMember(page, method, args);
    };
  }

  private resetFor(tab: Tab, method: string) {
    const { page } = tab;
    switch (method) {
      case "setExtraHTTPHeaders":
        return async () => () => page.setExtraHTTPHeaders({});
      case "setDefaultTimeout":
        return async () => async () => page.setDefaultTimeout(ACTION_TIMEOUT_MS);
      case "setDefaultNavigationTimeout":
        return async () => async () => page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
      case "addLocatorHandler":
        return async ([locator]: unknown[]) =>
          async () => {
            await callMember(page, "removeLocatorHandler", [locator]);
          };
      default:
        return undefined;
    }
  }

  private openPage<Candidate extends object>(page: Candidate) {
    const tab = this.manager.tabOf(page);
    return tab !== undefined && !closedToAgents(tab) && !beingRestored(tab);
  }

  private pageOf<Payload extends object>(payload: Payload) {
    if (kindOf(payload) === "Page") return payload;
    const frame = callMember(payload, "frame", []);
    const page = callMember(isObject(frame) ? frame : payload, "page", []);
    return isObject(page) ? page : undefined;
  }

  private hears<Payload>(event: string, payload: Payload) {
    if (event === "close") return true;
    if (!isObject(payload)) return false;
    try {
      const page = this.pageOf(payload);
      return page !== undefined && this.openPage(page);
    } catch {
      return false;
    }
  }

  private async hearsPage<Candidate>(page: Candidate) {
    if (!isObject(page)) return false;
    await Promise.resolve();
    const tab = this.manager.tabOf(page);
    if (tab) await openerKnown(tab);
    return this.openPage(page);
  }

  private contextMember(method: string): Callable<unknown> | undefined {
    const context = this.manager.ownerContext;
    if (!context) return undefined;
    if (ADDING.has(method))
      return (event, given) => {
        if (!isText(event) || !isCallable(given)) return context;
        const listener: Listener = {
          event,
          given,
          heard: (payload) => {
            const deliver = () => {
              if (!this.listeners.includes(listener)) return;
              if (method === "once") this.drop(listener);
              void given(payload);
            };
            if (event === "page") void this.hearsPage(payload).then((heard) => heard && deliver());
            else if (this.hears(event, payload)) deliver();
          },
        };
        this.listeners.push(listener);
        const adding = method === "prependListener" ? method : "on";
        callMember(context, adding, [event, listener.heard]);
        return context;
      };
    if (REMOVING.has(method))
      return (event, given) => {
        const listener = this.listeners.findLast(
          (candidate) => candidate.event === event && candidate.given === given,
        );
        if (listener) this.drop(listener);
        return context;
      };
    if (method === "waitForEvent")
      return (event, given) => {
        const options = isCallable(given) ? { predicate: given } : (given ?? {});
        const wanted = waitOptions.parse(options).predicate;
        const name = z.string().parse(event);
        const predicate = async <Payload>(payload: Payload) => {
          const heard = name === "page" ? await this.hearsPage(payload) : this.hears(name, payload);
          return heard && (!wanted || Boolean(await wanted(payload)));
        };
        return callMember(context, method, [name, { ...options, predicate }]);
      };
    return undefined;
  }

  private drop(listener: Listener) {
    const at = this.listeners.indexOf(listener);
    if (at >= 0) this.listeners.splice(at, 1);
    const context = this.manager.ownerContext;
    if (context) callMember(context, "removeListener", [listener.event, listener.heard]);
  }

  async release() {
    for (const listener of this.listeners.splice(0)) this.drop(listener);
    const resets = [...this.resets];
    this.resets.clear();
    await Promise.all(resets.map(([tab, undos]) => this.restore(tab, [...undos.values()])));
  }

  private async restore(tab: Tab, undos: Undo[]) {
    if (tab.page.isClosed()) return;
    const restoring = Promise.all(undos.toReversed().map((undo) => undo()));
    const ended = await withDeadline(restoring, RESTORE_WAIT_MS).catch(() => TIMED_OUT);
    if (ended !== TIMED_OUT) return;
    const unfinished = (tab.restoring ??= new Set());
    unfinished.add(restoring);
    void restoring.then(
      () => unfinished.delete(restoring),
      () => undefined,
    );
  }
}
