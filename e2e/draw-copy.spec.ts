import { afterAll, beforeAll, expect, test } from "bun:test";
import { createConnection } from "node:net";
import {
  encodeMessage,
  fromTurp,
  PROTOCOL_VERSION,
  serverReader,
  type Received,
  type ServerMessage,
} from "../src/screens/messages.ts";
import type { RequestOf } from "../src/screens/request.ts";
import { startScreens } from "../src/screens/socket.ts";
import { decodePng, encodePng } from "../src/visual/png.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";
import { pixel } from "../tests/pixels.ts";
import htmlSample from "../tests/screens-socket/turp-draw-html.json" with { type: "json" };
import imageSample from "../tests/screens-socket/turp-draw-image.json" with { type: "json" };
import reportSample from "../tests/screens-socket/turp-draw-report.json" with { type: "json" };
import svgSample from "../tests/screens-socket/turp-draw-svg.json" with { type: "json" };

const WHITE = [255, 255, 255, 255];
const RED = [255, 0, 0, 255];
const GREEN = [0, 128, 0, 255];
const BLUE = [0, 0, 255, 255];
const MARK = [229, 50, 45, 255];

const harness = useMcpHarness({ name: "draw-copy" });
let stop: (() => void) | undefined;
let reached = 0;
const outside = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    open: (socket) => {
      reached += 1;
      socket.end();
    },
    data() {},
  },
});
const address = "http://127.0.0.1:" + outside.port;

beforeAll(async () => {
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = harness.workDir;
  try {
    stop = await startScreens(harness.deps.manager, () => true);
  } finally {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
  }
});

afterAll(() => {
  stop?.();
  outside.stop(true);
});

async function connect() {
  const { screens } = harness.deps.manager;
  if (!screens) throw new Error("No socket");
  const socket = createConnection(screens.path);
  const reader = serverReader();
  const queue = new ReadableStream<Received<ServerMessage>>({
    start(controller) {
      socket.on("data", (data: Buffer) => {
        for (const item of reader.push(data)) controller.enqueue(item);
      });
      socket.on("close", () => controller.close());
    },
  }).getReader();
  async function next() {
    const { value } = await queue.read();
    if (!value || value.refusal) throw new Error("No message");
    return value;
  }
  await next();
  socket.write(encodeMessage({ kind: "hello", version: PROTOCOL_VERSION }));
  const { message } = await next();
  return { socket, next, first: message };
}

type Wish = Partial<Omit<RequestOf<"draw">, "kind" | "id">>;

function encodeDraw(content: string | Uint8Array, wish: Wish) {
  return encodeMessage(
    {
      kind: "draw",
      id: 1,
      content: "html",
      width: 800,
      height: 600,
      part: "whole",
      mark: null,
      ...wish,
    },
    new Uint8Array(Buffer.from(content)),
  );
}

async function answerTo(request: Uint8Array) {
  const { socket, next } = await connect();
  socket.write(request);
  const answer = await next();
  socket.destroy();
  return answer;
}

async function pictureFrom(request: Uint8Array) {
  const { message, bytes } = await answerTo(request);
  if (message.kind !== "done" || message.to !== "draw") throw new Error(JSON.stringify(message));
  const image = await decodePng(Buffer.from(bytes));
  expect([image.width, image.height]).toEqual([message.width, message.height]);
  return image;
}

const draw = (content: string | Uint8Array, wish: Wish = {}) =>
  pictureFrom(encodeDraw(content, wish));

type Image = Awaited<ReturnType<typeof draw>>;

const size = ({ width, height }: Image) => ({ width, height });

function boundsOf(image: Image, colour: number[]) {
  const x: [number, number] = [Infinity, -Infinity];
  const y: [number, number] = [Infinity, -Infinity];
  for (let at = 0; at < image.width * image.height; at += 1) {
    if (!colour.every((value, channel) => image.data[at * 4 + channel] === value)) continue;
    const column = at % image.width;
    const row = Math.floor(at / image.width);
    x[0] = Math.min(x[0], column);
    x[1] = Math.max(x[1], column);
    y[0] = Math.min(y[0], row);
    y[1] = Math.max(y[1], row);
  }
  return { x, y };
}

