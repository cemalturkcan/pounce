import type { CDPSession } from "playwright-core";
import type { Tab } from "./tab.ts";

export class BrowsingGroups {
  private readonly byTarget = new Map<string, Set<Tab>>();

  follow(session: CDPSession) {
    session.on("Target.targetCreated", ({ targetInfo }) => {
      const { targetId, openerId, canAccessOpener } = targetInfo;
      if (targetInfo.type !== "page" || this.byTarget.has(targetId)) return;
      this.byTarget.set(targetId, openerId && canAccessOpener ? this.of(openerId) : new Set());
    });
    session.on("Target.targetDestroyed", ({ targetId }) => {
      this.byTarget.delete(targetId);
    });
  }

  private of(targetId: string) {
    const group = this.byTarget.get(targetId) ?? new Set<Tab>();
    this.byTarget.set(targetId, group);
    return group;
  }

  join(tab: Tab, targetId: string) {
    if (tab.page.isClosed()) return;
    tab.group?.delete(tab);
    tab.group = this.of(targetId).add(tab);
  }
}
