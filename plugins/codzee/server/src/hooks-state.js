// Whether Codex runs the Codzee hooks, so settings ask for approval only when it is needed.
//
//   working       a Codzee hook of this plugin version has run: nothing to do
//   approved      Codex's config trusts all three hooks, but none has run yet
//   not_approved  Codex's config is readable and doesn't trust all three
//   unknown       Codex's config couldn't be read
//
// Only reads Codex's config file on this computer; nothing is sent anywhere.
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
  // Codex's own record wins: trust can be taken back, or asked again after an update.
  if (config !== null && !EVENTS.every((e) => trusts(config, KEY(e)))) return "not_approved";
  const seen = getHooksSeen();
  if (seen?.version === VERSION && seen.events?.prompt && seen.events?.stop) return "working";
  return config === null ? "unknown" : "approved";
}

export const HOOKS_NEXT_STEP = {
  working: undefined,
  approved:
    "The hooks are approved. They run in chats started after the approval: if you approved them during this chat, start a new chat.",
  not_approved:
    "Codex runs the three Codzee hooks only after you approve them. In the Codex CLI type /hooks and approve them; in the ChatGPT desktop app open Codzee's settings in the app's plugins and approve its hooks there (approving them in either one is enough: both use the same settings). Then start a new chat.",
  unknown:
    "If you haven't approved the three Codzee hooks yet, approve them (/hooks in the Codex CLI), then start a new chat.",
};