const block = (colour: string, left: number, top: number, width: number, height: number) =>
  "<div style='position:absolute;background:" +
  colour +
  ";left:" +
  left +
  "px;top:" +
  top +
  "px;width:" +
  width +
  "px;height:" +
  height +
  "px'></div>";

const page = (body: string, head = "") =>
  "<!doctype html><html><head>" + head + "</head><body style='margin:0'>" + body + "</body></html>";

const hostile = page(
  block("red", 0, 0, 100, 100) +
    "<img src='" +
    address +
    "/picture.png'>" +
    "<div style='background:url(" +
    address +
    "/background.png);height:9px'></div>" +
    "<iframe src='" +
    address +
    "/frame'></iframe>" +
    "<iframe srcdoc=\"<script>parent.document.body.style.background='blue'</script><img src='" +
    address +
    "/inner.png'>\"></iframe>" +
    "<img src='data:,' onerror=\"document.body.style.background='blue'\">" +
    "<noscript>" +
    block("blue", 0, 0, 800, 600) +
    "</noscript>" +
    "<form id='form' action='" +
    address +
    "/form' method='post'><input name='word' value='typed'></form>" +
    "<script>document.body.style.background='blue';fetch('" +
    address +
    "/fetch');document.getElementById('form').submit()</script>" +
    "<script src='" +
    address +
    "/script.js'></script>",
  "<meta http-equiv='refresh' content='0;url=" +
    address +
    "/refresh'>" +
    "<link rel='preconnect' href='" +
    address +
    "'>" +
    "<link rel='prefetch' href='" +
    address +
    "/prefetch'>" +
    "<link rel='stylesheet' href='" +
    address +
    "/style.css'>",
);

test("a copy with a script, a remote picture and a form is drawn without running it", async () => {
  const image = await draw(hostile);
  expect(size(image)).toEqual({ width: 800, height: 600 });
  expect(pixel(image, 50, 50)).toEqual(RED);
  expect(pixel(image, 790, 590)).toEqual(WHITE);
});

test("nothing leaves while a copy is drawn", async () => {
  await fetch(address).catch(() => undefined);
  const before = reached;
  expect(before).toBeGreaterThan(0);
  await draw(hostile);
  await draw(
    "<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'><image href='" +
      address +
      "/a.png' width='9' height='9'/><script>fetch('" +
      address +
      "')</script></svg>",
    { content: "svg", width: null, height: null },
  );
  expect(reached).toBe(before);
});

test("a copy is a tab in no list and starts no browser of the agents", async () => {
  const peer = await connect();
  expect(peer.first).toEqual({ kind: "tabs", tabs: [] });
  peer.socket.write(encodeDraw(hostile, {}));
  expect((await peer.next()).message).toMatchObject({ kind: "done", to: "draw" });
  peer.socket.destroy();
  expect(harness.deps.manager.listTabs()).toEqual([]);
  expect(harness.deps.manager.running).toBe(false);
});

test("a copy drawn beside an open tab leaves the list as it was", async () => {
  const tab = await harness.deps.manager.openTab("stdio");
  const before = await harness.ok("tabs");
  await draw(hostile);
  expect(await harness.ok("tabs")).toBe(before);
  await harness.deps.manager.closeTab(tab.id);
});

test.each([
  ["html", htmlSample, { width: 1280, height: 800 }],
  ["report", reportSample, { width: 2560, height: 600 }],
  ["svg", svgSample, { width: 2, height: 2 }],
  ["image", imageSample, { width: 802, height: 602 }],
])("the %s sample of the socket is drawn", async (_name, { message, bytes }, expected) => {
  const image = await pictureFrom(
    encodeMessage(fromTurp.parse(message), new Uint8Array(Buffer.from(bytes, "base64"))),
  );
  expect(size(image)).toEqual(expected);
});

test("a page without a height is as high as what stands in it", async () => {
  const image = await draw(page("<div style='height:1700px;background:red'></div>"), {
    height: null,
  });
  expect(size(image)).toEqual({ width: 800, height: 1700 });
});

