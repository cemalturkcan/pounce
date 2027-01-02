import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync } from "node:fs";
import { z } from "zod";
import { BrowserManager } from "../../src/browser/manager.ts";
import { loadConfig } from "../../src/config/config.ts";
import { lendWindow, takeBackWindow } from "../../src/screens/owner-tabs.ts";
import { startScreens } from "../../src/screens/socket.ts";
import { connectSocket } from "../../e2e/screens-peer.ts";
import { repeatUntil } from "../../src/shared/async.ts";
import { parseJsonOrThrow } from "../../src/shared/decode.ts";

const runtime = "/run/pounce-test";
assert.equal(process.env.XDG_RUNTIME_DIR, runtime);
assert.equal(process.env.DISPLAY, undefined);
assert.equal(process.env.WAYLAND_DISPLAY, undefined);
assert.equal(process.env.HYPRLAND_INSTANCE_SIGNATURE, undefined);
assert.equal(import.meta.dir, "/repo/tests/hyprland");
const scale = Number(process.argv[2]);
assert([1, 1.5].includes(scale));

function command(...args: string[]) {
  const run = Bun.spawnSync(args);
  assert.equal(run.exitCode, 0, run.stderr.toString());
  return run.stdout.toString().trim();
}
async function waitFor<T>(read: () => T | undefined) {
  const value = await repeatUntil(async () => read(), {
    delayMs: () => 20,
    giveUp: (count) => count >= 500,
  });
  assert.notEqual(value, undefined);
  return value!;
}
function start(args: string[], env = process.env) {
  return Bun.spawn(args, { env, stdout: "ignore", stderr: "ignore" });
}
async function stop(child: ReturnType<typeof start>) {
  child.kill();
  await child.exited;
}

async function checkWindows(signature: string) {
  assert(signature && process.env.HYPRLAND_INSTANCE_SIGNATURE === signature);
  const ctl = (name: string) => command("hyprctl", "-i", signature, "-j", name);
  const window = z.object({
    class: z.string(),
    title: z.string(),
    floating: z.boolean(),
    xwayland: z.boolean(),
    workspace: z.object({ name: z.string() }),
  });
  const clients = () => parseJsonOrThrow(ctl("clients"), z.array(window));
  const active = () =>
    parseJsonOrThrow(ctl("activewindow"), z.object({ class: z.string().optional() })).class;
  const focused = () => assert.equal(active(), "sentinel");
  const foot = start(["foot", "--app-id=sentinel", "/usr/bin/sleep", "infinity"]);
  const manager = new BrowserManager(
    loadConfig({
      ...process.env,
      WEB_AGENT_PASSWORD_STORE: "basic",
      WEB_AGENT_SECRETS: "none",
      WEB_AGENT_DEFAULT_LAUNCH_ARGS: "--mute-audio",
    }),
  );
  try {
    await waitFor(() => (active() === "sentinel" ? true : undefined));
    delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
    await assert.rejects(manager.ensureContext("owner"), /HYPRLAND_INSTANCE_SIGNATURE/);
    process.env.HYPRLAND_INSTANCE_SIGNATURE = signature;
    let events = "";
    const updates = await Bun.connect({
      unix: runtime + "/hypr/" + signature + "/.socket2.sock",
      socket: {
        data(_socket, data) {
          events += data.toString();
        },
      },
    });
    try {
      const context = await manager.ensureContext("owner");
      await waitFor(() => (clients().length === 2 ? true : undefined));
      focused();
      const account = "https://192.0.2.10/";
      await context.route(account + "**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<h1>Account</h1><button onclick=\"window.open('/login','signin','width=360,height=240')\">Sign in</button><button id=framed onclick=\"frames[0].open('/framed','framed','width=360,height=240')\">Framed</button><iframe></iframe>",
        }),
      );
      const tab = await manager.openTab("job", "owner");
      focused();
      await tab.page.goto(account);
      focused();
      assert.equal(await tab.page.evaluate(() => devicePixelRatio), scale);
      const screenshot = await tab.page.screenshot();
      assert.equal(
        screenshot.readUInt32BE(16),
        Math.round(await tab.page.evaluate(() => innerWidth * devicePixelRatio)),
      );
      const end = manager.beginAction(tab, "click", "job");
      try {
        const [popup] = await Promise.all([
          tab.page.waitForEvent("popup"),
          tab.page.click("button"),
        ]);
        assert.equal(await popup.evaluate(() => opener !== null), true);
        const chrome = clients().filter((item) => item.class !== "sentinel");
        assert.equal(chrome.length, 1);
        assert(
          chrome.every(
            (item) =>
              !item.xwayland &&
              item.class === "google-chrome" &&
              item.workspace.name.startsWith("special:pounce-"),
          ),
        );
        focused();
        await popup.close();
        focused();
      } finally {
        end();
      }
      assert(
        !events
          .split("\n")
          .some(
            (line) =>
              line.startsWith("activewindow>>") && !line.startsWith("activewindow>>sentinel,"),
          ),
        events,
      );
      const agents = () => clients().find((item) => item.class !== "sentinel")?.workspace.name;
      const silent = agents();
      assert(silent?.startsWith("special:pounce-"));
      const title = await tab.page.title();
      const starts = (...args: string[]) =>
        command(
          "google-chrome-stable",
          "--user-data-dir=" + loadConfig(process.env).profileDir,
          ...args,
        );
      const owners = () =>
        clients().filter(
          (item) => item.class === "google-chrome" && !item.workspace.name.startsWith("special:"),
        );
      const working = manager.beginAction(tab, "click", "job");
      starts("--new-window", "about:blank");
      await waitFor(() => (owners().length === 1 ? true : undefined));
      working();
      assert.deepEqual(
        owners().map(({ floating, workspace }) => ({ floating, workspace: workspace.name })),
        [{ floating: false, workspace: "1" }],
      );
      await waitFor(() => (active() === "google-chrome" ? true : undefined));
      const own = context.pages().filter((page) => !manager.tabOf(page));
      await own.at(-1)?.close();
      await waitFor(() => (active() === "sentinel" ? true : undefined));
      await tab.page.evaluate(() => {
        const link = document.createElement("a");
        link.href = "/stray";
        link.textContent = "Stray";
        document.body.append(link);
      });
      const [page] = await Promise.all([
        context.waitForEvent("page", (found) => found.url().endsWith("/stray")),
        tab.page.click("a", { modifiers: ["Shift"] }),
      ]);
      assert.equal(clients().length, 2);
      focused();
      await page.close();
      const [fromFrame] = await Promise.all([
        tab.page.waitForEvent("popup"),
        tab.page.click("#framed"),
      ]);
      assert.equal(clients().length, 2);
      focused();
      await fromFrame.close();
      const lent = async () => {
        await lendWindow(tab.page);
        await waitFor(() => (active() === "google-chrome" ? true : undefined));
        assert(!agents()?.startsWith("special:"));
        assert.equal(await tab.page.title(), title);
      };
      const taken = async <T>(finish: () => Promise<T>) => {
        await finish();
        await waitFor(() => (agents() === silent ? true : undefined));
        await waitFor(() => (active() === "sentinel" ? true : undefined));
      };
      await lent();
      await taken(() => takeBackWindow(tab.page));
      await lent();
      await taken(() => manager.closeTab(tab.id));
      const stopScreens = await startScreens(manager, () => false);
      assert(manager.screens);
      const peer = await connectSocket(manager.screens.path);
      try {
        peer.send({ kind: "owner_open", address: account, id: 1 });
        assert.equal((await peer.done(1)).kind, "done");
        await waitFor(() => (active() === "google-chrome" ? true : undefined));
        assert(
          clients().some(
            (item) =>
              item.class === "google-chrome" &&
              !item.floating &&
              !item.workspace.name.startsWith("special:"),
          ),
        );
      } finally {
        peer.socket.destroy();
        stopScreens?.();
      }
      await manager.shutdown();
      focused();
    } finally {
      updates.end();
    }
  } finally {
    await manager.shutdown();
    await stop(foot);
  }
}

