// Settings ask to approve the hooks only while Codex doesn't run them.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codzee-hooks-"));
process.env.CODZEE_HOME = path.join(dir, "codzee");
process.env.CODEX_HOME = path.join(dir, "codex");
const { hooksState, HOOKS_NEXT_STEP } = await import("../src/hooks-state.js");
const { markHooksRan } = await import("../src/store.js");
const { VERSION } = await import("../src/config.js");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const trusted = (event) =>
  `[hooks.state."codzee@codzee:hooks/hooks.json:${event}:0:0"]\ntrusted_hash = "sha256:abc"\ntrusted_content_hash = "sha256:def"\n`;
const config = (text) => {
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.CODEX_HOME, "config.toml"), text);
};

test("asked until the hooks of this version have run; never again after that", () => {
  assert.equal(hooksState(), "not_confirmed"); // no Codex config yet
  config(`model = "x"\n\n${trusted("stop")}`);
  assert.equal(hooksState(), "not_approved");
  assert.match(HOOKS_NEXT_STEP.not_approved, /Trust all.*\/hooks.*new chat/s);
  config(`model = "x"\r\n\r\n${["user_prompt_submit", "post_tool_use", "stop"].map(trusted).join("\n").replace(/\n/g, "\r\n")}`);
  // Trusted in Codex's config, but that may be the trust of an earlier version: not proof.
  assert.equal(hooksState(), "not_confirmed");
  assert.match(HOOKS_NEXT_STEP.not_confirmed, /after each update.*Trust all/s);
  markHooksRan("prompt", VERSION);
  assert.equal(hooksState(), "not_confirmed"); // the end-of-task hook hasn't run yet
  markHooksRan("stop", VERSION);
  assert.equal(hooksState(), "working");
  assert.equal(HOOKS_NEXT_STEP.working, undefined);
  // Trust taken back, or turned off: asked again, though the hooks ran before.
  config("");
  assert.equal(hooksState(), "not_approved");
  config(["user_prompt_submit", "post_tool_use", "stop"].map(trusted).join("\n").replace('stop:0:0"]\n', 'stop:0:0"]\nenabled = false\n'));
  assert.equal(hooksState(), "not_approved");
});

test("hooks seen in an older version don't count: an update can need a new approval", () => {
  fs.writeFileSync(path.join(process.env.CODZEE_HOME, "hooks-seen.json"), JSON.stringify({ version: "1.0.3", events: { prompt: 1 } }));
  config("");
  assert.equal(hooksState(), "not_approved");
});
