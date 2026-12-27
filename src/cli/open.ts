import { writeStderr } from "../log/stderr.ts";
import type { DaemonRegistry } from "../server/daemon.ts";
import { inSequence } from "../shared/async.ts";
import { messageOf } from "../shared/errors.ts";
import type { Notifier } from "../shared/notify.ts";

const OPEN_TIMEOUT_MS = 60_000;

export type OpenDeps = {
  ensure: () => Promise<DaemonRegistry>;
  notify: Notifier;
};

async function fail(deps: OpenDeps, message: string) {
  writeStderr(message);
  await deps.notify("pounce", message);
  return 1;
}

async function openOne(registry: DaemonRegistry, url: string | undefined, deps: OpenDeps) {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`http://127.0.0.1:${registry.port}/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(url ? { url } : {}),
      signal: AbortSignal.timeout(OPEN_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (cause) {
    return fail(deps, `The pounce daemon did not answer: ${messageOf(cause)}`);
  }
  return response.ok ? 0 : fail(deps, `The pounce daemon could not open the browser: ${text}`);
}

export async function openBrowser(urls: readonly string[], deps: OpenDeps) {
  let registry: DaemonRegistry;
  try {
    registry = await deps.ensure();
  } catch (cause) {
    return fail(
      deps,
      `The pounce daemon is not running and could not be started: ${messageOf(cause)}`,
    );
  }
  const codes = await inSequence(urls.length ? urls : [undefined], (url) =>
    openOne(registry, url, deps),
  );
  return Math.max(...codes);
}
