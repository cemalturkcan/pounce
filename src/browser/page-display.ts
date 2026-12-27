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

const nativeMedia = {
  media: null,
  colorScheme: null,
  reducedMotion: null,
  forcedColors: null,
  contrast: null,
};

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

function effective(choices: Map<symbol, Choice>, initial?: Metrics) {
  let metrics = initial;
  let touch = false;
  const media: Media = { ...nativeMedia };
  const apply = ({ viewport, media: features, touch: enabled }: Choice = {}) => {
    if (viewport) {
      metrics =
        "deviceScaleFactor" in viewport
          ? viewport
          : {
              ...viewport,
              mobile: metrics?.mobile ?? false,
              deviceScaleFactor: metrics?.deviceScaleFactor ?? 0,
            };
    }
    touch = enabled ?? touch;
    Object.assign(media, features);
  };
  apply(choices.get(EMULATE));
  for (const [source, choice] of choices)
    if (source !== EMULATE && source !== OWNER_FIT) apply(choice);
  apply(choices.get(OWNER_FIT));
  return { metrics, media, touch };
}

function pageDisplay(page: Page) {
  const { session, setMetrics, initial } = chromiumDisplay(page);
  const choices = new Map<symbol, Choice>();
  let shown = effective(choices, initial);
  let turn = Promise.resolve();

  async function apply(source: symbol, change?: Choice) {
    const previous = choices.get(source);
    if (change)
      choices.set(source, {
        ...previous,
        ...change,
        media: { ...previous?.media, ...change.media },
      });
    else choices.delete(source);
    const next = effective(choices, initial);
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
