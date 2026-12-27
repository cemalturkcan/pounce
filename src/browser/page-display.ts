import { isDeepStrictEqual } from "node:util";
import type { CDPSession, Page } from "playwright-core";
import { withDeadline } from "../shared/async.ts";
import { DRAW_WAIT_MS } from "./manager.ts";

type Size = { width: number; height: number };
export type Metrics = Size & {
  deviceScaleFactor: number;
  mobile: boolean;
  screenWidth?: number;
  screenHeight?: number;
};
export type Media = NonNullable<Parameters<Page["emulateMedia"]>[0]>;
type Choice = { viewport?: Size | Metrics; media?: Media; touch?: boolean };

export const EMULATE = Symbol("emulate");
export const OWNER_FIT = Symbol("fit");

type DriverPage = {
  delegate: {
    _mainFrameSession: { _client: Pick<CDPSession, "send">; _metricsOverride?: Metrics };
  };
  setEmulatedSizeFromWindowOpen(size?: { viewport: Size; screen: Size }): void;
};

function chromiumDisplay(page: Page) {
  // SAFETY: Both pinned in-process drivers use their main session and its cached metrics to capture and restore the viewport, including CSS-scale screenshots.
  const { _connection: connection } = page as Page & {
    _connection: { toImpl(page: Page): DriverPage };
  };
  const driver = connection.toImpl(page);
  const { _mainFrameSession: frame } = driver.delegate;
  const { _client: session, _metricsOverride: initial } = frame;
  async function setMetrics(metrics: Metrics | undefined) {
    if (metrics) await session.send("Emulation.setDeviceMetricsOverride", metrics);
    else await session.send("Emulation.clearDeviceMetricsOverride");
    Object.assign(frame, { _metricsOverride: metrics });
    driver.setEmulatedSizeFromWindowOpen(
      metrics && {
        viewport: { width: metrics.width, height: metrics.height },
        screen: {
          width: metrics.screenWidth ?? metrics.width,
          height: metrics.screenHeight ?? metrics.height,
        },
      },
    );
  }
  return { session, setMetrics, initial };
}

function choose<Value>(
  values: Map<symbol, Value>,
  source: symbol,
  value: Value | undefined,
  withdraw: boolean,
) {
  if (withdraw || value !== undefined) values.delete(source);
  if (value !== undefined) values.set(source, value);
  return values.get(OWNER_FIT) ?? [...values.values()].at(-1);
}

function preference<Key extends keyof Media>(key: Key) {
  const values = new Map<symbol, Media[Key]>();
  return (source: symbol, change?: Choice) =>
    choose(values, source, change?.media?.[key], !change) ?? null;
}

function hasScale(size: Size): size is Metrics {
  return "deviceScaleFactor" in size;
}

function displayChoices(initial?: Metrics) {
  const viewports = new Map<symbol, Size | Metrics>();
  const touches = new Map<symbol, boolean>();
  const media = preference("media");
  const colorScheme = preference("colorScheme");
  const reducedMotion = preference("reducedMotion");
  const forcedColors = preference("forcedColors");
  const contrast = preference("contrast");
  return (source: symbol, change?: Choice) => {
    const viewport =
      choose(viewports, source, change?.viewport, !change || "viewport" in change) ?? initial;
    const device = viewports.get(EMULATE) ?? initial;
    const defaults = device && hasScale(device) ? device : undefined;
    const metrics =
      viewport &&
      (hasScale(viewport)
        ? viewport
        : {
            ...viewport,
            mobile: defaults?.mobile ?? false,
            deviceScaleFactor: defaults?.deviceScaleFactor ?? 0,
          });
    return {
      metrics,
      touch: choose(touches, source, change?.touch, !change) ?? false,
      media: {
        media: media(source, change),
        colorScheme: colorScheme(source, change),
        reducedMotion: reducedMotion(source, change),
        forcedColors: forcedColors(source, change),
        contrast: contrast(source, change),
      },
    };
  };
}

function pageDisplay(page: Page) {
  const { session, setMetrics, initial } = chromiumDisplay(page);
  const chooseDisplay = displayChoices(initial);
  let shown = chooseDisplay(EMULATE);
  let turn = Promise.resolve();

  async function apply(source: symbol, change?: Choice) {
    const next = chooseDisplay(source, change);
    if (isDeepStrictEqual(shown, next)) return;
    if (!isDeepStrictEqual(shown.metrics, next.metrics)) {
      await setMetrics(next.metrics);
      shown.metrics = next.metrics;
    }
    if (shown.touch !== next.touch) {
      await session.send("Emulation.setTouchEmulationEnabled", {
        enabled: next.touch,
        maxTouchPoints: next.touch ? 5 : undefined,
      });
      shown.touch = next.touch;
    }
    if (!isDeepStrictEqual(shown.media, next.media)) await page.emulateMedia(next.media);
    shown = next;
    if (source === OWNER_FIT && change) return;
    await withDeadline(
      session.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: 1,
        clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
      }),
      DRAW_WAIT_MS,
    ).catch(() => undefined);
  }

  function set(source: symbol, change?: Choice) {
    const running = turn.then(() => apply(source, change));
    turn = running.catch(() => undefined);
    return running;
  }
  return { session, set };
}

const displays = new WeakMap<Page, ReturnType<typeof pageDisplay>>();

function displayFor(page: Page) {
  const display = displays.get(page) ?? pageDisplay(page);
  displays.set(page, display);
  return display;
}

export const captureSession = (page: Page) => displayFor(page).session;
export const setDisplay = (page: Page, source: symbol, change?: Choice) =>
  displayFor(page).set(source, change);
