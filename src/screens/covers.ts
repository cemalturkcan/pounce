import type { CDPSession, Page } from "playwright-core";
import { z } from "zod";
import type { Tab } from "../browser/tab.ts";
import { parseJson } from "../shared/decode.ts";
import type { Redactor } from "../shared/output.ts";
import { typedPattern, type TypedValues } from "../shared/secrets.ts";
import { agentsDone } from "./holder.ts";

const WORLD = "pounce-covers";
const BINDING = "pounceTyped";
const FORGET_AFTER_CLOSE_MS = 60_000;

const TURKISH_CODE = "kod(u|um|un|umuz|unuz|lar|lari|lariniz)?(u|un|i|in|nu|nun|ni|nin|a|na)?";
const TURKISH_NUMBER = "numara(yi|lar|lari|lariniz|si|m|miz|n|niz)?(i|in|ni|nin|a|na)?";
const PRIVATE_NAMES = [
  "(credit|debit|bank|gift|payment)?card( s)? ?(numbers?|no|num|nr)",
  "cc ?(number|num|no|exp|csc|cvc|cvv)",
  "(card)?(cvv2?|cvc2?|csc)( ?code)?",
  "(security|verification|confirmation|auth(entication)?|login|sms) ?codes?",
  "one ?time ?(codes?|passwords?|passcodes?)|otp|totp|2fa|mfa",
  "passwords?|passphrases?|pass ?codes?|pin(im|iniz)?(i|in)?(?! ?code)",
  `((kredi|banka|debit|odeme|hediye) ?karti|kart(in|inizin)?) ?(${TURKISH_NUMBER}|no(su|nuz)?(nu|u)?)`,
  `(guvenlik|dogrulama|onay|sms) ?${TURKISH_CODE}|tek kullanimlik`,
  "sifre(yi|ler|leri|leriniz|si|m|miz|n|niz)?(i|in|ni|nin|e|ne)?",
  "parola(yi|lar|lari|lariniz|si|m|miz|n|niz)?(i|in|ni|nin|a|na)?",
  "(kredit|bank|debit|giro|ec|zahlungs|geschenk)?karten ?(nummern?|nr)",
  "((kredit)?karten ?)?(prufnummern?|sicherheitscodes?)|bestatigungscodes?",
  "[a-z]*(passwort|kennwort)(e?s|e|ern?|bestatigung|wiederholung|eingabe)?",
  "(numeros? ?(de )?|n(o|um)? de )((la|ma|ta|votre) )?cartes?",
  "codes? de (securite|verification)|mots? de passe",
  "(numeros? ?(de )?|n(o|um)? de )((la|mi|tu|su) )?tarjetas?",
  "codigos? de (seguridad|verificacion)|contrasenas?",
];

const report = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(["typing", "typed", "kept", "found"]),
    field: z.string(),
    value: z.string(),
    part: z.enum(["values", "codes", "boxes"]),
  }),
  z.object({ kind: z.literal("key") }),
  z.object({ kind: z.literal("replaced"), field: z.string() }),
]);
const held = z.array(z.object({ field: z.string(), value: z.string() }));

declare global {
  var pounceFields: () => z.infer<typeof held>;
  var pounceCover: (fields: string[], pattern: string) => void;
  var pounceUncover: () => void;
  var pounceLook: () => void;
  var pounceEchoes: (hidden: boolean) => void;
}

