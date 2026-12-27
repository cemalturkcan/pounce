import type { CDPSession, Frame } from "playwright-core";
import { emulatedViewport, emulatesTouch } from "../browser/emulate.ts";
import type { ScreenTab, Tab } from "../browser/tab.ts";
import { raceDialog } from "../browser/dialogs.ts";
import { heldTab, trackPress } from "./holder.ts";
import { windowInput } from "./window.ts";
import { showing } from "./picture.ts";
import { ScreenError, type Answer, type RequestOf, type ScreenContext } from "./request.ts";

type Action = RequestOf<"input">["action"];
type Key = Extract<Action, { type: "key" }>;
type Pointer = Extract<Action, { type: "pointer" }>;
type Release = () => Promise<void>;
const numbers = new WeakMap<NonNullable<ScreenTab["holder"]>, number>();
const presses = new WeakMap<Tab, Map<string, () => void>>();
const modifiers = { alt: 1, control: 2, meta: 4, shift: 8 };
const buttons = { none: 0, left: 1, right: 2, middle: 4 };
const keyCodes = new Map(
  Object.entries({
    Backspace: 8,
    Tab: 9,
    Enter: 13,
    Shift: 16,
    Control: 17,
    Alt: 18,
    Pause: 19,
    CapsLock: 20,
    Escape: 27,
    " ": 32,
    PageUp: 33,
    PageDown: 34,
    End: 35,
    Home: 36,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Insert: 45,
    Delete: 46,
    Meta: 91,
    ContextMenu: 93,
    NumLock: 144,
    ScrollLock: 145,
    Semicolon: 186,
    Equal: 187,
    Comma: 188,
    Minus: 189,
    Period: 190,
    Slash: 191,
    Backquote: 192,
    BracketLeft: 219,
    Backslash: 220,
    BracketRight: 221,
    Quote: 222,
  }),
);

function virtualKey({ key, code }: Key) {
  if (/^Key[A-Z]$|^Digit[0-9]$/.test(code)) return code.charCodeAt(code.length - 1);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return Number(key.slice(1)) + 111;
  if (/^Numpad[0-9]$/.test(code)) return Number(code.slice(-1)) + 96;
  return keyCodes.get(key) ?? keyCodes.get(code);
}

function press(tab: Tab, signal: AbortSignal, name: string, release?: Release) {
  const down = presses.get(tab) ?? new Map<string, () => void>();
  presses.set(tab, down);
  down.get(name)?.();
  if (!release) return;
  let ending: Promise<void> | undefined;
  const lift = () => (ending ??= release().then(clear));
  const disconnect = () => void lift().catch(() => undefined);
  function clear() {
    signal.removeEventListener("abort", disconnect);
    tab.page.off("close", clear);
    if (down.get(name) !== clear) return;
    trackPress(tab, name);
    down.delete(name);
  }
  down.set(name, clear);
  trackPress(tab, name, lift);
  signal.addEventListener("abort", disconnect, { once: true });
  tab.page.once("close", clear);
}

function keyEvent(session: CDPSession, tab: Tab, signal: AbortSignal, action: Key, mask: number) {
  const { key, code, repeat, phase } = action;
  const down = phase === "down";
  const text =
    down && !(mask & (modifiers.control | modifiers.alt | modifiers.meta))
      ? key === "Enter"
        ? "\r"
        : [...key].length === 1
          ? key
          : undefined
      : undefined;
  const event = {
    key,
    code,
    windowsVirtualKeyCode: virtualKey(action),
    isKeypad: code.startsWith("Numpad"),
  };
  press(
    tab,
    signal,
    "key:" + (code || key),
    down
      ? async () => {
          await session.send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
        }
      : undefined,
  );
  return session.send("Input.dispatchKeyEvent", {
    ...event,
    modifiers: mask,
    autoRepeat: repeat,
    type: down ? (text ? "keyDown" : "rawKeyDown") : "keyUp",
    text,
  });
}

