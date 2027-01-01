import type { Tab } from "../browser/tab.ts";
import { z } from "zod";
import type { Browser, CDPSession, Worker } from "playwright-core";
import { cachedSessions } from "../browser/page-session.ts";
import { parseJson } from "../shared/decode.ts";

const attached = z.object({
  method: z.literal("Target.attachedToTarget"),
  params: z.object({ targetInfo: z.object({ type: z.literal("page"), targetId: z.string() }) }),
});

export async function currentPage(session: CDPSession, targetId: string) {
  const { sessionId } = await session.send("Target.attachToTarget", { targetId });
  let child: string | undefined;
  function received(event: { sessionId: string; message: string }) {
    if (event.sessionId !== sessionId) return;
    const message = parseJson(event.message, attached);
    if (message.success) child = message.data.params.targetInfo.targetId;
  }
  session.on("Target.receivedMessageFromTarget", received);
  try {
    await session.send("Target.sendMessageToTarget", {
      sessionId,
      message: JSON.stringify({
        id: 1,
        method: "Target.setAutoAttach",
        params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      }),
    });
    return child;
  } finally {
    session.off("Target.receivedMessageFromTarget", received);
    await session.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
  }
}

const places = z.array(
  z.object({
    id: z.number(),
    window: z.number(),
    index: z.number(),
    active: z.boolean(),
    opener: z.number().optional(),
    normal: z.boolean(),
    focused: z.boolean(),
    height: z.number(),
  }),
);
export type Place = z.infer<typeof places>[number] & { target?: string };

async function positions(worker: Worker) {
  return places.parse(
    await worker.evaluate(`(async()=>{
      const [tabs,focused,normal]=await Promise.all([
        chrome.tabs.query({}),
        chrome.tabs.query({active:true,lastFocusedWindow:true}), chrome.tabs.query({windowType:"normal"})
      ]);
      const regular=new Set(normal.map(t=>t.id));
      return tabs.map(t=>({
        id:t.id, window:t.windowId, opener:t.openerTabId, active:t.active,
        normal:regular.has(t.id), focused:t.id===focused[0]?.id, index:t.index,
        height:t.height
      }));
    })()`),
  );
}

const browserSession = cachedSessions((browser: Browser) => browser.newBrowserCDPSession());

export async function inspect(browser: Browser, worker: Worker): Promise<Place[]> {
  const session = await browserSession(browser);
  const before = await positions(worker);
  const { targetInfos } = await session.send("Target.getTargets", { filter: [{ type: "tab" }] });
  const targets = new Map<number, string>();
  await Promise.all(
    targetInfos.map(async (info) => {
      const position = z.int().nonnegative().safeParse(info.embedderData?.tabStripIndex);
      if (!position.success) return;
      const index = position.data;
      const place = await session
        .send("Browser.getWindowForTarget", { targetId: info.targetId })
        .catch(() => undefined);
      const tab = before.find((t) => t.window === place?.windowId && t.index === index);
      if (!tab) return;
      const page = await currentPage(session, info.targetId).catch(() => undefined);
      if (page) targets.set(tab.id, page);
    }),
  );
  const after = await positions(worker);
  if (
    after.some(
      (tab) =>
        !before.some((t) => t.id === tab.id && t.window === tab.window && t.index === tab.index),
    )
  )
    return inspect(browser, worker);
  return after.map((tab) => Object.assign(tab, { target: targets.get(tab.id) }));
}

export async function nativeId(tab: Tab, worker: Worker) {
  const browser = tab.page.context().browser();
  if (!browser) throw new Error("No browser.");
  const target =
    tab.targetId ?? (await (await tab.session).send("Target.getTargetInfo")).targetInfo.targetId;
  const place = (await inspect(browser, worker)).find((t) => t.target === target);
  if (!place) throw new Error("No browser tab for this target.");
  return place.id;
}
