import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import { encodeMessage, type ServerMessage } from "../src/screens/messages.ts";
import { repeatUntil } from "../src/shared/async.ts";
import { startMcpHarness, useMcpHarness } from "../tests/mcpHarness.ts";
import { connectPeer, type Peer, serveScreens, takeTab } from "./screens-peer.ts";

const harness = useMcpHarness({ name: "asks" });
let stop: (() => void) | undefined;
let site: Bun.Server<undefined>;
let frames: Bun.Server<undefined>;
let release = Promise.withResolvers<void>();

const PAGE = `<!doctype html><title>Asks</title><meta charset="utf-8">
<p id="out"></p>
<script>
  const say = (text) => { document.getElementById("out").textContent = text; };
  addEventListener("input", (event) => { document.body.dataset.input = event.target.id; });
  addEventListener("change", (event) => { document.body.dataset.change = event.target.id; });
</script>
<button id="alert" onclick="alert('Careful'); say('alerted')">Alert</button>
<button id="confirm" onclick="say(String(confirm('Sure?')))">Confirm</button>
<button id="prompt" onclick="say(String(prompt('Name?', 'Ada')))">Prompt</button>
<button id="leave" onclick="onbeforeunload = (event) => event.preventDefault()">Ask to stay</button>
<input id="file" type="file" accept="image/png,.txt" oncancel="say('cancelled')">
<input id="files" type="file" multiple>
<input id="folder" type="file" webkitdirectory>
<select id="list"><option>None</option><optgroup label="Fruit"><option value="a">Apple</option>
<option value="b" disabled>Banana</option></optgroup><option hidden>Hidden</option><option value="c">Cherry</option></select>
<button id="show" onclick="document.getElementById('date').showPicker()">Pick a day</button>
<input id="date" type="date" value="2026-12-26" min="2026-12-01" max="2026-12-31">
<input id="colour" type="color" value="#1a5fb4">
<button id="camera" onclick="navigator.mediaDevices.getUserMedia({video:true,audio:true}).then(()=>say('camera'),(e)=>say(e.name))">Camera</button>
<button id="screen" onclick="navigator.mediaDevices.getDisplayMedia({preferCurrentTab:true}).then(()=>say('screen'),(e)=>say(e.name))">Screen</button>
<button id="place" onclick="navigator.geolocation.getCurrentPosition(()=>say('place'),(e)=>say('code '+e.code))">Place</button>
<button id="notify" onclick="Notification.requestPermission().then(say)">Notify</button>
<button id="passkey" onclick="window.asking = new AbortController(); navigator.credentials.get({signal: asking.signal, publicKey:{challenge:new Uint8Array(16), userVerification:'discouraged'}}).catch((e)=>say(e.name))">Passkey</button>
<a id="app" href="foo-app://open/1">App</a>
<a id="app-tab" href="foo-app://open/2" target="_blank">App in a tab</a>
<button id="app-open" onclick="window.open('foo-app://open/3')">App by script</button>
<button id="app-here" onclick="location.href = 'foo-app://open/4'">App here</button>
<a id="app-sent" href="/to-app">App by the server</a>
<button id="print" onclick="document.title = 'Bill 7/2026'; print(); say('printed')">Print</button>
<a id="slow" href="/slow">Slow file</a>
<a id="quick" href="/quick">Quick file</a>
<a id="quick-tab" href="/quick" target="_blank">Quick file in a tab</a>`;

const GREETING = `<title>Greeting</title><script>alert("Welcome")</script>`;

const FRAMES = new Map([
  ["/greeting", GREETING],
  ["/red", '<body style="background: #ff0000">'],
]);

const attachment = (name: string) => ({
  "content-type": "application/octet-stream",
  "content-disposition": `attachment; filename="${name}"`,
});

beforeAll(async () => {
  frames = Bun.serve({
    hostname: "127.0.0.2",
    port: 0,
    fetch: (request) =>
      new Response(FRAMES.get(new URL(request.url).pathname) ?? PAGE, {
        headers: { "content-type": "text/html" },
      }),
  });
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/greeting")
        return new Response(GREETING, {
          headers: { "content-type": "text/html" },
        });
      if (pathname === "/quick")
        return new Response("quick bytes", { headers: attachment("quick.bin") });
      if (pathname === "/slow") {
        const { promise } = release;
        const bytes = request.headers.get("cookie")?.includes("big") ? 16_384 : 4096;
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new Uint8Array(bytes));
              await promise;
              controller.enqueue(new Uint8Array(bytes));
              controller.close();
            },
          }),
          { headers: { ...attachment("slow.bin"), "cache-control": "no-store" } },
        );
      }
      if (pathname === "/to-app")
        return new Response(null, { status: 302, headers: { location: "foo-app://open/5" } });
      if (pathname === "/framed")
        return new Response(
          `<title>Framed</title><iframe src="http://127.0.0.2:${frames.port}/" width="900" height="600"></iframe>`,
          { headers: { "content-type": "text/html" } },
        );
      return new Response(PAGE, { headers: { "content-type": "text/html" } });
    },
  });
  stop = await serveScreens(harness);
});

afterAll(async () => {
  release.resolve();
  stop?.();
  await site.stop(true);
  await frames.stop(true);
});

async function open(route = "") {
  const address = site.url.href + route;
  const target = await harness.deps.manager.openTab("stdio", "agents", "agent", { address });
  const { page, id: tab } = target;
  await page.goto(address);
  const peer = await connectPeer(harness);
  const said = (text: string) =>
    page.waitForFunction((wanted) => document.getElementById("out")?.textContent === wanted, text);
  return { target, page, tab, peer, said, take: (id = 1) => takeTab(peer, tab, id) };
}

async function framed() {
  const opened = await open("framed");
  const { page } = opened;
  const frame = page.frameLocator("iframe");
  const body = frame.locator("body");
  await body.evaluate((element) =>
    addEventListener("mousemove", () => element.setAttribute("data-reached", ""), { once: true }),
  );
  await repeatUntil(
    async () => {
      await page.mouse.move(300 + Math.random() * 100, 300);
      return (await body.getAttribute("data-reached")) === null ? undefined : true;
    },
    { delayMs: () => 50, giveUp: () => false },
  );
  return { ...opened, frame };
}