test("a very high page is drawn to its end", async () => {
  const image = await draw(
    page("<div style='height:39900px'></div><div style='height:100px;background:red'></div>"),
    { width: 300, height: null },
  );
  expect(size(image)).toEqual({ width: 300, height: 40_000 });
  expect(boundsOf(image, RED)).toEqual({ x: [0, 299], y: [39_900, 39_999] });
});

test("scrolled parts stand where the owner had scrolled them", async () => {
  const image = await draw(
    page(
      "<div data-turp-scroll='30 40' style='scroll-behavior:smooth;overflow:auto;position:relative;width:200px;height:200px'>" +
        block("red", 130, 140, 10, 10) +
        "<div style='width:900px;height:900px'></div></div>",
    ),
  );
  expect(boundsOf(image, RED)).toEqual({ x: [100, 109], y: [100, 109] });
});

test("what fades in is drawn as it stands at the end", async () => {
  const image = await draw(
    page(
      "<style>@keyframes in{from{opacity:0}}div{animation:in 60s}</style>" +
        block("red", 0, 0, 10, 10),
    ),
  );
  expect(pixel(image, 5, 5)).toEqual(RED);
});

const svg = (attributes: string, body = "<rect width='40' height='30' fill='blue'/>") =>
  "<svg xmlns='http://www.w3.org/2000/svg' " + attributes + ">" + body + "</svg>";

const moving = (steps: string, look: string) =>
  "<style>@keyframes in{" + steps + "}.moving{animation:in 60s both;" + look + "}</style>";

test("a page without a height is as high as it is once it has grown", async () => {
  const image = await draw(
    page(
      "<div class='moving'></div>",
      moving("from{height:100px}to{height:800px}", "background:red"),
    ),
    { height: null },
  );
  expect(size(image)).toEqual({ width: 800, height: 800 });
  expect(boundsOf(image, RED)).toEqual({ x: [0, 799], y: [0, 799] });
});

test("a part that grows without end is measured as it stands without its movement", async () => {
  const image = await draw(
    page(
      "<div class='moving'></div>",
      moving(
        "from{height:300px}to{height:800px}",
        "height:200px;animation-iteration-count:infinite",
      ),
    ),
    { height: null },
  );
  expect(size(image)).toEqual({ width: 800, height: 200 });
});

test("what the height of the picture sets moving is drawn at its end", async () => {
  const image = await draw(
    page(
      "<div class='grows'></div>",
      "<style>.grows{height:300px;width:100px;background:red;transition:width 60s}" +
        "@media (min-height:200px){.grows{width:500px}}</style>",
    ),
    { height: null, mark: { type: "point", x: 0.5, y: 0.5 }, part: "close" },
  );
  const { x } = boundsOf(image, RED);
  expect(x[1] - x[0] + 1).toBe(1000);
});

test("the close picture of a sliding part shows all of it at its end", async () => {
  const image = await draw(
    page(
      "<div class='moving'></div>",
      moving(
        "from{transform:translateX(-700px)}to{transform:none}",
        "position:absolute;left:100px;top:100px;width:600px;height:40px;background:green",
      ),
    ),
    { part: "close", mark: { type: "point", x: 0.2, y: 0.2 } },
  );
  const { x } = boundsOf(image, GREEN);
  expect(x[1] - x[0] + 1).toBe(1200);
});

test("the line stands around lines that slide in where they end", async () => {
  const image = await draw(
    page(
      "<p class='moving' data-source='3'></p>",
      moving(
        "from{transform:translateY(-200px)}to{transform:none}",
        "margin:300px 50px 0;height:40px;background:blue",
      ),
    ),
    { mark: { type: "lines", from: 3, to: 3 } },
  );
  expect(boundsOf(image, BLUE)).toEqual({ x: [50, 749], y: [300, 339] });
  expect(boundsOf(image, MARK)).toEqual({ x: [45, 754], y: [295, 344] });
});

test("an SVG that moves by itself is marked and drawn at its end", async () => {
  const bar =
    "<rect x='0' y='50' width='600' height='40' fill='blue'>" +
    "<animate attributeName='x' from='-500' to='50' dur='60s' fill='freeze'/></rect>";
  const image = await draw(svg("width='800' height='600'", bar), {
    content: "svg",
    part: "close",
    mark: { type: "point", x: 0.7, y: 0.1 },
  });
  const { x } = boundsOf(image, BLUE);
  expect(x[1] - x[0] + 1).toBe(1200);
});

