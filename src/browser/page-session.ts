import type { CDPSession, Frame, Page } from "playwright-core";

type Closable = { once(event: "close", listener: () => void): void };

export function cachedSessions<Key extends object, Session extends Closable>(
  open: (key: Key) => Promise<Session>,
) {
  const sessions = new WeakMap<Key, Promise<Session>>();
  return (key: Key) => {
    const existing = sessions.get(key);
    if (existing) return existing;
    const opened = open(key);
    sessions.set(key, opened);
    const forget = () => {
      if (sessions.get(key) === opened) sessions.delete(key);
    };
    opened.then((session) => session.once("close", forget), forget);
    return opened;
  };
}

const openSession = (page: Page): Promise<CDPSession> => page.context().newCDPSession(page);

export const pageSession = cachedSessions(openSession);

export const screencastSession = cachedSessions(openSession);

export function eachFrameSession(page: Page, use: (session: CDPSession) => Promise<void>) {
  const followed = new WeakSet<Frame>();
  const follow = async (frame: Frame) => {
    if (frame === page.mainFrame() || followed.has(frame)) return;
    followed.add(frame);
    try {
      const session = await page.context().newCDPSession(frame);
      session.once("close", () => followed.delete(frame));
      await use(session);
    } catch {
      followed.delete(frame);
    }
  };
  page.on("framenavigated", (frame) => void follow(frame));
  for (const frame of page.frames()) void follow(frame);
}
