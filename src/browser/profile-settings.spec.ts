import { expect, test } from "bun:test";
import { sleep } from "../shared/async.ts";
import { isLocalNetworkHost, ProfileSettings } from "./profile-settings.ts";

test("loopback and private hosts count as local network", () => {
  for (const host of [
    "localhost",
    "app.localhost",
    "127.0.0.1",
    "127.8.0.2",
    "[::1]",
    "10.1.2.3",
    "172.20.0.5",
    "192.168.1.1",
    "169.254.1.1",
    "fd12:3456::1",
  ]) {
    expect(isLocalNetworkHost(host)).toBe(true);
  }
});

test("public hosts and look-alikes do not count as local network", () => {
  for (const host of [
    "example.com",
    "8.8.8.8",
    "172.32.0.1",
    "192.169.1.1",
    "localhost.example.com",
    "127.0.0.1.nip.io",
  ]) {
    expect(isLocalNetworkHost(host)).toBe(false);
  }
});

const answered = () => sleep(1);
const unanswered = () => new Promise<void>(() => undefined);

function recordingContext(answer = answered) {
  let granted = new Map<string, Set<string>>();
  const session = {
    send: async (
      method: "Browser.setPermission" | "Browser.resetPermissions",
      params: { permission?: { name: string }; origin?: string; browserContextId?: string },
    ) => {
      await sleep(1);
      if (method === "Browser.resetPermissions") granted = new Map();
      if (params.permission && params.origin) {
        const names = granted.get(params.origin) ?? new Set<string>();
        granted.set(params.origin, names.add(params.permission.name));
      }
      await answer();
      return {};
    },
  };
  const browser = { newBrowserCDPSession: async () => session };
  return {
    context: { browser: () => browser },
    granted: (origin: string) => [...(granted.get(origin) ?? [])].toSorted(),
  };
}

test("a grant does not wait for the answer to the one before", async () => {
  const settings = new ProfileSettings();
  const { context, granted } = recordingContext(unanswered);
  void settings.grant(context, "https://first.example", ["notifications"]);
  void settings.grant(context, "https://second.example", ["notifications"]);
  await sleep(20);
  expect(granted("https://second.example")).toEqual(["notifications"]);
});

test("a new browser does not wait for a change left open in the closed one", async () => {
  const settings = new ProfileSettings();
  const closed = recordingContext(unanswered);
  const opened = recordingContext();
  void settings.hold(closed.context, "tab-a", "https://maps.example", ["geolocation"]);
  void settings.release(closed.context, "tab-a");
  await settings.grant(opened.context, "https://maps.example", ["notifications"]);
  expect(opened.granted("https://maps.example")).toEqual(["notifications"]);
});

test("releasing a held grant keeps the grants made with site grant", async () => {
  const settings = new ProfileSettings();
  const { context, granted } = recordingContext();
  const holder = "tab-a";
  await settings.grant(context, "https://maps.example", ["notifications"]);
  await settings.hold(context, holder, "https://maps.example", ["geolocation"]);
  await settings.release(context, holder);
  expect(granted("https://maps.example")).toEqual(["notifications"]);
});

test("releasing a held grant removes it", async () => {
  const settings = new ProfileSettings();
  const { context, granted } = recordingContext();
  const holder = "tab-a";
  await settings.hold(context, holder, "https://maps.example", ["geolocation"]);
  await settings.release(context, holder);
  expect(granted("https://maps.example")).toEqual([]);
});

test("releasing one holder keeps another holder's grant", async () => {
  const settings = new ProfileSettings();
  const { context, granted } = recordingContext();
  const first = "tab-a";
  await settings.hold(context, first, "https://maps.example", ["geolocation"]);
  await settings.hold(context, "tab-b", "https://other.example", ["geolocation"]);
  await settings.release(context, first);
  expect(granted("https://other.example")).toEqual(["geolocation"]);
});

test("clearing grants while a closed tab releases its own leaves none behind", async () => {
  const settings = new ProfileSettings();
  const { context, granted } = recordingContext();
  await settings.grant(context, "https://maps.example", ["camera", "microphone", "notifications"]);
  await settings.hold(context, "tab-a", "https://maps.example", ["geolocation"]);
  const released = settings.release(context, "tab-a");
  await sleep(2);
  await Promise.all([released, settings.clearGrants(context)]);
  expect(granted("https://maps.example")).toEqual([]);
});

test("clearing the grants made with site grant keeps a held grant", async () => {
  const settings = new ProfileSettings();
  const { context, granted } = recordingContext();
  await settings.hold(context, "tab-a", "https://maps.example", ["geolocation"]);
  await settings.grant(context, "https://maps.example", ["notifications"]);
  await settings.clearGrants(context);
  expect(granted("https://maps.example")).toEqual(["geolocation"]);
});