test("an SVG that moves without end is drawn as it stands without its movement", async () => {
  const bar =
    "<rect x='50' y='50' width='60' height='40' fill='blue'>" +
    "<animate attributeName='x' from='300' to='500' dur='1s' repeatCount='indefinite'/></rect>";
  const image = await draw(svg("width='800' height='600'", bar), { content: "svg" });
  expect(boundsOf(image, BLUE).x).toEqual([50, 109]);
});

const still = "@keyframes turn{from{background:blue}to{background:red}}";
const turning = (tag = "div", look = "animation:turn 60s both") =>
  `<style>${still}${tag}{display:block;margin:0;height:300px;background:green;${look}}</style><${tag}></${tag}>`;
const shadow = (mode: string, body: string) =>
  `<section><template shadowrootmode='${mode}'>${body}</template></section>`;
const framed = (body: string, sandbox = "") =>
  `<iframe ${sandbox} style='border:0;width:300px;height:300px' srcdoc="${body}"></iframe>`;

test.each([
  ["the page", turning()],
  ["an open shadow root", shadow("open", turning())],
  ["a closed shadow root", shadow("closed", turning())],
  ["a frame", framed(turning())],
  ["a frame in a sandbox", framed(turning(), "sandbox")],
  [
    "a frame with a data address",
    `<iframe src='data:text/html,${encodeURIComponent(turning())}'></iframe>`,
  ],
  ["a closed shadow root in a frame", framed(shadow("closed", turning()))],
])("movement in %s is drawn at its end", async (_name, body) => {
  expect(pixel(await draw(page(body)), 50, 50)).toEqual(RED);
});

test.each([
  ["the page", turning("div", "animation:turn 60s infinite both")],
  ["a closed shadow root", shadow("closed", turning("div", "animation:turn 60s infinite both"))],
  ["a frame", framed(turning("div", "animation:turn 60s infinite both"))],
])("endless movement in %s is drawn as if there were none", async (_name, body) => {
  expect(pixel(await draw(page(body)), 50, 50)).toEqual(GREEN);
});

const panels =
  "<div style='height:600px;background:blue'></div><div style='height:600px;background:red'></div>";

test.each(["whole", "close"] as const)(
  "the %s picture of a scrolled page shows what the owner saw",
  async (part) => {
    const content = page(panels).replace("<html>", "<html data-turp-scroll='0 600'>");
    const image = await draw(content, { part, mark: { type: "point", x: 0.5, y: 0.5 } });
    expect(pixel(image, image.width / 2, image.height / 2)).toEqual(RED);
  },
);

test("the close picture of a page scrolled sideways shows what the owner saw", async () => {
  const wide =
    "<div style='width:1600px;height:600px;background:linear-gradient(90deg,blue 50%,red 50%)'></div>";
  const content = page(wide).replace("<html>", "<html data-turp-scroll='800 0'>");
  const image = await draw(content, { part: "close", mark: { type: "point", x: 0.5, y: 0.5 } });
  expect(pixel(image, image.width / 2, image.height / 2)).toEqual(RED);
});

test.each([
  [-800, RED],
  [-400, BLUE],
] as const)(
  "a close picture follows a negative scroll of %i across the viewport",
  async (offset, right) => {
    const wide =
      "<div style='width:1600px;height:600px;background:linear-gradient(90deg,red 50%,blue 50%)'></div>";
    const content = page(wide).replace("<html>", `<html dir='rtl' data-turp-scroll='${offset} 0'>`);
    const image = await draw(content, { part: "close", mark: { type: "point", x: 0.5, y: 0.5 } });
    expect([pixel(image, 100, 100), pixel(image, image.width - 100, 100)]).toEqual([RED, right]);
  },
);

const scrollPanel = `<div data-turp-scroll='0 600' style='overflow:auto;height:200px'>${panels}</div>`;
const markedPanel =
  "<div data-source='21' style='background:red;position:absolute;left:60px;top:40px;width:80px;height:40px'></div>";
