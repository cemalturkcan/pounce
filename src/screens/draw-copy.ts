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
  const copy = await copyTree(page);
  await settle(copy);
  return copy;
}

async function endMovement(this: Document | ShadowRoot, svgEnd: number) {
  await (this.ownerDocument ?? document).fonts.ready;
  const moving = this.getAnimations().filter(({ playState }) => playState !== "finished");
  for (const animation of moving) {
    try {
      animation.finish();
    } catch {
      animation.cancel();
    }
  }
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
  for (const part of this.querySelectorAll("[data-turp-scroll]")) {
    const [left, top] = (part.getAttribute("data-turp-scroll") ?? "").split(" ").map(Number);
    part.scrollTo({ left, top, behavior: "instant" });
  }
  return moving.length > 0;
}

type NodeInfo = {
  backendNodeId: number;
  nodeType: number;
  nodeName: string;
  attributes?: string[];
  frameId?: string;
  shadowRootType?: string;
  children?: NodeInfo[];
  shadowRoots?: NodeInfo[];
  contentDocument?: NodeInfo;
};

type Target = { session: CDPSession; root: NodeInfo; owner?: Part };
type Part = { target: Target; backendNodeId: number };
type Block = Part & { node: NodeInfo; from: number; to: number; parent?: Block };
type Copy = { page: Page; main: Target; roots: Part[]; blocks: Block[]; frames: Map<string, Part> };

async function openTarget(session: CDPSession) {
  const { root } = await session.send("DOM.getDocument", { depth: -1, pierce: true });
  return { session, root };
}

async function copyTree(page: Page): Promise<Copy> {
  const roots: Part[] = [];
  const frames = new Map<string, Part>();
  const blocks: Block[] = [];
  const byFrame = new Map<string, Target>();
  const context = page.context();
  await Promise.all(
    page
      .frames()
      .filter((frame) => frame !== page.mainFrame())
      .map(async (frame) => {
        const session = await context.newCDPSession(frame).catch(() => undefined);
        if (!session) return;
        const { frameTree } = await session.send("Page.getFrameTree");
        byFrame.set(frameTree.frame.id, await openTarget(session));
      }),
  );
  function visit(target: Target, node: NodeInfo, parent?: Block) {
    const { nodeType, backendNodeId, shadowRootType, attributes = [], frameId } = node;
    if (shadowRootType === "user-agent") return;
    const part = { target, backendNodeId };
    if (nodeType === 9 || shadowRootType) roots.push(part);
    if (frameId && (node.nodeName === "IFRAME" || node.nodeName === "FRAME"))
      frames.set(frameId, part);
    const source = attributes.findIndex((name, i) => !(i % 2) && name === "data-source");
    if (source >= 0) {
      const [from = NaN, to = from] = (attributes[source + 1] ?? "").split("-").map(Number);
      parent = { ...part, node, from, to, parent };
      blocks.push(parent);
    }
    for (const child of node.children ?? []) visit(target, child, parent);
    for (const shadow of node.shadowRoots ?? []) visit(target, shadow, parent);
    if (node.contentDocument) visit(target, node.contentDocument, parent);
    else if (frameId && frames.get(frameId) === part) {
      const nested = byFrame.get(frameId);
      if (nested) {
        nested.owner = part;
        visit(nested, nested.root, parent);
      }
    }
  }
  const main = await openTarget(await context.newCDPSession(page));
  visit(main, main.root);
  return { page, main, roots, blocks, frames };
}

async function settleRoot({ target: { session }, backendNodeId }: Part) {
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
}

