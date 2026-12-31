import type { CDPSession } from "playwright-core";
import { z } from "zod";
import { TIMED_OUT, withDeadline } from "../shared/async.ts";
import { parseJson } from "../shared/decode.ts";
import { pushBounded } from "./tab.ts";

const FRAME_SEARCH_MS = 8000;
const FRAMED = new Set(["page", "iframe"]);
const LEAVING = 20;

type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] };

const frameTree: z.ZodType<FrameTree> = z.object({
  frame: z.object({ id: z.string() }),
  get childFrames() {
    return z.array(frameTree).optional();
  },
});
const frameTreeReply = z.object({ result: z.object({ frameTree }) });

const hasFrame = ({ frame, childFrames = [] }: FrameTree, id: string): boolean =>
  frame.id === id || childFrames.some((child) => hasFrame(child, id));

async function frameTreeOf(session: CDPSession, targetId: string) {
  const { sessionId } = await session.send("Target.attachToTarget", { targetId });
  const answer = Promise.withResolvers<FrameTree>();
  answer.promise.catch(() => undefined);
  const received = (event: { sessionId: string; message: string }) => {
    if (event.sessionId !== sessionId) return;
    const reply = parseJson(event.message, frameTreeReply);
    if (reply.success) answer.resolve(reply.data.result.frameTree);
  };
  const detached = (event: { sessionId: string }) => {
    if (event.sessionId === sessionId) answer.reject(new Error("The target closed."));
  };
  session.on("Target.receivedMessageFromTarget", received);
  session.on("Target.detachedFromTarget", detached);
  try {
    await session.send("Target.sendMessageToTarget", {
      sessionId,
      message: JSON.stringify({ id: 1, method: "Page.getFrameTree" }),
    });
    return await withDeadline(answer.promise, FRAME_SEARCH_MS);
  } finally {
    session.off("Target.receivedMessageFromTarget", received);
    session.off("Target.detachedFromTarget", detached);
    await session.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
  }
}

type TargetInfo = {
  targetId: string;
  browserContextId?: string;
  type: string;
  openerId?: string;
  parentFrameId?: string;
  parentId?: string;
};
type Target<Agent> = {
  type: string;
  foreign: boolean;
  holder?: string;
  opener?: string;
  openedBy?: Agent;
  asked?: string;
};
export type Origin<Agent> = { agent?: Agent; foreign?: boolean; pages: string[] };

export class TargetFamilies<Agent> {
  private readonly targets = new Map<string, Target<Agent>>();
  private readonly session: CDPSession;
  private readonly agentOf: (id: string) => Agent | undefined;
  private readonly own?: string;
  private readonly leaving: { agent: Agent; url: string }[] = [];

  private constructor(
    session: CDPSession,
    agentOf: (id: string) => Agent | undefined,
    own?: string,
  ) {
    this.session = session;
    this.agentOf = agentOf;
    this.own = own;
    session.on("Target.targetCreated", ({ targetInfo }) => this.add(targetInfo));
    session.on("Target.targetDestroyed", ({ targetId }) => {
      this.targets.delete(targetId);
    });
    session.on("Fetch.requestPaused", ({ frameId, request }) => this.asks(frameId, request.url));
  }

  static async watch<Agent>(
    session: CDPSession,
    agentOf: (id: string) => Agent | undefined,
    own?: string,
  ) {
    const families = new TargetFamilies(session, agentOf, own);
    await session.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await session.send("Target.getTargets");
    for (const info of targetInfos) if (!families.targets.has(info.targetId)) families.add(info);
    return families;
  }

  private add({ targetId, type, browserContextId, openerId, parentFrameId, parentId }: TargetInfo) {
    this.targets.set(targetId, {
      type,
      foreign: this.own !== undefined && browserContextId !== this.own,
      opener: openerId,
      holder: type === "iframe" ? (parentFrameId ?? parentId) : undefined,
      openedBy: openerId === undefined ? undefined : this.familyOf(openerId),
    });
  }

  opensTab(agent: Agent, address: string) {
    pushBounded(this.leaving, { agent, url: address.replace(/#.*$/s, "") }, LEAVING);
  }

  private claim(url: string) {
    const index = this.leaving.findIndex((left) => left.url === url);
    return index === -1 ? undefined : this.leaving.splice(index, 1)[0]?.agent;
  }

  private asks(id: string, url: string) {
    const target = this.targets.get(id);
    if (target?.type !== "page" || target.foreign || target.asked !== undefined) return;
    target.asked = url;
    const agent = this.claim(url);
    target.openedBy ??= agent;
  }

  private familyOf(id: string): Agent | undefined {
    const target = this.targets.get(id);
    return (
      this.agentOf(id) ??
      target?.openedBy ??
      (target?.holder === undefined ? undefined : this.familyOf(target.holder))
    );
  }

  private async holds(id: string, frameId: string) {
    try {
      const tree = await frameTreeOf(this.session, id);
      if (tree !== TIMED_OUT) return hasFrame(tree, frameId);
    } catch (cause) {
      if (!this.targets.has(id)) return false;
      throw cause;
    }
    throw new Error("The target did not answer.");
  }

  private search(frameId: string) {
    return [...this.targets]
      .filter(([, { type, foreign }]) => FRAMED.has(type) && !foreign)
      .map(([id]) => ({ id, agent: this.familyOf(id), held: this.holds(id, frameId) }));
  }

  private holding(searches: ReturnType<typeof this.search>) {
    return Promise.any(
      searches.map(async ({ id, agent, held }) => {
        if (await held) return { id, agent };
        throw new Error("Not here.");
      }),
    );
  }

  async origin(frameId: string, url: string): Promise<Origin<Agent>> {
    const id = this.targets.has(frameId)
      ? frameId
      : (await this.holding(this.search(frameId)).catch(() => undefined))?.id;
    const target = id === undefined ? undefined : this.targets.get(id);
    if (id === undefined || !target) return { pages: [] };
    if (target.holder !== undefined) return this.origin(target.holder, url);
    if (target.foreign) return { foreign: true, pages: [] };
    const claimed = this.claim(url);
    return {
      agent: this.familyOf(id) ?? claimed,
      pages: target.opener === undefined ? [id] : [id, target.opener],
    };
  }

  async find(frameId: string): Promise<{ agent?: Agent } | undefined> {
    if (this.targets.has(frameId)) return { agent: this.familyOf(frameId) };
    const searches = this.search(frameId);
    const holder: Promise<{ agent?: Agent }> = this.holding(searches);
    const outsideAgents = Promise.all(
      searches.filter(({ agent }) => agent !== undefined).map(({ held }) => held),
    ).then((answers) => (answers.includes(true) ? holder : { agent: undefined }));
    return Promise.any([holder, outsideAgents]).catch(() => undefined);
  }
}
