import type { BrowserManager } from "../browser/manager.ts";
import type { ServerMessage, TurpMessage } from "./messages.ts";
import type { ScreenTabs } from "./tabs.ts";

export type Request = Exclude<TurpMessage, { kind: "hello" }>;
export type RequestOf<K extends Request["kind"]> = Extract<Request, { kind: K }>;
export type Answer = {
  message: Extract<ServerMessage, { kind: "done" }>;
  bytes?: Uint8Array<ArrayBuffer>;
};
export type Send = {
  (message: ServerMessage, bytes?: Uint8Array<ArrayBuffer>): void;
  blocked?: Promise<void>;
};
export type ScreenContext = {
  manager: BrowserManager;
  screens: ScreenTabs;
  bytes: Uint8Array;
  send: Send;
  signal: AbortSignal;
};

export class ScreenError extends Error {
  readonly code: Extract<ServerMessage, { kind: "error" }>["code"];
  constructor(code: ScreenError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export function notThereYet(_context: ScreenContext, _request: Request): never {
  throw new ScreenError("not_there_yet", "This request is not there yet.");
}