async function painted(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function settle({ page, roots }: Copy) {
  await repeatUntil(
    async () => {
      await painted(page);
      const moved = await Promise.all(roots.map(settleRoot));
      return moved.includes(true) ? undefined : true;
    },
    { delayMs: () => 0, giveUp: () => false },
  );
  await painted(page);
}

async function resize(copy: Copy, size: Size) {
  await copy.page.setViewportSize(size);
  await settle(copy);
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

async function growToContent(copy: Copy, width: number) {
  const natural = await heightOf(copy.page);
  let height = natural;
  const enough = await repeatUntil(
    async () => {
      await resize(copy, { width, height });
      const needed = await heightOf(copy.page);
      if (needed <= height) return height;
      height = needed;
    },
    { delayMs: () => 0, giveUp: (made) => made >= HEIGHT_ROUNDS },
  );
  if (enough) return enough;
  await resize(copy, { width, height: natural });
  return natural;
}

async function loadHtml(context: BrowserContext, bytes: Buffer, { width, height }: Draw) {
  if (!width) throw new ScreenError("invalid", "A page needs a width.");
  const copy = await load(context, HTML, bytes, { width, height: height ?? LEAST_SIZE.height });
  const size = { width, height: height ?? (await growToContent(copy, width)) };
  return { copy, size };
}

async function loadImage(context: BrowserContext, bytes: Buffer, draw: Draw) {
  const source = "data:;base64," + bytes.toString("base64");
  const copy = await load(
    context,
    HTML,
    Buffer.from(
      "<!doctype html><style>body{margin:0}img{display:block;width:100vw;height:100vh}</style><img src='" +
        source +
        "'>",
    ),
    LEAST_SIZE,
  );
  const own = await copy.page.evaluate(() => {
    const { naturalWidth: width = 0, naturalHeight: height = 0 } = document.images[0] ?? {};
    return { width, height };
  });
  if (!own.width || !own.height) throw failed("The browser cannot show this picture.");
  const size = sized(own, draw);
  await resize(copy, size);
  return { copy, size };
}

function svgSize() {
  const root = document.documentElement;
  if (!(root instanceof SVGSVGElement) || document.querySelector("parsererror")) return undefined;
  const box = root.viewBox.animVal;
  const ratio = box.width && box.height ? box.width / box.height : undefined;
  const length = (name: "width" | "height") => {
    const { unitType, value } = root[name].animVal;
    return unitType !== SVGLength.SVG_LENGTHTYPE_PERCENTAGE ? value : undefined;
  };
  const height = length("height");
  const width = length("width") ?? (height && ratio ? height * ratio : box.width || 300);
  return { width, height: height ?? (ratio ? width / ratio : 150) };
}

async function loadSvg(context: BrowserContext, bytes: Buffer, draw: Draw) {
  const copy = await load(context, SVG, bytes, LEAST_SIZE);
  const own = await copy.page.evaluate(svgSize);
  if (!own?.width || !own.height) throw failed("The browser cannot show this SVG.");
  const size = sized(own, draw);
  await copy.page.evaluate(({ width, height }) => {
    const root = document.documentElement;
    if (!root.hasAttribute("viewBox"))
      root.setAttribute("viewBox", ["0 0", width, height].join(" "));
    root.setAttribute("style", (root.getAttribute("style") ?? "") + ";width:100vw;height:100vh");
  }, own);
  await resize(copy, size);
  return { copy, size };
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

async function pictureCoordinates({ main: { session } }: Copy) {
  const { cssVisualViewport: visual, cssLayoutViewport: layout } =
    await session.send("Page.getLayoutMetrics");
  return {
    hit: (x: number, y: number) => ({
      x: Math.floor(visual.pageX + x),
      y: Math.floor(visual.pageY + y),
    }),
    clip: ({ x, y, width, height }: ReturnType<typeof rectOf>, scale: number) => ({
      x: layout.pageX + x,
      y: layout.pageY + y,
      width,
      height,
      scale,
    }),
  };
}

function enclosingElement(this: Node | { element: Element }) {
  let element: Element | null =
    this instanceof Element ? this : this instanceof Node ? this.parentElement : this.element;
  while (element && element !== document.documentElement && element !== document.body) {
    if (!element.nodeName.startsWith("::")) {
      const box = element.getBoundingClientRect();
      if (box.width && box.height) return element;
    }
    const root = element.getRootNode();
    element = element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return null;
}

async function elementAt(copy: Copy, { x, y }: { x: number; y: number }, { width, height }: Size) {
  const { main } = copy;
  const coordinates = await pictureCoordinates(copy);
  const hit = await main.session.send(
    "DOM.getNodeForLocation",
    coordinates.hit(Math.min(x, width - 1), Math.min(y, height - 1)),
  );
  const { object } = await main.session.send("DOM.resolveNode", {
    backendNodeId: hit.backendNodeId,
  });
  const { result } = await main.session.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: enclosingElement.toString(),
  });
  if (result.subtype !== "node" || !result.objectId) {
    const frame = copy.frames.get(hit.frameId);
    return frame && pictureBox(frame);
  }
  const { node } = await main.session.send("DOM.describeNode", { objectId: result.objectId });
  return pictureBox({ target: main, backendNodeId: node.backendNodeId });
}

async function pictureQuad(target: Target, quad: number[]): Promise<number[]> {
  if (!target.owner) return quad;
  const { target: outer, backendNodeId } = target.owner;
  const [{ model }, { cssLayoutViewport: viewport }] = await Promise.all([
    outer.session.send("DOM.getBoxModel", { backendNodeId }),
    target.session.send("Page.getLayoutMetrics"),
  ]);
  const [left = 0, top = 0, right = 0, upper = 0, , , lower = 0, bottom = 0] = model.content;
  const translated: number[] = [];
  for (let i = 0; i < quad.length; i += 2) {
    const x = (quad[i] ?? 0) / viewport.clientWidth;
    const y = (quad[i + 1] ?? 0) / viewport.clientHeight;
    translated.push(
      left + (right - left) * x + (lower - left) * y,
      top + (upper - top) * x + (bottom - top) * y,
    );
  }
  return pictureQuad(outer, translated);
}

async function pictureBox({ target, backendNodeId }: Part): Promise<Box | undefined> {
  const model = await target.session.send("DOM.getBoxModel", { backendNodeId }).then(
    (result) => result.model,
    () => undefined,
  );
  if (!model) return;
  const quad = await pictureQuad(target, model.border);
  const x = quad.filter((_, i) => i % 2 === 0);
  const y = quad.filter((_, i) => i % 2 === 1);
  return {
    left: Math.min(...x),
    top: Math.min(...y),
    right: Math.max(...x),
    bottom: Math.max(...y),
  };
}

async function renderedBox(target: Target, node: NodeInfo): Promise<Box | undefined> {
  const box = await pictureBox({ target, backendNodeId: node.backendNodeId });
  if (box || !node.children?.length) return box;
  const children = await Promise.all(node.children.map((child) => renderedBox(target, child)));
  const visible = children.filter((child) => !!child);
  return visible.length ? visible.reduce(union) : undefined;
}

async function blocksWith(blocks: Block[], { from, to }: { from: number; to: number }) {
  const candidates = blocks.filter((block) => block.from <= to && block.to >= from);
  const rendered = await Promise.all(
    candidates.map(async (block) => {
      const box = await renderedBox(block.target, block.node);
      return box && { block, box };
    }),
  );
  const matched = rendered.filter((match) => !!match);
  const first = new Set<Block>();
  const last = new Set<Block>();
  for (const { block } of matched) {
    for (let parent = block.parent; parent; parent = parent.parent) {
      const has = (line: number) => block.from <= line && line <= block.to;
      if (has(Math.max(from, parent.from))) first.add(parent);
      if (has(Math.min(to, parent.to))) last.add(parent);
    }
  }
  const boxes = matched
    .filter(({ block }) => !first.has(block) || !last.has(block))
    .map(({ box }) => box);
  return boxes.length ? boxes.reduce(union) : undefined;
}

async function placeOf(
  copy: Copy,
  mark: NonNullable<Draw["mark"]>,
  content: Draw["content"],
  { width, height }: Size,
): Promise<Place> {
  if (mark.type === "point") {
    const at = { x: mark.x * width, y: mark.y * height };
    const point = { left: at.x, top: at.y, right: at.x, bottom: at.y };
    const element = content === "image" ? undefined : await elementAt(copy, at, { width, height });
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
      : await blocksWith(copy.blocks, mark);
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

async function shoot(copy: Copy, box: Box, scale: number) {
  await painted(copy.page);
  const coordinates = await pictureCoordinates(copy);
  const { data } = await copy.main.session.send("Page.captureScreenshot", {
    clip: coordinates.clip(rectOf(box), scale),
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
  const copy = await load(context, HTML, Buffer.from(body), { width, height });
  return shoot(copy, { left: 0, top: 0, right: width, bottom: height }, scale);
}

async function pictureOf(context: BrowserContext, bytes: Buffer, draw: Draw, scale: number) {
  const { copy, size } = await loaders[draw.content](context, bytes, draw);
  const surface = { left: 0, top: 0, right: size.width, bottom: size.height };
  if (!draw.mark) return { png: await shoot(copy, surface, scale), shown: surface };
  const place = await placeOf(copy, draw.mark, draw.content, size);
  const shown = shownBox(place, draw.part, surface);
  const drawn = overlap(shown, surface);
  const png = await withMark(
    context,
    await shoot(copy, drawn, scale),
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
