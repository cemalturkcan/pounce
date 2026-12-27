import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../config/config.ts";
import type { DaemonRegistry } from "../server/daemon.ts";
import { openBrowser, type OpenDeps } from "./open.ts";

type Exchange = { bodies: string[]; notes: string[] };

const opened = () => Response.json({ launched: true, running: false });

const servers: ReturnType<typeof Bun.serve>[] = [];

afterAll(() => {
  for (const server of servers) void server.stop(true);
});

async function fakeDaemon(reply: () => Response) {
  const exchange: Exchange = { bodies: [], notes: [] };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      exchange.bodies.push(await request.text());
      return reply();
    },
  });
  servers.push(server);
  const dataDir = await mkdtemp(path.join(tmpdir(), "pounce-open-"));
  const config = loadConfig({
    HOME: dataDir,
    WEB_AGENT_DAEMON_DATA_DIR: dataDir,
    WEB_AGENT_DAEMON_PORT: String(server.port),
  });
  const registry: DaemonRegistry = {
    pid: process.pid,
    endpoint: config.endpoint,
    port: server.port ?? 0,
    dataDir,
    profileDir: path.join(dataDir, "profile"),
    startedAt: new Date().toISOString(),
    version: config.serverVersion,
  };
  const deps: OpenDeps = {
    ensure: async () => registry,
    notify: async (_title, body) => {
      exchange.notes.push(body);
      return undefined;
    },
  };
  return { deps, exchange };
}

describe("open", () => {
  test("sends the URL to the daemon", async () => {
    const { deps, exchange } = await fakeDaemon(opened);
    await openBrowser(["https://example.com/"], deps);

    expect(exchange.bodies).toStrictEqual([JSON.stringify({ url: "https://example.com/" })]);
  });

  test("sends an empty object without a URL", async () => {
    const { deps, exchange } = await fakeDaemon(opened);
    await openBrowser([], deps);

    expect(exchange.bodies).toStrictEqual(["{}"]);
  });

  test("sends several URLs one after another", async () => {
    const urls = ["https://example.com/a", "https://example.com/b", "https://example.com/c"];
    const { deps, exchange } = await fakeDaemon(opened);
    await openBrowser(urls, deps);

    expect(exchange.bodies).toStrictEqual(urls.map((url) => JSON.stringify({ url })));
  });

  test("exits with 0 once the daemon opened them", async () => {
    const { deps } = await fakeDaemon(opened);

    expect(await openBrowser(["https://example.com/"], deps)).toBe(0);
  });
});

describe("open when the daemon refuses", () => {
  test("exits with 1", async () => {
    const { deps } = await fakeDaemon(() => Response.json({ error: "boom" }, { status: 500 }));

    expect(await openBrowser([], deps)).toBe(1);
  });

  test("tells the user what the daemon said", async () => {
    const { deps, exchange } = await fakeDaemon(() =>
      Response.json({ error: "boom" }, { status: 500 }),
    );
    await openBrowser([], deps);

    expect(exchange.notes).toStrictEqual([
      'The pounce daemon could not open the browser: {"error":"boom"}',
    ]);
  });
});

describe("open when the daemon cannot start", () => {
  test("names the reason", async () => {
    const { deps, exchange } = await fakeDaemon(() => Response.json({}));
    await openBrowser([], {
      ...deps,
      ensure: () => Promise.reject(new Error("port taken")),
    });

    expect(exchange.notes).toStrictEqual([
      "The pounce daemon is not running and could not be started: port taken",
    ]);
  });
});
