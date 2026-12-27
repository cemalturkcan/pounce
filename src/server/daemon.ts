import { startScreens } from "../screens/socket.ts";
import type { BrowserManager } from "../browser/manager.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { withDeadline } from "../shared/async.ts";
import type { Config } from "../config/config.ts";
import { parseJson } from "../shared/decode.ts";
import { messageOf } from "../shared/errors.ts";
import { activeLogger, type Logger, logEvent } from "../log/logger.ts";
import { writeStderr } from "../log/stderr.ts";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const IDLE_SESSION_MS = 12 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const LOG_FLUSH_MS = 2000;
const IDLE_TIMEOUT_S = 120;
const HEALTH_TIMEOUT_MS = 2000;

const daemonRegistry = z.object({
  pid: z.number(),
  endpoint: z.string(),
  port: z.number(),
  dataDir: z.string(),
  profileDir: z.string(),
  startedAt: z.string(),
  version: z.string(),
});
export type DaemonRegistry = z.infer<typeof daemonRegistry>;

const healthReport = z.object({ pid: z.number().optional(), endpoint: z.string().optional() });

const jsonValue = z.json();
type JsonValue = z.infer<typeof jsonValue>;

const openRequest = z.object({ url: z.string().trim().min(1).optional() });
type OpenRequest = z.infer<typeof openRequest>;

const initializeMessage = z.object({ method: z.literal("initialize") });

type OpenBrowser = (url: string | undefined) => Promise<{ readonly [key: string]: JsonValue }>;

type SessionEnds = {
  deleted: (sessionId: string) => Promise<number>;
  lost: (sessionId: string) => number | Promise<number>;
};

type Session = {
  transport: WebStandardStreamableHTTPServerTransport;
  lastSeen: number;
};

export function isAllowedHost(hostHeader: string | undefined, port: number) {
  if (!hostHeader) return false;
  return LOOPBACK_HOSTS.some((host) => hostHeader === `${host}:${port}`);
}

export function isAllowedOrigin(origin: string | undefined, port: number) {
  if (origin === undefined) return true;
  return LOOPBACK_HOSTS.some((host) => origin === `http://${host}:${port}`);
}

function readRegistry(config: Config): DaemonRegistry | undefined {
  let text: string;
  try {
    text = readFileSync(config.registryPath, "utf8");
  } catch {
    return undefined;
  }
  const parsed = parseJson(text, daemonRegistry);
  return parsed.success ? parsed.data : undefined;
}

type HealthAnswer = "ours" | "other" | "silent";

