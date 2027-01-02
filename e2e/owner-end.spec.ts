import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext } from "playwright-core";
import { z } from "zod";
import { SHUTDOWN_TIMEOUT_MS } from "../src/browser/manager.ts";
import { inSequence } from "../src/shared/async.ts";
import { type McpHarness, startMcpHarness } from "../tests/mcpHarness.ts";
import { ownDesktop } from "./desktop.ts";

const seen: string[] = [];
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/again") seen.push(request.headers.get("cookie") ?? "");
    const headers = new Headers({ "content-type": "text/html" });
    if (pathname === "/login") headers.append("set-cookie", "signedin=1; Max-Age=999999");
    return new Response(`<title>${pathname}</title>`, { headers });
  },
});
let desktop: Awaited<ReturnType<typeof ownDesktop>>;

beforeAll(async () => {
  desktop = await ownDesktop();
});

afterAll(async () => {
  await desktop.close();
  await site.stop(true);
});

const address = (name: string) => new URL(name, site.url).href;

function ownerContext({ deps }: McpHarness): BrowserContext {
  const context = deps.manager.ownerContext;
  if (!context) throw new Error("The owner's browser does not run");
  return context;
}

async function closeWindows(harness: McpHarness, meanwhile?: () => void) {
  const context = ownerContext(harness);
  const gone = context.waitForEvent("close", { timeout: 8000 });
  await inSequence(context.pages(), (page) => page.close());
  meanwhile?.();
  await gone;
}

const ENDS = {
  "the last window is closed": (harness: McpHarness) => closeWindows(harness),
  "pounce is stopped": ({ deps }: McpHarness) => deps.manager.shutdown(),
};

const preferences = z.object({ profile: z.object({ exit_type: z.string() }) });

async function withPounce(use: (harness: McpHarness) => Promise<void>) {
  const harness = await startMcpHarness({
    name: "owner-end",
    env: { WEB_AGENT_HEADLESS: "false" },
  });
  try {
    await use(harness);
  } finally {
    await harness.close();
  }
}

function historyOf(profile: string) {
  const history = new Database(path.join(profile, "History"), { readonly: true });
  try {
    return history
      .query<{ url: string }, []>("select url from urls")
      .all()
      .map(({ url }) => url);
  } finally {
    history.close();
  }
}

test.each([
  ["the last window is closed", 5],
  ["the last window is closed", 20],
  ["pounce is stopped", 5],
] as const)("a sign-in and its page are there again when %s %i s later", (end, seconds) =>
  withPounce(async (harness) => {
    seen.length = 0;
    const profile = path.join(harness.config.profileDir, "Default");
    await harness.deps.manager.openForUser(address("login"));
    await Bun.sleep(seconds * 1000);
    await ENDS[end](harness);
    await Bun.sleep(1000);
    const { profile: left } = preferences.parse(
      JSON.parse(await readFile(path.join(profile, "Preferences"), "utf8")),
    );
    const visited = historyOf(profile);
    await harness.deps.manager.openForUser(address("again"));
    expect({ cookies: seen, visited, exit: left.exit_type }).toEqual({
      cookies: ["signedin=1"],
      visited: expect.arrayContaining([address("login")]),
      exit: "Normal",
    });
  }),
);

async function chromeFamily(context: BrowserContext) {
  const session = await context.browser()?.newBrowserCDPSession();
  const { processInfo } = (await session?.send("SystemInfo.getProcessInfo")) ?? { processInfo: [] };
  const [root] = processInfo.filter(({ type }) => type === "browser").map(({ id }) => id);
  if (!root) throw new Error("No browser process");
  const parents = await Promise.all(
    (await readdir("/proc"))
      .filter((name) => /^\d+$/.test(name))
      .map(async (name) => {
        const line = await readFile(`/proc/${name}/stat`, "utf8").catch(() => "");
        return {
          id: Number(name),
          parent: Number(line.slice(line.lastIndexOf(")") + 2).split(" ")[1]),
        };
      }),
  );
  const below = (id: number): number[] => [
    id,
    ...parents.filter(({ parent }) => parent === id).flatMap((child) => below(child.id)),
  ];
  return below(root);
}

function signal(family: number[]) {
  for (const id of family)
    try {
      process.kill(id, "SIGTERM");
    } catch {}
}

test("pounce stops before its time is up when all of Chrome gets the signal with it", () =>
  withPounce(async (harness) => {
    await harness.deps.manager.openForUser(address("page"));
    const family = await chromeFamily(ownerContext(harness));
    const since = Date.now();
    signal(family);
    await harness.deps.manager.shutdown();
    expect(Date.now() - since).toBeLessThan(SHUTDOWN_TIMEOUT_MS);
  }));

test("the owner's browser ends with its last window again after Chrome got the signal with one", () =>
  withPounce(async (harness) => {
    await harness.deps.manager.openForUser(address("page"));
    const family = await chromeFamily(ownerContext(harness));
    await closeWindows(harness, () => void setTimeout(() => signal(family), 0));
    await harness.deps.manager.openForUser(address("page"));
    await closeWindows(harness);
    expect(harness.deps.manager.ownerContext).toBeUndefined();
  }));
