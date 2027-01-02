import { readFileSync, rmSync } from "node:fs";
import type { CDPSession } from "playwright-core";
import { z } from "zod";
import { runCommand } from "../cli/process.ts";
import { logEvent } from "../log/logger.ts";
import { repeatUntil } from "../shared/async.ts";
import { parseJsonOrThrow } from "../shared/decode.ts";
import { ToolError } from "../shared/errors.ts";
import { leftBehind, privateFile } from "./displays.ts";

const PLACED_POLLS = 250;
const PLACED_POLL_MS = 20;

export async function inHyprland(signature: string, code: string) {
  const result = await runCommand(["hyprctl", "-i", signature, "eval", code]);
  return result.code === 0 && result.stdout.trim() === "ok";
}

const ruleHandle = (name: string) => "_G[" + JSON.stringify(name) + "]";

async function disableRule(signature: string, name: string) {
  const handle = ruleHandle(name);
  const disabled = await inHyprland(
    signature,
    `if ${handle} then ${handle}:set_enabled(false); ${handle}=nil end`,
  );
  if (!disabled) logEvent("hyprland_rule_disable_failed", { name }, "warn");
  return disabled;
}

export async function clearHyprlandRules(folder: string, current: string | undefined) {
  await Promise.all(
    leftBehind(folder, "hyprland").map(async ({ id, file }) => {
      const signature = readFileSync(file, "utf8");
      if ((await disableRule(signature, "pounce-" + id)) || signature !== current)
        rmSync(file, { force: true });
    }),
  );
}

export async function hyprlandWindow(signature: string, folder: string) {
  const id = crypto.randomUUID();
  const name = "pounce-" + id;
  const record = privateFile(folder, "hyprland-" + id, signature);
  const created = await inHyprland(
    signature,
    `${ruleHandle(name)}=hl.window_rule({name="${name}", match={initial_title="^about:blank#${name}.*$"},workspace="special:${name} silent",float=true})`,
  );
  if (!created) {
    rmSync(record, { force: true });
    throw new ToolError("Could not put the owner's browser on a background workspace in Hyprland.");
  }
  return {
    signature,
    name,
    stop: async () => {
      if (await disableRule(signature, name)) rmSync(record, { force: true });
    },
  };
}

export type HyprlandWindow = Awaited<ReturnType<typeof hyprlandWindow>>;

const clientsSchema = z.array(
  z.object({
    pid: z.int(),
    address: z.string().regex(/^0x[0-9a-f]+$/i),
    title: z.string(),
    workspace: z.object({ name: z.string() }),
  }),
);

export async function hyprlandClients(signature: string) {
  const { stdout } = await runCommand(["hyprctl", "-i", signature, "-j", "clients"]);
  return parseJsonOrThrow(stdout, clientsSchema);
}

export async function activeWorkspace(signature: string) {
  const { stdout } = await runCommand(["hyprctl", "-i", signature, "-j", "activeworkspace"]);
  return parseJsonOrThrow(stdout, z.object({ id: z.int() })).id;
}

export async function chromePid(session: CDPSession) {
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  return processInfo.find(({ type }) => type === "browser")?.id;
}

export async function hideFirstWindow<Opened>(window: HyprlandWindow, open: () => Promise<Opened>) {
  try {
    const opened = await open();
    const placed = await repeatUntil(
      async () =>
        (await hyprlandClients(window.signature)).find(
          ({ workspace }) => workspace.name === "special:" + window.name,
        ),
      { delayMs: () => PLACED_POLL_MS, giveUp: (made) => made >= PLACED_POLLS },
    );
    if (!placed) throw new ToolError("The agents' window did not reach its hidden workspace.");
    return opened;
  } finally {
    await window.stop();
  }
}