function watchFields(tell: (text: string) => void, names: string) {
  type Field = HTMLInputElement | HTMLTextAreaElement;
  type Report = z.infer<typeof report>;
  const COVER = {
    "-webkit-text-security": "disc",
    "-webkit-text-fill-color": "transparent",
    color: "transparent",
    "text-shadow": "none",
    "caret-color": "transparent",
    "background-image": "none",
    "background-color": "rgb(107, 107, 107)",
  };
  const NAME = new RegExp(`(?<![a-z])(${names})(?![a-z])`);
  const TOKENS = /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:$|\s)/i;
  const TEXT = new Set(["text", "password", "tel", "number", "search", "url", "email"]);
  const HIGHLIGHT = "pounce-cover";
  const ids = new WeakMap<Field, string>();
  const fields = new Map<string, Field>();
  const passwords = new WeakSet<Field>();
  const whole = new WeakSet<Field>();
  const covered = new Map<Field, Map<string, [string, string]>>();
  const roots = new Set<Document | ShadowRoot>();
  const ranges = new Map<Text, Range[]>();
  const echoes = new Map<Text, string>();
  const marks = new Highlight();
  const sheet = new CSSStyleSheet();
  let pattern: RegExp | undefined;

  marks.priority = 2 ** 30;
  sheet.replaceSync(
    `::highlight(${HIGHLIGHT}) { color: transparent; background-color: #6b6b6b; text-shadow: none; -webkit-text-fill-color: transparent; -webkit-text-stroke-color: transparent; }`,
  );

  const send = (message: Report) => tell(JSON.stringify(message));
  const isField = (node: EventTarget | null | undefined): node is Field =>
    node instanceof HTMLTextAreaElement ||
    (node instanceof HTMLInputElement && TEXT.has(node.type));

  function idOf(field: Field) {
    const known = ids.get(field);
    if (known) return known;
    const id = String(fields.size + 1);
    ids.set(field, id);
    fields.set(id, field);
    return id;
  }

  function boxesOf(field: Field) {
    if (field.maxLength !== 1) return [];
    let around = field.parentElement;
    for (let level = 0; around && level < 5; level += 1) {
      const boxes = [...around.querySelectorAll("input")].filter(
        (box) => isField(box) && box.maxLength === 1,
      );
      if (boxes.length >= 4) return boxes;
      around = around.parentElement;
    }
    return [];
  }

  function namesOf(field: Field) {
    const labels = [
      ...(field.labels ?? []),
      ...(field.getAttribute("aria-labelledby") ?? "")
        .split(/\s+/)
        .flatMap((id) => (id && document.getElementById(id)) || []),
    ].map((label) => (label.textContent ?? "").trim().slice(0, 80));
    const own = ["name", "id", "placeholder", "aria-label"].map((name) => field.getAttribute(name));
    return [...own, ...labels]
      .map((text) =>
        (text ?? "")
          .replace(/([a-z])([A-Z])/g, "$1 $2")
          .normalize("NFD")
          .replace(/\p{M}/gu, "")
          .toLowerCase()
          .replace(/ı/g, "i")
          .replace(/[^a-z\d]+/g, " "),
      )
      .join(" | ");
  }

  const isPrivate = (field: Field) =>
    field.type === "password" ||
    passwords.has(field) ||
    ids.has(field) ||
    TOKENS.test(field.autocomplete) ||
    NAME.test(namesOf(field)) ||
    boxesOf(field).length > 0;

  function tellValue(kind: "typing" | "typed" | "kept", field: Field) {
    const boxes = boxesOf(field);
    const [first] = boxes;
    if (!first) return send({ kind, field: idOf(field), value: field.value, part: "values" });
    for (const box of kind === "typed" ? boxes : [field])
      if (box === field || box.value)
        send({ kind, field: idOf(box), value: box.value, part: "boxes" });
    const code = boxes.map((box) => box.value).join("");
    send({ kind, field: `${idOf(first)}+`, value: code, part: "codes" });
  }

  function apply(field: Field) {
    for (const [name, value] of Object.entries(COVER))
      if (field.style.getPropertyValue(name) !== value || !field.style.getPropertyPriority(name))
        field.style.setProperty(name, value, "important");
  }

  function cover(field: Field) {
    if (!covered.has(field))
      covered.set(
        field,
        new Map(
          Object.keys(COVER).map((name) => [
            name,
            [field.style.getPropertyValue(name), field.style.getPropertyPriority(name)],
          ]),
        ),
      );
    apply(field);
  }

  function uncover(field: Field) {
    const before = covered.get(field);
    covered.delete(field);
    for (const [name, [value, priority]] of before ?? [])
      if (value) field.style.setProperty(name, value, priority);
      else field.style.removeProperty(name);
    if (before && field.getAttribute("style") === "") field.removeAttribute("style");
  }

  function mark(text: Text) {
    for (const range of ranges.get(text) ?? []) marks.delete(range);
    ranges.delete(text);
    if (!pattern) return;
    const found = [...text.data.matchAll(pattern)].map((match) => {
      const range = new Range();
      range.setStart(text, match.index);
      range.setEnd(text, match.index + match[0].length);
      marks.add(range);
      return range;
    });
    if (found.length) ranges.set(text, found);
  }

  function shows(field: Field) {
    return pattern !== undefined && field.value.search(pattern) >= 0;
  }

  function look(start: Node) {
    const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node: Node | null = start; node; node = walker.nextNode()) {
      if (node instanceof Text) mark(node);
      else if (isField(node)) {
        if (shows(node)) cover(node);
      } else if (node instanceof Element && node.shadowRoot) {
        watch(node.shadowRoot);
        look(node.shadowRoot);
      }
    }
  }

  const changes = new MutationObserver((records) => {
    for (const { type, target, oldValue, attributeName, addedNodes } of records) {
      if (attributeName === "type" && oldValue?.toLowerCase() === "password" && isField(target))
        passwords.add(target);
      if (!pattern) continue;
      if (type === "characterData" && target instanceof Text) mark(target);
      else if (type === "childList") for (const node of addedNodes) look(node);
      else if (isField(target)) {
        if (covered.has(target)) apply(target);
        else if (shows(target)) cover(target);
      }
    }
  });

  function observe(root: Document | ShadowRoot) {
    const covering = pattern !== undefined;
    changes.observe(root, {
      subtree: true,
      childList: covering,
      characterData: covering,
      attributeOldValue: true,
      attributeFilter: covering ? ["type", "style", "value"] : ["type"],
    });
    if (covering && !root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets.push(sheet);
  }

  function watch(root: Document | ShadowRoot) {
    if (roots.has(root)) return;
    roots.add(root);
    observe(root);
  }

  function typing(event: Event) {
    const [field, ...around] = event.composedPath();
    if (!event.isTrusted || !isField(field) || !isPrivate(field)) return;
    for (const root of around) if (root instanceof ShadowRoot) watch(root);
    if (event.type === "beforeinput") {
      const all = field.selectionStart === 0 && field.selectionEnd === field.value.length;
      if (all) whole.add(field);
      else whole.delete(field);
      send({ kind: "key" });
      return;
    }
    if (covered.has(field) && (whole.has(field) || !field.value)) {
      uncover(field);
      send({ kind: "replaced", field: idOf(field) });
      return;
    }
    tellValue("typing", field);
    setTimeout(() => tellValue("typed", field));
  }

  window.addEventListener("beforeinput", typing, true);
  window.addEventListener("input", typing, true);
  window.addEventListener(
    "change",
    (event) => {
      const [field] = event.composedPath();
      if (isField(field) && ids.has(field)) tellValue("kept", field);
    },
    true,
  );
  const restored = () => {
    for (const field of document.querySelectorAll<Field>("input, textarea"))
      if (isField(field) && field.value && field.maxLength !== 1)
        if (isPrivate(field))
          send({ kind: "found", field: idOf(field), value: field.value, part: "values" });
  };
  window.addEventListener("DOMContentLoaded", restored);
  window.addEventListener("pageshow", restored);
  watch(document);

  globalThis.pounceFields = () => [...fields].map(([field, { value }]) => ({ field, value }));

  globalThis.pounceCover = (chosen, source) => {
    pattern = new RegExp(source, "gu");
    CSS.highlights.set(HIGHLIGHT, marks);
    for (const root of roots) observe(root);
    for (const id of chosen) {
      const field = fields.get(id);
      if (field?.value) cover(field);
    }
    look(document);
  };

  globalThis.pounceUncover = () => {
    pattern = undefined;
    for (const field of covered.keys()) uncover(field);
    marks.clear();
    ranges.clear();
    CSS.highlights.delete(HIGHLIGHT);
    for (const root of roots) {
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter((one) => one !== sheet);
      observe(root);
    }
  };

  globalThis.pounceEchoes = (hidden) => {
    if (hidden)
      for (const text of ranges.keys()) {
        echoes.set(text, text.data);
        if (pattern) text.data = text.data.replace(pattern, (found) => "•".repeat(found.length));
      }
    else {
      for (const [text, data] of echoes) text.data = data;
      echoes.clear();
    }
  };

  globalThis.pounceLook = () => {
    if (pattern) look(document);
  };
}