type Asks = Extract<ServerMessage, { kind: "asks" }>;
type AskType = Asks["asks"]["type"];

async function asked<Type extends AskType>(peer: Peer, tab: string, type: Type) {
  const message = await peer.next(
    (m) => m.kind === "asks" && m.tab === tab && m.asks.type === type,
  );
  if (message.kind !== "asks" || message.asks.type !== type) throw new Error("No ask");
  return message;
}

const over = (peer: Peer, ask: number) => peer.next((m) => m.kind === "asked" && m.ask === ask);

async function downloaded(
  peer: Peer,
  tab: string,
  state: Extract<ServerMessage, { kind: "download" }>["state"],
) {
  const message = await peer.next(
    (m) => m.kind === "download" && m.state === state && m.tab === tab,
  );
  if (message.kind !== "download") throw new Error("No download");
  return message;
}

test.each(["page.waitForEvent('popup')", "context.waitForEvent('page')"])(
  "a script gets a new page of its own from %s",
  async (waits) => {
    const { tab } = await open();
    const code = `const [popup] = await Promise.all([
      ${waits},
      page.evaluate(() => void window.open("/")),
    ]);
    await popup.waitForLoadState();
    return popup.title();`;
    expect(await harness.ok("run_script", { tab, code })).toContain("Asks");
  },
);

test("a dialog is answered by the owner alone and told as over before the confirmation", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  void page.click("#confirm").catch(() => undefined);
  const { ask, asks } = await asked(peer, tab, "dialog");
  expect(asks).toEqual({ type: "dialog", dialog: "confirm", message: "Sure?", value: "" });
  expect((await harness.call("dialog", { tab, action: "dismiss" })).text).toMatch(/owner has/i);
  const answer = { type: "dialog", accept: true, text: null } as const;
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer });
  expect(await peer.next((m) => m.kind === "asked" || m.kind === "done")).toEqual({
    kind: "asked",
    tab,
    ask,
  });
  expect(await peer.done(2)).toEqual({ kind: "done", id: 2, to: "answer" });
  await said("true");
});

test("a prompt gets the owner's text", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  void page.click("#prompt").catch(() => undefined);
  const { ask, asks } = await asked(peer, tab, "dialog");
  expect(asks).toMatchObject({ dialog: "prompt", message: "Name?", value: "Ada" });
  const answer = { type: "dialog", accept: true, text: "Grace" } as const;
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer });
  await peer.done(2);
  await said("Grace");
});

test("leaving a page that asks to stay is the owner's decision", async () => {
  const { page, tab, peer, take } = await open();
  await page.click("#leave");
  const hold = await take();
  peer.send({ kind: "go", id: 2, tab, hold, to: "reload" });
  const { ask, asks } = await asked(peer, tab, "dialog");
  expect(asks).toMatchObject({ dialog: "beforeunload" });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "go" });
  const loaded = page.waitForEvent("load");
  const answer = { type: "dialog", accept: true, text: null } as const;
  peer.send({ kind: "answer", id: 3, tab, hold, ask, answer });
  await peer.done(3);
  await loaded;
});

test("a press that opens a dialog is confirmed while the dialog is open", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  peer.send({ kind: "watch", id: 2, tab, view: 1, surface: "page", format: "jpeg", width: null });
  const picture = await peer.next((m) => m.kind === "picture");
  if (picture.kind !== "picture") throw new Error("No picture");
  const box = await page.locator("#alert").boundingBox();
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  if (!box) throw new Error("No button");
  const pointer = {
    type: "pointer",
    x: (box.x + 5) / size.width,
    y: (box.y + 5) / size.height,
    button: "left",
    clicks: 1,
  } as const;
  const input = { kind: "input", tab, hold, document: picture.document, surface: "page" } as const;
  peer.send({ ...input, id: 3, number: 1, action: { ...pointer, phase: "down", modifiers: [] } });
  peer.send({ ...input, id: 4, number: 2, action: { ...pointer, phase: "up", modifiers: [] } });
  const { ask } = await asked(peer, tab, "dialog");
  expect(await peer.done(4)).toMatchObject({ kind: "done", to: "input" });
  const key = { type: "key", phase: "down", key: "a", code: "KeyA", repeat: false } as const;
  peer.send({ ...input, id: 5, number: 3, action: { ...key, modifiers: [] } });
  expect(await peer.done(5)).toMatchObject({ kind: "error", id: 5, code: "stale" });
  const answer = { type: "dialog", accept: true, text: null } as const;
  peer.send({ kind: "answer", id: 6, tab, hold, ask, answer });
  await peer.done(6);
  await said("alerted");
});

test("the owner can take a tab whose page waits at a dialog, answer it and give it back", async () => {
  const { page, tab, peer, take, said } = await open();
  await harness.call("click", { tab, target: "#confirm" });
  const { ask } = await asked(peer, tab, "dialog");
  const hold = await take();
  const answer = { type: "dialog", accept: false, text: null } as const;
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer });
  await peer.done(2);
  await said("false");
  void page.click("#alert").catch(() => undefined);
  const next = await asked(peer, tab, "dialog");
  peer.send({ kind: "give", id: 3, tab });
  expect(await peer.done(3)).toMatchObject({ kind: "done", to: "give" });
  expect(await harness.ok("dialog", { tab, action: "accept" })).toContain("Accepted");
  await over(peer, next.ask);
});

test("an answer for a dialog that is over does not reach the next one", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  void page.click("#confirm").catch(() => undefined);
  const first = await asked(peer, tab, "dialog");
  const answer = { type: "dialog", accept: true, text: null } as const;
  peer.send({ kind: "answer", id: 2, tab, hold, ask: first.ask, answer });
  await peer.done(2);
  await said("true");
  void page.click("#confirm").catch(() => undefined);
  const second = await asked(peer, tab, "dialog");
  peer.send({ kind: "answer", id: 3, tab, hold, ask: first.ask, answer });
  expect(await peer.done(3)).toMatchObject({ kind: "error", id: 3, code: "stale" });
  expect(harness.deps.manager.getTab(tab).dialog?.message).toBe("Sure?");
  peer.send({ kind: "answer", id: 4, tab, hold, ask: second.ask, answer });
  await peer.done(4);
});

