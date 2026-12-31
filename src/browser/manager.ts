import {
  followPersonal,
  watchPersonalTabs,
  openAccountTab,
  openPersonalTab,
} from "../screens/owner-tabs.ts";
import { hasOtherWindow, nativeTab } from "../screens/window.ts";
import {
  closedToAgents,
  closePopups,
  hiddenTab,
  refusal,
  checkNavigation,
  internalAddress,
} from "../screens/closed-tabs.ts";
import type { ScreenTabs } from "../screens/tabs.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Browser, BrowserContext, Dialog, Frame, Locator, Page } from "playwright-core";
import { BrowsingGroups } from "./browsing-groups.ts";
import { guardDocuments } from "./guard-documents.ts";
import type { Config, Engine } from "../config/config.ts";
import { inSequence, repeatUntil, TIMED_OUT, withDeadline } from "../shared/async.ts";
import { messageOf, ToolError } from "../shared/errors.ts";
import { Redactor, shownUrl } from "../shared/output.ts";
import { agentWork, recordSelector } from "../shared/call-scope.ts";
import { logEvent } from "../log/logger.ts";
import { dropOldLoads, type IssuedRef, parseRef, type RefIdentity, refIdentities } from "./ref.ts";
import {
  boundPlace,
  boundRef,
  checkInsideFrame,
  checkRefIdentity,
  confirmRef,
  contentFrameOf,
  filterRef,
  type FilterRoot,
  FRAME_PLACE_MS,
  nextShowing,
  probedRef,
  type RefQuestion,
  type Shown,
  type ShownAt,
  refBound,
  refFromEarlierPage,
  shownFramePlace,
} from "./ref-check.ts";
import { launchBrowser, skipInjectRoute } from "./launch.ts";
import { type BrowserName, BrowserLife, protectAccountTab, stopPopupDocument } from "./browsers.ts";
import { CookieSets, guardSharedCookies, type TabPlace } from "./clean-tabs.ts";
import { answerWithoutTab } from "./dialogs.ts";
import {
  Arrivals,
  type Arriving,
  CaughtFiles,
  copyForAgent,
  followDownloads,
  hearDownloads,
} from "./downloads.ts";
import { tellScripts } from "./script-download.ts";
import { TargetFamilies } from "./target-families.ts";
import { belongsElsewhere, nextFrame, ownerWindow, RenderKeeper } from "./foreground.ts";
import { installPasskeyHook, PASSKEY_KEY } from "./page-hooks.ts";
import { consoleCaptureSites, setConsoleCapture } from "../page/sites.ts";
import { cachedSessions, pageSession } from "./page-session.ts";
import {
  movedTo,
  ORPHANED_OWNER,
  pushBounded,
  pushEvent,
  runningActions,
  type Tab,
  type CloseReason,
  type TabAction,
  UNCLAIMED_OWNER,
} from "./tab.ts";
import { describeMissingTab, TabCounter, TabHistory } from "./tab-ids.ts";
import {
  agentFolder,
  folderFor,
  receiveDownload,
  reserveFor,
  tellSaved,
  type TabHost,
  watchDialogs,
  watchTab,
} from "./tab-watch.ts";
import { writeFile } from "node:fs/promises";

const CLOSE_TIMEOUT_MS = 10_000;
export const ACTION_TIMEOUT_MS = 8_000;
export const NAVIGATION_TIMEOUT_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;
const DOWNLOAD_START_MS = 3000;
const DOWNLOAD_POLL_MS = 50;
const DOWNLOAD_SAVE_MS = 60_000;
const ORPHAN_IDLE_MS = 30 * 60 * 1000;
const ORPHAN_SWEEP_MS = 5 * 60 * 1000;
const EARLY_DIALOG_POLL_MS = 50;
const EARLY_DIALOG_POLLS = 20;
const BEHIND_MARKER = "about:blank#web-agent-behind-";

export const DRAW_WAIT_MS = 1000;

function sighting(tab: Tab) {
  return closedToAgents(tab)
    ? { id: tab.id, url: "(owner has this tab)" }
    : { id: tab.id, url: tab.page.url(), title: tab.title };
}

export class BrowserManager {
  screens?: ScreenTabs;
  readonly config: Config;
  readonly redactor: Redactor;
  private readonly lives: Record<BrowserName, BrowserLife>;
  private readonly active = new AsyncLocalStorage<BrowserLife>();
  private readonly browserCDPSession = cachedSessions((browser: Browser) =>
    browser.newBrowserCDPSession(),
  );
  private readonly tabs = new Map<string, Tab>();
  private readonly endedOwners = new Map<string, () => void>();
  private readonly workingOwners = new Map<string, number>();
  private readonly byPage = new WeakMap<object, Tab>();
  private readonly history: TabHistory;
  private readonly openedPopups: { at: number; openerId: string; page: Page }[] = [];
  private readonly pendingOpeners = new Map<string, Tab>();
  private readonly openedTargets: { at: number; openerTargetId: string; targetId: string }[] = [];
  private readonly openingBehind = new Map<string, (tab: Tab) => void>();
  private readonly ids: TabCounter;
  private closing: Promise<unknown> = Promise.resolve();
  private shuttingDown = false;
  private readonly host: Omit<TabHost, "config" | "profile">;
  private windowOpener?: Tab;
  private readonly cookies: CookieSets;
  private readonly rendering = new RenderKeeper();

