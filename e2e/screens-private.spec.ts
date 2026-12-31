import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import type { ServerMessage } from "../src/screens/messages.ts";
import { inSequence, repeatUntil } from "../src/shared/async.ts";
import { useMcpHarness } from "../tests/mcpHarness.ts";
import { connectPeer, type Peer, serveScreens, takeTab } from "./screens-peer.ts";
import { openOwnerTab } from "./tools-harness.ts";

const notes: string[] = [];
const harness = useMcpHarness({
  name: "private",
  env: { WEB_AGENT_LOG_LEVEL: "debug" },
  notify: async (_title, body) => {
    notes.push(body);
    return undefined;
  },
});
let stop: (() => void) | undefined;
let site: Bun.Server<undefined>;
let other: Bun.Server<undefined>;

const FORM = `<!doctype html><meta charset="utf-8"><title>Pay</title>
<style>* { caret-color: transparent; } input { display: block; font: 24px monospace; transition: color 1s; }</style>
<form id="form" method="post" action="/sent">
<input id="password" name="password" type="password" aria-label="Password">
<input id="card" name="card" autocomplete="cc-number" aria-label="Number">
<input id="cvv" name="cvvCode" aria-label="Three digits">
<input id="city" name="city" aria-label="City">
</form>
<p id="mirror" style="font-family: monospace">Nothing yet</p>
<div id="boxes"><input class="box" maxlength="1"><input class="box" maxlength="1"><input class="box" maxlength="1"><input class="box" maxlength="1"></div>
<script>
  card.addEventListener("input", () => { mirror.textContent = "Card " + card.value; });
  for (const box of document.querySelectorAll(".box"))
    box.addEventListener("input", () => box.nextElementSibling?.focus());
</script>`;

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });

beforeAll(async () => {
  other = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => html(FORM) });
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/framed")
        return html(
          `<!doctype html><title>Framed</title><iframe src="http://127.0.0.2:${other.port}/" width="600" height="400"></iframe>`,
        );
      if (pathname === "/account" || pathname === "/account/orders")
        return html("<!doctype html><title>Account</title><p>Signed <b>in</b> as Ada</p>");
      return html(FORM);
    },
  });
  stop = await serveScreens(harness);
});

afterAll(async () => {
  stop?.();
  await site.stop(true);
  await other.stop(true);
});

async function open(route = "") {
  const address = site.url.href + route;
  const target = await harness.deps.manager.openTab("stdio", "agents", "agent", { address });
  const { page, id: tab } = target;
  await page.goto(address);
  const peer = await connectPeer(harness);
  let id = 0;
  const next = () => (id += 1);
  return {
    target,
    page,
    tab,
    peer,
    next,
    take: () => takeTab(peer, tab, next()),
    async give() {
      const at = next();
      peer.send({ kind: "give", id: at, tab });
      expect(await peer.done(at)).toEqual({ kind: "done", to: "give", id: at });
    },
  };
}

type Screen = Awaited<ReturnType<typeof open>>;

async function type(page: Pick<Page, "locator">, selector: string, text: string) {
  await page.locator(selector).pressSequentially(text);
}

async function ownerTypes(screen: Screen, selector: string, text: string) {
  await screen.take();
  await type(screen.page, selector, text);
  await screen.give();
}

const security = (page: Page, selector: string) =>
  page
    .locator(selector)
    .evaluate((field) => getComputedStyle(field).getPropertyValue("-webkit-text-security"));