test("nobody answers over the socket while the agents have the tab", async () => {
  const { page, tab, peer } = await open();
  void page.click("#confirm").catch(() => undefined);
  const { ask } = await asked(peer, tab, "dialog");
  const answer = { type: "dialog", accept: true, text: null } as const;
  peer.send({ kind: "answer", id: 1, tab, hold: 1, ask, answer });
  expect(await peer.done(1)).toMatchObject({ kind: "error", id: 1, code: "stale" });
  await harness.ok("dialog", { tab, action: "accept" });
  await over(peer, ask);
});

test("an answer of another kind than the question is invalid and leaves it open", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  void page.click("#confirm").catch(() => undefined);
  const { ask } = await asked(peer, tab, "dialog");
  peer.send({
    kind: "answer",
    id: 2,
    tab,
    hold,
    ask,
    answer: { type: "colour", value: "#000000" },
  });
  expect(await peer.done(2)).toMatchObject({ kind: "error", code: "invalid" });
  const answer = { type: "dialog", accept: true, text: null } as const;
  peer.send({ kind: "answer", id: 3, tab, hold, ask, answer });
  await peer.done(3);
  await said("true");
});

const chosen = (id: string) => {
  const field = document.getElementById(id);
  return field instanceof HTMLInputElement
    ? Promise.all([...(field.files ?? [])].map(async (f) => [f.name, await f.text()]))
    : [];
};

const filesOf = (field: Element) =>
  field instanceof HTMLInputElement ? [...(field.files ?? [])].map(({ name }) => name) : [];

test("a file goes to the site under its own name with its own bytes", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.click("#file");
  const { ask, asks } = await asked(peer, tab, "file");
  expect(asks).toEqual({
    type: "file",
    accept: ["image/png", ".txt"],
    multiple: false,
    folder: false,
  });
  const file = path.join(harness.workDir, "photo 1.txt");
  await writeFile(file, "photo bytes");
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "file", paths: [file] } });
  expect(await over(peer, ask)).toMatchObject({ kind: "asked" });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "answer" });
  expect(await page.evaluate(chosen, "file")).toEqual([["photo 1.txt", "photo bytes"]]);
});

test("a folder is given with the files in it", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.click("#folder");
  const { ask, asks } = await asked(peer, tab, "file");
  expect(asks).toMatchObject({ folder: true });
  const folder = path.join(harness.workDir, "pictures");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "one.txt"), "one");
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "file", paths: [folder] } });
  expect(await peer.done(2)).toMatchObject({ kind: "done" });
  expect(await page.evaluate(chosen, "folder")).toEqual([["one.txt", "one"]]);
});

test("choosing no file is told to the page as cancelled", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  await page.click("#file");
  const { ask } = await asked(peer, tab, "file");
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "file", paths: [] } });
  await peer.done(2);
  await said("cancelled");
});

test("two files for a field that takes one are invalid", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.click("#file");
  const { ask } = await asked(peer, tab, "file");
  const paths = ["/a.txt", "/b.txt"];
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "file", paths } });
  expect(await peer.done(2)).toMatchObject({ kind: "error", code: "invalid" });
});

test("an agent that attaches the file ends the question", async () => {
  const { page, tab, peer } = await open();
  await page.click("#files");
  const { ask } = await asked(peer, tab, "file");
  const file = path.join(harness.workDir, "attached.txt");
  await writeFile(file, "attached");
  await page.setInputFiles("#files", file);
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
});

async function choose(name: string) {
  const file = path.join(harness.workDir, name);
  await writeFile(file, name);
  return { type: "file" as const, paths: [file] };
}

test("a script that answers the chooser at once ends the question", async () => {
  const { tab, peer } = await open();
  const { paths } = await choose("at-once.txt");
  const code = `page.on("filechooser", (chooser) => chooser.setFiles(${JSON.stringify(paths)}));
    await page.click("#file"); await page.waitForFunction(() => document.body.dataset.change);`;
  await harness.ok("run_script", { tab, code });
  const { ask } = await asked(peer, tab, "file");
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
});

const FILE_ENDS = {
  "its field is taken off the page": (page) =>
    page.locator("#file").evaluate((field) => field.remove()),
  "its page loads again": async (page) => void (await page.reload()),
} satisfies { [end: string]: (page: Page) => Promise<void> };

test.each(Object.entries(FILE_ENDS))("a file question ends when %s", async (_end, change) => {
  const { page, tab, peer } = await open();
  await page.click("#file");
  const { ask } = await asked(peer, tab, "file");
  await change(page);
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
  const late = await connectPeer(harness);
  late.send({ kind: "forget", id: 1, question: "none" });
  await late.done(1);
  expect(late.seen.filter((m) => m.kind === "asks" && m.ask === ask)).toEqual([]);
});

test.each([
  ["goes to another page", (frame: Element) => frame.setAttribute("src", "/greeting-later")],
  ["is taken off the page", (frame: Element) => frame.remove()],
] as const)("a file question ends when its frame %s", async (_end, change) => {
  const { page, tab, peer, frame } = await framed();
  await frame.locator("#file").click();
  const { ask } = await asked(peer, tab, "file");
  await page.locator("iframe").evaluate(change);
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
});

test("a file question ends when another frame of the tab opens one", async () => {
  const { page, tab, peer, take, frame } = await framed();
  const hold = await take();
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("afterbegin", '<input id="outside" type="file">');
  });
  await page.click("#outside");
  const { ask } = await asked(peer, tab, "file");
  await frame.locator("#file").click();
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
  const next = await peer.next((m) => m.kind === "asks" && m.ask > ask);
  if (next.kind !== "asks") throw new Error("No ask");
  const answer = await choose("second.txt");
  peer.send({ kind: "answer", id: 2, tab, hold, ask: next.ask, answer });
  expect(await peer.done(2)).toMatchObject({ kind: "done" });
  expect(await frame.locator("#file").evaluate(filesOf)).toEqual(["second.txt"]);
});

