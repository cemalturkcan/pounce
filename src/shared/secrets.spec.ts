import { expect, test } from "bun:test";
import { Redactor } from "./output.ts";
import { GopassStore, parseEntry, registerSecret, typedPattern } from "./secrets.ts";

test("registerSecret masks passwords and custom fields, OTPs briefly, usernames never", () => {
  let now = 0;
  const redactor = new Redactor(() => now);
  registerSecret(redactor, "site", "password", "pw-secret-1");
  registerSecret(redactor, "site", "username", "person@example.test");
  registerSecret(redactor, "site", "api_key", "key-secret-2");
  registerSecret(redactor, "site", "otp", "654321");
  expect(redactor.redact("pw-secret-1 person@example.test key-secret-2 654321")).toBe(
    "<secret:site:password> person@example.test <secret:site:api_key> <secret:site:otp>",
  );
  now += 3 * 60 * 1000;
  expect(redactor.redact("654321 pw-secret-1")).toMatch(/^654321 <secret:site:password>$/);
});

test("parseEntry splits the password line from key-value fields", () => {
  const entry = parseEntry(
    "s3cret-value\nusername: person@example.test\nurl: https://example.test/login\nnote without colon\n",
  );
  expect(entry.password).toBe("s3cret-value");
  expect(entry.fields.get("username")).toBe("person@example.test");
  expect(entry.fields.get("url")).toBe("https://example.test/login");
});

test("GopassStore resolves fields without a shell and rejects option-like names", async () => {
  const calls: string[][] = [];
  const store = new GopassStore(async (args) => {
    calls.push(args);
    if (args[0] === "ls") return "web/shop\nweb/mail\n";
    if (args[0] === "otp") return "123456\n";
    return "pw-value\nlogin: shopper\n";
  });
  expect(await store.list("SHOP")).toStrictEqual(["web/shop"]);
  expect(await store.get("web/shop", "password")).toBe("pw-value");
  expect(await store.get("web/shop", "username")).toBe("shopper");
  expect(await store.get("web/shop", "otp")).toBe("123456");
  expect(calls.at(-1)).toStrictEqual(["otp", "-o", "--", "web/shop"]);
  await expect(store.get("web/shop", "pin")).rejects.toThrow(/has no pin field/);
  await expect(store.get("--clip", "password")).rejects.toThrow(/Invalid secret name/);
});

const covered = (text: string, typed: Partial<Parameters<typeof typedPattern>[0]>) =>
  text.replace(new RegExp(typedPattern({ values: [], codes: [], boxes: [], ...typed }), "gu"), "#");

test.each([
  ["a letter word", "abc", "abc, (abc) abc1 abcd xabc", "#, (#) #1 abcd xabc"],
  ["a three-digit code", "417", "417 cvv417 4170 1417 3.417 417.", "# cvv# 4170 1417 3.417 #."],
  [
    "a mark of a snapshot",
    "417",
    "[ref=f417e417] [box=1,417,2,3]: 417",
    "[ref=f417e417] [box=1,417,2,3]: #",
  ],
  ["a longer number", "4170", "4170 20264170", "# 20264170"],
  ["a card with spaces", "4111111111111111", "4111 1111 1111 1111", "#"],
  [
    "a card typed with spaces",
    "4111 1111 1111 1111",
    "4111-1111-1111-1111 4111111111111111",
    "# #",
  ],
  ["a sent form", "a!7", "pw=a%217&x=1", "pw=#&x=1"],
  ["markup", 'a<"&b', '<p>a&lt;"&amp;b</p><p t="a&lt;&quot;&amp;b">', '<p>#</p><p t="#">'],
  ["quoted printable", "ş=ğ1", "x=C5=9F=3D=C4=9F1", "x#"],
] as const)("a typed value is covered in %s", (_case, value, text, expected) => {
  expect(covered(text, { values: [value] })).toBe(expected);
});

test("a code in boxes is covered as a list and in the lines of its boxes alone", () => {
  const text =
    '["5", "8", "2"] 5 items\n  - textbox "One" [ref=e5]: "5"\n  - textbox "Two" [ref=e8]: 8';
  expect(covered(text, { codes: ["582"], boxes: ["5", "8", "2"] })).toBe(
    '["#"] 5 items\n  - textbox "One" [ref=e5]: "#"\n  - textbox "Two" [ref=e8]: #',
  );
});
