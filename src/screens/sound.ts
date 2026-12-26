import { ownTabSound, soundExtension } from "./extension/index.ts";
import type { BrowserContext, CDPSession, Frame, Worker } from "playwright-core";
import { z } from "zod";
import type { Tab } from "../browser/tab.ts";
import { parseJson, parseJsonOrThrow } from "../shared/decode.ts";
import {
  ScreenError,
  type Answer,
  type RequestOf,
  type ScreenContext,
  type Send,
} from "./request.ts";

const reply = z.union([
  z.object({
    id: z.number(),
    result: z.object({ exceptionDetails: z.object({}).optional() }).optional(),
  }),
  z.object({
    method: z.literal("Runtime.bindingCalled"),
    params: z.object({ payload: z.string() }),
  }),
]);
const packet = z.object({ id: z.string(), data: z.string().nullable() });

async function attach(
  context: BrowserContext,
  session: CDPSession,
  extension: ReturnType<typeof soundExtension>,
) {
  const { url, path } = extension;
  const soundWorker = (worker: Worker) => worker.url() === url + "worker.js";
  if (!context.serviceWorkers().some(soundWorker)) {
    const { id } = await session.send("Extensions.loadUnpacked", { path });
    if (id !== extension.id) throw new Error("Unexpected tab sound extension.");
  }
  const worker =
    context.serviceWorkers().find(soundWorker) ??
    (await context.waitForEvent("serviceworker", soundWorker));
  await worker.evaluate("openCapture()");
  const { targetInfos } = await session.send("Target.getTargets");
  const target = targetInfos.find(
    (info) => info.type === "background_page" && info.url === url + "capture.html",
  );
  if (!target) throw new Error("No capture document.");
  return session.send("Target.attachToTarget", { targetId: target.targetId, flatten: false });
}

type Device = {
  streams: Map<string, Source>;
  run: (expression: string) => Promise<void>;
};
const devices = new WeakMap<BrowserContext, Promise<Device>>();
const pageDevices = new WeakMap<Tab, Promise<Device>>();
const sources = new WeakMap<Tab, Source>();
const BINDING = "pounceSound";
const WORLD = "pounce-sound";

async function connect(
  context: BrowserContext,
  session: CDPSession,
  dataDir: string,
): Promise<Device> {
  const { sessionId } = await attach(context, session, soundExtension(dataDir));
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>();
  const streams = new Map<string, Source>();
  let sequence = 0;
  session.on("Target.receivedMessageFromTarget", (event) => {
    if (event.sessionId !== sessionId) return;
    const parsed = parseJson(event.message, reply);
    if (!parsed.success) return;
    const response = parsed.data;
    if ("id" in response) {
      const waiting = pending.get(response.id);
      if (response.result && !response.result.exceptionDetails) waiting?.resolve();
      else waiting?.reject(new Error("Tab sound command failed."));
    } else {
      const { id, data } = parseJsonOrThrow(response.params.payload, packet);
      if (data === null) streams.get(id)?.release();
      else streams.get(id)?.send(Buffer.from(data, "base64"));
    }
  });
  function ended() {
    for (const request of pending.values()) request.reject(new Error("Capture document closed."));
    for (const source of streams.values()) source.release();
    devices.delete(context);
  }
  session.once("close", ended);
  session.on("Target.detachedFromTarget", (event) => {
    if (event.sessionId !== sessionId) return;
    session.off("close", ended);
    ended();
    void session.detach().catch(() => undefined);
  });
  async function command(
    method: string,
    params: { name: string } | { expression: string; awaitPromise: true },
  ) {
    const id = ++sequence;
    const waiting = Promise.withResolvers<void>();
    pending.set(id, waiting);
    try {
      await Promise.all([
        session.send("Target.sendMessageToTarget", {
          sessionId,
          message: JSON.stringify({ id, method, params }),
        }),
        waiting.promise,
      ]);
    } finally {
      pending.delete(id);
    }
  }
  await command("Runtime.addBinding", { name: BINDING });
  return {
    streams,
    run: (expression) => command("Runtime.evaluate", { expression, awaitPromise: true }),
  };
}

async function open(context: BrowserContext, dataDir: string) {
  const browser = context.browser();
  if (!browser) throw new Error("No browser.");
  const session = await browser.newBrowserCDPSession();
  try {
    return await connect(context, session, dataDir);
  } catch (cause) {
    await session.detach().catch(() => undefined);
    throw cause;
  }
}

function deviceFor(context: BrowserContext, dataDir: string) {
  const active = devices.get(context);
  if (active) return active;
  const opening = open(context, dataDir).catch((cause) => {
    devices.delete(context);
    throw cause;
  });
  devices.set(context, opening);
  return opening;
}