  constructor(config: Config, redactor = new Redactor()) {
    this.config = config;
    this.redactor = redactor;
    this.lives = {
      agents: new BrowserLife("agents", config),
      owner: new BrowserLife("owner", config),
    };
    this.host = {
      allTabs: () => this.listTabs(),
      pageChanged: (tab) => {
        this.history.changed();
        this.screens?.changed(tab);
      },
      crashed: (tab) => {
        if (!tab.screen) return;
        void this.closeTab(tab.id, { reason: "crashed" }).catch(() => undefined);
      },
      closed: (tab) => this.onClose(tab),
      downloading: (tab, arriving, saving) => {
        if (tab.screen) this.screens?.downloads.begin(tab, arriving, saving);
        void saving.catch(() => undefined).finally(this.cookies.hold(tab.page.context()));
      },
      opensTab: (tab, address) => this.lives[tab.browser].families?.opensTab(tab, address),
      popupSince: (at, opener) => {
        if (
          this.openedPopups.some(
            (entry) => entry.at >= at && entry.openerId === opener.id && !entry.page.isClosed(),
          )
        )
          return "listed";
        const opening = this.openedTargets.some(
          (entry) => entry.at >= at && entry.openerTargetId === opener.targetId,
        );
        return opening ? "opening" : undefined;
      },
    };
    const { agents } = this.lives;
    this.cookies = new CookieSets(agents, {
      session: (browser) => this.browserCDPSession(browser),
      equip: (context, id) => this.equip(context, agents, id),
      dropped: (context) => {
        agents.profile.forget(context);
        agents.consoleHook.forget(context);
      },
      inUse: (context) =>
        this.listTabs().some(
          (tab) => tab.page.context() === context && tab.owner !== UNCLAIMED_OWNER,
        ),
    });
    this.ids = new TabCounter(config.dataDir);
    this.history = new TabHistory(config.dataDir, () => this.listTabs().map(sighting));
    setInterval(() => {
      if (this.running) void this.closeIdleOrphans().catch(() => undefined);
    }, ORPHAN_SWEEP_MS).unref();
  }

  get agentsBrowser() {
    return this.lives.agents.context?.browser();
  }

  get ownerContext() {
    return this.lives.owner.context;
  }

  get profile() {
    return (this.active.getStore() ?? this.lives.agents).profile;
  }

  inBrowser<T>(tab: Tab | undefined, work: () => T) {
    return this.active.run(this.lives[tab?.browser ?? "agents"], work);
  }

  async consoleSites() {
    const live = this.liveBrowser();
    return live ? live.consoleHook.sites : consoleCaptureSites(this.config.sitesDir);
  }

  async setConsoleCapture(host: string, on: boolean) {
    const site = await setConsoleCapture(this.config.sitesDir, host, on);
    await Promise.all(
      Object.values(this.lives).map((life) =>
        life.consoleHook.choose(() => consoleCaptureSites(this.config.sitesDir)),
      ),
    );
    return site;
  }

  private liveBrowser() {
    return Object.values(this.lives).find((life) => life.context);
  }

  get running() {
    return this.liveBrowser() !== undefined;
  }

  get version() {
    return this.liveBrowser()?.context?.browser()?.version();
  }

  async ensurePersonalContext() {
    const life = this.lives.owner;
    if (life.context) await this.endWithoutWindows(life.context, life);
    life.starting ??= this.launchLogged(life);
    return life.starting;
  }

  async ensureContext(name: BrowserName = this.active.getStore()?.name ?? "agents") {
    const life = this.lives[name];
    if (life.context) await this.endWithoutWindows(life.context, life);
    life.checkWindow();
    life.starting ??= this.launchLogged(life);
    return life.starting;
  }

  private async launchLogged(life: BrowserLife) {
    const startedAt = Date.now();
    const { config, name } = life;
    this.shuttingDown = false;
    if (life.launches > 0) logEvent("browser_relaunch", { browser: name, launches: life.launches });
    let context: BrowserContext | undefined;
    try {
      context = await launchBrowser(life, this.screens !== undefined, () =>
        Boolean(
          this.windowOpener?.actions.some(({ tool }) => tool !== "handoff") ||
          this.windowOpener?.scripts?.size,
        ),
      );
      await this.prepare(context, life);
      life.context = context;
      context.on("close", () => this.reset(life));
      life.launches += 1;
      logEvent("browser_launch", {
        browser: name,
        chrome: context.browser()?.version(),
        engine: config.engine,
        headless: config.headless,
        ms: Date.now() - startedAt,
        tabs: context.pages().length,
      });
      return context;
    } catch (error) {
      await context?.close().catch(() => undefined);
      life.starting = undefined;
      logEvent(
        "browser_launch_failed",
        {
          browser: name,
          engine: config.engine,
          ms: Date.now() - startedAt,
          error: messageOf(error).split("\n").slice(0, 3).join("\n"),
        },
        "error",
      );
      throw error;
    }
  }

  private async equip(context: BrowserContext, life: BrowserLife, id?: string) {
    const { config } = life;
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    if (config.engine === "patchright") skipInjectRoute(context);
    await life.consoleHook.apply(context, await consoleCaptureSites(config.sitesDir));
    await context.addInitScript(installPasskeyHook, PASSKEY_KEY);
    await life.profile.apply(context, id);
    if (life.name === "owner") return;
    const browser = context.browser();
    if (browser) await followDownloads(await this.browserCDPSession(browser), config, id);
    context.on("page", (page) => this.adopt(page, life));
    watchDialogs(
      context,
      (page) => this.adopt(page, life),
      (dialog) => void this.answerEarly(life, dialog),
    );
    for (const page of context.pages()) this.adopt(page, life);
  }

