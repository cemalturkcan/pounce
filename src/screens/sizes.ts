import { OWNER_FIT, setDisplay } from "../browser/page-display.ts";
import { unlessDialog } from "../browser/dialogs.ts";
import type { Tab } from "../browser/tab.ts";
import { heldTab } from "./holder.ts";
import { ScreenError, type Answer, type RequestOf, type ScreenContext } from "./request.ts";
import type { ScreenTabs } from "./tabs.ts";

const forgetFit = new WeakMap<Tab, () => void>();

async function resize(screens: ScreenTabs, tab: Tab, size: RequestOf<"fit">["size"]) {
  if (tab.page.isClosed()) return;
  await setDisplay(tab.page, OWNER_FIT, size ? { viewport: size } : undefined);
  await screens.measure(tab);
}

export async function unfit(screens: ScreenTabs, tab: Tab) {
  const forget = forgetFit.get(tab);
  if (!forget) return;
  forget();
  forgetFit.delete(tab);
  await unlessDialog(tab, resize(screens, tab, null));
}

export async function sizes(context: ScreenContext, request: RequestOf<"fit">): Promise<Answer> {
  const tab = heldTab(context, request);
  if (tab.dialog) throw new ScreenError("stale", "The page waits at a dialog.");
  const { screens, signal } = context;
  const { size, id } = request;
  if (size) {
    forgetFit.get(tab)?.();
    const disconnected = () => void unfit(screens, tab).catch(() => undefined);
    forgetFit.set(tab, () => signal.removeEventListener("abort", disconnected));
    signal.addEventListener("abort", disconnected, { once: true });
    await unlessDialog(tab, resize(screens, tab, size));
  } else await unfit(screens, tab);
  return { message: { kind: "done", to: "fit", id } };
}