const offsetFrame = (body: string) =>
  `<iframe sandbox style='position:absolute;left:100px;top:50px;border:4px solid;width:300px;height:300px' srcdoc="${body}"></iframe>`;

test.each([
  ["a closed shadow root", shadow("closed", scrollPanel)],
  ["a frame", framed(scrollPanel)],
  ["a nested shadow root", framed(shadow("closed", scrollPanel))],
])("the picture restores scrolling in %s", async (_name, content) => {
  expect(pixel(await draw(page(content)), 50, 50)).toEqual(RED);
});

test.each([
  ["an open shadow root", shadow("open", markedPanel), { x: [55, 144], y: [35, 84] }],
  ["a closed shadow root", shadow("closed", markedPanel), { x: [55, 144], y: [35, 84] }],
  ["a frame", offsetFrame(markedPanel), { x: [159, 248], y: [89, 138] }],
  [
    "a shadow root in a frame",
    offsetFrame(shadow("closed", markedPanel)),
    { x: [159, 248], y: [89, 138] },
  ],
] satisfies [string, string, ReturnType<typeof boundsOf>][])(
  "line marks in %s use picture coordinates",
  async (_name, content, expected) => {
    const image = await draw(page(content), { mark: { type: "lines", from: 21, to: 21 } });
    expect(boundsOf(image, MARK)).toEqual(expected);
  },
);

test("a line inside a scrolled shadow tree wins over the same line on its host", async () => {
  const panel =
    "<div style='position:relative;height:600px;overflow:auto' data-turp-scroll='0 600'><div style='height:1200px'></div><div data-source='21' style='position:absolute;left:60px;top:640px;width:80px;height:40px;background:red'></div></div>";
  const host = shadow("closed", panel).replace("<section>", "<section data-source='21'>");
  const image = await draw(page(host), { mark: { type: "lines", from: 21, to: 21 } });
  expect(boundsOf(image, MARK)).toEqual({ x: [55, 144], y: [35, 84] });
});

test("a close picture follows a negative vertical scroll", async () => {
  const tall =
    "<div style='width:800px;height:1200px;background:linear-gradient(red 50%,blue 50%)'></div>";
  const content = page(tall).replace(
    "<html>",
    "<html dir='rtl' style='writing-mode:vertical-rl' data-turp-scroll='0 -300'>",
  );
  const image = await draw(content, { part: "close", mark: { type: "point", x: 0.5, y: 0.5 } });
  expect([pixel(image, 100, 100), pixel(image, 100, image.height - 100)]).toEqual([RED, BLUE]);
});

test("a close picture around a point in a closed shadow root shows its element", async () => {
  const image = await draw(page(shadow("closed", block("red", 100, 100, 600, 40))), {
    part: "close",
    mark: { type: "point", x: 0.2, y: 0.2 },
  });
  expect(size(image).width).toEqual(1360);
});

test("an SVG can acquire its width through animation", async () => {
  const image = await draw(
    svg(
      "height='600'",
      "<animate attributeName='width' from='800' to='1000' dur='60s' fill='freeze'/>",
    ),
    { content: "svg", width: null, height: null },
  );
  expect(size(image)).toEqual({ width: 1000, height: 600 });
});

test("a scroll-driven animation ends at the end of its timeline", async () => {
  const content =
    turning("section", "animation:turn 60s both;animation-timeline:scroll()") +
    "<p style='height:850px'></p>";
  expect(pixel(await draw(page(content)), 50, 50)).toEqual(RED);
});

test.each([
  ["width='800' height='600'", "width", "800", "1000"],
  ["viewBox='0 0 800 600'", "viewBox", "0 0 800 600", "0 0 1000 600"],
])("an SVG gets its size from its settled %s", async (attributes, name, from, to) => {
  const content = svg(
    attributes,
    `<animate attributeName='${name}' from='${from}' to='${to}' dur='60s' fill='freeze'/>`,
  );
  const image = await draw(content, { content: "svg", width: null, height: null });
  expect(size(image)).toEqual({ width: 1000, height: 600 });
});

