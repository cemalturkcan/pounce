import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { launchOptions, loadChromium, skipInjectRoute } from "../browser/launch.ts";
import type { Config } from "../config/config.ts";
import { repeatUntil } from "../shared/async.ts";
import { ScreenError, type Answer, type RequestOf, type ScreenContext } from "./request.ts";

type Draw = RequestOf<"draw">;
type Size = { width: number; height: number };
type Box = { left: number; top: number; right: number; bottom: number };
type Place = { mark: Box; subject: Box };

const COPY_URL = "https://copy.invalid/";
const NOTHING_BUT_ITSELF = [
  "default-src 'none'",
  "img-src data:",
  "media-src data:",
  "font-src data:",
  "frame-src data:",
  "style-src 'unsafe-inline' data:",
].join("; ");
const HTML = "text/html; charset=utf-8";
const SVG = "image/svg+xml";

const LINE = 3;
const GAP = 2;
const RING_RADIUS = 14;
const MARK_COLOUR = "#e5322d";
const ROOM = 40;
const CLOSE_SIZE = { width: 400, height: 300 };
const CLOSE_SCALE = 2;
const LEAST_SIZE = { width: 1, height: 1 };
const HEIGHT_ROUNDS = 3;
const SVG_END_S = 30 * 24 * 60 * 60;

const failed = (message: string) => new ScreenError("failed", message);

async function load(context: BrowserContext, contentType: string, body: Buffer, size: Size) {
  const page = await context.newPage();
  await page.setViewportSize(size);
  await page.route("**/*", (route) =>
    route.request().url() === COPY_URL
      ? route.fulfill({
          contentType,
          body,
          headers: { "content-security-policy": NOTHING_BUT_ITSELF },
        })
      : route.abort("aborted"),
  );
  await page.goto(COPY_URL);
  await settle(page);
  return page;
}

async function endMovement(this: Document | ShadowRoot, svgEnd: number) {
  await (this.ownerDocument ?? document).fonts.ready;
  const moving = this.getAnimations().filter(({ playState }) => playState !== "finished");
  for (const animation of moving)
    if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
    else animation.cancel();
  for (const drawing of this.querySelectorAll("svg")) {
    if (drawing.ownerSVGElement) continue;
    drawing.pauseAnimations();
    drawing.setCurrentTime(svgEnd);
  }
  for (const part of this.querySelectorAll<SVGAnimationElement>(
    "animate,animateMotion,animateTransform,set",
  ))
    try {
      part.getStartTime();
      part.getSimpleDuration();
      part.remove();
    } catch {
      continue;
    }
  return moving.length > 0;
}

type Tree = {
  backendNodeId: number;
  nodeType: number;
  shadowRootType?: string;
  children?: Tree[];
  shadowRoots?: Tree[];
  contentDocument?: Tree;
};

const DOCUMENT_NODE = 9;

function rootsIn(node: Tree): number[] {
  const { backendNodeId, nodeType, shadowRootType, children = [], shadowRoots = [] } = node;
  if (shadowRootType === "user-agent") return [];
  const inner = [
    ...children,
    ...shadowRoots,
    ...(node.contentDocument ? [node.contentDocument] : []),
  ];
  return [
    ...(nodeType === DOCUMENT_NODE || shadowRootType ? [backendNodeId] : []),
    ...inner.flatMap(rootsIn),
  ];
}

async function endMovements(session: CDPSession) {
  const { root } = await session.send("DOM.getDocument", { depth: -1, pierce: true });
  const moved = await Promise.all(
    rootsIn(root).map(async (backendNodeId) => {
      const { object } = await session.send("DOM.resolveNode", { backendNodeId });
      const { result, exceptionDetails } = await session.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: endMovement.toString(),
        arguments: [{ value: SVG_END_S }],
        awaitPromise: true,
        returnByValue: true,
      });
      if (exceptionDetails) throw failed("The browser cannot stop what moves in this copy.");
      return result.value === true;
    }),
  );
  return moved.includes(true);
}