const OTHER_USES = {
  "clicked a date": (page) => page.click("#date"),
  "chose from a list": async (page) => void (await page.selectOption("#list", "a")),
  "reached another file field with Tab and pressed a key there": async (page) => {
    await page.keyboard.press("Tab");
    await page.keyboard.press("Control+a");
  },
  "typed into a text": async (page) => {
    await page.click("#note");
    await page.keyboard.type("text");
  },
  "left the next field before letting go of Tab": async (page) => {
    await page.keyboard.down("Tab");
    await page.click("#place");
    await page.keyboard.up("Tab");
  },
  "clicked a button and came back to the field": async (page) => {
    await page.click("#place");
    await page.focus("#file");
    await page.keyboard.press("ArrowRight");
  },
  "saw the page change its address within itself": (page) =>
    page.evaluate(() => history.pushState(null, "", "?later")),
  "saw the page disable the field": (page) =>
    page.locator("#file").evaluate((field) => field.setAttribute("disabled", "")),
} satisfies { [use: string]: (page: Page) => Promise<void> };

test.each(Object.entries(OTHER_USES))(
  "a file goes to the field that asked after the owner %s",
  async (_use, use) => {
    const { page, tab, peer, take } = await open();
    const hold = await take();
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<input id="note">');
    });
    await page.click("#file");
    const { ask } = await asked(peer, tab, "file");
    await use(page);
    await Bun.sleep(300);
    const answer = await choose("asked.txt");
    peer.send({ kind: "answer", id: 2, tab, hold, ask, answer });
    expect(await peer.done(2)).toMatchObject({ kind: "done" });
    expect(await page.locator("#file").evaluate(filesOf)).toEqual(["asked.txt"]);
  },
);

test("a file goes to the field a button asked for after Tab reached that field", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.evaluate(() => {
    const field = document.getElementById("file");
    const button = Object.assign(document.createElement("button"), { id: "attach" });
    button.addEventListener("click", () => {
      if (field instanceof HTMLInputElement) field.showPicker();
    });
    field?.before(button);
  });
  await page.click("#attach");
  const { ask } = await asked(peer, tab, "file");
  await page.keyboard.press("Tab");
  await Bun.sleep(300);
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: await choose("button.txt") });
  expect(await peer.done(2)).toMatchObject({ kind: "done" });
  expect(await page.locator("#file").evaluate(filesOf)).toEqual(["button.txt"]);
});

test("a file goes to the field that asked after the owner used a field in another frame", async () => {
  const { page, tab, peer, take, frame } = await framed();
  const hold = await take();
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("afterbegin", '<input id="outside" type="file">');
  });
  await page.click("#outside");
  const { ask } = await asked(peer, tab, "file");
  await frame.locator("#date").click();
  await Bun.sleep(300);
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: await choose("outside.txt") });
  expect(await peer.done(2)).toMatchObject({ kind: "done" });
  expect(await page.locator("#outside").evaluate(filesOf)).toEqual(["outside.txt"]);
});

test("a file does not reach a field that left the page just before the answer", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.click("#file");
  const { ask } = await asked(peer, tab, "file");
  const file = path.join(harness.workDir, "late.txt");
  await writeFile(file, "late");
  const field = await page.evaluateHandle(() => {
    const input = document.getElementById("file");
    input?.remove();
    return input;
  });
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "file", paths: [file] } });
  expect(await peer.done(2)).toMatchObject({ kind: "error", code: "stale" });
  expect(
    await field.evaluate((input) =>
      input instanceof HTMLInputElement ? input.files?.length : undefined,
    ),
  ).toBe(0);
});

test("a file does not reach a field of a component that was replaced before the answer", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.evaluate(() => {
    const root = document.createElement("div").attachShadow({ mode: "open" });
    root.innerHTML = '<input type="file">';
    const button = Object.assign(document.createElement("button"), { id: "attach" });
    button.addEventListener("click", () => root.querySelector("input")?.click());
    document.body.append(root.host, button);
  });
  await page.click("#attach");
  const { ask } = await asked(peer, tab, "file");
  const file = path.join(harness.workDir, "component.txt");
  await writeFile(file, "component");
  const field = await page.evaluateHandle(() => {
    const input = document.querySelector("#attach")?.previousElementSibling?.shadowRoot?.firstChild;
    input?.replaceWith(input.cloneNode());
    return input;
  });
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "file", paths: [file] } });
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
  expect(await peer.done(2)).toMatchObject({ kind: "error", code: "stale" });
  expect(
    await field.evaluate((input) =>
      input instanceof HTMLInputElement ? input.files?.length : undefined,
    ),
  ).toBe(0);
});

test("a file question of a field that never stood in the page takes its file", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "attach";
    button.addEventListener("click", () => {
      const field = Object.assign(document.createElement("input"), { type: "file" });
      field.addEventListener("change", () => {
        const out = document.getElementById("out");
        if (out) out.textContent = field.files?.[0]?.name ?? "";
      });
      field.click();
    });
    document.body.append(button);
  });
  await page.click("#attach");
  const { ask } = await asked(peer, tab, "file");
  await Bun.sleep(500);
  const file = path.join(harness.workDir, "free.txt");
  await writeFile(file, "free");
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "file", paths: [file] } });
  expect(await peer.done(2)).toMatchObject({ kind: "done" });
  await said("free.txt");
});

test("a field that stands in the page only for its own click takes its file", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  await page.evaluate(() => {
    const button = Object.assign(document.createElement("button"), { id: "attach" });
    button.addEventListener("click", () => {
      const field = Object.assign(document.createElement("input"), { type: "file" });
      field.addEventListener("change", () => {
        const out = document.getElementById("out");
        if (out) out.textContent = field.files?.[0]?.name ?? "";
      });
      document.body.append(field);
      field.click();
      field.remove();
    });
    document.body.append(button);
  });
  await page.click("#attach");
  const { ask } = await asked(peer, tab, "file");
  await Bun.sleep(500);
  const file = path.join(harness.workDir, "brief.txt");
  await writeFile(file, "brief");
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "file", paths: [file] } });
  expect(await peer.done(2)).toMatchObject({ kind: "done" });
  await said("brief.txt");
});