  private async prepare(context: BrowserContext, life: BrowserLife) {
    const browser = context.browser();
    if (browser) {
      const session = await this.browserCDPSession(browser);
      life.groups.follow(session);
      const { defaultBrowserContextId } = await session.send("Target.getBrowserContexts");
      const families = await TargetFamilies.watch(
        session,
        (id) => this.listTabs().find((tab) => tab.targetId === id),
        life.name === "owner" ? defaultBrowserContextId : undefined,
      );
      life.families = families;
      const caught = life.name === "agents" ? new CaughtFiles(life.config) : undefined;
      life.caught = caught;
      life.arrivals = new Arrivals(session, async (arriving, { frameId, url }) => {
        const { agent, foreign, pages } = await families.origin(frameId, url);
        if (foreign) return;
        if (agent) await this.receiveFor(agent, arriving, life, url);
        else if (caught) await caught.save(agentFolder(life.config), arriving);
        else await followPersonal(context, arriving, pages);
      });
      if (caught) caught.follow((whole) => life.arrivals?.resumed(whole));
      else await hearDownloads(session);
    }
    await this.equip(context, life);
    if (life.name === "owner") {
      if (!browser) throw new ToolError("The owner's browser ended.");
      await context.addInitScript(stopPopupDocument);
      const session = await this.browserCDPSession(browser);
      await guardDocuments(session, (id) => this.listTabs().find((tab) => tab.targetId === id));
      const account = await ownerWindow(context, session);
      life.windowId = account.windowId;
      const closed = () =>
        void Promise.all(life.arrivals?.saving ?? []).then(() =>
          this.endWithoutWindows(context, life),
        );
      session.on("Target.targetDestroyed", closed);
      account.keeper.once("close", () => {
        life.windowClosed = true;
        closed();
      });
      context.on("page", (page) => {
        if (this.openingBehind.has(page.url())) this.adopt(page, life);
      });
      watchPersonalTabs(context, this, account);
      watchDialogs(
        context,
        (page) => this.byPage.get(page),
        (dialog) => void this.answerEarly(life, dialog),
      );
    } else if (browser) {
      await guardSharedCookies(await this.browserCDPSession(browser), (targetId) =>
        this.listTabs().find(
          (tab) =>
            tab.targetId === targetId &&
            tab.owner !== UNCLAIMED_OWNER &&
            tab.page.context() === context,
        ),
      );
    }
    await this.watchOpenedTargets(context).catch((cause: unknown) =>
      logEvent("target_watch_failed", { error: messageOf(cause) }, "warn"),
    );
  }

  private receiveFor(tab: Tab, arriving: Arriving, { caught, config }: BrowserLife, url: string) {
    arriving.contextId = this.cookies.idOf(tab.page.context());
    const save = () => {
      if (caught) return caught.save(folderFor(config, tab), arriving);
      const copy = copyForAgent(agentFolder(config), arriving);
      tellScripts(tab.page, { arriving, copy, url });
      return copy;
    };
    return receiveDownload(tab, arriving, save, this.host.downloading);
  }

  private async endWithoutWindows(context: BrowserContext, life: BrowserLife) {
    if (!life.ending && (await this.hasNoWindows(context, life)))
      life.ending ??= this.leave(context, life)
        .catch(() => undefined)
        .finally(() => {
          life.ending = undefined;
        });
    await life.ending;
  }

  private async hasNoWindows(context: BrowserContext, life: BrowserLife) {
    const browser = context.browser();
    if (!browser || !life.windowClosed || life.arrivals?.saving.size) return false;
    try {
      const session = await this.browserCDPSession(browser);
      const { targetInfos } = await session.send("Target.getTargets");
      return life.context === context && targetInfos.every(({ type }) => type !== "page");
    } catch {
      return false;
    }
  }

  private async watchOpenedTargets(context: BrowserContext) {
    const browser = context.browser();
    if (!browser) return;
    const session = await this.browserCDPSession(browser);
    session.on("Target.targetCreated", ({ targetInfo }) => {
      if (targetInfo.type !== "page" || !targetInfo.openerId) return;
      const opener =
        this.listTabs().find((tab) => tab.targetId === targetInfo.openerId) ??
        this.pendingOpeners.get(targetInfo.openerId);
      if (this.screens && opener) this.pendingOpeners.set(targetInfo.targetId, opener);
      pushBounded(
        this.openedTargets,
        { at: Date.now(), openerTargetId: targetInfo.openerId, targetId: targetInfo.targetId },
        20,
      );
    });
    session.on("Target.targetDestroyed", ({ targetId }) => {
      this.pendingOpeners.delete(targetId);
      const index = this.openedTargets.findIndex((entry) => entry.targetId === targetId);
      if (index !== -1) this.openedTargets.splice(index, 1);
    });
    await session.send("Target.setDiscoverTargets", { discover: true });
  }

  private openersOfNewPages(life: BrowserLife) {
    const tabs = this.listTabs().filter((tab) => tab.browser === life.name);
    const known = new Set(tabs.map((tab) => tab.targetId));
    const opening = this.openedTargets.filter(({ targetId }) => !known.has(targetId));
    return tabs.filter((tab) => opening.some((entry) => entry.openerTargetId === tab.targetId));
  }

  private async answerEarly(life: BrowserLife, dialog: Dialog) {
    const openers = await repeatUntil(
      async () => {
        const found = this.openersOfNewPages(life);
        return found.length ? found : undefined;
      },
      { delayMs: () => EARLY_DIALOG_POLL_MS, giveUp: (made) => made >= EARLY_DIALOG_POLLS },
    );
    if (!openers && life.name === "owner") return;
    const [opener, other] = openers ?? [];
    answerWithoutTab(dialog, opener && !other && !closedToAgents(opener) ? opener : undefined);
  }

  private reset(life: BrowserLife) {
    life.consoleHook.forget();
    for (const [id, parent] of this.pendingOpeners)
      if (parent.browser === life.name) this.pendingOpeners.delete(id);
    if (life.name === "agents") this.cookies.clear();
    const reason = life.ending ? "windows_closed" : this.shuttingDown ? "shutdown" : undefined;
    if (reason) logEvent("browser_closed", { browser: life.name, reason });
    else
      logEvent(
        "browser_closed",
        { browser: life.name, reason: "unexpected", tabs: this.tabs.size },
        "warn",
      );
    void life.arrivals?.end().then(() => life.caught?.clear());
    life.context = undefined;
    life.starting = undefined;
    life.windowId = undefined;
    life.groups = new BrowsingGroups();
    life.windowClosed = false;
    for (const tab of this.tabs.values())
      if (tab.browser === life.name) this.onClose(tab, "browser_ended");
  }