async function openInPage(tab: Tab): Promise<Device> {
  const session = await tab.session;
  const streams = new Map<string, Source>();
  session.on("Runtime.bindingCalled", ({ name, payload }) => {
    if (name !== BINDING) return;
    const { id, data } = parseJsonOrThrow(payload, packet);
    if (data !== null) streams.get(id)?.send(Buffer.from(data, "base64"));
  });
  await session.send("Runtime.addBinding", { name: BINDING, executionContextName: WORLD });
  async function run(expression: string) {
    const { frameTree } = await session.send("Page.getFrameTree");
    const { executionContextId: contextId } = await session.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: WORLD,
    });
    const { exceptionDetails } = await session.send("Runtime.evaluate", {
      contextId,
      expression: `${ownTabSound}; ${expression}`,
      awaitPromise: true,
      userGesture: true,
    });
    if (exceptionDetails) throw new Error("Tab sound command failed.");
  }
  return { streams, run };
}

function pageDevice(tab: Tab) {
  const active = pageDevices.get(tab);
  if (active) return active;
  const opening = openInPage(tab).catch((cause) => {
    pageDevices.delete(tab);
    throw cause;
  });
  pageDevices.set(tab, opening);
  return opening;
}

class Source {
  private readonly subscribers = new Map<Send, () => void>();
  private readonly id = crypto.randomUUID();
  private readonly tab: Tab;
  private readonly device: Device;
  private readonly target?: string;

  constructor(tab: Tab, device: Device, target?: string) {
    this.tab = tab;
    this.device = device;
    this.target = target;
  }

  async start(context: ScreenContext) {
    if (context.signal.aborted) return;
    this.device.streams.set(this.id, this);
    try {
      await this.begin();
    } catch (cause) {
      this.release();
      throw cause;
    }
    if (!this.device.streams.has(this.id)) throw new Error("Capture ended during startup.");
    if (this.tab.page.isClosed()) return this.stop();
    sources.set(this.tab, this);
    this.tab.page.once("close", this.closed);
    if (!this.target) this.tab.page.on("framenavigated", this.navigated);
    this.add(context);
  }

  send(bytes: Buffer<ArrayBuffer>) {
    const time = Date.now();
    for (const send of this.subscribers.keys()) {
      if (!send.blocked)
        send(
          { kind: "sound", tab: this.tab.id, format: "opus", rate: 48000, channels: 2, time },
          bytes,
        );
    }
  }

  private begin() {
    return this.device.run(
      `startSound(${JSON.stringify(this.id)},${JSON.stringify(this.target ?? null)})`,
    );
  }

  private readonly navigated = (frame: Frame) => {
    if (frame === this.tab.page.mainFrame()) void this.begin().catch(() => undefined);
  };

  private readonly closed = () => {
    void this.stop().catch(() => undefined);
  };

  release() {
    this.tab.page.off("close", this.closed);
    this.tab.page.off("framenavigated", this.navigated);
    for (const detach of this.subscribers.values()) detach();
    this.subscribers.clear();
    sources.delete(this.tab);
    this.device.streams.delete(this.id);
  }

  private stop() {
    this.release();
    return this.device.run("stopSound(" + JSON.stringify(this.id) + ")");
  }

  add({ send, signal }: ScreenContext) {
    if (this.subscribers.has(send)) return;
    const abort = () => {
      void this.remove(send).catch(() => undefined);
    };
    this.subscribers.set(send, () => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }

  async remove(send: Send) {
    this.subscribers.get(send)?.();
    if (this.subscribers.delete(send) && !this.subscribers.size) await this.stop();
  }
}

export async function sound(context: ScreenContext, request: RequestOf<"listen">): Promise<Answer> {
  const tab = context.manager.peekTab(request.tab);
  if (!tab?.screen || tab.id !== request.tab || tab.closingByTool)
    throw new ScreenError("unknown_tab", "This tab is not open.");
  if (tab.browser !== "agents")
    throw new ScreenError("refused", "The owner's browser does not share sound.");
  const source = sources.get(tab);
  if (!request.on || context.signal.aborted) await source?.remove(context.send);
  else if (source) source.add(context);
  else {
    const shared = await context.manager.ensureContext("agents");
    const added =
      shared === tab.page.context()
        ? new Source(
            tab,
            await deviceFor(shared, context.manager.config.dataDir),
            (await (await tab.session).send("Target.getTargetInfo")).targetInfo.targetId,
          )
        : new Source(tab, await pageDevice(tab));
    await added.start(context);
  }
  return { message: { kind: "done", id: request.id, to: "listen" } };
}
