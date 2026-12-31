import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CDPSession } from "playwright-core";
import { TargetFamilies } from "./target-families.ts";

test("a page that closes while its frames are asked for leaves no error behind", async () => {
  const answers = {
    "Target.getTargets": { targetInfos: [{ targetId: "page", type: "page" }] },
    "Target.attachToTarget": { sessionId: "one" },
  };
  // SAFETY: the families only listen to the session and send it these methods
  const session = Object.assign(new EventEmitter(), {
    async send(method: string) {
      if (method === "Target.sendMessageToTarget") {
        session.emit("Target.detachedFromTarget", { sessionId: "one" });
        await Bun.sleep(5);
        throw new Error("No session with given id");
      }
      return new Map(Object.entries(answers)).get(method);
    },
  }) as EventEmitter & CDPSession;
  const families = await TargetFamilies.watch(session, () => undefined);
  expect(await families.origin("frame", "https://files.example/")).toEqual({ pages: [] });
});