async function filesBelow(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

async function filesWith(value: string) {
  const { outputDir, logDir } = harness.config;
  const files = [...(await filesBelow(outputDir)), ...(await filesBelow(logDir))];
  expect(files.length).toBeGreaterThan(0);
  const found = await Promise.all(
    files.map(async (file) => ((await readFile(file)).includes(value) ? [file] : [])),
  );
  return found.flat();
}

const READS = [
  ["snapshot", {}],
  ["snapshot", { scope: "full", interactive: true }],
  ["read_page", { format: "markdown" }],
  ["read_page", { format: "text" }],
  ["read_page", { format: "structured" }],
  ["evaluate", { expression: "[...document.querySelectorAll('input')].map((one) => one.value)" }],
  [
    "evaluate",
    {
      expression:
        "Object.fromEntries([...document.querySelectorAll('input')].map((one) => [one.value, 1]))",
    },
  ],
  [
    "run_script",
    {
      code: `const values = [];
      for (const frame of page.frames())
        for (const field of await frame.locator("input").all()) values.push(await field.inputValue());
      console.log(values.join("|"));
      return { values, html: await page.content() };`,
    },
  ],
] as const;

async function readings(tab: string) {
  const results = await Promise.all(
    READS.map(([name, args]) => harness.call(name, { tab, ...args })),
  );
  results.push(
    await harness.call("save_pages", {
      tabs: [tab],
      include: ["text", "markdown", "html", "mhtml", "pdf", "snapshot", "screenshot"],
    }),
  );
  for (const result of results) expect(result.isError, result.text).toBe(false);
  return JSON.stringify(results.map(({ text, structured }) => ({ text, structured })));
}

test.each([
  ["this site", ""],
  ["another site", "framed"],
])(
  "a password of three characters in a page of %s is in no text, file or log",
  async (_where, route) => {
    const screen = await open(route);
    const { page, tab } = screen;
    const frame = page.frames().at(-1) ?? page.mainFrame();
    await screen.take();
    await type(frame, "#password", "q7Z");
    await type(frame, "#city", "Izmir");
    await screen.give();
    const read = await readings(tab);
    expect(read).toContain("Izmir");
    expect(read).toContain("<covered>");
    expect(read).not.toContain("q7Z");
    expect(await filesWith("q7Z")).toEqual([]);
  },
);

test.each([
  ["#password", ["q7Z", "W0m-longer"]],
  ["#cvv", ["417", "392"]],
  ["#card", ["4111111111111111", "5500005555555559"]],
])("two values in %s give the same picture", async (selector, values) => {
  const [first, second] = await Promise.all(
    values.map(async (value) => {
      const screen = await open();
      await ownerTypes(screen, selector, value);
      const result = await harness.call("screenshot", { tab: screen.tab });
      const saved = await screen.page.screenshot();
      const shown = result.content.find(({ data }) => data)?.data;
      expect(shown).toBeString();
      return [Bun.hash(shown ?? ""), Bun.hash(saved)];
    }),
  );
  expect(first).toEqual(second);
});

test("two values in a field of another site give the same picture", async () => {
  const [first, second] = await Promise.all(
    ["417", "392"].map(async (value) => {
      const screen = await open("framed");
      await screen.take();
      const frame = screen.page.frames().at(-1);
      if (!frame) throw new Error("No frame");
      await type(frame, "#cvv", value);
      await screen.give();
      return Bun.hash(await screen.page.screenshot());
    }),
  );
  expect(first).toBe(second);
});

async function coveredNames(names: string[]) {
  const screen = await open();
  const { page } = screen;
  await screen.take();
  await page.evaluate((all) => {
    document.body.replaceChildren(
      ...all.map((name) => {
        const label = document.createElement("label");
        label.append(name, document.createElement("input"));
        return label;
      }),
    );
  }, names);
  const fields = await page.locator("input").all();
  await inSequence(fields, (field, index) => field.pressSequentially(`v${index + 100}z`));
  await screen.give();
  return page
    .locator("input")
    .evaluateAll((inputs) =>
      inputs.flatMap((field) =>
        getComputedStyle(field).getPropertyValue("-webkit-text-security") === "disc"
          ? [field.parentElement?.textContent ?? ""]
          : [],
      ),
    );
}

const PRIVATE_NAMES = {
  Turkish: [
    "Kart numarası",
    "Kart numaranız",
    "Kart numaranızı girin",
    "Kart numarasını yazın",
    "Kredi kartı numarası",
    "Kredi kartı numaranız",
    "Banka kartı no",
    "Kart no'su",
    "Kartın numarası",
    "Kartınızın numarası",
    "SMS kodunuz",
    "SMS kodunu girin",
    "Doğrulama kodunuz",
    "Doğrulama kodunuzu girin",
    "Güvenlik kodunuz",
    "Onay kodunu yazın",
    "Tek kullanımlık şifreniz",
    "Şifre",
    "Şifreniz",
    "Şifrenizi girin",
    "Yeni şifreyi yazın",
    "Şifremi göster",
    "Şifresi",
    "Parolanızı girin",
    "Parolayı onaylayın",
    "PIN'iniz",
    "Pininizi girin",
  ],
  English: [
    "Credit card number",
    "Card numbers",
    "Card's number",
    "cardnumber",
    "creditcardnumber",
    "cardcvc",
    "ccnumber",
    "Security codes",
    "Verification codes",
    "smscode",
    "One-time passwords",
    "Passwords",
    "Passcodes",
  ],
  German: [
    "Kartennummer",
    "Kreditkartennummer",
    "Kreditkarten-Nr.",
    "Bankkartennummer",
    "Kartenprüfnummer",
    "Kartensicherheitscode",
    "Ihres Passworts",
    "Benutzerpasswort",
    "Einmalkennwort",
    "Passwörter",
    "Passwortbestätigung",
    "Bestätigungscodes",
  ],
  French: [
    "Numéro de carte bancaire",
    "Numéro de votre carte",
    "N° de carte",
    "Numéros de carte",
    "Codes de sécurité",
    "Mots de passe",
  ],
  Spanish: [
    "Número de tarjeta",
    "Número de su tarjeta",
    "N.º de tarjeta",
    "Números de tarjeta",
    "Códigos de seguridad",
    "Contraseñas",
  ],
};

test.each(Object.entries(PRIVATE_NAMES))(
  "a private field is covered under each ordinary form of its %s name",
  async (_language, names) => {
    expect(await coveredNames(names)).toEqual(names);
  },
);

const ORDINARY_NAMES = {
  Turkish: [
    "Kimlik numaranız",
    "Kimlik kartı numarası",
    "Üye kartı numaranız",
    "Biniş kartı numarası",
    "Telefon numaranızı girin",
    "Kart üzerindeki isim",
    "Kartınızın adı",
    "Kart notu",
    "Kartal numarası",
    "Posta kodunuz",
    "İndirim kodunuzu girin",
    "Ürün kodu",
    "SMS kodlama",
    "Şifreleme türü",
    "Şifreli dosyanın adı",
    "Parolasız giriş adresi",
    "Pinti",
  ],
  English: [
    "Order numbers",
    "Name on card",
    "Cardholder name",
    "Card note",
    "Discard number",
    "Postal codes",
    "PIN code",
    "Promo codes",
    "Passport number",
    "Pins",
    "Security question",
  ],
  German: [
    "Fahrkartennummer",
    "Bordkartennummer",
    "Karteninhaber",
    "Telefonnummer",
    "Rechnungsprüfnummer",
    "Buchungsbestätigungscode",
    "Gutscheincodes",
    "Passwortlos anmelden als",
  ],
  French: ["Numéro de téléphone", "N° de commande", "Nom sur la carte", "Codes postaux", "Mot-clé"],
  Spanish: [
    "Número de teléfono",
    "N.º de pedido",
    "Nombre en la tarjeta",
    "Códigos postales",
    "Contraste",
  ],
};

test.each(Object.entries(ORDINARY_NAMES))(
  "an ordinary field with a %s name that sounds alike stays readable",
  async (_language, names) => {
    expect(await coveredNames(names)).toEqual([]);
  },
);

test("an ordinary field stays readable in the picture", async () => {
  const [first, second] = await Promise.all(
    ["Izmir", "Mardi"].map(async (value) => {
      const screen = await open();
      await ownerTypes(screen, "#city", value);
      return Bun.hash(await screen.page.screenshot());
    }),
  );
  expect(first).not.toBe(second);
});

test("a card number is covered with the spaces the page adds", async () => {
  const screen = await open();
  await ownerTypes(screen, "#card", "4111111111111111");
  await screen.page.evaluate(() => {
    document.title = "4111 1111 1111 1111";
  });
  expect(await harness.ok("evaluate", { tab: screen.tab, expression: "document.title" })).toContain(
    "<covered>",
  );
});

test("a typed number the page shows elsewhere is in no saved file, wherever its lines break", async () => {
  const screen = await open();
  await ownerTypes(screen, "#card", "4111111111111111");
  await screen.page.evaluate(() => {
    for (let index = 0; index < 80; index += 1)
      document.body.append(
        Object.assign(document.createElement("p"), {
          textContent: `${"x".repeat(index)} 4111111111111111`,
        }),
      );
  });
  const saved = await harness.call("save_pages", {
    tabs: [screen.tab],
    include: ["mhtml", "pdf", "html"],
  });
  expect(saved.isError).toBe(false);
  const files = await filesBelow(harness.config.outputDir);
  const texts = await Promise.all(
    files.map(async (file) =>
      file.endsWith(".pdf")
        ? Bun.spawnSync(["pdftotext", file, "-"]).stdout.toString()
        : (await readFile(file, "latin1")).replace(/=\r?\n/g, ""),
    ),
  );
  expect(texts.filter((text) => text.includes("••••••"))).not.toEqual([]);
  expect(texts.filter((text) => text.includes("4111111111111111"))).toEqual([]);
  expect(await screen.page.locator("#mirror").textContent()).toBe("Card 4111111111111111");
});

test("a code in boxes of one character is covered as a whole", async () => {
  const screen = await open();
  await screen.take();
  await screen.page.locator(".box").first().focus();
  await screen.page.keyboard.type("5829");
  await screen.give();
  const { tab } = screen;
  const values = "[...document.querySelectorAll('.box')].map((box) => box.value)";
  const joined = await harness.ok("evaluate", { tab, expression: `${values}.join('')` });
  expect(joined).toContain("<covered>");
  expect(joined).not.toContain("5829");
  const list = await harness.call("evaluate", { tab, expression: values });
  expect(list.text + JSON.stringify(list.structured)).not.toMatch(/"[5829]"/);
  const snapshot = await harness.ok("snapshot", { tab });
  expect(snapshot.match(/textbox[^\n]*: ["']?<covered>/g)).toHaveLength(4);
  await screen.page.evaluate(() => {
    document.title = "5 of 8";
  });
  expect(await harness.ok("evaluate", { tab, expression: "document.title" })).toContain("5 of 8");
});

test("the request that sends the form shows nothing of what the owner typed", async () => {
  const screen = await open();
  const { page, tab } = screen;
  await ownerTypes(screen, "#password", "a!7");
  await page.evaluate(() => document.querySelector("form")?.requestSubmit());
  await page.waitForURL("**/sent");
  const list = await harness.call("network", { tab });
  const sent = /#(\d+) POST/.exec(list.text)?.[1];
  const detail = await harness.ok("network", { tab, id: Number(sent) });
  expect(detail).toContain("password=<covered>");
  await harness.ok("network", { tab, har: true });
  expect(await filesWith("a%217")).toEqual([]);
});

test("a script that closes the page before it answers gives nothing away", async () => {
  const screen = await open();
  await ownerTypes(screen, "#password", "q7Z");
  const answer = await harness.ok("run_script", {
    code: `const target = tab("${screen.tab}");
    const value = await target.locator("#password").inputValue();
    await target.close();
    return "read " + value;`,
  });
  expect(answer).toContain("read <covered>");
});

test.skipIf(process.env.WEB_AGENT_ENGINE === "playwright")(
  "a page that comes back from the history stays covered and still hears the owner",
  async () => {
    const screen = await open();
    const { page, tab, peer } = screen;
    await page.evaluate(() =>
      window.addEventListener("pageshow", ({ persisted }) => {
        document.body.dataset.persisted = String(persisted);
      }),
    );
    await ownerTypes(screen, "#cvv", "417");
    await page.goto(`${site.url.href}account`);
    await page.goBack({ waitUntil: "commit" });
    await page.waitForFunction(() => document.querySelector("#cvv") !== null);
    expect(await page.evaluate(() => document.body.dataset.persisted)).toBe("true");
    expect(await harness.ok("snapshot", { tab })).not.toContain("417");
    await screen.take();
    await type(page, "#password", "q7Z");
    await peer.next((m) => m.kind === "typed" && m.tab === tab);
    await screen.give();
    expect(await security(page, "#password")).toBe("disc");
    expect(await security(page, "#cvv")).toBe("disc");
    expect(
      await harness.ok("evaluate", {
        tab,
        expression: "document.querySelector('#password').value",
      }),
    ).toContain("<covered>");
  },
);

test("a card the browser puts back into a new document is covered", async () => {
  const screen = await open();
  const { page } = screen;
  await ownerTypes(screen, "#card", "4111111111111111");
  await page.goto(`${site.url.href}?again`);
  await page.evaluate(() => {
    const field = document.querySelector<HTMLInputElement>("#card");
    if (field) field.value = "4111111111111111";
    dispatchEvent(new PageTransitionEvent("pageshow"));
  });
  await page.waitForFunction(() => document.querySelector("#card")?.hasAttribute("style"));
  expect(await security(page, "#card")).toBe("disc");
});

test("a dialog that is open when the owner gives the tab back keeps nothing readable", async () => {
  const screen = await open();
  const { page, tab, peer } = screen;
  await screen.take();
  await type(page, "#cvv", "417");
  void page.evaluate(() => alert("Wait")).catch(() => undefined);
  await peer.next((m) => m.kind === "asks" && m.tab === tab);
  await screen.give();
  await harness.ok("dialog", { tab, action: "accept" });
  expect(await security(page, "#cvv")).toBe("disc");
  expect(await harness.ok("snapshot", { tab })).not.toContain("417");
});

test("the owner sees the field again with the next take", async () => {
  const screen = await open();
  const colour = () =>
    screen.page.locator("#cvv").evaluate((field) => getComputedStyle(field).webkitTextFillColor);
  await ownerTypes(screen, "#cvv", "417");
  expect(await colour()).toBe("rgba(0, 0, 0, 0)");
  await screen.take();
  await screen.page.waitForFunction(() => {
    const field = document.querySelector("#cvv");
    return field && getComputedStyle(field).webkitTextFillColor === "rgb(0, 0, 0)";
  });
  expect(await screen.page.locator("#cvv").getAttribute("style")).toBeFalsy();
  await screen.give();
  expect(await colour()).toBe("rgba(0, 0, 0, 0)");
});

test("a field the agent fills anew is its own again", async () => {
  const screen = await open();
  const { tab } = screen;
  await ownerTypes(screen, "#cvv", "417");
  await harness.ok("fill", { tab, target: "#cvv", value: "820" });
  expect(await screen.page.locator("#cvv").getAttribute("style")).toBeFalsy();
  expect(await harness.ok("snapshot", { tab })).toContain("820");
});

test("a page that takes the style away does not uncover the field", async () => {
  const screen = await open();
  await ownerTypes(screen, "#cvv", "417");
  await screen.page.evaluate(() => {
    const field = document.querySelector("#cvv");
    field?.removeAttribute("style");
  });
  expect(await security(screen.page, "#cvv")).toBe("disc");
});

test("a page that puts a new field in the place of the covered one keeps it covered", async () => {
  const screen = await open();
  await ownerTypes(screen, "#password", "q7Z");
  await screen.page.evaluate(() => {
    const field = document.querySelector<HTMLInputElement>("#password");
    if (!field) return;
    const shown = document.createElement("input");
    shown.id = "shown";
    shown.value = field.value;
    field.replaceWith(shown);
  });
  expect(await security(screen.page, "#shown")).toBe("disc");
});

test("the tab told to Turp has no typed value in its title and address", async () => {
  const screen = await open();
  const { page, peer, tab } = screen;
  await screen.take();
  await type(page, "#card", "4111111111111111");
  await page.evaluate(() => {
    document.title = "Pay with 4111111111111111";
    history.replaceState(null, "", "?card=4111111111111111");
  });
  const told = await peer.next(
    (m) => m.kind === "changed" && m.tab.id === tab && /covered/.test(m.tab.title + m.tab.address),
  );
  expect(told.kind).toBe("changed");
  await screen.give();
  expect(JSON.stringify(peer.seen)).not.toContain("4111111111111111");
});

type When = { type: "address"; address: string } | { type: "text"; text: string };

async function expects({ peer, tab, next }: Screen, question: string, when: When) {
  const id = next();
  peer.send({ kind: "expect", id, tab, question, when });
  return peer.done(id);
}

const happened = (peer: Peer, question: string) =>
  peer.next((m) => m.kind === "happened" && m.question === question);

const timesTold = (seen: ServerMessage[], question: string) =>
  seen.filter((m) => m.kind === "happened" && m.question === question).length;

test("an expected address is told once, below it too, while the owner has the tab", async () => {
  const screen = await open();
  const { page, peer, tab } = screen;
  await screen.take();
  expect(
    await expects(screen, "q-1", { type: "address", address: `${site.url.href}account` }),
  ).toMatchObject({ kind: "done", to: "expect" });
  await page.goto(`${site.url.href}accounts`);
  expect(timesTold(peer.seen, "q-1")).toBe(0);
  await page.goto(`${site.url.href}account/orders`);
  expect(await happened(peer, "q-1")).toEqual({ kind: "happened", tab, question: "q-1" });
  await page.goto(`${site.url.href}account`);
  await screen.give();
  expect(timesTold(peer.seen, "q-1")).toBe(1);
});

test("what follows the question mark counts when it is named", async () => {
  const screen = await open("account?step=1");
  const { page, peer } = screen;
  await expects(screen, "q-2", { type: "address", address: `${site.url.href}account?step=2` });
  await page.goto(`${site.url.href}account?step=1&more=2`);
  expect(timesTold(peer.seen, "q-2")).toBe(0);
  await page.goto(`${site.url.href}account?more=1&step=2`);
  expect(await happened(peer, "q-2")).toMatchObject({ question: "q-2" });
});

test("a text that already stands there is told at once and once", async () => {
  const screen = await open("account");
  const { peer, page } = screen;
  await expects(screen, "q-3", { type: "text", text: "Signed in as Ada" });
  expect(await happened(peer, "q-3")).toMatchObject({ question: "q-3" });
  await page.reload();
  await expects(screen, "q-4", { type: "text", text: "Signed in as Ada" });
  await happened(peer, "q-4");
  expect(timesTold(peer.seen, "q-3")).toBe(1);
});

test("a text counts in a frame of another site, once it is shown", async () => {
  const screen = await open("framed");
  const { page, peer } = screen;
  const frame = page.frames().at(-1);
  if (!frame) throw new Error("No frame");
  await frame.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<p id="late" hidden>Welcome back</p>');
  });
  await expects(screen, "q-5", { type: "text", text: "Welcome back" });
  await Bun.sleep(700);
  expect(timesTold(peer.seen, "q-5")).toBe(0);
  await frame.evaluate(() => document.querySelector("#late")?.removeAttribute("hidden"));
  expect(await happened(peer, "q-5")).toMatchObject({ question: "q-5" });
});

async function fill(page: Page, markup: string) {
  await page.evaluate((shown) => {
    document.body.innerHTML = shown;
  }, markup);
}

test("words that the browser draws only near the window are told without scrolling", async () => {
  const screen = await open("account");
  await fill(
    screen.page,
    '<div style="height: 9000px"></div><section style="content-visibility: auto"><p>Signed in</p></section>',
  );
  await expects(screen, "q-10", { type: "text", text: "Signed in" });
  expect(await happened(screen.peer, "q-10")).toMatchObject({ question: "q-10" });
});

async function largePage() {
  const screen = await open("account");
  const { page } = screen;
  await fill(page, "<div><span>Sample</span><span> row</span></div>".repeat(18_000));
  const session = await page.context().newCDPSession(page);
  await session.send("Performance.enable");
  const worked = async () => {
    const { metrics } = await session.send("Performance.getMetrics");
    return metrics.find(({ name }) => name === "TaskDuration")?.value ?? 0;
  };
  return {
    ...screen,
    async workedIn(ms: number) {
      const before = await worked();
      await Bun.sleep(ms);
      return (await worked()) - before;
    },
  };
}

test("a large page has most of its time for the owner while a text is expected", async () => {
  const screen = await largePage();
  await expects(screen, "q-13", { type: "text", text: "Signed in" });
  await Bun.sleep(1000);
  expect(await screen.workedIn(5000)).toBeLessThan(1);
});

test("a page is not looked at any more once its question is forgotten", async () => {
  const screen = await largePage();
  const { peer, next } = screen;
  await expects(screen, "q-14", { type: "text", text: "Signed in" });
  const id = next();
  peer.send({ kind: "forget", id, question: "q-14" });
  await peer.done(id);
  await Bun.sleep(1000);
  expect(await screen.workedIn(2000)).toBeLessThan(0.1);
});

test("a page is not looked at any more once the owner takes it from a waiting agent", async () => {
  const screen = await largePage();
  const { tab } = screen;
  const waiting = harness.call("wait_for", { tab, text: "Signed in", timeout_ms: 20_000 });
  await Bun.sleep(700);
  await screen.take();
  expect(await waiting).toMatchObject({ isError: true });
  await Bun.sleep(1000);
  expect(await screen.workedIn(2000)).toBeLessThan(0.1);
});

test("a forgotten question is not told", async () => {
  const screen = await open();
  const { page, peer, next } = screen;
  await expects(screen, "q-6", { type: "address", address: `${site.url.href}account` });
  await expects(screen, "q-7", { type: "address", address: `${site.url.href}account` });
  const id = next();
  peer.send({ kind: "forget", id, question: "q-6" });
  expect(await peer.done(id)).toEqual({ kind: "done", to: "forget", id });
  await page.goto(`${site.url.href}account`);
  await happened(peer, "q-7");
  expect(timesTold(peer.seen, "q-6")).toBe(0);
});

test("a question that is not known is confirmed as forgotten", async () => {
  const { peer } = await open();
  peer.send({ kind: "forget", id: 1, question: "q-none" });
  expect(await peer.done(1)).toEqual({ kind: "done", to: "forget", id: 1 });
});

test("only the program that asked is told", async () => {
  const screen = await open();
  const stranger = await connectPeer(harness);
  await expects(screen, "q-8", { type: "address", address: `${site.url.href}account` });
  await screen.page.goto(`${site.url.href}account`);
  await happened(screen.peer, "q-8");
  stranger.send({ kind: "forget", id: 1, question: "q-8" });
  await stranger.done(1);
  expect(timesTold(stranger.seen, "q-8")).toBe(0);
});

test.each([
  ["secret", "a secret tab"],
  ["unknown_tab", "a tab that is gone"],
  ["invalid", "an address that is none"],
] as const)("expect answers %s for %s", async (code) => {
  const screen = await open();
  if (code === "secret" && screen.target.screen) screen.target.screen.secret = true;
  if (code === "unknown_tab") await screen.page.close();
  const address = code === "invalid" ? "account" : `${site.url.href}account`;
  expect(await expects(screen, "q-9", { type: "address", address })).toMatchObject({
    kind: "error",
    code,
  });
});

const NEED = { message: "Solve the CAPTCHA.", until_text: "Approved", timeout_ms: 20_000 };
const DONE = "The user completed the step";

async function program(...sessions: string[]) {
  const peer = await connectPeer(harness);
  let id = 0;
  const shows = async (named: string[]) => {
    id += 1;
    peer.send({ kind: "shows", id, sessions: named });
    expect(await peer.done(id)).toEqual({ kind: "done", to: "shows", id });
  };
  await shows(sessions);
  return { shows, ends: () => peer.socket.destroy() };
}

async function agentTab(owner = "stdio") {
  const address = `${site.url.href}account`;
  const target = await harness.deps.manager.openTab(owner, "agents", "agent", { address });
  await target.page.goto(address);
  notes.length = 0;
  return target;
}

async function ownerTab(owner = "stdio") {
  const target = await openOwnerTab(harness, `${site.url.href}account`, owner);
  notes.length = 0;
  return target;
}

const approves = (page: Page) =>
  page.evaluate(() => {
    document.body.append(Object.assign(document.createElement("p"), { textContent: "Approved" }));
  });

const eventually = (holds: () => boolean) =>
  repeatUntil(async () => holds() || undefined, {
    delayMs: () => 20,
    giveUp: (made) => made >= 500,
  });

async function noted(...tabs: { id: string }[]) {
  await eventually(() => notes.length >= tabs.length);
  expect(notes.toSorted()).toEqual(tabs.map(({ id }) => `${NEED.message} (tab ${id})`).toSorted());
}

const events = (tab: { id: string }) =>
  harness.ok("run_script", { tab: tab.id, code: "return 1;" });

async function handedOver(target: { id: string; page: Page }) {
  const waiting = harness.ok("handoff", { tab: target.id, ...NEED });
  await noted(target);
  await approves(target.page);
  expect(await waiting).toContain(DONE);
}

test("handoff in a session a program shows names the need and neither waits nor notifies", async () => {
  const tab = await agentTab();
  const { ends } = await program("stdio");
  const answer = await harness.ok("handoff", { tab: tab.id, ...NEED });
  expect(answer).toContain(NEED.message);
  expect(answer).toContain(tab.id);
  expect(answer).toContain(NEED.until_text);
  expect(answer).not.toContain(DONE);
  expect(notes).toEqual([]);
  await approves(tab.page);
  ends();
});

test.each([
  ["no session", []],
  ["other sessions", ["another"]],
])("handoff notifies and waits while the program shows %s", async (_what, sessions) => {
  const tab = await ownerTab();
  const { ends } = await program(...sessions);
  await handedOver(tab);
  ends();
});

test("handoff notifies and waits for a tab of a session the program does not show", async () => {
  const tab = await ownerTab("another");
  const { ends } = await program("stdio");
  await handedOver(tab);
  ends();
});

test("a new list of sessions takes the place of the one before", async () => {
  const tab = await ownerTab();
  const { shows, ends } = await program("stdio");
  await shows([]);
  await handedOver(tab);
  ends();
});

test("a program that goes while a handoff is open leaves the owner notified and the agent told", async () => {
  const tab = await ownerTab();
  const { ends } = await program("stdio");
  await harness.ok("handoff", { tab: tab.id, ...NEED });
  ends();
  await noted(tab);
  expect(await events(tab)).not.toContain(DONE);
  await approves(tab.page);
  await eventually(() => tab.events.length > 0);
  expect(await events(tab)).toContain(`before this call): ${DONE}. Tab ${tab.id}`);
});

test("the agent is told when the time after the program went runs out", async () => {
  const tab = await ownerTab();
  const { ends } = await program("stdio");
  await harness.ok("handoff", { tab: tab.id, ...NEED, timeout_ms: 5000 });
  ends();
  await noted(tab);
  await eventually(() => tab.events.length > 0);
  expect(await events(tab)).toContain(
    "before this call): The user has not completed the step within 5 s",
  );
});

test("only what is still open is asked for once the program has gone", async () => {
  const [done, secret, again, left] = [
    await ownerTab(),
    await ownerTab(),
    await ownerTab(),
    await ownerTab(),
  ];
  const { ends } = await program("stdio");
  await inSequence([done, secret, again, again, left], ({ id }) =>
    harness.ok("handoff", { tab: id, ...NEED }),
  );
  await approves(done.page);
  const peer = await connectPeer(harness);
  peer.send({ kind: "secret", id: 1, tab: secret.id });
  await peer.done(1);
  await eventually(() => !done.handoff);
  ends();
  await noted(again, left);
  await Promise.all([approves(again.page), approves(left.page)]);
});

test("a handoff stays with the last program that shows its session", async () => {
  const tab = await ownerTab();
  const [first, second] = [await program("stdio"), await program("stdio")];
  await harness.ok("handoff", { tab: tab.id, ...NEED });
  first.ends();
  await second.shows(["stdio"]);
  expect(notes).toEqual([]);
  second.ends();
  await noted(tab);
  await approves(tab.page);
});

const UNSEEN = /cannot see tab t\d+.*browser: "owner"/s;

test.each([
  ["no program", undefined],
  ["a program that shows other sessions", "another"],
])(
  "handoff in the agents' browser with %s answers at once with the way to the owner",
  async (_what, session) => {
    const tab = await agentTab();
    const { ends } = await program(...(session ? [session] : []));
    const answer = await harness.call("handoff", { tab: tab.id, ...NEED });
    expect(answer).toMatchObject({ isError: true, text: expect.stringMatching(UNSEEN) });
    expect(answer.text).toContain(NEED.message);
    expect(notes).toEqual([]);
    ends();
  },
);

test("a program that goes while a handoff of the agents' browser is open leaves the agent the way", async () => {
  const tab = await agentTab();
  const { ends } = await program("stdio");
  await harness.ok("handoff", { tab: tab.id, ...NEED });
  ends();
  await eventually(() => tab.events.length > 0);
  expect(await events(tab)).toMatch(UNSEEN);
  expect(notes).toEqual([]);
});