type Part = keyof TypedValues;
type Values = { part: Part; now: string[]; kept: Set<string> };
type World = { session: CDPSession; id: number; typed: Map<string, Values> };
type Covered = { worlds: Set<World>; values: Set<Values> };

const pages = new WeakMap<Page, (expression: string) => Promise<void>>();

export async function renewCovers(page: Page) {
  await pages.get(page)?.("pounceLook()");
}

export async function withoutEchoes<Result>(page: Page, work: () => Promise<Result>) {
  const evaluate = pages.get(page);
  if (!evaluate) return work();
  await evaluate("pounceLook()");
  await evaluate("pounceEchoes(true)");
  try {
    return await work();
  } finally {
    await evaluate("pounceEchoes(false)");
  }
}

async function run(state: Covered, world: World, expression: string) {
  try {
    const { result, exceptionDetails } = await world.session.send("Runtime.evaluate", {
      contextId: world.id,
      expression,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error("A private field could not be covered.");
    return result.value;
  } catch (cause) {
    if (state.worlds.has(world)) throw cause;
    return undefined;
  }
}

function typedValues(all: Iterable<Values>) {
  const typed: TypedValues = { values: [], codes: [], boxes: [] };
  for (const { part, now, kept } of all) typed[part].push(...now, ...kept);
  return typed;
}

export class Covers {
  private readonly tabs = new WeakMap<Tab, Covered>();
  private readonly redactor: Redactor;
  private readonly firstKey: (tab: Tab) => void;

  constructor(redactor: Redactor, firstKey: (tab: Tab) => void) {
    this.redactor = redactor;
    this.firstKey = firstKey;
  }

  redact(text: string) {
    return this.redactor.redact(text);
  }

  private stateOf(tab: Tab) {
    const known = this.tabs.get(tab);
    if (known) return known;
    const state: Covered = { worlds: new Set(), values: new Set() };
    this.tabs.set(tab, state);
    pages.set(tab.page, async (expression) => {
      await Promise.all(
        [...state.worlds]
          .filter((world) => world.typed.size > 0)
          .map((world) => run(state, world, expression)),
      );
    });
    tab.page.once("close", () => {
      state.worlds.clear();
      void agentsDone(tab).then(() => {
        setTimeout(() => this.redactor.cover(tab.id), FORGET_AFTER_CLOSE_MS).unref();
      });
    });
    return state;
  }

  async watch(tab: Tab, session: CDPSession) {
    const state = this.stateOf(tab);
    const drop = (matches: (world: World) => boolean) => {
      for (const world of state.worlds)
        if (world.session === session && matches(world)) state.worlds.delete(world);
    };
    session.on("Runtime.executionContextCreated", ({ context }) => {
      if (context.name === WORLD) state.worlds.add({ session, id: context.id, typed: new Map() });
    });
    session.on("Runtime.executionContextDestroyed", ({ executionContextId }) =>
      drop(({ id }) => id === executionContextId),
    );
    session.on("Runtime.executionContextsCleared", () => drop(() => true));
    session.once("close", () => drop(() => true));
    session.on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
      if (name !== BINDING) return;
      const heard = parseJson(payload, report);
      const world = [...state.worlds].find(
        (one) => one.session === session && one.id === executionContextId,
      );
      if (heard.success && world) this.heard(tab, state, world, heard.data);
    });
    await session.send("Runtime.enable");
    await session.send("Runtime.addBinding", { name: BINDING, executionContextName: WORLD });
    await session.send("Page.addScriptToEvaluateOnNewDocument", {
      worldName: WORLD,
      source: `(${watchFields.toString()})(${BINDING}, ${JSON.stringify(PRIVATE_NAMES.join("|"))})`,
      runImmediately: true,
    });
  }

  private heard(tab: Tab, state: Covered, world: World, message: z.infer<typeof report>) {
    const owners = tab.screen?.holder?.state === "held";
    if (message.kind === "key") {
      if (owners) this.firstKey(tab);
      return;
    }
    const { field } = message;
    if (message.kind === "replaced") {
      if (!owners) world.typed.delete(field);
      return;
    }
    const { kind, value, part } = message;
    if (kind === "found") {
      const known = [...state.values].some(
        ({ now, kept }) => now.includes(value) || kept.has(value),
      );
      if (!value || !known) return;
      this.add(state, world, field, value, part);
      if (!owners) void this.coverWorld(state, world).catch(() => undefined);
    } else if (owners && kind === "typing") {
      const values = this.valuesOf(state, world, field, part);
      values.now = [value];
    } else if (owners || world.typed.has(field)) {
      const values = this.add(state, world, field, value, part);
      if (kind === "kept") for (const each of values.now) values.kept.add(each);
    } else return;
    this.publish(tab, state);
  }

  private valuesOf(state: Covered, world: World, field: string, part: Part): Values {
    const values = world.typed.get(field) ?? { part, now: [], kept: new Set() };
    world.typed.set(field, values);
    state.values.add(values);
    return values;
  }

  private add(state: Covered, world: World, field: string, value: string, part: Part = "values") {
    const values = this.valuesOf(state, world, field, part);
    if (!values.now.includes(value)) values.now.push(value);
    return values;
  }

  private publish(tab: Tab, state: Covered) {
    this.redactor.cover(tab.id, typedValues(state.values));
  }

  private coverWorld(state: Covered, world: World) {
    const pattern = typedPattern(typedValues(world.typed.values()));
    if (!pattern) return Promise.resolve();
    const fields = JSON.stringify([...world.typed.keys()]);
    return run(state, world, `pounceCover(${fields}, ${JSON.stringify(pattern)})`);
  }

  async cover(tab: Tab) {
    const state = this.stateOf(tab);
    await Promise.all(
      [...state.worlds].map(async (world) => {
        const present = held.safeParse(await run(state, world, "pounceFields()"));
        for (const { field, value } of present.data ?? [])
          if (world.typed.has(field)) this.add(state, world, field, value);
        this.publish(tab, state);
        await this.coverWorld(state, world);
      }),
    );
  }

  async uncover(tab: Tab) {
    const state = this.stateOf(tab);
    await Promise.all([...state.worlds].map((world) => run(state, world, "pounceUncover()")));
  }
}
