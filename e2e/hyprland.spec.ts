import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { PACKAGE_DIR } from "../src/config/version.ts";

const required = ["Hyprland", "hyprctl", "bwrap", "foot", "cc", "wayland-scanner", "pkg-config"];
const missing = required.filter((name) => !Bun.which(name));
const render = existsSync("/dev/dri")
  ? readdirSync("/dev/dri")
      .filter((file) => /^renderD\d+$/.test(file))
      .toSorted()
      .at(-1)
  : undefined;
if (!render) missing.push("render-only DRM node");
if (!missing.length && Bun.spawnSync(["pkg-config", "--exists", "wlroots-0.20"]).exitCode !== 0)
  missing.push("wlroots-0.20 development files");
const reason = missing.length ? " (missing " + missing.join(", ") + ")" : "";

for (const scale of [1, 1.5]) {
  test.skipIf(missing.length > 0)(
    "native Hyprland keeps the focused client at scale " + scale + reason,
    async () => {
      const device = "/dev/dri/" + render;
      const child = Bun.spawn(
        [
          "bwrap",
          "--unshare-all",
          "--new-session",
          "--die-with-parent",
          "--clearenv",
          "--ro-bind",
          "/usr",
          "/usr",
          "--symlink",
          "usr/bin",
          "/bin",
          "--symlink",
          "usr/lib",
          "/lib",
          "--symlink",
          "usr/lib",
          "/lib64",
          ...[
            "/etc/fonts",
            "/etc/passwd",
            "/etc/group",
            "/etc/ld.so.cache",
            "/sys",
            "/opt/google/chrome",
          ].flatMap((file) => ["--ro-bind", file, file]),
          "--proc",
          "/proc",
          "--dev",
          "/dev",
          "--dev-bind",
          device,
          device,
          "--tmpfs",
          "/tmp",
          "--dir",
          "/run",
          "--perms",
          "0700",
          "--dir",
          "/run/pounce-test",
          "--dir",
          "/home/test",
          "--ro-bind",
          PACKAGE_DIR,
          "/repo",
          "--ro-bind",
          process.execPath,
          "/tools/bun",
          "--chdir",
          "/repo",
          ...Object.entries({
            PATH: "/usr/bin:/tools",
            LANG: "C.UTF-8",
            HOME: "/home/test",
            XDG_CONFIG_HOME: "/home/test/config",
            XDG_STATE_HOME: "/home/test/state",
            XDG_DATA_HOME: "/home/test/data",
            XDG_CACHE_HOME: "/home/test/cache",
            XDG_RUNTIME_DIR: "/run/pounce-test",
            XDG_SESSION_TYPE: "wayland",
            HYPRLAND_NO_SD_VARS: "1",
            HYPRLAND_NO_SD_TARGET: "1",
            HYPRLAND_NO_SD_NOTIFY: "1",
            HYPRLAND_NO_CRASHREPORTER: "1",
            DBUS_SESSION_BUS_ADDRESS: "disabled:",
            PULSE_SERVER: "unix:/run/pounce-test/none",
            PIPEWIRE_RUNTIME_DIR: "/run/pounce-test/none",
            WLR_RENDER_DRM_DEVICE: device,
            AQ_DRM_DEVICES: "/dev/none",
          }).flatMap(([key, value]) => ["--setenv", key, value]),
          "/tools/bun",
          "/repo/tests/hyprland/desktop.ts",
          String(scale),
        ],
        { stdout: "ignore", stderr: "pipe" },
      );
      const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(code, stderr).toBe(0);
    },
  );
}
