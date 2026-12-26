import { fitPage } from "../browser/emulate.ts";
import { unlessDialog } from "../browser/dialogs.ts";
import type { Tab } from "../browser/tab.ts";
import { heldTab } from "./holder.ts";
import { ScreenError, type Answer, type RequestOf, type ScreenContext } from "./request.ts";
import type { ScreenTabs } from "./tabs.ts";

type Fit = { turn: Promise<void>; forget?: () => void };
const fits = new WeakMap<Tab, Fit>();

async function resize(screens: ScreenTabs, tab: Tab, size: RequestOf<"fit">["size"]) {
  if (tab.page.isClosed()) return;
  await fitPage(tab.page, await tab.session, size);
  await screens.measure(tab);
}

function inTurn(tab: Tab, work: () => Promise<void>) {
  const fit = fits.get(tab) ?? { turn: Promise.resolve() };
  fits.set(tab, fit);
  const running = fit.turn.then(work);
  fit.turn = running.catch(() => undefined);
  return running;
}

export async function unfit(screens: ScreenTabs, tab: Tab) {
  const fit = fits.get(tab);
  if (!fit) return;
  fit.forget?.();
  fit.forget = undefined;
  await unlessDialog(
    tab,
    inTurn(tab, () => resize(screens, tab, null)),
  );
  if (!fit.forget) fits.delete(tab);
}

export async function sizes(context: ScreenContext, request: RequestOf<"fit">): Promise<Answer> {
  const tab = heldTab(context, request);
  if (tab.dialog) throw new ScreenError("stale", "The page waits at a dialog.");
  const { screens, signal } = context;
  const { size, id } = request;
  if (size) {
    await inTurn(tab, () => resize(screens, tab, size));
    const fit = fits.get(tab);
    const disconnected = () => void unfit(screens, tab).catch(() => undefined);
    fit?.forget?.();
    if (fit) fit.forget = () => signal.removeEventListener("abort", disconnected);
    if (signal.aborted) disconnected();
    else signal.addEventListener("abort", disconnected, { once: true });
  } else await unfit(screens, tab);
  return { message: { kind: "done", to: "fit", id } };
}
