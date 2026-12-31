import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { startMcpHarness } from "../tests/mcpHarness.ts";

const LOCALE = ["LANG", "LC_ALL", "LC_CTYPE"] as const;
const before = LOCALE.map((name) => [name, process.env[name]] as const);

afterEach(() => {
  for (const [name, value] of before)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

test.each([
  ["no language", {}],
  ["LANG=C", { LANG: "C" }],
  ["LC_ALL=POSIX", { LANG: "en_US.UTF-8", LC_ALL: "POSIX" }],
  ["LC_CTYPE=C", { LANG: "en_US.UTF-8", LC_CTYPE: "C" }],
  ["the name of a language that is not installed", { LANG: "xx_XX.UTF-8" }],
])("a site gets a file with letters beyond ASCII in its name under %s", async (_, locale) => {
  for (const name of LOCALE) delete process.env[name];
  Object.assign(process.env, locale);
  const harness = await startMcpHarness({ name: "file-names" });
  try {
    const { page } = await harness.deps.manager.openTab("stdio");
    await page.setContent('<input type="file">');
    const file = path.join(harness.workDir, "fiş Ğ.txt");
    await writeFile(file, "kırk iki");

    await page.locator("input").setInputFiles(file);

    const got = await page.evaluate(async () => {
      const [first] = document.querySelector("input")?.files ?? [];
      return first && [first.name, await first.text()];
    });
    expect(got).toEqual(["fiş Ğ.txt", "kırk iki"]);
  } finally {
    await harness.close();
  }
});
