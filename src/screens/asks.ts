import path from "node:path";
import type { CDPSession, FileChooser, Frame, Response } from "playwright-core";
import { z } from "zod";
import { answerDialog, raceDialog } from "../browser/dialogs.ts";
import type { BrowserManager } from "../browser/manager.ts";
import type { PendingDialog, Tab } from "../browser/tab.ts";
import { logEvent } from "../log/logger.ts";
import { parseJson } from "../shared/decode.ts";
import { messageOf } from "../shared/errors.ts";
import { hookPage, watchPage } from "./asks-page.ts";
import { heldTab } from "./holder.ts";
import { ask as askSchema, type ServerMessage } from "./messages.ts";
import {
  ScreenError,
  type Answer,
  type RequestOf,
  type ScreenContext,
  type Send,
} from "./request.ts";

type AsksMessage = Extract<ServerMessage, { kind: "asks" }>;
type OwnerAnswer = RequestOf<"answer">["answer"];
type Verdict = "done" | "invalid" | "stale";
type World = { session: CDPSession; id: number };
type Open = {
  tab: Tab;
  message: AsksMessage;
  world?: World;
  inPage?: number;
  frame?: Frame | null;
  answer?: (answer: OwnerAnswer) => Promise<Verdict>;
};

const WORLD = "pounce-asks";
const BINDING = "pounceAsk";
const FIELD_LOOK_MS = 200;
const CHANNEL = `pounce-${crypto.randomUUID()}`;
const WEB = /^(https?|about|blob|data|file|ftp|chrome.*):/i;

const told = z.union([
  z.object({ ask: z.int(), asks: askSchema }),
  z.object({ ended: z.int() }),
  z.object({
    wants: z.array(z.enum(["camera", "microphone", "location", "notifications"])).min(1),
  }),
  z.object({ link: z.string().min(1) }),
  z.object({ print: z.literal(true) }),
  z.object({ used: z.literal(true) }),
]);
const verdict = z.enum(["done", "invalid", "stale"]);
const dialogKind = z.enum(["alert", "confirm", "prompt", "beforeunload"]);

export class Asks {
  private readonly tell: Send;
  private readonly open = new Map<number, Open>();
  private readonly uses = new WeakMap<Tab, number>();
  private last = 0;

  constructor(tell: Send) {
    this.tell = tell;
  }

  list() {
    return [...this.open.values()].map(({ message }) => message);
  }

  get(ask: number) {
    return this.open.get(ask);
  }

  show(tab: Tab, asks: AsksMessage["asks"], open: Omit<Open, "tab" | "message"> = {}) {
    if (!tab.screen) return;
    this.last += 1;
    const { document } = tab.screen;
    const message = { kind: "asks", tab: tab.id, document, ask: this.last, asks } as const;
    this.open.set(this.last, { ...open, tab, message });
    this.tell(message);
    return this.last;
  }

  end(ask: number | undefined) {
    const over = ask === undefined ? undefined : this.open.get(ask);
    if (!over) return;
    this.open.delete(over.message.ask);
    this.tell({ kind: "asked", tab: over.tab.id, ask: over.message.ask });
  }

  endWhere(tab: Tab, matches: (open: Open) => boolean) {
    for (const [ask, open] of this.open) if (open.tab === tab && matches(open)) this.end(ask);
  }

  async watch(tab: Tab, manager: BrowserManager) {
    const { page } = tab;
    const session = await tab.session;
    if (page.isClosed()) return;
    tab.dialogWatchers.add((dialog) => this.dialog(tab, dialog));
    if (tab.dialog) this.dialog(tab, tab.dialog);
    session.on("Page.javascriptDialogClosed", () =>
      this.endWhere(tab, ({ message }) => message.asks.type === "dialog"),
    );
    page.on("filechooser", (chooser) => {
      void this.file(tab, chooser).catch(ignore);
    });
    page.on("response", (response) => this.sentToApp(tab, response));
    page.on("framedetached", (frame) => this.endWhere(tab, (open) => open.frame === frame));
    const frames = new Set<Frame>();
    const follow = (frame: Frame) => {
      if (frame === page.mainFrame()) return;
      this.endWhere(tab, (open) => open.frame === frame);
      if (!frames.has(frame)) void this.watchFrame(tab, manager, frame, frames).catch(ignore);
    };
    page.on("framenavigated", follow);
    await this.install(tab, manager, session);
    for (const frame of page.frames()) follow(frame);
  }