  private adopt(page: Page, life: BrowserLife) {
    const existing = this.byPage.get(page);
    if (existing) return existing;

    const session = pageSession(page);
    const identifying = session
      .then((opened) => opened.send("Target.getTargetInfo"))
      .then(({ targetInfo }) => {
        tab.targetId = targetInfo.targetId;
      })
      .catch(() => undefined);
    const tab: Tab = {
      browser: life.name,
      id: this.ids.next(),
      page,
      session,
      owner: UNCLAIMED_OWNER,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      console: [],
      consoleSeq: 0,
      consoleReads: new Map(),
      documents: [],
      currentDocument: 0,
      network: [],
      pending: new Map(),
      events: [],
      rules: [],
      ruleCounter: 0,
      loads: 0,
      frameCommits: 0,
      committedFrames: new WeakMap(),
      routes: 0,
      refs: new Map(),
      popupChecks: new Set(),
      downloads: [],
      actions: [],
      dialogsOpened: 0,
      dialogsClosed: 0,
      dialogsHeld: 0,
      dialogWatchers: new Set(),
    };
    const url = page.url();
    this.tabs.set(tab.id, tab);
    this.byPage.set(page, tab);
    if (this.screens && life.name === "agents")
      page.on("framenavigated", (frame) => {
        if (
          frame === page.mainFrame() &&
          tab.screen &&
          !tab.screen.holder &&
          !tab.screen.secret &&
          (tab.actions.length || tab.scripts?.size) &&
          internalAddress(frame.url(), "document")
        )
          void page.close().catch(() => undefined);
      });
    watchTab(tab, { ...this.host, profile: life.profile, config: life.config });
    if (this.screens) tab.birth = Promise.withResolvers();
    if (life.name === "owner") {
      void session
        .then((cdp) =>
          cdp.on("Page.windowOpen", () => {
            this.windowOpener = tab;
          }),
        )
        .catch(() => undefined);
      page.on("popup", (popup) => {
        const child = this.adopt(popup, life);
        child.owner = tab.owner;
        void child.session
          .then(protectAccountTab)
          .catch(() => popup.close().catch(() => undefined));
      });
    }
    if (url.startsWith(BEHIND_MARKER)) {
      const opened = this.openingBehind.get(url);
      if (opened) opened(tab);
      else {
        tab.closingByTool = true;
        void page.close().catch(() => undefined);
      }
      return tab;
    }

    const running = new Map(
      [...this.tabs.values()].map((candidate) => [candidate, [...candidate.actions]]),
    );
    void this.settleBirth(tab, life, identifying, running).catch(() => this.settle(tab));
    return tab;
  }

  private settle(tab: Tab) {
    if (!tab.birth) return;
    if (tab.targetId) this.lives[tab.browser].groups.join(tab, tab.targetId);
    tab.birth.resolve();
    if (tab.group) tab.birth = undefined;
  }

  private async settleBirth(
    tab: Tab,
    life: BrowserLife,
    identifying: Promise<void>,
    running: ReadonlyMap<Tab, TabAction[]>,
  ) {
    const opener = await tab.page.opener();
    let parent = opener ? this.byPage.get(opener) : undefined;
    if (this.screens) {
      tab.group = parent?.group?.add(tab);
      await identifying;
      if (tab.targetId) parent ??= this.pendingOpeners.get(tab.targetId);
      if (!parent && life.name === "agents") await nativeTab(this, tab);
      this.settle(tab);
      if (!tab.group) return;
    }
    const first = tab.documents[0];
    if (first && !first.url && !parent?.screen?.secret) first.url = tab.page.url();
    if (parent && tab.owner === UNCLAIMED_OWNER) tab.owner = parent.owner;
    if (parent) this.popupOpened(tab, parent, runningActions(parent.id, running.get(parent) ?? []));
  }

  private popupOpened(tab: Tab, parent: Tab, during: string) {
    tab.openerId = parent.id;
    if (parent.screen && this.screens) {
      void this.screens
        .opened(this, tab, parent)
        .then(async () => {
          if (!this.screens?.hasSession(tab.owner) && !survivesEnd(tab) && !tab.page.isClosed())
            await this.closeTab(tab.id, { reason: "session_ended" });
        })
        .catch(() => undefined);
    }
    pushBounded(this.openedPopups, { at: tab.createdAt, openerId: parent.id, page: tab.page }, 20);
    if (parent.browse) tab.browse = parent.browse;
    if (parent.unattended) tab.unattended = parent.unattended;
    pushEvent(
      parent,
      `opened new tab ${tab.id} from ${parent.id} (${shownUrl(parent.page.url())}), ${during}`,
      { at: tab.createdAt, stamped: true },
    );
  }

  private async closeSeen(tab: Tab) {
    const context = tab.page.context();
    const shared = this.lives[tab.browser].context;
    if (shared && shared !== context) await shared.cookies(tab.page.url()).catch(() => undefined);
    const ended =
      this.shuttingDown ||
      !shared ||
      shared.isClosed() ||
      this.lives[tab.browser].context !== shared ||
      !context.browser()?.isConnected();
    this.screens?.closed(tab, ended ? "browser_ended" : "page");
  }

  private onClose(tab: Tab, reason?: CloseReason) {
    if (!this.tabs.delete(tab.id)) return;
    tab.group?.delete(tab);
    tab.birth?.resolve();
    const told = reason ?? tab.closeReason;
    if (tab.screen && told) this.screens?.closed(tab, told);
    else if (tab.screen) void this.closeSeen(tab);
    this.screens?.downloads.tabClosed(tab);
    this.cookies.settle(tab.page.context());
    if (this.windowOpener === tab) this.windowOpener = undefined;
    for (const check of tab.popupChecks) check.finish(false);
    if (tab.screen?.secret && told !== "turp") void closePopups(this, tab).catch(() => undefined);
    if (!tab.closingByTool && !this.shuttingDown && !closedToAgents(tab))
      logEvent("tab_closed_outside", { tab: tab.id, owner: tab.owner, url: tab.page.url() });
    this.history.closed(
      sighting(tab),
      this.shuttingDown ? "restart" : tab.closingByTool ? "closed" : "closed-outside",
    );
    const opener = tab.openerId ? this.tabs.get(tab.openerId) : undefined;
    if (opener && !opener.page.isClosed()) {
      const during = runningActions(opener.id, opener.actions);
      pushEvent(
        opener,
        () =>
          `tab ${tab.id} (popup) closed, ${during}; this tab ${opener.id} is at ${shownUrl(opener.page.url())}`,
        { stamped: true },
      );
    }
  }

