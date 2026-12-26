import { writeStderr } from "../src/log/stderr.ts";

const HOUR_MS = 60 * 60 * 1000;
const SHORTEST_MOVED_MS = 60 * 1000;

export const CLOCK_MOVED = "the clock moved an hour";

type Repeated = { run: () => void; everyMs: number; dueAt: number };

const realNow = Date.now;
const realSetInterval = globalThis.setInterval;
const repeated: Repeated[] = [];
let movedMs = 0;

const now = () => realNow() + movedMs;

export function installMovingClock() {
  Date.now = now;
  Object.assign(globalThis, {
    setInterval: (run: () => void, everyMs: number) => {
      if (everyMs >= SHORTEST_MOVED_MS) repeated.push({ run, everyMs, dueAt: now() + everyMs });
      return realSetInterval(run, everyMs);
    },
  });
  process.on("SIGUSR2", () => {
    movedMs += HOUR_MS;
    for (const timer of repeated.filter(({ dueAt }) => dueAt <= now())) {
      timer.dueAt = now() + timer.everyMs;
      timer.run();
    }
    writeStderr(CLOCK_MOVED);
  });
}
