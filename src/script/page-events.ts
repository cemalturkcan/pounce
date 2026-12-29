import { z } from "zod";
import type { BrowserManager } from "../browser/manager.ts";
import { beingRestored } from "../browser/tab.ts";
import { closedToAgents } from "../screens/closed-tabs.ts";
import { callMember } from "./host.ts";
import { type Callable, isCallable, isObject, isText } from "./wire.ts";

const ADDING = new Set(["on", "once", "addListener", "prependListener", "prependOnceListener"]);
const REMOVING = new Set(["off", "removeListener"]);
const PAGE_EVENTS = new Set(["page", "popup"]);

const waitOptions = z.object({ predicate: z.custom<Callable<unknown>>(isCallable).optional() });

type Heard = <Payload>(event: string, payload: Payload) => boolean;
type Listener = { emitter: object; event: string; given: unknown; heard: Callable<unknown> };

export const listensTo = (method: string) => ADDING.has(method) || method === "waitForEvent";

export class PageEvents {
  private readonly manager: BrowserManager;
  private readonly listeners: Listener[] = [];

  constructor(manager: BrowserManager) {
    this.manager = manager;
  }

  opens<Candidate>(page: Candidate) {
    const tab = isObject(page) ? this.manager.tabOf(page) : undefined;
    return tab !== undefined && !closedToAgents(tab) && !beingRestored(tab);
  }

  private async hearsPage<Candidate>(page: Candidate) {
    if (!isObject(page)) return false;
    await Promise.resolve();
    await this.manager.tabOf(page)?.birth?.promise;
    return this.opens(page);
  }

  member<Emitter extends object>(
    emitter: Emitter,
    method: string,
    hears?: Heard,
  ): Callable<unknown> | undefined {
    if (ADDING.has(method))
      return (...args) => {
        const [event, given] = args;
        if (!isText(event) || !isCallable(given)) return emitter;
        if (!hears && !PAGE_EVENTS.has(event)) return callMember(emitter, method, args);
        this.add(emitter, method, event, given, hears);
        return emitter;
      };
    if (REMOVING.has(method))
      return (...args) => {
        const [event, given] = args;
        const listener = this.listeners.findLast(
          (known) => known.emitter === emitter && known.event === event && known.given === given,
        );
        if (listener) this.drop(listener);
        else if (!hears) callMember(emitter, method, args);
        return emitter;
      };
    if (method === "waitForEvent")
      return (...args) => {
        const [event, given] = args;
        const name = z.string().parse(event);
        if (!hears && !PAGE_EVENTS.has(name)) return callMember(emitter, method, args);
        const options = isCallable(given) ? { predicate: given } : (given ?? {});
        const wanted = waitOptions.parse(options).predicate;
        const predicate = async <Payload>(payload: Payload) => {
          const heard = PAGE_EVENTS.has(name)
            ? await this.hearsPage(payload)
            : hears?.(name, payload);
          return heard && (!wanted || Boolean(await wanted(payload)));
        };
        return callMember(emitter, method, [name, { ...options, predicate }]);
      };
    return undefined;
  }

  private add<Emitter extends object>(
    emitter: Emitter,
    method: string,
    event: string,
    given: Callable<unknown>,
    hears?: Heard,
  ) {
    const listener: Listener = {
      emitter,
      event,
      given,
      heard: (payload) => {
        const deliver = () => {
          if (!this.listeners.includes(listener)) return;
          if (method === "once" || method === "prependOnceListener") this.drop(listener);
          void given(payload);
        };
        if (PAGE_EVENTS.has(event))
          void this.hearsPage(payload).then((heard) => heard && deliver());
        else if (hears?.(event, payload)) deliver();
      },
    };
    this.listeners.push(listener);
    const adding = method.startsWith("prepend") ? "prependListener" : "on";
    callMember(emitter, adding, [event, listener.heard]);
  }

  private drop(listener: Listener) {
    const at = this.listeners.indexOf(listener);
    if (at >= 0) this.listeners.splice(at, 1);
    callMember(listener.emitter, "removeListener", [listener.event, listener.heard]);
  }

  release() {
    for (const listener of this.listeners.splice(0)) this.drop(listener);
  }
}