  async downloadSince(tab: Tab, since: number) {
    const find = () => tab.downloads.find((entry) => entry.at >= since);
    const until = Date.now() + DOWNLOAD_START_MS;
    const entry = await repeatUntil(async () => find(), {
      delayMs: () => DOWNLOAD_POLL_MS,
      giveUp: () => tab.page.isClosed() || Date.now() > until,
    });
    if (!entry) return undefined;
    const saved = await withDeadline(entry.saving, DOWNLOAD_SAVE_MS).catch((error: Error) => error);
    if (saved === TIMED_OUT)
      return {
        name: entry.name,
        note: `is still downloading after ${DOWNLOAD_SAVE_MS / 1000} s; the result is reported as an event when it finishes`,
      };
    if (saved instanceof Error)
      return { name: entry.name, note: `failed: ${saved.message.split("\n")[0]}` };
    return { name: entry.name, file: saved };
  }

  async settlePopups(tab: Tab) {
    await Promise.all([...tab.popupChecks].map((check) => check.done));
  }

  beginAction(tab: Tab, tool: string, owner: string) {
    const action: TabAction = { tool, owner };
    tab.actions.push(action);
    const release = this.holdRendering(tab);
    return () => {
      release();
      const index = tab.actions.indexOf(action);
      if (index !== -1) tab.actions.splice(index, 1);
    };
  }

  holdRendering(tab: Tab) {
    return this.rendering.hold(tab);
  }

  async untilDrawn(tab: Tab) {
    if (this.rendering.drawing(tab)) return true;
    const dialogs = tab.dialogsOpened;
    const drawn = await withDeadline(
      this.rendering
        .started(tab)
        .then(async () => nextFrame(await tab.session))
        .then(
          () => true,
          () => !tab.page.isClosed(),
        ),
      DRAW_WAIT_MS,
    );
    if (drawn === TIMED_OUT) {
      if (tab.dialogsOpened === dialogs)
        logEvent("tab_not_drawn", { tab: tab.id, ms: DRAW_WAIT_MS }, "warn");
      return false;
    }
    if (drawn) this.rendering.drew(tab);
    return drawn;
  }

  peekTab(id: string) {
    const tab = this.tabs.get(id.trim());
    return tab && !tab.page.isClosed() ? tab : undefined;
  }

  movedSinceSeen(tab: Tab) {
    return movedTo(tab.lastSeenUrl, tab.page.url(), tab.document?.url);
  }

  markSeen(tab: Tab, seenUrl?: string) {
    tab.lastUsedAt = Date.now();
    if (!tab.page.isClosed()) tab.lastSeenUrl = seenUrl ?? tab.page.url();
  }

  listTabs() {
    return [...this.tabs.values()];
  }

  getTab(id: string) {
    const tab = this.tabs.get(id.trim());
    if (tab && !tab.page.isClosed()) return tab;
    const open = this.listTabs()
      .filter((candidate) => !hiddenTab(candidate))
      .map(
        (candidate) =>
          `${candidate.id} [${candidate.browser}] (${shownUrl(sighting(candidate).url)})`,
      )
      .join(", ");
    throw new ToolError(
      describeMissingTab(id.trim(), this.history.find(id.trim())),
      open ? `Open tabs: ${open}.` : "No tabs are open. Use navigate without tab to open one.",
    );
  }

  tabOf<Candidate extends object>(candidate: Candidate) {
    return this.byPage.get(candidate);
  }

  async openTab(
    owner: string,
    browser: BrowserName = "agents",
    openedBy: "agent" | "owner" = "agent",
    place: TabPlace = {},
  ) {
    if (openedBy === "agent" && place.address) checkNavigation(this, place.address);
    const endWork = this.beginWork(owner);
    let release: (() => void) | undefined;
    try {
      const shared = await this.ensureContext(browser);
      const context =
        browser === "agents" ? await this.cookies.contextFor(shared, owner, place) : shared;
      release = this.cookies.hold(context);
      const blank =
        browser === "agents" && openedBy === "agent"
          ? await this.claimBlankTab(
              this.listTabs().filter((tab) => tab.page.context() === context),
              owner,
            )
          : undefined;
      const tab = blank ?? (await this.openBehind(context, owner, browser));
      tab.owner = owner;
      tab.lastSeenUrl = undefined;
      if (this.screens) {
        try {
          this.settle(tab);
          if (openedBy === "agent") agentWork()?.enter(tab);
          await this.screens.opened(this, tab, openedBy);
        } catch (cause) {
          await this.closeTab(tab.id, { reason: "turp" }).catch(() => undefined);
          throw cause;
        }
      }
      return tab;
    } finally {
      release?.();
      endWork();
    }
  }

  isClean(tab: Tab) {
    return this.cookies.isClean(tab.page.context());
  }

  sharesCookiesWithLocal(tab: Tab, address: string) {
    return this.cookies.sharedAt(tab, address);
  }

  checkPlace(tab: Tab, address: string) {
    return this.cookies.checkPlace(tab, address);
  }

  handOver(tab: Tab, owner: string) {
    tab.owner = owner;
    this.cookies.handOver(tab, owner);
  }

  agentContext(context: BrowserContext) {
    if (this.screens) agentWork()?.reach(this, context);
    return context;
  }

  async contextFor(owner: string, address: string) {
    const shared = await this.ensureContext();
    if (this.active.getStore()?.name === "owner") return shared;
    return this.cookies.contextFor(shared, owner, { address });
  }

  async contextsOf(owner: string) {
    const shared = await this.ensureContext();
    const own =
      this.active.getStore()?.name === "owner" ? undefined : await this.cookies.jobContext(owner);
    return own ? [shared, own] : [shared];
  }

