import type { CDPSession } from "playwright-core";
import { publicAddress } from "./browsers.ts";
import type { Tab } from "./tab.ts";
import { TargetFamilies } from "./target-families.ts";

export async function guardDocuments(
  session: CDPSession,
  agentTab: (targetId: string) => Tab | undefined,
) {
  const { defaultBrowserContextId } = await session.send("Target.getBrowserContexts");
  const families = await TargetFamilies.watch(session, agentTab, defaultBrowserContextId);
  async function personal(frameId: string) {
    const place = await families.find(frameId);
    return place !== undefined && !place.agent;
  }
  session.on("Fetch.requestPaused", ({ requestId, request, frameId }) => {
    void publicAddress(request.url)
      .then((allowed) => allowed || personal(frameId))
      .then((allowed) =>
        allowed
          ? session.send("Fetch.continueRequest", { requestId })
          : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }),
      )
      .catch(() => undefined);
  });
  await session.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] });
}
