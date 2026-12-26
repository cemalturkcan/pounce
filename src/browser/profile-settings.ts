import type { BrowserContext } from "playwright-core";
import { ToolError } from "../shared/errors.ts";

export const PERMISSION_NAMES = [
  "geolocation",
  "notifications",
  "camera",
  "microphone",
  "clipboard-read",
  "clipboard-write",
  "midi",
  "midi-sysex",
  "accelerometer",
  "gyroscope",
  "magnetometer",
  "ambient-light-sensor",
  "background-sync",
  "local-fonts",
  "local-network-access",
  "payment-handler",
  "storage-access",
  "screen-wake-lock",
] as const;

type PermissionName = (typeof PERMISSION_NAMES)[number];

type PermissionSession = {
  send(method: "Browser.resetPermissions", params: { browserContextId?: string }): Promise<object>;
  send(
    method: "Browser.setPermission",
    params: {
      permission: { name: string; sysex?: boolean };
      setting: "granted";
      origin: string;
      browserContextId?: string;
    },
  ): Promise<object>;
};

type PermissionTarget = {
  browser(): { newBrowserCDPSession(): Promise<PermissionSession> } | null;
};

const describePermission = (name: PermissionName) => {
  if (name === "midi-sysex") return [{ name: "midi", sysex: true }];
  if (name === "local-network-access")
    return [{ name }, { name: "local-network" }, { name: "loopback-network" }];
  return [{ name }];
};

const allowOn = (
  session: PermissionSession,
  origin: string,
  names: PermissionName[],
  browserContextId?: string,
) =>
  names.flatMap(describePermission).map((permission) =>
    session.send("Browser.setPermission", {
      permission,
      setting: "granted",
      origin,
      browserContextId,
    }),
  );

type HttpCredential = { origin: string; secret: string; username: string; password: string };

export function originOf(value: string) {
  let origin: string;
  try {
    origin = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`).origin;
  } catch {
    throw new ToolError(
      `${value} is not a URL or origin.`,
      "Pass an origin such as https://intranet.example.com, or a tab on that site.",
    );
  }
  if (origin === "null")
    throw new ToolError(
      `${value} has no web origin.`,
      "Pass an http or https origin such as https://intranet.example.com.",
    );
  return origin;
}

const PRIVATE_IPV4 = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/;

export function isLocalNetworkHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host) || host.startsWith("fe80:")) return true;
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) && PRIVATE_IPV4.test(host);
}

export class ProfileSettings {
  private readonly credentials = new Map<string, HttpCredential>();
  private readonly grants = new Map<string, Set<PermissionName>>();
  private readonly localOrigins = new Set<string>();
  private readonly held = new Map<string, { origin: string; names: PermissionName[] }>();
  private readonly sessions = new WeakMap<object, Promise<PermissionSession>>();
  private readonly contexts = new Map<BrowserContext, string | undefined>();

  async apply(context: BrowserContext, id?: string) {
    this.contexts.set(context, id);
    if (this.credentials.size) await this.applyCredentials(context);
    await this.regrant(context, [id]);
  }

  forget(context: BrowserContext) {
    this.contexts.delete(context);
  }

  private get ids() {
    return this.contexts.size ? [...this.contexts.values()] : [undefined];
  }

  private browserSession(context: PermissionTarget) {
    const browser = context.browser();
    if (!browser)
      throw new ToolError("The browser is closed.", "Open a page with navigate and try again.");
    const session = this.sessions.get(browser) ?? browser.newBrowserCDPSession();
    this.sessions.set(browser, session);
    session.catch(() => this.sessions.delete(browser));
    return session;
  }

  // Playwright's grantPermissions denies every permission of the origin that it does not name.
  private async allow(context: PermissionTarget, origin: string, names: PermissionName[]) {
    const session = await this.browserSession(context);
    await Promise.all(this.ids.flatMap((id) => allowOn(session, origin, names, id)));
  }

  // One batch on one session: Chrome carries out the messages in order, so no other change gets in between.
  private async regrant(context: PermissionTarget, ids = this.ids) {
    const session = await this.browserSession(context);
    const allowed = [
      ...[...this.grants].map(([origin, names]) => ({ origin, names: [...names] })),
      ...[...this.localOrigins].map((origin) => ({
        origin,
        names: ["local-network-access" as const],
      })),
      ...this.held.values(),
    ];
    await Promise.all(
      ids.flatMap((id) => [
        session.send("Browser.resetPermissions", { browserContextId: id }),
        ...allowed.flatMap(({ origin, names }) => allowOn(session, origin, names, id)),
      ]),
    );
  }

  async hold(context: PermissionTarget, holder: string, origin: string, names: PermissionName[]) {
    const previous = this.held.get(holder);
    this.held.set(holder, { origin, names });
    if (previous && previous.origin !== origin) await this.regrant(context);
    else await this.allow(context, origin, names);
  }

  async release(context: PermissionTarget, holder: string) {
    if (this.held.delete(holder)) await this.regrant(context);
  }

  async allowLocalNetwork(context: BrowserContext, url: string) {
    let origin: URL;
    try {
      origin = new URL(url);
    } catch {
      return;
    }
    if (!/^https?:$/.test(origin.protocol) || !isLocalNetworkHost(origin.hostname)) return;
    this.localOrigins.add(origin.origin);
    await this.allow(context, origin.origin, ["local-network-access"]);
  }

  async setCredential(context: BrowserContext, credential: HttpCredential) {
    this.credentials.set(credential.origin, credential);
    await this.applyCredentials(context);
  }

  async clearCredentials(context: BrowserContext, origin?: string) {
    const removed = origin
      ? this.credentials.delete(origin)
        ? [origin]
        : []
      : [...this.credentials.keys()];
    if (!origin) this.credentials.clear();
    await this.applyCredentials(context);
    return removed;
  }

  listCredentials() {
    return [...this.credentials.values()].map(({ origin, secret }) => ({ origin, secret }));
  }

  listGrants() {
    return [...this.grants].map(([origin, names]) => ({ origin, names: [...names] }));
  }

  private async applyCredentials(changed: BrowserContext) {
    const credentials = [...this.credentials.values()].map(({ origin, username, password }) => ({
      origin,
      username,
      password,
    }));
    await Promise.all(
      [...new Set([changed, ...this.contexts.keys()])].map((context) =>
        context.setHTTPCredentials(credentials),
      ),
    );
  }

  async grant(context: PermissionTarget, origin: string, names: PermissionName[]) {
    const merged = this.grants.get(origin) ?? new Set<PermissionName>();
    for (const name of names) merged.add(name);
    this.grants.set(origin, merged);
    await this.allow(context, origin, names);
    return [...merged];
  }

  async clearGrants(context: PermissionTarget, origin?: string) {
    const cleared = origin
      ? [...(this.grants.get(origin) ?? [])]
      : [...this.grants.values()].flatMap((names) => Array.from(names));
    if (origin) this.grants.delete(origin);
    else this.grants.clear();
    await this.regrant(context);
    return cleared;
  }
}