async function painted(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function settle(page: Page) {
  const context = page.context();
  const apart = await Promise.all(
    page
      .frames()
      .filter((frame) => frame !== page.mainFrame())
      .map((frame) => context.newCDPSession(frame).catch(() => undefined)),
  );
  const sessions = [await context.newCDPSession(page), ...apart.filter((session) => !!session)];
  await repeatUntil(
    async () => {
      await painted(page);
      const moved = await Promise.all(sessions.map(endMovements));
      return moved.includes(true) ? undefined : true;
    },
    { delayMs: () => 0, giveUp: () => false },
  );
  await painted(page);
  await Promise.all(sessions.map((session) => session.detach()));
}

async function resize(page: Page, size: Size) {
  await page.setViewportSize(size);
  await settle(page);
}

const pixels = ({ width, height }: Size) => ({
  width: Math.max(1, Math.round(width)),
  height: Math.max(1, Math.round(height)),
});

function sized(own: Size, { width, height }: Draw): Size {
  const ratio = own.width / own.height;
  return pixels({
    width: width ?? (height ? height * ratio : own.width),
    height: height ?? (width ? width / ratio : own.height),
  });
}

const heightOf = (page: Page) =>
  page.evaluate(() => (document.scrollingElement ?? document.documentElement).scrollHeight);

async function growToContent(page: Page, width: number) {
  const natural = await heightOf(page);
  let height = natural;
  const enough = await repeatUntil(
    async () => {
      await resize(page, { width, height });
      const needed = await heightOf(page);
      if (needed <= height) return height;
      height = needed;
    },
    { delayMs: () => 0, giveUp: (made) => made >= HEIGHT_ROUNDS },
  );
  if (enough) return enough;
  await resize(page, { width, height: natural });
  return natural;
}

async function loadHtml(context: BrowserContext, bytes: Buffer, { width, height }: Draw) {
  if (!width) throw new ScreenError("invalid", "A page needs a width.");
  const page = await load(context, HTML, bytes, { width, height: height ?? LEAST_SIZE.height });
  const size = { width, height: height ?? (await growToContent(page, width)) };
  await page.evaluate(() => {
    for (const part of document.querySelectorAll("[data-turp-scroll]")) {
      const [left, top] = (part.getAttribute("data-turp-scroll") ?? "").split(" ").map(Number);
      part.scrollTo({ left, top, behavior: "instant" });
    }
  });
  return { page, size };
}

async function loadImage(context: BrowserContext, bytes: Buffer, draw: Draw) {
  const source = "data:;base64," + bytes.toString("base64");
  const page = await load(
    context,
    HTML,
    Buffer.from(
      "<!doctype html><style>body{margin:0}img{display:block;width:100vw;height:100vh}</style><img src='" +
        source +
        "'>",
    ),
    LEAST_SIZE,
  );
  const own = await page.evaluate(() => {
    const { naturalWidth: width = 0, naturalHeight: height = 0 } = document.images[0] ?? {};
    return { width, height };
  });
  if (!own.width || !own.height) throw failed("The browser cannot show this picture.");
  const size = sized(own, draw);
  await resize(page, size);
  return { page, size };
}

function svgSize() {
  const root = document.documentElement;
  if (!(root instanceof SVGSVGElement) || document.querySelector("parsererror")) return undefined;
  const box = root.viewBox.baseVal;
  const ratio = box.width && box.height ? box.width / box.height : undefined;
  const length = (name: "width" | "height") => {
    const { unitType, value } = root[name].baseVal;
    return root.hasAttribute(name) && unitType !== SVGLength.SVG_LENGTHTYPE_PERCENTAGE
      ? value
      : undefined;
  };
  const height = length("height");
  const width = length("width") ?? (height && ratio ? height * ratio : box.width || 300);
  return { width, height: height ?? (ratio ? width / ratio : 150) };
}

async function loadSvg(context: BrowserContext, bytes: Buffer, draw: Draw) {
  const page = await load(context, SVG, bytes, LEAST_SIZE);
  const own = await page.evaluate(svgSize);
  if (!own?.width || !own.height) throw failed("The browser cannot show this SVG.");
  const size = sized(own, draw);
  await page.evaluate(({ width, height }) => {
    const root = document.documentElement;
    if (!root.hasAttribute("viewBox"))
      root.setAttribute("viewBox", ["0 0", width, height].join(" "));
    root.setAttribute("style", (root.getAttribute("style") ?? "") + ";width:100vw;height:100vh");
  }, own);
  await resize(page, size);
  return { page, size };
}

const loaders = { html: loadHtml, image: loadImage, svg: loadSvg };

function around({ left, top, right, bottom }: Box, by: number): Box {
  return { left: left - by, top: top - by, right: right + by, bottom: bottom + by };
}

function union(one: Box, other: Box): Box {
  return {
    left: Math.min(one.left, other.left),
    top: Math.min(one.top, other.top),
    right: Math.max(one.right, other.right),
    bottom: Math.max(one.bottom, other.bottom),
  };
}

function overlap(one: Box, other: Box): Box {
  return {
    left: Math.max(one.left, other.left),
    top: Math.max(one.top, other.top),
    right: Math.min(one.right, other.right),
    bottom: Math.min(one.bottom, other.bottom),
  };
}

function elementAt({ x, y }: { x: number; y: number }): Box | undefined {
  const element = document.elementFromPoint(
    Math.min(x, innerWidth - 1),
    Math.min(y, innerHeight - 1),
  );
  if (!element || element === document.documentElement || element === document.body)
    return undefined;
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return { left, top, right, bottom };
}

function blocksWith({ from, to }: { from: number; to: number }): Box | undefined {
  const blocks = [...document.querySelectorAll("[data-source]")].flatMap((element) => {
    const [start = NaN, end = start] = (element.getAttribute("data-source") ?? "")
      .split("-")
      .map(Number);
    const first = Math.max(from, start);
    const last = Math.min(to, end);
    return first <= last ? [{ element, start, end, first, last }] : [];
  });
  const boxes = blocks
    .filter(({ element, first, last }) => {
      const inner = blocks.filter(
        (block) => block.element !== element && element.contains(block.element),
      );
      const has = (line: number) => inner.some(({ start, end }) => start <= line && line <= end);
      return !(has(first) && has(last));
    })
    .map(({ element }) => element.getBoundingClientRect());
  if (!boxes.length) return undefined;
  return {
    left: Math.min(...boxes.map(({ left }) => left)),
    top: Math.min(...boxes.map(({ top }) => top)),
    right: Math.max(...boxes.map(({ right }) => right)),
    bottom: Math.max(...boxes.map(({ bottom }) => bottom)),
  };
}

async function placeOf(
  page: Page,
  mark: NonNullable<Draw["mark"]>,
  content: Draw["content"],
  { width, height }: Size,
): Promise<Place> {
  if (mark.type === "point") {
    const at = { x: mark.x * width, y: mark.y * height };
    const point = { left: at.x, top: at.y, right: at.x, bottom: at.y };
    const element = content === "image" ? undefined : await page.evaluate(elementAt, at);
    return { mark: around(point, RING_RADIUS + LINE), subject: element ?? point };
  }
  const subject =
    mark.type === "area"
      ? {
          left: mark.x * width,
          top: mark.y * height,
          right: (mark.x + mark.width) * width,
          bottom: (mark.y + mark.height) * height,
        }
      : await page.evaluate(blocksWith, mark);
  if (!subject) throw failed("These lines stand nowhere in the copy.");
  return { mark: around(subject, GAP + LINE), subject };
}

function closeSpan([from, to]: [number, number], least: number, end: number): [number, number] {
  const start = Math.min(from, Math.max(0, from - ROOM));
  const stop = Math.max(to, Math.min(end, to + ROOM));
  const missing = Math.max(0, least - (stop - start)) / 2;
  const low = start - missing;
  const high = stop + missing;
  const shift = high - low > end ? 0 : Math.max(0, -low) - Math.max(0, high - end);
  return [Math.min(from, low + shift), Math.max(to, high + shift)];
}

function shownBox({ mark, subject }: Place, part: Draw["part"], surface: Box): Box {
  if (part === "whole") return outward(union(surface, mark));
  const focus = union(mark, overlap(subject, surface));
  const [left, right] = closeSpan([focus.left, focus.right], CLOSE_SIZE.width, surface.right);
  const [top, bottom] = closeSpan([focus.top, focus.bottom], CLOSE_SIZE.height, surface.bottom);
  return outward({ left, top, right, bottom });
}

function outward({ left, top, right, bottom }: Box): Box {
  return {
    left: Math.floor(left),
    top: Math.floor(top),
    right: Math.ceil(right),
    bottom: Math.ceil(bottom),
  };
}

const rectOf = ({ left, top, right, bottom }: Box) => ({
  x: left,
  y: top,
  width: right - left,
  height: bottom - top,
});

async function shoot(page: Page, box: Box, scale: number) {
  await painted(page);
  const clip = rectOf(box);
  if (scale === 1) return page.screenshot({ caret: "initial", clip });
  const session = await page.context().newCDPSession(page);
  const { cssVisualViewport: seen } = await session.send("Page.getLayoutMetrics");
  const { data } = await session.send("Page.captureScreenshot", {
    clip: { ...clip, x: seen.pageX + clip.x, y: seen.pageY + clip.y, scale },
  });
  return Buffer.from(data, "base64");
}

function placed(box: Box, shown: Box, look: string) {
  const { x, y, width, height } = rectOf(box);
  const at = "left:" + (x - shown.left) + "px;top:" + (y - shown.top) + "px";
  return at + ";width:" + width + "px;height:" + height + "px;" + look;
}

async function withMark(
  context: BrowserContext,
  picture: Buffer,
  { drawn, shown, mark, round }: { drawn: Box; shown: Box; mark: Box; round: boolean },
  scale: number,
) {
  const lineLook = [
    "box-sizing:border-box",
    "border:" + LINE + "px solid " + MARK_COLOUR,
    "box-shadow:inset 0 0 0 " + GAP + "px #fff",
    "border-radius:" + (round ? "50%" : "0"),
  ].join(";");
  const { width, height } = rectOf(shown);
  const body =
    "<!doctype html><style>body{margin:0;background:#fff;overflow:hidden}img,div{position:absolute}</style>" +
    "<img style='" +
    placed(drawn, shown, "") +
    "' src='data:image/png;base64," +
    picture.toString("base64") +
    "'>" +
    "<div style='" +
    placed(mark, shown, lineLook) +
    "'></div>";
  const page = await load(context, HTML, Buffer.from(body), { width, height });
  return shoot(page, { left: 0, top: 0, right: width, bottom: height }, scale);
}

async function pictureOf(context: BrowserContext, bytes: Buffer, draw: Draw, scale: number) {
  const { page, size } = await loaders[draw.content](context, bytes, draw);
  const surface = { left: 0, top: 0, right: size.width, bottom: size.height };
  if (!draw.mark) return { png: await shoot(page, surface, scale), shown: surface };
  const place = await placeOf(page, draw.mark, draw.content, size);
  const shown = shownBox(place, draw.part, surface);
  const drawn = overlap(shown, surface);
  const png = await withMark(
    context,
    await shoot(page, drawn, scale),
    { drawn, shown, mark: place.mark, round: draw.mark.type === "point" },
    scale,
  );
  return { png, shown };
}

async function launchApart(config: Config) {
  const options = launchOptions(config);
  const chromium = await loadChromium(config.engine);
  return chromium.launch({
    ...options,
    headless: true,
    args: [...options.args, "--mute-audio", "--host-resolver-rules=MAP * ~NOTFOUND"],
  });
}

export async function drawCopy(
  { manager: { config }, bytes, signal }: ScreenContext,
  request: Draw,
): Promise<Answer> {
  const browser = await launchApart(config);
  const end = () => void browser.close();
  signal.addEventListener("abort", end, { once: true });
  try {
    signal.throwIfAborted();
    const scale = request.part === "close" ? CLOSE_SCALE : 1;
    const context = await browser.newContext({
      deviceScaleFactor: 1,
      locale: config.locale,
      timezoneId: config.timezoneId,
    });
    if (config.engine === "patchright") skipInjectRoute(context);
    const { png, shown } = await pictureOf(context, Buffer.from(bytes), request, scale);
    const { width, height } = rectOf(shown);
    return {
      message: {
        kind: "done",
        to: "draw",
        id: request.id,
        format: "png",
        width: width * scale,
        height: height * scale,
      },
      bytes: new Uint8Array(png),
    };
  } finally {
    signal.removeEventListener("abort", end);
    await browser.close();
  }
}
