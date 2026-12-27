import type { CDPSession } from "playwright-core";
import { z } from "zod";
import { TIMED_OUT, withDeadline } from "../shared/async.ts";
import { parseJson } from "../shared/decode.ts";
import { publicAddress } from "./browsers.ts";

const FRAME_SEARCH_MS = 8000;
const FRAMED = new Set(["page", "iframe"]);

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

type Target = { type: string; holder?: string; openedByAgents: boolean };

class TargetFamilies {
  private readonly targets = new Map<string, Target>();
  private readonly session: CDPSession;
  private readonly managed: (id: string) => boolean;

  constructor(session: CDPSession, managed: (id: string) => boolean) {
    this.session = session;
    this.managed = managed;
    session.on("Target.targetCreated", ({ targetInfo }) => {
      const { targetId, type, openerId, parentFrameId, parentId } = targetInfo;
      this.targets.set(targetId, {
        type,
        holder: type === "iframe" ? (parentFrameId ?? parentId) : undefined,
        openedByAgents: openerId !== undefined && this.ofAgents(openerId),
      });
    });
    session.on("Target.targetDestroyed", ({ targetId }) => {
      this.targets.delete(targetId);
    });
  }

  private ofAgents(id: string): boolean {
    const target = this.targets.get(id);
    return (
      this.managed(id) ||
      target?.openedByAgents === true ||
      (target?.holder !== undefined && this.ofAgents(target.holder))
    );
  }

  private async holderOf(frameId: string) {
    const searches = [...this.targets]
      .filter(([, { type }]) => FRAMED.has(type))
      .map(async ([id]) => {
        const tree = await frameTreeOf(this.session, id);
        if (tree === TIMED_OUT || !hasFrame(tree, frameId)) throw new Error("Not here.");
        return id;
      });
    return Promise.any(searches).catch(() => undefined);
  }

  async personal(frameId: string) {
    const id = this.targets.has(frameId) ? frameId : await this.holderOf(frameId);
    return id !== undefined && !this.ofAgents(id);
  }
}

export async function guardDocuments(session: CDPSession, managed: (id: string) => boolean) {
  const families = new TargetFamilies(session, managed);
  session.on("Fetch.requestPaused", ({ requestId, request, frameId }) => {
    void publicAddress(request.url)
      .then((allowed) => allowed || families.personal(frameId))
      .then((allowed) =>
        allowed
          ? session.send("Fetch.continueRequest", { requestId })
          : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }),
      )
      .catch(() => undefined);
  });
  await session.send("Target.setDiscoverTargets", { discover: true });
  await session.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] });
}