test("the close picture of a scrolled part shows what the owner saw", async () => {
  const content = page(
    `<div data-turp-scroll='0 600' style='overflow:auto;height:600px'>${panels}</div>`,
  );
  const image = await draw(content, { part: "close", mark: { type: "point", x: 0.5, y: 0.5 } });
  expect(pixel(image, image.width / 2, image.height / 2)).toEqual(RED);
});

test("a page that grows with the height of its picture is drawn to its end", async () => {
  const image = await draw(
    page(
      "<div class='grows'></div>",
      "<style>.grows{height:300px;background:red;transition:height 60s}" +
        "@media (min-height:200px){.grows{height:500px}}@media (min-height:400px){.grows{height:700px}}</style>",
    ),
    { height: null },
  );
  expect(size(image)).toEqual({ width: 800, height: 700 });
  expect(boundsOf(image, RED).y).toEqual([0, 699]);
});

test("a page that is always higher than its picture is as high as it is in the lowest one", async () => {
  const image = await draw(page("<div style='height:calc(100vh + 300px)'></div>"), {
    height: null,
  });
  expect(size(image)).toEqual({ width: 800, height: 301 });
});

const animated = (animation: string) =>
  `<rect width='100' height='100' fill='green'>${animation}</rect>`;
const turn = (rest: string) => `<animate attributeName='fill' from='blue' to='red' ${rest}/>`;

test.each([
  [
    "repeats for a time",
    turn("dur='1s' repeatCount='indefinite' repeatDur='3s' fill='freeze'"),
    RED,
  ],
  [
    "is stopped after its last turn",
    turn("dur='1s' repeatCount='indefinite' end='3s' fill='freeze'"),
    RED,
  ],
  ["takes two days", turn("dur='48h' fill='freeze'"), RED],
  ["starts late", turn("begin='2h' dur='1s' fill='freeze'"), RED],
  ["ends and goes back", turn("dur='60s'"), GREEN],
  ["is set for good", "<set attributeName='fill' to='red' begin='5s'/>", RED],
  ["repeats without end", turn("dur='1s' repeatCount='indefinite'"), GREEN],
  [
    "starts again after another without end",
    turn("id='a' begin='0s;b.end' dur='1s'") + turn("id='b' begin='a.end' dur='1s'"),
    GREEN,
  ],
])("an SVG part that %s is drawn as it stays", async (_name, animation, colour) => {
  const image = await draw(svg("width='800' height='600'", animated(animation)), {
    content: "svg",
  });
  expect(pixel(image, 50, 50)).toEqual(colour);
});

test("an SVG in a closed shadow root is drawn as it stays", async () => {
  const drawing = svg("width='200' height='200'", animated(turn("dur='60s' fill='freeze'")));
  expect(pixel(await draw(page(shadow("closed", drawing))), 50, 50)).toEqual(RED);
});

const plain = (colour: string) =>
  "data:image/svg+xml," +
  encodeURIComponent(
    svg("width='800' height='600'", "<rect width='800' height='600' fill='" + colour + "'/>"),
  );

test.each([
  [
    "a style for sharp screens",
    page(
      "",
      "<style>body{background:red}@media (min-resolution:2dppx){body{background:blue}}</style>",
    ),
  ],
  [
    "a picture for sharp screens",
    page(
      '<div style="height:600px;background:image-set(url(&quot;' +
        plain("red") +
        "&quot;) 1x,url(&quot;" +
        plain("blue") +
        '&quot;) 2x)"></div>',
    ),
  ],
])("the close picture does not take %s", async (_name, content) => {
  const mark = { type: "point", x: 0.5, y: 0.5 } as const;
  const whole = await draw(content, { mark });
  const close = await draw(content, { mark, part: "close" });
  expect(pixel(whole, 400, 300)).toEqual(RED);
  expect(pixel(close, close.width / 2, close.height / 2)).toEqual(RED);
});

