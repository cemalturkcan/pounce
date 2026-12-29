import { untilAborted } from "../shared/async.ts";
import { seal } from "./closed-tabs.ts";
import { stopAgents } from "./holder.ts";
import { ScreenError, type Answer, type RequestOf, type ScreenContext } from "./request.ts";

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
  const cancel = () => barrier.abort();
  tab.page.once("close", cancel);
  try {
    await untilAborted(
      stopAgents(tab, "group", barrier.signal),
      barrier.signal,
      () => new ScreenError("cancelled", "The tab is closing."),
    );
    return { message: { kind: "done", to: "secret", id: request.id } };
  } finally {
    tab.page.off("close", cancel);
  }
}