command(
  "wayland-scanner",
  "server-header",
  "/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml",
  "/tmp/xdg-shell-protocol.h",
);
command(
  "cc",
  "-I/tmp",
  "/repo/tests/hyprland/parent.c",
  ...command("pkg-config", "--cflags", "--libs", "wlroots-0.20", "wayland-server").split(/\s+/),
  "-o",
  "/tmp/parent",
);
await Bun.write(
  "/tmp/hyprland.lua",
  'hl.monitor({output="",mode="1440x900@60",position="auto",scale=' +
    scale +
    "})\nhl.config({animations={enabled=false}, xwayland={enabled=false}, misc={focus_on_activate=true}})\n",
);
const parent = start(["/tmp/parent"], {
  ...process.env,
  WLR_BACKENDS: "headless",
  WLR_HEADLESS_OUTPUTS: "1",
  WLR_RENDERER: "gles2",
});
try {
  await waitFor(() => (existsSync(runtime + "/wayland-parent") ? true : undefined));
  const compositor = start(["Hyprland", "--config", "/tmp/hyprland.lua"], {
    ...process.env,
    WAYLAND_DISPLAY: "wayland-parent",
  });
  try {
    const dir = runtime + "/hypr";
    const signature = await waitFor(() =>
      existsSync(dir)
        ? readdirSync(dir).find((name) => existsSync(dir + "/" + name + "/.socket.sock"))
        : undefined,
    );
    const display = await waitFor(() =>
      readdirSync(runtime).find(
        (name) => /^wayland-\d+$/.test(name) && statSync(runtime + "/" + name).isSocket(),
      ),
    );
    process.env.HYPRLAND_INSTANCE_SIGNATURE = signature;
    process.env.WAYLAND_DISPLAY = display;
    await checkWindows(signature);
  } finally {
    await stop(compositor);
  }
} finally {
  await stop(parent);
}