  async savePrinted(tab: Tab, title: string, pdf: Buffer) {
    const name = `${title.trim().replaceAll(/[\\/]/g, "-") || "page"}.pdf`;
    const file = await reserveFor(this.lives[tab.browser].config, tab, name);
    await writeFile(file, pdf);
    tellSaved(tab, file);
    await this.screens?.downloads.printed(tab, name, file);
  }

  private async openBehind(context: BrowserContext, owner: string, name: BrowserName) {
    const life = this.lives[name];
    life.checkWindow();
    const browser = context.browser();
    if (!browser) {
      if (name === "owner") throw new ToolError("The owner's browser ended.");
      const tab = this.adopt(await context.newPage(), life);
      await tab.birth?.promise;
      tab.owner = owner;
      return tab;
    }
    const marker = `${BEHIND_MARKER}${crypto.randomUUID()}`;
    const adopted = new Promise<Tab>((resolve) => this.openingBehind.set(marker, resolve));
    try {
      const session = await this.browserCDPSession(browser);
      const openedInAccountWindow =
        name === "owner" &&
        life.windowId !== undefined &&
        (await openAccountTab(context, life.windowId, marker));
      if (!openedInAccountWindow)
        await session.send("Target.createTarget", {
          browserContextId: this.cookies.idOf(context),
          newWindow:
            (name === "agents" && context === life.context && hasOtherWindow(browser, owner)) ||
            undefined,
          url: marker,
          background: true,
          focus: false,
        });
      const tab = await withDeadline(adopted, ACTION_TIMEOUT_MS);
      if (tab === TIMED_OUT)
        throw new ToolError(
          `The new tab did not open within ${ACTION_TIMEOUT_MS / 1000} s.`,
          "Try again; tabs shows the tabs that are open.",
        );
      const { targetInfo } = await (await tab.session).send("Target.getTargetInfo");
      tab.targetId = targetInfo.targetId;
      if (name === "owner") {
        try {
          life.checkWindow();
          const { windowId } = await session.send("Browser.getWindowForTarget", {
            targetId: tab.targetId,
          });
          if (life.windowId !== windowId)
            throw new ToolError("The tab did not open in the agents' window.");
          await protectAccountTab(await tab.session);
        } catch (cause) {
          await tab.page.close().catch(() => undefined);
          throw cause;
        }
      }
      tab.owner = owner;
      await tab.page.evaluate(() => history.replaceState(null, "", "about:blank"));
      return tab;
    } finally {
      this.openingBehind.delete(marker);
    }
  }

  private async claimBlankTab(candidates: Tab[], owner: string): Promise<Tab | undefined> {
    const [candidate, ...rest] = candidates;
    if (!candidate) return undefined;
    if (
      !isBlankForAnyone(candidate) ||
      (await belongsElsewhere(candidate)) ||
      !isBlankForAnyone(candidate)
    )
      return this.claimBlankTab(rest, owner);
    candidate.owner = owner;
    return candidate;
  }

  async openForUser(address = "chrome://newtab/") {
    const page = await openPersonalTab(await this.ensurePersonalContext());
    const error = await page.goto(address, { waitUntil: "commit" }).then(
      () => undefined,
      (cause: unknown) => messageOf(cause).split("\n")[0],
    );
    logEvent("launcher_open", { url: address, error }, error ? "warn" : "info");
    const opened = { launched: true, running: false, url: page.url() };
    return error ? { ...opened, error } : opened;
  }

  closeTab(id: string, options: { runBeforeUnload?: boolean; reason?: CloseReason } = {}) {
    const run = this.closing.then(() =>
      this.closeNow(id, options.runBeforeUnload ?? false, options.reason ?? "agent"),
    );
    this.closing = run.catch(() => undefined);
    return run;
  }

  private async closeNow(id: string, runBeforeUnload: boolean, reason: CloseReason) {
    const tab = this.getTab(id);
    const canClose = () => {
      if (reason === "agent") checkAgentClose(tab);
      return reason !== "session_ended" || !survivesEnd(tab);
    };
    if (!canClose()) return false;
    const context = tab.page.context();
    const open = context.pages().filter((page) => !page.isClosed());
    if (context === this.lives.agents.context && open.length <= 1) await this.openKeeper(context);
    if (!canClose()) return false;
    tab.closeReason = reason;
    tab.closingByTool = true;
    if (runBeforeUnload && !tab.dialog && (await this.closeAskingPage(tab)) === "kept") {
      tab.closeReason = undefined;
      tab.closingByTool = false;
      throw new ToolError(
        `Tab ${id} was not closed: the page asked to confirm leaving (unsaved changes).`,
        "Call tabs again with close and force: true to close it anyway and lose the changes, or finish or save the work in the page first.",
      );
    }
    if (tab.page.isClosed()) return;
    try {
      const closed = await withDeadline(tab.page.close(), CLOSE_TIMEOUT_MS);
      if (closed === TIMED_OUT)
        throw new ToolError(
          `Tab ${id} did not close within ${CLOSE_TIMEOUT_MS / 1000} s.`,
          "The page may be busy; try again or check tabs.",
        );
    } finally {
      if (!tab.page.isClosed()) {
        tab.closingByTool = false;
        tab.closeReason = undefined;
      }
    }
  }

  private async openKeeper(context: BrowserContext) {
    try {
      this.settle(await this.openBehind(context, UNCLAIMED_OWNER, "agents"));
    } catch (cause) {
      logEvent("keeper_tab_behind_failed", { error: messageOf(cause) }, "warn");
      this.adopt(await context.newPage(), this.lives.agents);
    }
  }

  private async closeAskingPage(tab: Tab) {
    let onClose: (() => void) | undefined;
    const outcome = new Promise<"closed" | "kept">((resolve) => {
      const closed = () => resolve("closed");
      onClose = closed;
      tab.unload = { force: false, onBlocked: () => resolve("kept") };
      tab.page.once("close", closed);
    });
    try {
      await tab.page.close({ runBeforeUnload: true });
      return await withDeadline(outcome, CLOSE_TIMEOUT_MS / 2);
    } finally {
      if (onClose) tab.page.off("close", onClose);
      tab.unload = undefined;
    }
  }