test("the line stands around the area and covers none of it", async () => {
  const image = await draw(page(block("green", 80, 60, 160, 120)), {
    mark: { type: "area", x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
  });
  expect(size(image)).toEqual({ width: 800, height: 600 });
  expect(boundsOf(image, GREEN)).toEqual({ x: [80, 239], y: [60, 179] });
  expect(boundsOf(image, MARK)).toEqual({ x: [75, 244], y: [55, 184] });
});

test("a line around the whole version makes the picture larger instead of covering it", async () => {
  const image = await draw(page("<div style='height:600px;background:green'></div>"), {
    mark: { type: "area", x: 0, y: 0, width: 1, height: 1 },
  });
  const green = boundsOf(image, GREEN);
  expect([green.x[1] - green.x[0], green.y[1] - green.y[0]]).toEqual([799, 599]);
  expect(boundsOf(image, MARK).x[0]).toBeLessThan(green.x[0]);
});

test("the ring leaves its point free", async () => {
  const image = await draw(page(""), { mark: { type: "point", x: 0.5, y: 0.5 } });
  expect(pixel(image, 400, 300)).toEqual(WHITE);
  const { x, y } = boundsOf(image, MARK);
  expect([(x[0] + x[1] + 1) / 2, (y[0] + y[1] + 1) / 2]).toEqual([400, 300]);
});

test("the close picture shows the area in twice the pixels with room around it", async () => {
  const image = await draw(page(block("green", 200, 150, 400, 300)), {
    part: "close",
    mark: { type: "area", x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
  });
  const { x, y } = boundsOf(image, GREEN);
  expect([x[1] - x[0] + 1, y[1] - y[0] + 1]).toEqual([800, 600]);
  expect(x[0]).toBeGreaterThan(40);
  expect(size(image).width).toBeLessThan(1600);
});

const pointOn = async (content: string, x: number, y: number) =>
  draw(page(content), { part: "close", mark: { type: "point", x: x / 800, y: y / 600 } });

const rowStyle = "position:absolute;left:100px;top:100px;width:600px;height:80px";
const row = (content: string) => `<div style='${rowStyle}' data-source='4-6'>${content}</div>`;

test.each([
  ["a hidden sibling", row("") + "<p hidden data-source='5'>Hidden</p>"],
  ["a hidden child", row("<p style='display:none' data-source='5'>Hidden</p>")],
  [
    "a boxless parent",
    "<div style='display:contents' data-source='5'>" +
      block("blue", 100, 100, 200, 30) +
      block("blue", 500, 140, 200, 40) +
      "</div>",
  ],
])("line marks use rendered boxes with %s", async (_name, content) => {
  const image = await draw(page(content), { mark: { type: "lines", from: 5, to: 5 } });
  expect(boundsOf(image, MARK)).toEqual({ x: [95, 704], y: [95, 184] });
});

test.each([
  [
    "text without its own element box",
    row("<span style='display:contents'>sample text</span>"),
    125,
    109,
  ],
  [
    "an image map",
    row(
      "<img width='600' height='80' usemap='#a' src='" +
        plain("red") +
        "'><map name='a'><area shape='rect' coords='0,0,600,80' href='#'></map>",
    ),
    120,
    110,
  ],
  [
    "a pseudo-element",
    "<style>div::before{display:block;content:'test';width:40px;height:40px}</style>" + row(""),
    125,
    105,
  ],
  [
    "a list marker",
    `<ul><li style='${rowStyle};list-style-position:inside;padding-left:40px;box-sizing:border-box'>item</li></ul>`,
    145,
    109,
  ],
  [
    "a first letter",
    "<style>div{text-indent:40px}div::first-letter{font-size:40px}</style>" + row("A word"),
    152,
    121,
  ],
  [
    "a frame's body",
    `<iframe style='border:0;${rowStyle}' srcdoc='<body style=height:100vh></body>'></iframe>`,
    180,
    120,
  ],
  [
    "a frame's root",
    `<iframe style='border:0;${rowStyle}' srcdoc='<!doctype html>'></iframe>`,
    180,
    120,
  ],
])("a point on %s shows the enclosing element", async (_name, content, x, y) => {
  expect((await pointOn(content, x, y)).width).toBe(1360);
});

test("a point with no enclosing element box shows just its surroundings", async () => {
  expect((await pointOn("<span style='display:contents'>sample text</span>", 25, 9)).width).toBe(
    800,
  );
});

test("the close picture of a point shows the element that stands there", async () => {
  const image = await draw(page(block("green", 100, 100, 600, 40)), {
    part: "close",
    mark: { type: "point", x: 0.2, y: 0.2 },
  });
  const { x } = boundsOf(image, GREEN);
  expect(x[1] - x[0] + 1).toBe(1200);
});

test("a close picture is at least 400 x 300 px of the page and stays inside it", async () => {
  const image = await draw(page(block("green", 0, 0, 10, 10)), {
    part: "close",
    mark: { type: "point", x: 0.05, y: 0.05 },
  });
  expect(size(image)).toEqual({ width: 800, height: 600 });
  expect(boundsOf(image, GREEN)).toEqual({ x: [0, 19], y: [0, 19] });
});

const report = page(
  "<div data-source='10-20' style='padding:50px'>" +
    [
      ["10", "red"],
      ["12", "green"],
      ["13", "blue"],
    ]
      .map(
        ([line, colour]) =>
          "<p data-source='" +
          line +
          "' style='margin:0 0 20px;height:20px;background:" +
          colour +
          "'></p>",
      )
      .join("") +
    "</div>",
);

test("the line stands around the innermost blocks that have the lines", async () => {
  const image = await draw(report, { height: null, mark: { type: "lines", from: 12, to: 13 } });
  expect(boundsOf(image, GREEN).y).toEqual([90, 109]);
  expect(boundsOf(image, BLUE).y).toEqual([130, 149]);
  expect(boundsOf(image, MARK)).toEqual({ x: [45, 754], y: [85, 154] });
});

test("a line that only the outer block has marks the outer block", async () => {
  const image = await draw(report, { height: null, mark: { type: "lines", from: 11, to: 11 } });
  const { x } = boundsOf(image, MARK);
  expect(x[1] - x[0]).toBeGreaterThan(800);
});

test("lines that stand nowhere cannot be drawn", async () => {
  const { message } = await answerTo(
    encodeDraw(report, { mark: { type: "lines", from: 90, to: 91 } }),
  );
  expect(message).toMatchObject({ kind: "error", id: 1, code: "failed" });
});

test("a picture without a size is drawn in its own", async () => {
  const data = new Uint8Array(30 * 20 * 4).fill(255);
  for (let at = 0; at < data.length; at += 4) data.set(BLUE, at);
  const image = await draw(await encodePng({ width: 30, height: 20, data }), {
    content: "image",
    width: null,
    height: null,
  });
  expect(size(image)).toEqual({ width: 30, height: 20 });
  expect(boundsOf(image, BLUE)).toEqual({ x: [0, 29], y: [0, 19] });
});

test.each([
  ["width='40' height='30'", null, { width: 40, height: 30 }],
  ["viewBox='0 0 40 30'", null, { width: 40, height: 30 }],
  ["width='80' viewBox='0 0 40 30'", null, { width: 80, height: 60 }],
  ["width='40' height='30'", 120, { width: 120, height: 90 }],
])("an SVG with %s and the width %p fills its picture", async (attributes, width, expected) => {
  const image = await draw(svg(attributes), { content: "svg", width, height: null });
  expect(size(image)).toEqual(expected);
  expect(boundsOf(image, BLUE)).toEqual({
    x: [0, expected.width - 1],
    y: [0, expected.height - 1],
  });
});

test("the close picture of a point in an SVG shows its element", async () => {
  const bar = "<rect x='50' y='50' width='600' height='40' fill='blue'/>";
  const image = await draw(svg("width='800' height='600'", bar), {
    content: "svg",
    part: "close",
    mark: { type: "point", x: 0.1, y: 0.1 },
  });
  const { x } = boundsOf(image, BLUE);
  expect(x[1] - x[0] + 1).toBe(1200);
});

test.each(["image", "svg"] as const)("a broken %s cannot be drawn", async (content) => {
  const { message } = await answerTo(encodeDraw("<svg", { content, width: null, height: null }));
  expect(message).toMatchObject({ kind: "error", id: 1, code: "failed" });
});

test("a page without a width is invalid", async () => {
  const { message } = await answerTo(encodeDraw(page(""), { width: null }));
  expect(message).toMatchObject({ kind: "error", id: 1, code: "invalid" });
});
