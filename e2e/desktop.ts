import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { repeatUntil } from "../src/shared/async.ts";

const NAMES = [
  "DISPLAY",
  "XAUTHORITY",
  "WAYLAND_DISPLAY",
  "HYPRLAND_INSTANCE_SIGNATURE",
  "DBUS_SESSION_BUS_ADDRESS",
];

export async function ownDesktop() {
  const number = randomInt(60_000, 65_000);
  const server = Bun.spawn(
    ["Xvfb", `:${number}`, "-screen", "0", "1600x1000x24", "-nolisten", "tcp", "-noreset"],
    { stdout: "ignore", stderr: "ignore" },
  );
  await repeatUntil(async () => existsSync(`/tmp/.X11-unix/X${number}`) || undefined, {
    delayMs: () => 50,
    giveUp: () => server.exitCode !== null,
  });
  const before = NAMES.map((name) => [name, process.env[name]] as const);
  for (const name of NAMES) delete process.env[name];
  process.env.DISPLAY = `:${number}`;
  process.env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
  return {
    screen: { number, cookie: Buffer.alloc(16) },
    async close() {
      for (const [name, value] of before)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      server.kill();
      await server.exited;
    },
  };
}

async function said(...command: string[]) {
  const child = Bun.spawn(command, { env: process.env, stdout: "pipe", stderr: "ignore" });
  return (await new Response(child.stdout).text()).trim();
}

export async function windowNames() {
  const ids = await said("xdotool", "search", "--onlyvisible", "--name", ".");
  return Promise.all(
    ids
      .split("\n")
      .filter(Boolean)
      .map((id) => said("xdotool", "getwindowname", id)),
  );
}
