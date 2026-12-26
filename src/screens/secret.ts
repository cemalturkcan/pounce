import type { Tab } from "../browser/tab.ts";
import { untilAborted } from "../shared/async.ts";
import { seal, stopTraces } from "./closed-tabs.ts";
import { stopAgents } from "./holder.ts";
import { ScreenError, type Answer, type RequestOf, type ScreenContext } from "./request.ts";

const waiting = new WeakMap<Tab, AbortController>();

export function interruptSecret(tab: Tab) {
  waiting.get(tab)?.abort();
}

export async function secret(
  { manager, screens }: ScreenContext,
  request: RequestOf<"secret">,
): Promise<Answer> {
  const tab = manager.peekTab(request.tab);
  if (!tab?.screen || tab.id !== request.tab || tab.closingByTool)
    throw new ScreenError("unknown_tab", "This tab is not open.");
  seal(tab);
  screens.changed(tab);
  const barrier = new AbortController();
  waiting.set(tab, barrier);
  const cancel = () => barrier.abort();
  tab.page.once("close", cancel);
  try {
    await untilAborted(
      stopAgents(tab).then(() => stopTraces(tab)),
      barrier.signal,
      () => new ScreenError("cancelled", "The tab is closing."),
    );
    return { message: { kind: "done", to: "secret", id: request.id } };
  } finally {
    waiting.delete(tab);
    tab.page.off("close", cancel);
  }
}
