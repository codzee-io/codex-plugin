// Whether Codex runs the Codzee hooks, so settings ask to trust them only while that is needed.
//
//   working        the hooks of this plugin version have run (a task started and ended): nothing to do
//   not_approved   Codex's config doesn't trust all three hooks
//   not_confirmed  they haven't run in this version yet. Codex's config may still hold the trust
//                  given to an earlier version: after an update Codex asks for it again and runs
//                  nothing until then, so a saved trust alone proves nothing.
//
// Only reads files on this computer; nothing is sent anywhere.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getHooksSeen } from "./store.js";
import { VERSION } from "./config.js";

// How Codex names a plugin hook in [hooks.state."<plugin>@<marketplace>:<file>:<event>:<group>:<index>"].
const EVENTS = ["user_prompt_submit", "post_tool_use", "stop"];
const KEY = (event) => `codzee@codzee:hooks/hooks.json:${event}:0:0`;

function codexConfig() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  try {
    return fs.readFileSync(path.join(home, "config.toml"), "utf8");
  } catch {
    return null;
  }
}

// True when the config has a [hooks.state."<key>"] table with a trusted_hash in it.
function trusts(config, key) {
  const lines = config.split(/\r?\n/);
  const header = `[hooks.state."${key}"]`;
  const at = lines.findIndex((l) => l.trim() === header);
  if (at < 0) return false;
  let trusted = false;
  for (const line of lines.slice(at + 1)) {
    const l = line.trim();
    if (l.startsWith("[")) break;
    if (/^enabled\s*=\s*false\b/.test(l)) return false;
    if (/^trusted_hash\s*=\s*"[^"]+"/.test(l)) trusted = true;
  }
  return trusted;
}

export function hooksState() {
  const config = codexConfig();
  // Trust taken back or turned off: asked again, even if the hooks ran before.
  if (config !== null && !EVENTS.every((e) => trusts(config, KEY(e)))) return "not_approved";
  const seen = getHooksSeen();
  if (seen?.version === VERSION && seen.events?.prompt && seen.events?.stop) return "working";
  return "not_confirmed";
}

const TRUST_STEPS =
  "In the ChatGPT desktop app, open Codzee's settings in the app's plugins, click Trust all and check the three hooks are on; " +
  "in the Codex CLI, type /hooks and trust them (either one is enough: both use the same settings). Then start a new chat.";

export const HOOKS_NEXT_STEP = {
  working: undefined,
  not_approved: `Codex runs the three Codzee hooks only after you trust them. ${TRUST_STEPS}`,
  not_confirmed:
    `The Codzee hooks haven't run in this version yet. Codex asks to trust them again after each update, and runs none until then. ` +
    `If you haven't since the update: ${TRUST_STEPS} This note goes away after the first task in which they run.`,
};