test("a list whose options were replaced ends with the answer that comes too late", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.click("#list");
  const { ask } = await asked(peer, tab, "list");
  await page.evaluate(() => {
    const list = document.getElementById("list");
    if (list) list.innerHTML = "<option>Other</option>";
  });
  peer.send({ kind: "answer", id: 2, tab, hold, ask, answer: { type: "list", chosen: [3] } });
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
  expect(await peer.done(2)).toMatchObject({ kind: "error", code: "stale" });
});

test("a dialog that comes while a picker is open is answered first, then the picker", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  await page.click("#date");
  const date = await asked(peer, tab, "date");
  await page.evaluate(() => {
    setTimeout(() => document.getElementById("confirm")?.click());
  });
  const dialog = await asked(peer, tab, "dialog");
  const day = { type: "date", value: "2026-12-05" } as const;
  peer.send({ kind: "answer", id: 2, tab, hold, ask: date.ask, answer: day });
  expect(await peer.done(2)).toMatchObject({ kind: "error", id: 2, code: "stale" });
  const accepted = { type: "dialog", accept: true, text: null } as const;
  peer.send({ kind: "answer", id: 3, tab, hold, ask: dialog.ask, answer: accepted });
  expect(await peer.done(3)).toEqual({ kind: "done", to: "answer", id: 3 });
  await said("true");
  peer.send({ kind: "answer", id: 4, tab, hold, ask: date.ask, answer: day });
  expect(await peer.done(4)).toEqual({ kind: "done", to: "answer", id: 4 });
  expect(await page.locator("#date").inputValue()).toBe("2026-12-05");
});

test.each([
  ["begins to listen", null, { kind: "listen", on: true }],
  ["listens no more", { kind: "listen", on: true }, { kind: "listen", on: false }],
  ["takes the tab", null, { kind: "take" }],
  ["gives the tab back", { kind: "take" }, { kind: "give" }],
  ["makes the tab secret", null, { kind: "secret" }],
] as const)(
  "a page that waits at a dialog is shown when Turp %s first",
  async (_, before, first) => {
    const { page, tab, peer } = await open();
    if (before) {
      peer.send({ ...before, id: 1, tab });
      expect(await peer.done(1)).toMatchObject({ kind: "done" });
    }
    void page.click("#confirm").catch(() => undefined);
    await asked(peer, tab, "dialog");

    peer.send({ ...first, id: 2, tab });
    peer.send({ kind: "watch", id: 3, view: 1, tab, surface: "page", format: "jpeg", width: 380 });

    expect(await peer.next((m) => m.kind === "picture")).toMatchObject({ tab, whole: true });
  },
);

test("a page that asks about the size it is given is shown", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.evaluate(() => addEventListener("resize", () => void confirm("Wider?")));
  peer.send({ kind: "fit", id: 2, tab, hold, size: { width: 520, height: 400 } });
  await asked(peer, tab, "dialog");

  peer.send({ kind: "watch", id: 3, view: 1, tab, surface: "page", format: "jpeg", width: 380 });

  expect(await peer.next((m) => m.kind === "picture")).toMatchObject({ tab, whole: true });
});

test("the answer to a dialog passes a request that the dialog holds up", async () => {
  const { page, tab, peer, take, said } = await open();
  const hold = await take();
  void page.click("#confirm").catch(() => undefined);
  const { ask } = await asked(peer, tab, "dialog");
  peer.send({ kind: "listen", id: 2, tab, on: true });
  await Bun.sleep(300);
  const answer = { type: "dialog", accept: true, text: null } as const;
  peer.send({ kind: "answer", id: 3, tab, hold, ask, answer });
  expect(await peer.done(3)).toEqual({ kind: "done", to: "answer", id: 3 });
  await said("true");
});

test("a choice from a list changes the page as a click would", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.click("#list");
  const { ask, asks } = await asked(peer, tab, "list");
  const option = { group: null, disabled: false, chosen: false };
  expect(asks).toEqual({
    type: "list",
    multiple: false,
    options: [
      { ...option, label: "None", chosen: true },
      { ...option, label: "Apple", group: "Fruit" },
      { ...option, label: "Banana", group: "Fruit", disabled: true },
      { ...option, label: "Cherry" },
    ],
  });
  const answer = (id: number, position: number) =>
    peer.send({ kind: "answer", id, tab, hold, ask, answer: { type: "list", chosen: [position] } });
  answer(2, 2);
  expect(await peer.done(2)).toMatchObject({ kind: "error", code: "invalid" });
  answer(3, 3);
  expect(await over(peer, ask)).toMatchObject({ kind: "asked" });
  expect(await peer.done(3)).toMatchObject({ kind: "done" });
  expect(
    await page.evaluate(() => {
      const list = document.getElementById("list");
      return [list instanceof HTMLSelectElement && list.value, { ...document.body.dataset }];
    }),
  ).toEqual(["c", { input: "list", change: "list" }]);
});

test("the keyboard opens a list too", async () => {
  const { page, tab, peer } = await open();
  await page.focus("#list");
  await page.keyboard.press("Alt+ArrowDown");
  expect((await asked(peer, tab, "list")).asks.type).toBe("list");
});

test("a date is taken within its limits and by the button of the page", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.click("#show");
  const { ask, asks } = await asked(peer, tab, "date");
  expect(asks).toEqual({
    type: "date",
    field: "date",
    value: "2026-12-26",
    min: "2026-12-01",
    max: "2026-12-31",
  });
  const answer = (id: number, value: string) =>
    peer.send({ kind: "answer", id, tab, hold, ask, answer: { type: "date", value } });
  answer(2, "2027-01-01");
  expect(await peer.done(2)).toMatchObject({ kind: "error", code: "invalid" });
  answer(3, "2026-12-24");
  await peer.done(3);
  expect(await page.inputValue("#date")).toBe("2026-12-24");
});

