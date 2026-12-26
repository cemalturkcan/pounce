import type { Browser, BrowserContext, CDPSession } from "playwright-core";
import { ToolError } from "../shared/errors.ts";
import { localName, localPage } from "./browsers.ts";
import type { BrowserLife } from "./browsers.ts";
import { contextOptions } from "./launch.ts";
import { pushEvent, type Tab } from "./tab.ts";

export type TabPlace = { address?: string; clean?: boolean; beside?: BrowserContext };

type CookieSet = {
  context: BrowserContext;
  id: string;
  clean: boolean;
  ended: boolean;
  uses: number;
};

type SetHost = {
  session(browser: Browser): Promise<CDPSession>;
  equip(context: BrowserContext, id: string): Promise<void>;
  dropped(context: BrowserContext): void;
  inUse(context: BrowserContext): boolean;
};

const NEW_TAB = "Open the address in a new tab: call navigate without tab.";

export class CookieSets {
  private readonly life: BrowserLife;
  private readonly host: SetHost;
  private readonly sets = new Map<BrowserContext, CookieSet>();
  private readonly jobs = new Map<string, Promise<CookieSet>>();
  private turn: Promise<unknown> = Promise.resolve();

  constructor(life: BrowserLife, host: SetHost) {
    this.life = life;
    this.host = host;
  }

  idOf(context: BrowserContext) {
    return this.sets.get(context)?.id;
  }

  isClean(context: BrowserContext) {
    return this.sets.get(context)?.clean === true;
  }

  async contextFor(shared: BrowserContext, owner: string, { address, clean, beside }: TabPlace) {
    if (beside) return beside;
    if (clean) return (await this.create(shared, true)).context;
    if (!address || !(await localPage(address))) return shared;
    return (await this.jobSet(shared, owner)).context;
  }

  async jobContext(owner: string) {
    return (await this.jobs.get(owner))?.context;
  }

  async sharedAt(tab: Tab, address: string) {
    const shared = tab.browser === "agents" && !this.sets.has(tab.page.context());
    return shared && (await localPage(address));
  }

  async checkPlace(tab: Tab, address: string) {
    if (tab.browser === "owner") return;
    const set = this.sets.get(tab.page.context());
    if (set?.clean) return;
    const local = await localPage(address);
    if (local === (set !== undefined) || !/^https?:/i.test(address)) return;
    throw new ToolError(
      local
        ? `${tab.id} has the cookies all jobs share, and local addresses have cookies of their own for each job.`
        : `${tab.id} has the cookies of this job for local addresses, and other sites have those all jobs share.`,
      NEW_TAB,
    );
  }

  hold(context: BrowserContext) {
    const set = this.sets.get(context);
    if (!set) return () => undefined;
    set.uses += 1;
    return () => {
      set.uses -= 1;
      this.settle(context);
    };
  }

  settle(context: BrowserContext) {
    const set = this.sets.get(context);
    if (!set || !(set.clean || set.ended) || set.uses || this.host.inUse(context)) return;
    this.drop(set);
    void context.close().catch(() => undefined);
  }

  ended(owner: string) {
    const ending = this.jobs.get(owner);
    this.jobs.delete(owner);
    void ending
      ?.then((set) => {
        set.ended = true;
        this.settle(set.context);
      })
      .catch(() => undefined);
  }

  handOver(tab: Tab, owner: string) {
    const set = this.sets.get(tab.page.context());
    if (!set || set.clean || this.jobs.has(owner)) return;
    set.ended = false;
    this.jobs.set(owner, Promise.resolve(set));
  }

  clear() {
    for (const set of this.sets.values()) this.drop(set);
    this.jobs.clear();
  }

  private drop(set: CookieSet) {
    if (this.sets.delete(set.context)) this.host.dropped(set.context);
  }

  private jobSet(shared: BrowserContext, owner: string) {
    const known = this.jobs.get(owner);
    if (known) return known;
    const creating = this.create(shared, false);
    this.jobs.set(owner, creating);
    creating.catch(() => {
      if (this.jobs.get(owner) === creating) this.jobs.delete(owner);
    });
    return creating;
  }

  private create(shared: BrowserContext, clean: boolean) {
    const creating = this.turn.then(() => this.createNow(shared, clean));
    this.turn = creating.catch(() => undefined);
    return creating;
  }

  private async createNow(shared: BrowserContext, clean: boolean): Promise<CookieSet> {
    const browser = shared.browser();
    if (!browser) throw new ToolError("The browser is closed.", "Try again to start it.");
    const session = await this.host.session(browser);
    const listed = async () => (await session.send("Target.getBrowserContexts")).browserContextIds;
    const before = new Set(await listed());
    const context = await browser.newContext(contextOptions(this.life.config));
    try {
      const id = (await listed()).find((candidate) => !before.has(candidate));
      if (!id) throw new ToolError("The browser made no place for new cookies.", "Try again.");
      const set = { context, id, clean, ended: false, uses: 0 };
      this.sets.set(context, set);
      context.once("close", () => this.drop(set));
      await this.host.equip(context, id);
      return set;
    } catch (cause) {
      await context.close().catch(() => undefined);
      throw cause;
    }
  }
}

const LOCAL_PATTERNS = [
  "localhost*",
  "*.localhost*",
  "127.*",
  "10.*",
  "192.168.*",
  "169.254.*",
  "172.*",
  "100.*",
  "0.*",
  "[*",
  "*.test*",
  "*.local*",
  "*.internal*",
  "*.home.arpa*",
].flatMap((host) => [`http://${host}`, `https://${host}`]);

export async function guardSharedCookies(
  session: CDPSession,
  sharedTab: (targetId: string) => Tab | undefined,
) {
  async function tabOf(targetId: string) {
    const known = sharedTab(targetId);
    if (known) return known;
    const info = await session.send("Target.getTargetInfo", { targetId }).catch(() => undefined);
    const { type, openerId } = info?.targetInfo ?? {};
    return type === "page" && openerId ? sharedTab(openerId) : undefined;
  }
  async function decide(requestId: string, url: string, frameId: string) {
    const host = URL.parse(url)?.hostname;
    const tab = host && localName(host) ? await tabOf(frameId) : undefined;
    if (!tab) {
      await session.send("Fetch.continueRequest", { requestId });
      return;
    }
    await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    pushEvent(
      tab,
      `${url.slice(0, 200)} did not load here, because local addresses have cookies of their own for each job. ${NEW_TAB}`,
    );
  }
  session.on("Fetch.requestPaused", ({ requestId, request, frameId }) => {
    void decide(requestId, request.url, frameId).catch(() => undefined);
  });
  await session.send("Fetch.enable", {
    patterns: LOCAL_PATTERNS.map((urlPattern) => ({
      urlPattern,
      resourceType: "Document" as const,
    })),
  });
}