function pointer(
  session: CDPSession,
  tab: Tab,
  signal: AbortSignal,
  action: Pointer | Extract<Action, { type: "wheel" }>,
  mask: number,
) {
  const size = emulatedViewport(tab.page) ?? tab.page.viewportSize() ?? tab.screenSize;
  if (!size) throw new ScreenError("stale", "The page has no size.");
  const x = Math.min(action.x * size.width, size.width - 1);
  const y = Math.min(action.y * size.height, size.height - 1);
  if (action.type === "wheel")
    return session.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x,
      y,
      deltaX: action.deltaX,
      deltaY: action.deltaY,
      modifiers: mask,
    });
  const { button, phase, clicks } = action;
  if (emulatesTouch(tab.page)) {
    if (phase === "move" && !presses.get(tab)?.has("touch")) return;
    if (phase !== "move")
      press(
        tab,
        signal,
        "touch",
        phase === "down"
          ? async () => {
              await session.send("Input.dispatchTouchEvent", {
                type: "touchCancel",
                touchPoints: [],
              });
            }
          : undefined,
      );
    return session.send("Input.dispatchTouchEvent", {
      type: phase === "down" ? "touchStart" : phase === "move" ? "touchMove" : "touchEnd",
      touchPoints: phase === "up" ? [] : [{ x, y }],
      modifiers: mask,
    });
  }
  if (phase !== "move")
    press(
      tab,
      signal,
      "mouse:" + button,
      phase === "down"
        ? async () => {
            await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", button, x, y });
          }
        : undefined,
    );
  return session.send("Input.dispatchMouseEvent", {
    type: phase === "down" ? "mousePressed" : phase === "move" ? "mouseMoved" : "mouseReleased",
    button,
    buttons: phase === "up" ? 0 : buttons[button],
    x,
    y,
    clickCount: clicks,
    modifiers: mask,
  });
}

async function selection(frame: Frame): Promise<string> {
  const focused = await frame.evaluateHandle(() => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element;
  });
  try {
    const child = await focused.asElement()?.contentFrame();
    if (child) return selection(child);
    return await focused.evaluate((element) => {
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        if (element.type === "password") return "";
        return element.value.slice(element.selectionStart ?? 0, element.selectionEnd ?? 0);
      }
      return getSelection()?.toString() ?? "";
    });
  } finally {
    await focused.dispose();
  }
}

function waits(): never {
  throw new ScreenError("stale", "The page waits at a dialog.");
}

export async function input(
  context: ScreenContext,
  request: RequestOf<"input" | "go" | "copy">,
): Promise<Answer> {
  const tab = heldTab(context, request);
  const { id } = request;
  if (tab.dialog) return waits();
  if (request.kind === "copy") {
    const text = await raceDialog(tab, selection(tab.page.mainFrame()), waits);
    return { message: { kind: "done", id, to: "copy", text } };
  }
  await raceDialog(tab, act(context, tab, request), () => undefined);
  return { message: { id, kind: "done", to: request.kind } };
}

async function act(context: ScreenContext, tab: Tab, request: RequestOf<"input" | "go">) {
  const { signal } = context;
  const session = await tab.session;
  if (request.kind === "go") {
    if (request.to === "back") await tab.page.goBack({ waitUntil: "commit" });
    else await tab.page.reload({ waitUntil: "commit" });
  } else {
    const { document, holder } = tab.screen ?? {};
    if (
      !holder ||
      request.document !== document ||
      request.number <= (numbers.get(holder) ?? 0) ||
      !showing(signal, tab, request.surface)
    )
      throw new ScreenError("stale", "This input is no longer current.");
    numbers.set(holder, request.number);
    const pageInput = (action: Action) => onPage(session, tab, signal, action);
    if (request.surface === "window") return windowInput(context, tab, request, pageInput);
    return pageInput(request.action);
  }
}

async function onPage(session: CDPSession, tab: Tab, signal: AbortSignal, action: Action) {
  if (action.type === "text") await session.send("Input.insertText", { text: action.text });
  else {
    const mask = action.modifiers.reduce((value, name) => value | modifiers[name], 0);
    if (action.type === "key") await keyEvent(session, tab, signal, action, mask);
    else await pointer(session, tab, signal, action, mask);
  }
}