test("a colour is taken", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  await page.click("#colour");
  const { ask, asks } = await asked(peer, tab, "colour");
  expect(asks).toEqual({ type: "colour", value: "#1a5fb4" });
  peer.send({
    kind: "answer",
    id: 2,
    tab,
    hold,
    ask,
    answer: { type: "colour", value: "#ff0000" },
  });
  await peer.done(2);
  expect(await page.inputValue("#colour")).toBe("#ff0000");
});

test("a choice ends when another field is used", async () => {
  const { page, tab, peer } = await open();
  await page.click("#colour");
  const { ask } = await asked(peer, tab, "colour");
  await page.click("#date");
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
});

test("a choice ends with its document", async () => {
  const { page, tab, peer } = await open();
  await page.click("#list");
  const { ask } = await asked(peer, tab, "list");
  await page.reload();
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
});

test.each([
  ["#camera", ["camera", "microphone"], "NotAllowedError"],
  ["#place", ["location"], "code 1"],
  ["#notify", ["notifications"], "denied"],
])("%s is refused and said to be over at once", async (button, wants, text) => {
  const { page, tab, peer, said } = await open();
  await page.click(button);
  const { ask, asks } = await asked(peer, tab, "permission");
  expect(asks).toMatchObject({ wants });
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
  await said(text);
});

test("a page gets no picture of the screen or of itself", async () => {
  const { page, said } = await open();
  await page.click("#screen");
  await said("NotAllowedError");
});

test("a place an agent set for a test is not refused", async () => {
  const { page, tab, said } = await open();
  await harness.ok("emulate", { tab, geolocation: { latitude: 41, longitude: 29 } });
  await page.click("#place");
  await said("place");
});

test("a passkey is asked for until the page stops waiting", async () => {
  const { page, tab, peer } = await open("?");
  const { hostname } = site.url;
  await page.goto(site.url.href.replace(hostname, "localhost"));
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("WebAuthn.enable", { enableUI: false });
  await page.click("#passkey");
  const { ask, asks } = await asked(peer, tab, "passkey");
  expect(asks).toEqual({ type: "passkey" });
  await page.evaluate("asking.abort()").catch(() => undefined);
  await page.reload();
  expect(await over(peer, ask)).toEqual({ kind: "asked", tab, ask });
});

test.each([
  ["#app", 1],
  ["#app-tab", 2],
  ["#app-open", 3],
  ["#app-here", 4],
  ["#app-sent", 5],
])("%s shows its link and opens nothing", async (link, number) => {
  const { page, tab, peer } = await open();
  const before = harness.deps.manager.listTabs().length;
  await page.click(link);
  expect((await asked(peer, tab, "app")).asks).toEqual({
    type: "app",
    link: `foo-app://open/${number}`,
  });
  expect(page.url()).toBe(site.url.href);
  expect(harness.deps.manager.listTabs().length).toBe(before);
});

test("what a page prints comes as a PDF named after it", async () => {
  const { page, tab, peer, said } = await open();
  await page.click("#print");
  await said("printed");
  const file = await downloaded(peer, tab, "complete");
  expect(file).toMatchObject({ tab, name: "Bill 7-2026.pdf", held: false, secret: false });
  expect((await readFile(file.path ?? "")).subarray(0, 5).toString()).toBe("%PDF-");
});

test("a field in a frame of another site asks too", async () => {
  const { tab, peer, take, frame } = await framed();
  const hold = await take();
  await frame.locator("#colour").click();
  const { ask } = await asked(peer, tab, "colour");
  peer.send({
    kind: "answer",
    id: 2,
    tab,
    hold,
    ask,
    answer: { type: "colour", value: "#00ff00" },
  });
  expect(await peer.done(2)).toMatchObject({ kind: "done" });
  expect(await frame.locator("#colour").inputValue()).toBe("#00ff00");
});

test("a program that connects later is told what is still asked", async () => {
  const { page, tab, peer, take } = await open();
  await take();
  void page.click("#confirm").catch(() => undefined);
  const { ask } = await asked(peer, tab, "dialog");
  const late = await connectPeer(harness);
  expect(await late.next((m) => m.kind === "asks" && m.ask === ask)).toMatchObject({ tab, ask });
  peer.send({ kind: "close", id: 9, tab });
  await peer.done(9);
});

test("a download is told with its size and its path once it is complete", async () => {
  const { page, tab, peer } = await open();
  await page.click("#quick");
  const file = await downloaded(peer, tab, "complete");
  expect(file).toMatchObject({
    tab,
    session: "stdio",
    name: "quick.bin",
    received: 11,
    size: 11,
    held: false,
    secret: false,
  });
  expect(await readFile(file.path ?? "", "utf8")).toBe("quick bytes");
});

test("a download of a link for a new tab belongs to the tab it was pressed in", async () => {
  const { page, tab, peer } = await open();
  await page.click("#quick-tab");
  expect(await downloaded(peer, tab, "complete")).toMatchObject({ tab, name: "quick.bin" });
});

test("a running download is cancelled without a file", async () => {
  release = Promise.withResolvers();
  const { page, tab, peer } = await open();
  await page.click("#slow");
  const { download, size, path: place } = await downloaded(peer, tab, "running");
  expect([size, place]).toEqual([null, null]);
  peer.send({ kind: "cancel_download", id: 1, download });
  expect(await downloaded(peer, tab, "cancelled")).toMatchObject({ path: null });
  expect(await peer.done(1)).toMatchObject({ kind: "done", to: "cancel_download" });
  release.resolve();
});

test("a second download of the same name tells its own progress", async () => {
  release = Promise.withResolvers();
  const { page, tab, peer } = await open();
  await page.click("#slow");
  const first = await downloaded(peer, tab, "running");
  release.resolve();
  await downloaded(peer, tab, "complete");
  peer.send({ kind: "collect_download", id: 1, download: first.download });
  await peer.done(1);
  release = Promise.withResolvers();
  await page.click("#slow");
  const { download } = await downloaded(peer, tab, "running");
  const progress = await peer.next(
    (m) => m.kind === "download" && m.download === download && m.received > 0,
  );
  expect(progress).toMatchObject({ state: "running", received: 4096, size: null });
  release.resolve();
  await downloaded(peer, tab, "complete");
});