  claimIfOrphaned(id: string, owner: string) {
    this.endedOwners.delete(owner);
    const tab = this.tabs.get(id.trim());
    if (tab?.owner !== ORPHANED_OWNER) return;
    tab.owner = owner;
    tab.orphanedAt = undefined;
  }

  beginWork(owner: string) {
    this.workingOwners.set(owner, (this.workingOwners.get(owner) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.workingOwners.get(owner) ?? 1) - 1;
      if (left > 0) {
        this.workingOwners.set(owner, left);
        return;
      }
      this.workingOwners.delete(owner);
      const release = this.endedOwners.get(owner);
      this.endedOwners.delete(owner);
      release?.();
    };
  }

  tabsOf(owner: string) {
    return this.listTabs().filter((tab) => tab.owner === owner);
  }

  orphanTabsOf(owner: string) {
    const orphan = () => {
      const owned = this.tabsOf(owner);
      for (const tab of owned) orphanTab(tab);
      this.cookies.ended(owner);
      return owned.length;
    };
    if (this.workingOwners.has(owner)) this.endedOwners.set(owner, orphan);
    return orphan();
  }

  async endTabsOf(owner: string) {
    const end = async () => {
      const outcomes = await this.closeTabsOf(owner);
      for (const { tab, failure } of outcomes)
        if (failure !== undefined && !tab.screen) orphanTab(tab);
      this.cookies.ended(owner);
      return outcomes.filter(({ failure }) => failure === undefined).length;
    };
    if (this.workingOwners.has(owner)) this.endedOwners.set(owner, () => void end());
    return end();
  }

  closeTabsOf(owner: string) {
    const owned = this.tabsOf(owner);
    const queued = owned.flatMap((tab) => [...(tab.queuedScripts ?? [])]);
    const running = owned.flatMap((tab) => [...(tab.scripts ?? [])]);
    for (const script of [...queued, ...running]) if (script.owner === owner) script.end();
    return inSequence(owned, async (tab) => {
      try {
        if (tab.owner !== owner || survivesEnd(tab)) return;
        if (
          !tab.page.isClosed() &&
          (await this.closeTab(tab.id, { reason: "session_ended" })) === false
        )
          return;
      } catch (cause) {
        if (!tab.page.isClosed()) {
          logEvent("session_tab_close_failed", { tab: tab.id, error: messageOf(cause) }, "warn");
          return { tab, failure: messageOf(cause) };
        }
      }
      return { tab, failure: undefined };
    }).then((outcomes) => outcomes.filter((outcome) => outcome !== undefined));
  }

  async closeIdleOrphans(now = Date.now()) {
    const idle = this.listTabs().filter(
      (tab) =>
        !closedToAgents(tab) &&
        tab.owner === ORPHANED_OWNER &&
        now - Math.max(tab.orphanedAt ?? 0, tab.lastUsedAt) > ORPHAN_IDLE_MS,
    );
    const outcomes = await inSequence(idle, async (tab) => {
      const url = tab.page.url();
      const idleMinutes = Math.round(
        (now - Math.max(tab.orphanedAt ?? 0, tab.lastUsedAt)) / 60_000,
      );
      try {
        await this.closeTab(tab.id);
        logEvent("orphan_tab_closed", { tab: tab.id, url, idleMinutes });
        return true;
      } catch (cause) {
        logEvent("orphan_tab_close_failed", { tab: tab.id, url, error: messageOf(cause) }, "warn");
        return false;
      }
    });
    return outcomes.filter(Boolean).length;
  }

  locate(tab: Tab, target: string): Locator {
    const ref = parseRef(target);
    if (ref) return this.locateIssued(tab, ref, this.issued(tab, ref), target);
    const locator = tab.page.locator(target);
    recordSelector(String(locator), target);
    return locator;
  }

  issued(tab: Tab, ref: string, refs: ReadonlyMap<string, IssuedRef> = tab.refs) {
    return refs.get(ref) ?? this.unissued(tab, ref);
  }

  givenRefs() {
    return new Map(this.listTabs().map((tab) => [tab.id, new Map(tab.refs)]));
  }

  locateIssued(tab: Tab, ref: string, issued: IssuedRef, target = ref) {
    const locator = boundRef(tab, ref, issued);
    recordSelector(String(locator), target);
    return locator;
  }

  async resolve(tab: Tab, target: string, timeout = ACTION_TIMEOUT_MS) {
    const ref = parseRef(target);
    if (!ref) return this.locate(tab, target);
    return this.confirmIssued(tab, ref, this.issued(tab, ref), timeout, target);
  }

  async confirmIssued(
    tab: Tab,
    ref: string,
    issued: IssuedRef,
    timeout: number,
    target = ref,
    deadline = Date.now() + timeout,
  ) {
    const locator = await confirmRef(tab, ref, issued, timeout, deadline);
    recordSelector(String(locator), target);
    return locator;
  }

  locateProbed(tab: Tab, ref: string, issued: IssuedRef, shown: boolean, filter?: FilterRoot) {
    const locator = probedRef(tab, ref, issued, shown, filter);
    if (locator) recordSelector(String(locator), ref);
    return locator;
  }

  locateInFilter(tab: Tab, ref: string, issued: IssuedRef, root?: Frame) {
    const locator = filterRef(tab, ref, issued, root);
    recordSelector(String(locator), ref);
    return locator;
  }

  checkIssued(tab: Tab, ref: string, issued: IssuedRef, question: RefQuestion) {
    return checkRefIdentity(tab, ref, issued, question);
  }

  checkInsideIssued(tab: Tab, ref: string, issued: IssuedRef) {
    return checkInsideFrame(tab, ref, issued);
  }