async function healthAnswer(registry: DaemonRegistry): Promise<HealthAnswer> {
  try {
    const response = await fetch(`http://127.0.0.1:${registry.port}/healthz`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const parsed = parseJson(await response.text(), healthReport);
    if (!parsed.success) return "other";
    const { pid, endpoint } = parsed.data;
    const ours =
      pid === undefined
        ? endpoint === registry.endpoint && isAlive(registry.pid)
        : pid === registry.pid;
    return ours ? "ours" : "other";
  } catch (cause) {
    return cause instanceof Error && cause.name === "TimeoutError" ? "silent" : "other";
  }
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function portAccepts(port: number) {
  try {
    const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

export type DaemonState = "running" | "not responding" | "stopped";

export async function daemonPresence(
  config: Config,
): Promise<{ state: DaemonState; registry?: DaemonRegistry }> {
  const registry = readRegistry(config);
  if (!registry) return { state: "stopped" };
  const answer = await healthAnswer(registry);
  if (answer === "ours") return { state: "running", registry };
  if (answer === "silent" && isAlive(registry.pid) && (await portAccepts(registry.port)))
    return { state: "not responding", registry };
  return { state: "stopped", registry };
}

export async function runningDaemon(config: Config) {
  const presence = await daemonPresence(config);
  return presence.state === "running" ? presence.registry : undefined;
}

export async function daemonHoldsProfile(config: Config) {
  return (await daemonPresence(config)).state !== "stopped";
}

export function refuseSecondDaemon(state: DaemonState, registry: DaemonRegistry) {
  return state === "running"
    ? `A daemon is already running at ${registry.endpoint} (pid ${registry.pid}). Stop it first with \`pounce daemon stop\`.`
    : `The daemon at ${registry.endpoint} (pid ${registry.pid}) is not responding; stop that process before starting another daemon.`;
}

const STREAM_OPENING = new TextEncoder().encode(": open\n\n");

function openedEventStream(response: Response) {
  if (!response.body || response.headers.get("content-type") !== "text/event-stream")
    return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(STREAM_OPENING),
    pull: async (controller) => {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, { status: response.status, headers: response.headers });
}

function json(status: number, body: JsonValue, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers });
}

function rpcError(status: number, message: string) {
  return json(status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
  }
}

async function readBody(request: Request) {
  if (!request.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseOpenRequest(text: string): OpenRequest | undefined {
  if (!text.trim()) return {};
  const parsed = parseJson(text, openRequest);
  return parsed.success ? parsed.data : undefined;
}

function isInitialize(body: JsonValue | undefined): boolean {
  if (Array.isArray(body)) return body.some(isInitialize);
  return initializeMessage.safeParse(body).success;
}

export async function startDaemon(
  config: Config,
  manager: BrowserManager,
  createServer: () => McpServer,
  onShutdown: () => Promise<void>,
  sessionEnds: SessionEnds,
  log: Logger | undefined = activeLogger(),
  openBrowser?: OpenBrowser,
) {
  let stopping = false;
  const sessions = new Map<string, Session>();
  const deleteSession = async (sessionId: string) => {
    sessions.delete(sessionId);
    const closed = await sessionEnds.deleted(sessionId);
    logEvent("session_close", {
      session: sessionId,
      reason: "client",
      closedTabs: closed || undefined,
      open: sessions.size,
    });
  };
  const loseSession = async (
    sessionId: string | undefined,
    reason: "idle" | "transport closed",
  ) => {
    if (!sessionId || !sessions.delete(sessionId) || stopping) return;
    logEvent(reason === "idle" ? "session_sweep" : "session_close", {
      session: sessionId,
      reason,
      endedTabs: (await sessionEnds.lost(sessionId)) || undefined,
      open: sessions.size,
    });
  };

  async function openSession() {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (sessionId) => {
        sessions.set(sessionId, { transport, lastSeen: Date.now() });
        logEvent("session_open", { session: sessionId, open: sessions.size });
      },
      onsessionclosed: deleteSession,
    });
    Object.assign(transport, {
      onclose: () => loseSession(transport.sessionId, "transport closed"),
      onerror: (error: Error) => {
        writeStderr(`pounce transport error: ${error.message}`);
        logEvent("transport_error", { session: transport.sessionId, error: error.message }, "warn");
      },
    });
    await createServer().connect(transport);
    return transport;
  }

  function refuseForeign(request: Request) {
    const host = request.headers.get("host") ?? undefined;
    const origin = request.headers.get("origin") ?? undefined;
    if (isAllowedHost(host, config.port) && isAllowedOrigin(origin, config.port)) return undefined;
    logEvent("http_forbidden", { method: request.method, host, origin }, "warn");
    return rpcError(
      403,
      "Forbidden: this server only accepts requests addressed to its loopback endpoint.",
    );
  }

  async function handle(request: Request, pathname: string): Promise<Response> {
    if (pathname === "/healthz")
      return json(200, {
        ok: true,
        endpoint: config.endpoint,
        version: config.serverVersion,
        pid: process.pid,
      });
    if (pathname === "/open" && openBrowser) {
      if (request.method !== "POST")
        return json(
          405,
          { error: 'Use POST with a JSON body {"url"?: string}.' },
          { allow: "POST" },
        );
      const open = parseOpenRequest(await readBody(request));
      if (!open)
        return json(400, {
          error:
            "The body must be empty or a JSON object whose optional url is a non-empty string.",
        });
      return json(200, await openBrowser(open.url));
    }
    if (pathname !== "/mcp") return new Response(null, { status: 404 });

    const text = await readBody(request);
    const parsed = text ? parseJson(text, jsonValue) : undefined;
    if (parsed && !parsed.success) return rpcError(400, "Bad Request: body is not valid JSON.");
    const body = parsed?.data;

    const sessionId = request.headers.get("mcp-session-id");
    if (sessionId) {
      const session = sessions.get(sessionId);
      if (!session)
        return rpcError(404, "Session not found. Reconnect to start a new MCP session.");
      session.lastSeen = Date.now();
      const response = await session.transport.handleRequest(request, { parsedBody: body });
      return request.method === "GET" ? openedEventStream(response) : response;
    }
    if (request.method === "POST" && isInitialize(body))
      return (await openSession()).handleRequest(request, { parsedBody: body });
    return rpcError(400, "Bad Request: Mcp-Session-Id header is required.");
  }

  const stopScreens = await startScreens(manager, (id) => sessions.has(id));
  const listen = () =>
    Bun.serve({
      hostname: config.host,
      port: config.port,
      reusePort: false,
      idleTimeout: IDLE_TIMEOUT_S,
      development: false,
      fetch: async (request) => {
        let pathname: string | undefined;
        try {
          const refusal = refuseForeign(request);
          if (refusal) return refusal;
          pathname = new URL(request.url).pathname;
          return await handle(request, pathname);
        } catch (cause) {
          const tooLarge = cause instanceof BodyTooLargeError;
          const status = tooLarge ? 413 : 500;
          logEvent(
            "http_error",
            {
              method: request.method,
              path: pathname,
              status,
              error: messageOf(cause),
              stack: cause instanceof Error && !tooLarge ? cause.stack : undefined,
            },
            tooLarge ? "warn" : "error",
          );
          return json(status, { error: messageOf(cause) });
        }
      },
    });
  let httpServer: ReturnType<typeof listen>;
  try {
    httpServer = listen();
  } catch (cause) {
    stopScreens?.();
    throw cause;
  }

  mkdirSync(config.dataDir, { recursive: true });
  const registry: DaemonRegistry = {
    pid: process.pid,
    endpoint: config.endpoint,
    port: config.port,
    dataDir: config.dataDir,
    profileDir: config.agentsProfileDir,
    startedAt: new Date().toISOString(),
    version: config.serverVersion,
  };
  writeFileSync(config.registryPath, `${JSON.stringify(registry, null, 2)}\n`);
  writeStderr(`pounce daemon running at ${config.endpoint}`);
  logEvent("daemon_start", {
    version: config.serverVersion,
    engine: config.engine,
    headless: config.headless,
    port: config.port,
    pid: process.pid,
    bun: Bun.version,
    logLevel: log?.level,
  });

  const sweep = setInterval(() => {
    const cutoff = Date.now() - IDLE_SESSION_MS;
    for (const [sessionId, session] of sessions) {
      if (session.lastSeen < cutoff) {
        loseSession(sessionId, "idle");
        void session.transport.close().catch(() => undefined);
      }
    }
  }, SWEEP_INTERVAL_MS);
  sweep.unref();

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    const startedAt = Date.now();
    logEvent("daemon_shutdown", { signal, sessions: sessions.size });
    clearInterval(sweep);
    stopScreens?.();
    void httpServer.stop(true);
    await Promise.allSettled([...sessions.values()].map((session) => session.transport.close()));
    await onShutdown();
    if (readRegistry(config)?.pid === process.pid) rmSync(config.registryPath, { force: true });
    logEvent("daemon_stopped", { ms: Date.now() - startedAt });
    if (log) await withDeadline(log.flush(), LOG_FLUSH_MS);
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => void shutdown(signal));
}

export async function daemonStatus(config: Config) {
  const { state, registry } = await daemonPresence(config);
  return {
    running: state === "running",
    state,
    endpoint: registry?.endpoint ?? config.endpoint,
    registry,
  };
}

export async function stopDaemon(config: Config) {
  const registry = await runningDaemon(config);
  if (!registry) return { stopped: false, reason: "not_running" };
  process.kill(registry.pid, "SIGTERM");
  return { stopped: true, pid: registry.pid };
}