const progressOf = (peer: Peer, tab: string) =>
  peer.next((m) => m.kind === "download" && m.tab === tab && m.received > 0);

test("a download does not tell the progress of the same file in a personal tab", async () => {
  release = Promise.withResolvers();
  const { page, tab, peer } = await open();
  const personal = await (await harness.deps.manager.ensureContext("owner")).newPage();
  await personal.goto(site.url.href);
  await personal.evaluate(() => {
    document.cookie = "size=big";
  });
  await personal.click("#slow");
  await Bun.sleep(400);
  await page.click("#slow");
  expect(await progressOf(peer, tab)).toMatchObject({ state: "running", received: 4096 });
  release.resolve();
  expect(await downloaded(peer, tab, "complete")).toMatchObject({ size: 8192 });
  await personal.close();
});

test("a download in a frame of another site tells its progress", async () => {
  release = Promise.withResolvers();
  const { tab, peer, frame } = await framed();
  await frame
    .locator("#slow")
    .evaluate((link, address) => link.setAttribute("href", address), `${site.url.href}slow`);
  await frame.locator("#slow").click();
  expect(await progressOf(peer, tab)).toMatchObject({ state: "running", received: 4096 });
  release.resolve();
  await downloaded(peer, tab, "complete");
});

test("a download of a link for a new tab tells its progress", async () => {
  release = Promise.withResolvers();
  const { page, tab, peer } = await open();
  await page.evaluate(() => document.getElementById("slow")?.setAttribute("target", "_blank"));
  await page.click("#slow");
  expect(await progressOf(peer, tab)).toMatchObject({ state: "running", received: 4096 });
  release.resolve();
  await downloaded(peer, tab, "complete");
});

test("a cancel that comes after the end says that the file is there", async () => {
  const { page, tab, peer } = await open();
  await page.click("#quick");
  const { download, path: place } = await downloaded(peer, tab, "complete");
  peer.send({ kind: "cancel_download", id: 1, download });
  expect(await peer.done(1)).toMatchObject({ kind: "error", code: "download_complete" });
  expect(existsSync(place ?? "")).toBe(true);
});

test("a download on its way breaks off with its tab", async () => {
  release = Promise.withResolvers();
  const { page, tab, peer } = await open();
  await page.click("#slow");
  await downloaded(peer, tab, "running");
  peer.send({ kind: "close", id: 1, tab });
  expect(await downloaded(peer, tab, "broken")).toMatchObject({ path: null });
  release.resolve();
});

test("a download stays known after its tab and the connection until it is collected", async () => {
  const { page, tab, peer } = await open();
  await page.click("#quick");
  const { download } = await downloaded(peer, tab, "complete");
  peer.send({ kind: "close", id: 1, tab });
  await peer.done(1);
  peer.socket.destroy();
  const later = await connectPeer(harness);
  expect(await downloaded(later, tab, "complete")).toMatchObject({ tab });
  later.send({ kind: "collect_download", id: 1, download });
  expect(await later.done(1)).toMatchObject({ kind: "done", to: "collect_download" });
  later.send({ kind: "collect_download", id: 2, download });
  expect(await later.done(2)).toMatchObject({ kind: "error", code: "unknown_download" });
});

test("a finished download outlives the end of its Chrome until it is collected", async () => {
  const { page, tab, peer } = await open();
  await page.click("#quick");
  const { download, path: place } = await downloaded(peer, tab, "complete");
  await page.context().browser()?.close();
  await peer.next((m) => m.kind === "closed" && m.tab === tab);
  expect(await readFile(place ?? "", "utf8")).toBe("quick bytes");
  const later = await connectPeer(harness);
  expect(await downloaded(later, tab, "complete")).toMatchObject({ download, path: place });
  later.send({ kind: "collect_download", id: 1, download });
  expect(await later.done(1)).toMatchObject({ kind: "done", to: "collect_download" });
});

test("the agent hears of the owner's download when the tab is given back", async () => {
  const { page, tab, peer, take } = await open();
  await take();
  await page.click("#quick");
  const { held, path: place } = await downloaded(peer, tab, "complete");
  expect(held).toBe(true);
  expect(await harness.call("read_page", { tab })).toMatchObject({ isError: true });
  peer.send({ kind: "give", id: 2, tab });
  await peer.done(2);
  expect(await harness.ok("press", { tab, key: "Shift" })).toContain(`download saved to ${place}`);
});

test("without a program's socket a page gets no picture of its tab with a frame of another site", async () => {
  const alone = await startMcpHarness({ name: "alone" });
  const film = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        `<iframe src="http://127.0.0.2:${frames.port}/red" width="300" height="200"></iframe>
        <button onclick="navigator.mediaDevices.getDisplayMedia({preferCurrentTab:true}).then(async (stream) => {
          const { value } = await new MediaStreamTrackProcessor({ track: stream.getVideoTracks()[0] }).readable.getReader().read();
          const drawn = new OffscreenCanvas(value.codedWidth, value.codedHeight).getContext('2d');
          drawn.drawImage(value, 0, 0);
          document.title = 'filmed ' + drawn.getImageData(60, 60, 1, 1).data.join(' ');
        }, (e) => { document.title = e.name; })">Film</button>`,
        { headers: { "content-type": "text/html" } },
      ),
  });
  try {
    const address = film.url.href;
    const { page } = await alone.deps.manager.openTab("stdio", "agents", "agent", { address });
    await page.goto(address);
    await page.click("button");
    await Bun.sleep(2000);
    expect(await page.title()).not.toMatch(/filmed/);
  } finally {
    await alone.close();
    await film.stop(true);
  }
});

const pageSize = () => ({ width: innerWidth, height: innerHeight });