  async checkInside(tab: Tab, target: string) {
    const ref = parseRef(target);
    if (ref) await this.checkInsideIssued(tab, ref, this.issued(tab, ref));
  }

  async absenceReady(tab: Tab, ref: string, issued: IssuedRef) {
    if (issued.loads !== tab.loads) return false;
    await refBound(ref, issued);
    return true;
  }

  async waitForAbsence(tab: Tab, target: string, state: "hidden" | "detached", timeout: number) {
    const ref = parseRef(target);
    if (!ref) return (await this.resolve(tab, target, timeout)).waitFor({ state, timeout });
    const issued = this.issued(tab, ref);
    if (await this.absenceReady(tab, ref, issued))
      await boundRef(tab, ref, issued).waitFor({ state, timeout });
  }

  async rememberRefs(tab: Tab, snapshot: string, issue: RefIssue) {
    const identities = refIdentities(snapshot);
    const token = nextShowing();
    const places = await placesOf(
      tab,
      identities,
      { showing: token, shown: issue.shown, engine: this.config.engine },
      Math.max(FRAME_PLACE_MS, issue.snapshotMs),
    );
    dropOldLoads(tab.refs, issue.loads);
    const issued = new Map<string, IssuedRef>();
    for (const [ref, identity] of identities) {
      if (issue.only && !issue.only.has(ref)) continue;
      const shown = places.shownFor(identity);
      issued.set(ref, {
        ...identity,
        loads: issue.loads,
        url: issue.url,
        document: shown?.place.document,
        href: shown?.place.href,
        bound: shown?.bound ?? Promise.resolve(false),
        token,
        path: framePath(identities, identity.frameRef),
        content: Promise.resolve(places.inside(ref)),
      });
    }
    for (const [ref, record] of issued) tab.refs.set(ref, record);
    return issued;
  }

  private unissued(tab: Tab, ref: string): never {
    if (tab.snapshotLoads !== undefined && tab.snapshotLoads !== tab.loads)
      throw refFromEarlierPage(tab, ref);
    const givers = this.listTabs().filter(
      (other) => other !== tab && !closedToAgents(other) && other.refs.has(ref),
    );
    const giver = givers.length === 1 ? givers[0] : undefined;
    throw new ToolError(
      `Ref ${ref} is not in the latest snapshot of tab ${tab.id}${giver ? `; it came from a snapshot of tab ${giver.id}` : ""}.`,
      "Refs are valid until the element changes or the page loads again. Take a new snapshot and use a ref from it.",
    );
  }

  private async leave(context: BrowserContext, { name }: BrowserLife) {
    const browser = context.browser();
    if (name === "agents" || !browser) return context.close();
    const closed = new Promise((resolve) => void context.once("close", resolve));
    const session = await this.browserCDPSession(browser);
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    const chrome = processInfo.find(({ type }) => type === "browser");
    if (!chrome) throw new Error("Chrome did not name its process.");
    process.kill(chrome.id, "SIGTERM");
    await closed;
  }

  async shutdown() {
    this.shuttingDown = true;
    this.history.flush();
    await Promise.all(
      Object.values(this.lives).map(async (life) => {
        if (!life.starting) return;
        await withDeadline(
          life.starting
            .then((context) => this.leave(context, life))
            .then(() => life.arrivals?.end())
            .catch(() => undefined),
          SHUTDOWN_TIMEOUT_MS,
        );
      }),
    );
    this.history.flush();
  }
}

export type RefIssue = {
  loads: number;
  url: string;
  shown: ShownAt;
  snapshotMs: number;
  only?: ReadonlySet<string>;
};

type Showing = { showing: string; shown: ShownAt; engine: Engine };

async function framePlace(
  tab: Tab,
  ref: string,
  { showing, shown, engine }: Showing,
  budget: number,
) {
  const frame = await contentFrameOf(tab.page.getByRef(ref), budget);
  return frame
    ? boundPlace(frame, showing, engine, shownFramePlace(tab, frame, shown, budget))
    : undefined;
}

function framePath(identities: ReadonlyMap<string, RefIdentity>, frameRef?: string): string[] {
  if (!frameRef) return [];
  return [...framePath(identities, identities.get(frameRef)?.frameRef), frameRef];
}

async function placesOf(
  tab: Tab,
  identities: ReadonlyMap<string, RefIdentity>,
  showing: Showing,
  budget: number,
) {
  const refs = [...identities].flatMap(([ref, identity]) =>
    identity.role === "iframe" ? [ref] : [],
  );
  const lookups = refs.map(async (ref) => {
    const place = await withDeadline(framePlace(tab, ref, showing, budget), budget).catch(
      () => undefined,
    );
    return [ref, place === TIMED_OUT ? undefined : place] as const;
  });
  const [main, found] = await Promise.all([
    boundPlace(tab.page, showing.showing, showing.engine),
    Promise.all(lookups),
  ]);
  const frames = new Map<string, Shown>(
    found.flatMap(([ref, place]) => (place === undefined ? [] : [[ref, place] as const])),
  );
  return {
    shownFor: (identity: RefIdentity) => (identity.frameRef ? frames.get(identity.frameRef) : main),
    inside: (ref: string) => frames.get(ref)?.place,
  };
}

function survivesEnd(tab: Tab) {
  return Boolean(tab.screen?.kept || closedToAgents(tab));
}

export function checkAgentClose(tab: Tab) {
  const reason = refusal(tab, "tabs");
  if (reason) throw new ToolError(reason);
  if (tab.screen?.kept)
    throw new ToolError("The owner kept this tab open. Only the owner may close it.");
}

function orphanTab(tab: Tab) {
  tab.owner = ORPHANED_OWNER;
  tab.orphanedAt = Date.now();
}

function isBlankForAnyone(tab: Tab) {
  return (
    (tab.owner === UNCLAIMED_OWNER || tab.owner === ORPHANED_OWNER) &&
    !closedToAgents(tab) &&
    !tab.page.isClosed() &&
    tab.page.url() === "about:blank"
  );
}