  private async watchFrame(tab: Tab, manager: BrowserManager, frame: Frame, frames: Set<Frame>) {
    frames.add(frame);
    try {
      const session = await tab.page.context().newCDPSession(frame);
      session.once("close", () => {
        frames.delete(frame);
        this.endWhere(tab, ({ world }) => world?.session === session);
        if (!frame.isDetached() && !tab.page.isClosed())
          void this.watchFrame(tab, manager, frame, frames).catch(ignore);
      });
      await this.install(tab, manager, session);
      await manager.screens?.observe(tab, session);
    } catch {
      frames.delete(frame);
    }
  }

  private async install(tab: Tab, manager: BrowserManager, session: CDPSession) {
    session.on("Runtime.bindingCalled", ({ name, payload, executionContextId: id }) => {
      if (name !== BINDING) return;
      const parsed = parseJson(payload, told);
      if (parsed.success) this.heard(tab, manager, { session, id }, parsed.data);
    });
    session.on("Runtime.executionContextDestroyed", ({ executionContextId }) =>
      this.endWhere(
        tab,
        ({ world }) => world?.session === session && world.id === executionContextId,
      ),
    );
    session.on("Runtime.executionContextsCleared", () =>
      this.endWhere(tab, ({ world }) => world?.session === session),
    );
    const channel = JSON.stringify(CHANNEL);
    await Promise.all([
      session.send("Page.enable"),
      session.send("Runtime.enable"),
      session.send("Runtime.addBinding", { name: BINDING, executionContextName: WORLD }),
      session.send("Page.addScriptToEvaluateOnNewDocument", {
        worldName: WORLD,
        source: `(${watchPage.toString()})(${BINDING}, ${channel})`,
        runImmediately: true,
      }),
      session.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${hookPage.toString()})(${channel}, ${tab.browser === "owner"})`,
        runImmediately: true,
      }),
    ]);
  }

  private heard(tab: Tab, manager: BrowserManager, world: World, message: z.infer<typeof told>) {
    if ("asks" in message) {
      const { ask, asks } = message;
      const answer = async (chosen: OwnerAnswer) => {
        const { result } = await world.session.send("Runtime.evaluate", {
          contextId: world.id,
          expression: `pounceAnswer(${ask}, ${JSON.stringify(chosen)})`,
          returnByValue: true,
        });
        return verdict.parse(result.value);
      };
      this.show(tab, asks, { world, inPage: ask, answer });
    } else if ("ended" in message)
      this.endWhere(
        tab,
        (open) =>
          open.world?.session === world.session &&
          open.world.id === world.id &&
          open.inPage === message.ended,
      );
    else if ("wants" in message)
      this.end(this.show(tab, { type: "permission", wants: message.wants }));
    else if ("link" in message) this.end(this.show(tab, { type: "app", link: message.link }));
    else if ("used" in message) this.use(tab);
    else
      void this.print(tab, manager, world).catch((cause: unknown) =>
        logEvent("print_failed", { tab: tab.id, error: messageOf(cause) }, "warn"),
      );
  }

  private dialog(tab: Tab, dialog: PendingDialog) {
    this.show(
      tab,
      {
        type: "dialog",
        dialog: dialogKind.parse(dialog.type),
        message: dialog.message,
        value: dialog.defaultValue,
      },
      {
        answer: async (answer) => {
          if (answer.type !== "dialog" || (answer.text !== null && dialog.type !== "prompt"))
            return "invalid";
          if (tab.dialog !== dialog) return "stale";
          await answerDialog(tab, answer.accept, answer.text ?? undefined);
          return "done";
        },
      },
    );
  }

  private use(tab: Tab) {
    const use = (this.uses.get(tab) ?? 0) + 1;
    this.uses.set(tab, use);
    this.endWhere(tab, ({ message }) => message.asks.type === "file");
    return use;
  }

  private async file(tab: Tab, chooser: FileChooser) {
    const use = this.use(tab);
    const element = chooser.element();
    const { accept, folder, placed } = await element.evaluate(
      (field, stood) => ({
        ...(field instanceof HTMLInputElement
          ? { accept: field.accept, folder: field.webkitdirectory }
          : { accept: "", folder: false }),
        placed: !field.dispatchEvent(new Event(stood, { cancelable: true })),
      }),
      `${CHANNEL}-stood`,
    );
    const stays = () =>
      element
        .evaluate(
          (field, wasPlaced) =>
            field instanceof HTMLInputElement &&
            field.type === "file" &&
            !field.matches(":disabled") &&
            (field.isConnected || !wasPlaced),
          placed,
        )
        .catch(() => false);
    const frame = await element.ownerFrame();
    const multiple = chooser.isMultiple();
    if (!(await stays()) || this.uses.get(tab) !== use) return;
    const ask = this.show(
      tab,
      {
        type: "file",
        accept: accept.split(",").flatMap((entry) => entry.trim() || []),
        multiple,
        folder,
      },
      {
        frame,
        answer: async (answer) => {
          if (answer.type !== "file") return "invalid";
          const { paths } = answer;
          if (!paths.every((entry) => path.isAbsolute(entry))) return "invalid";
          if (paths.length > 1 && (folder || !multiple)) return "invalid";
          if (folder && tab.browser === "agents") await tab.page.bringToFront();
          if (!(await stays()) || this.uses.get(tab) !== use) return "stale";
          if (paths.length) await chooser.setFiles(paths);
          else await element.dispatchEvent("cancel");
          return "done";
        },
      },
    );
    const look = async () => {
      if (ask === undefined || !this.open.has(ask)) return;
      if (await stays()) setTimeout(() => void look(), FIELD_LOOK_MS);
      else this.end(ask);
    };
    void look();
  }

  private sentToApp(tab: Tab, response: Response) {
    const { location } = response.headers();
    const request = response.request();
    if (!location || !request.isNavigationRequest() || response.status() < 300) return;
    if (response.status() >= 400) return;
    const link = URL.parse(location, response.url());
    if (link && !WEB.test(link.protocol))
      this.end(this.show(tab, { type: "app", link: link.href }));
  }

  private async print(tab: Tab, manager: BrowserManager, { session, id }: World) {
    try {
      const pdf = await (
        await tab.session
      ).send("Page.printToPDF", { preferCSSPageSize: true, printBackground: true });
      const title = tab.title ?? (await tab.page.title());
      await manager.savePrinted(tab, title, Buffer.from(pdf.data, "base64"));
    } finally {
      await session.send("Runtime.evaluate", { contextId: id, expression: "pouncePrinted()" });
    }
  }
}

const ignore = () => undefined;

async function answerAsk(
  context: ScreenContext,
  request: RequestOf<"answer">,
): Promise<Answer["message"]> {
  const tab = heldTab(context, request);
  const { asks } = context.screens;
  const { ask, answer, id } = request;
  const open = asks.get(ask);
  if (open?.tab !== tab) throw new ScreenError("stale", "This question is over.");
  if (!open.answer || open.message.asks.type !== answer.type)
    throw new ScreenError("invalid", "This answer does not fit the question.");
  if (tab.dialog && answer.type !== "dialog")
    throw new ScreenError("stale", "The page waits at a dialog.");
  const outcome = await raceDialog<Verdict>(tab, open.answer(answer), () => "done");
  if (outcome === "stale") {
    asks.end(ask);
    throw new ScreenError("stale", "This question is over.");
  }
  if (outcome === "invalid")
    throw new ScreenError("invalid", "The page does not take this answer.");
  asks.end(ask);
  return { kind: "done", to: "answer", id };
}

export async function answerAsks(
  context: ScreenContext,
  request: RequestOf<"answer" | "cancel_download" | "collect_download">,
): Promise<Answer> {
  if (request.kind === "answer") return { message: await answerAsk(context, request) };
  const { downloads } = context.screens;
  const { id, kind: to } = request;
  const entry = downloads.get(request.download);
  if (!entry) throw new ScreenError("unknown_download", "There is no such download.");
  if (to === "collect_download") await downloads.collect(entry);
  else if ((await downloads.cancel(entry)) === "complete")
    throw new ScreenError("download_complete", "The file was complete before.");
  return { message: { kind: "done", to, id } };
}