test("only the last pending fit changes the page during a drag", async () => {
  const { page, tab, peer, take } = await open();
  const hold = await take();
  const widths = [510, 520, 530, 540, 550];
  const requests = widths.map((width, i) =>
    encodeMessage({ kind: "fit", id: i + 2, tab, hold, size: { width, height: 600 } }),
  );
  peer.socket.write(Buffer.concat(requests));
  await peer.done(widths.length + 1);
  const replies = peer.seen.flatMap((m) => (m.kind === "done" && m.to === "fit" ? [m.id] : []));
  const shown = peer.seen.flatMap((m) =>
    m.kind === "changed" && m.tab.id === tab && widths.includes(m.tab.width) ? [m.tab.width] : [],
  );
  expect({
    replies,
    shown: [...new Set(shown)],
    width: await page.evaluate(() => innerWidth),
  }).toEqual({ replies: [2, 3, 4, 5, 6], shown: [510, 550], width: 550 });
});

test("the owner's size holds until it is taken off", async () => {
  const { page, tab, peer, take } = await open();
  const before = await page.evaluate(pageSize);
  const hold = await take();
  const size = { width: 390, height: 700 };
  peer.send({ kind: "fit", id: 2, tab, hold, size });
  expect(await peer.next((m) => m.kind === "changed" && m.tab.width === 390)).toMatchObject({
    tab: size,
  });
  expect(await peer.done(2)).toEqual({ kind: "done", id: 2, to: "fit" });
  expect(await page.evaluate(pageSize)).toEqual(size);
  peer.send({ kind: "fit", id: 3, tab, hold, size: null });
  await peer.done(3);
  expect(await page.evaluate(pageSize)).toEqual(before);
});

test.each(["give", "take", "connection"])("the size goes back with the %s", async (end) => {
  const { page, tab, peer, take } = await open();
  const before = await page.evaluate(pageSize);
  const hold = await take();
  peer.send({ kind: "fit", id: 2, tab, hold, size: { width: 390, height: 700 } });
  expect(await peer.done(2)).toMatchObject({ kind: "done", to: "fit" });
  const watcher = await connectPeer(harness);
  if (end === "connection") peer.socket.destroy();
  else {
    peer.send({ kind: end === "give" ? "give" : "take", id: 3, tab });
    await peer.done(3);
  }
  if (end === "connection")
    await watcher.next((m) => m.kind === "changed" && m.tab.width === before.width);
  expect(await page.evaluate(pageSize)).toEqual(before);
});

test("the size goes back to the device an agent emulates", async () => {
  const { page, tab, peer, take } = await open();
  await harness.ok("emulate", { tab, device: "iPhone 15" });
  const before = await page.evaluate(pageSize);
  const hold = await take();
  peer.send({ kind: "fit", id: 2, tab, hold, size: { width: 1200, height: 700 } });
  await peer.done(2);
  expect(await page.evaluate(() => innerWidth)).toBe(1200);
  peer.send({ kind: "give", id: 3, tab });
  await peer.done(3);
  expect(await page.evaluate(pageSize)).toEqual(before);
});

test("a size from an older hold is stale", async () => {
  const { tab, peer, take } = await open();
  const hold = await take();
  await take(2);
  peer.send({ kind: "fit", id: 3, tab, hold, size: { width: 390, height: 700 } });
  expect(await peer.done(3)).toMatchObject({ kind: "error", code: "stale" });
});

const LOADING_POPUPS = [
  ["a page of the same site", 'window.open("/greeting")'],
  ["a page without its opener", 'window.open("/greeting", "_blank", "noopener")'],
  [
    "a page of another site",
    `window.open("http://127.0.0.2:" + new URLSearchParams(location.search).get("frames") + "/greeting")`,
  ],
] as const;

test.each(LOADING_POPUPS)(
  "%s that asks while it loads is listed with its dialog",
  async (_, opens) => {
    const { page, tab, peer } = await open("?frames=" + frames.port);
    await page.evaluate("void (" + opens + ")");
    const popup = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
    if (popup.kind !== "opened") throw new Error("No popup");
    expect(popup.tab.opened).toEqual({ by: "page", opener: tab });
    const { id } = popup.tab;
    expect((await harness.call("tabs")).text).toContain(id);
    await harness.ok("dialog", { tab: id, action: "accept" });
    expect(await harness.ok("evaluate", { tab: id, expression: "1 + 1" })).toContain("2");
  },
);

test("a popup of a held tab that asks while it loads is asked to the owner", async () => {
  const { page, tab, peer, take } = await open();
  await take();
  await page.evaluate(() => void window.open("/greeting"));
  const popup = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
  if (popup.kind !== "opened") throw new Error("No popup");
  expect(popup.tab).toMatchObject({ opened: { opener: tab }, holder: { state: "held" } });
  const { ask, asks } = await asked(peer, popup.tab.id, "dialog");
  expect(asks).toMatchObject({ dialog: "alert", message: "Welcome" });
  const { holder } = popup.tab;
  if (holder?.state !== "held") throw new Error("No hold");
  peer.send({
    kind: "answer",
    id: 5,
    tab: popup.tab.id,
    hold: holder.hold,
    ask,
    answer: { type: "dialog", accept: true, text: null },
  });
  expect(await peer.done(5)).toMatchObject({ kind: "done", to: "answer" });
  const measured = await peer.next(
    (m) => m.kind === "changed" && m.tab.id === popup.tab.id && m.tab.title === "Greeting",
  );
  expect(measured).toMatchObject({ kind: "changed" });
});

test.skipIf(process.env.WEB_AGENT_ENGINE === "playwright")(
  "a popup its opener writes a dialog into is answered, told and listed",
  async () => {
    const { page, tab, peer } = await open();
    await page.evaluate(() => {
      setTimeout(() => {
        const script = Object.assign(document.createElement("script"), {
          textContent: 'document.title = "Asked " + confirm("Sure?")',
        });
        window.open("")?.document.body.append(script);
      }, 0);
    });
    const popup = await peer.next((m) => m.kind === "opened" && m.tab.opened.by === "page");
    if (popup.kind !== "opened") throw new Error("No popup");
    const opened = popup.tab.id;
    expect(await harness.ok("evaluate", { tab: opened, expression: "document.title" })).toContain(
      "Asked false",
    );
    const told = await harness.ok("run_script", { tab, code: "return 1" });
    expect(told).toMatch(/confirm dialog "Sure\?" was dismissed/);
  },
);
