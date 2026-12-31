// The plugin's own files: manifests, paths and skills, as Codex reads them.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = fileURLToPath(new URL("../../", import.meta.url));
const REPO = path.join(PLUGIN, "../..");
const read = (root, p) => fs.readFileSync(path.join(root, p), "utf8");
const json = (root, p) => JSON.parse(read(root, p));
const SKILLS = ["auto-review", "fix", "login", "logout", "review", "settings", "show", "status"];

test("the marketplace lists the plugin at a path that holds it", () => {
  const market = json(REPO, ".agents/plugins/marketplace.json");
  assert.equal(market.name, "codzee");
  const [entry] = market.plugins;
  assert.equal(entry.name, "codzee");
  assert.deepEqual(entry.source, { source: "local", path: "./plugins/codzee" });
  assert.equal(entry.policy.installation, "AVAILABLE");
  assert.ok(entry.category);
  assert.equal(path.resolve(REPO, entry.source.path), path.resolve(PLUGIN));
});

test("the manifest points at files that exist", () => {
  const m = json(PLUGIN, ".codex-plugin/plugin.json");
  assert.equal(m.name, "codzee");
  assert.match(m.version, /^\d+\.\d+\.\d+$/);
  for (const p of [m.skills, m.mcpServers, m.hooks, m.interface.logo, m.interface.composerIcon]) {
    assert.ok(p.startsWith("./"), p);
    assert.ok(fs.existsSync(path.join(PLUGIN, p)), p);
  }
  assert.ok(m.interface.shortDescription.length <= 30);
});

test("the versions agree", () => {
  const { version } = json(PLUGIN, ".codex-plugin/plugin.json");
  assert.equal(json(PLUGIN, "server/package.json").version, version);
  assert.equal(json(PLUGIN, "server/package-lock.json").version, version);
  assert.match(read(PLUGIN, "server/src/config.js"), new RegExp(`VERSION = "${version}"`));
});

test("the MCP server is started by a path relative to the plugin", () => {
  const { codzee } = json(PLUGIN, ".mcp.json").mcpServers;
  // Codex doesn't expand ${PLUGIN_ROOT} in MCP arguments: only cwd "." makes the path work.
  assert.equal(codzee.cwd, ".");
  assert.deepEqual(codzee.args, ["./server/dist/index.js"]);
  assert.ok(fs.existsSync(path.join(PLUGIN, codzee.args[0])));
  // Codex passes on only the variables named here.
  assert.deepEqual(codzee.env_vars, ["CODZEE_HOME", "CODZEE_API_URL", "CODZEE_WEB_URL", "CODZEE_OPEN_BROWSER", "CODEX_HOME"]);
  // Tool calls wait up to 4 minutes for a review.
  assert.ok(codzee.tool_timeout_sec > 240);
  // Nothing that spends a review or changes a setting is approved in advance.
  assert.deepEqual(codzee.tools, { wait_for_sign_in: { approval_mode: "approve" } });
});

test("hooks run the built hook for prompts, edits, shell commands and the end of a task", () => {
  const { hooks } = json(PLUGIN, "hooks/hooks.json");
  assert.deepEqual(Object.keys(hooks).sort(), ["PostToolUse", "Stop", "UserPromptSubmit"]);
  assert.equal(hooks.PostToolUse[0].matcher, "^(Bash|apply_patch)$");
  for (const [event, word] of [["UserPromptSubmit", "prompt"], ["PostToolUse", "tool"], ["Stop", "stop"]]) {
    assert.equal(hooks[event][0].hooks[0].command, `node "\${PLUGIN_ROOT}/server/dist/hook.js" ${word}`);
  }
  assert.ok(fs.existsSync(path.join(PLUGIN, "server/dist/hook.js")));
});

test("one skill per command; only auto-review may be started by Codex itself", () => {
  assert.deepEqual(fs.readdirSync(path.join(PLUGIN, "skills")).sort(), SKILLS);
  for (const name of SKILLS) {
    const skill = read(PLUGIN, `skills/${name}/SKILL.md`);
    assert.match(skill, new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`));
    const implicit = /allow_implicit_invocation: (true|false)/.exec(read(PLUGIN, `skills/${name}/agents/openai.yaml`))[1];
    assert.equal(implicit, String(name === "auto-review"), name);
  }
});

test("no Claude wording is left in what Codex or the user reads", () => {
  const files = [".codex-plugin/plugin.json", ".mcp.json", "hooks/hooks.json"];
  for (const s of SKILLS) files.push(`skills/${s}/SKILL.md`, `skills/${s}/agents/openai.yaml`);
  for (const f of fs.readdirSync(path.join(PLUGIN, "server/src"))) files.push(`server/src/${f}`);
  for (const f of files) {
    // api.js names Claude only to recognise messages meant for another app.
    const text = read(PLUGIN, f).replace(/^const NAMES_OTHER_APP.*$/m, "");
    assert.doesNotMatch(text, /claude|\/codzee:/i, f);
  }
});

test("reviews are Codzee's only: no engine to choose, and signing in comes first", () => {
  const files = [".codex-plugin/plugin.json", "README.md", "../../README.md", "server/package.json"];
  for (const s of SKILLS) files.push(`skills/${s}/SKILL.md`, `skills/${s}/agents/openai.yaml`);
  for (const f of fs.readdirSync(path.join(PLUGIN, "server/src"))) files.push(`server/src/${f}`);
  for (const f of files) {
    assert.doesNotMatch(read(PLUGIN, f), /\bengines?\b|local_changes|app-server|account\/read|review by codex|codex review|with codex\b(?! in)/i, f);
  }
  assert.ok(!fs.existsSync(path.join(PLUGIN, "skills/review/references")));
  assert.match(read(PLUGIN, "skills/review/SKILL.md"), /\$codzee:login/);
});

test("fix: when every finding is below the level, they are listed and the user is asked, not told all is well", () => {
  const skill = read(PLUGIN, "skills/fix/SKILL.md");
  assert.match(skill, /no severity was given[^]*only minor findings/i);
  assert.match(skill, /list (them|each)[^]*`file:line`/i);
  assert.match(skill, /Fix these too\?/);
  assert.match(skill, /`\$codzee:fix minor` fixes them and uses no review/);
  assert.match(skill, /is not reviewed: don't write that Codzee is\s+reviewing these changes, unless you were told in this task/);
  assert.match(skill, /wait for (the|their) answer/i);
});

test("fix: Codex checks its own fixes, looks for the same fault nearby, runs the tests and says when to stop", () => {
  const skill = read(PLUGIN, "skills/fix/SKILL.md");
  assert.match(skill, /smallest correct fix/);
  assert.match(skill, /same function/);
  assert.match(skill, /Check your own changes/);
  assert.match(skill, /only once/);
  assert.match(skill, /project's own tests/);
  assert.match(skill, /don't need another review/);
  // The review skill must not send people round in circles either.
  assert.match(read(PLUGIN, "skills/review/SKILL.md"), /only minor findings[^]*optional/);
});

test("review: when Codex blocks sending the changes, the user is told what would be sent and asked", () => {
  const skill = read(PLUGIN, "skills/review/SKILL.md");
  assert.match(skill, /Codex itself blocks the call/);
  assert.match(skill, /full contents of the changed files/);
  assert.match(skill, /repository address/);
  assert.match(skill, /Only after a clear yes/);
  assert.match(skill, /never claim an approval the user didn't give/i);
  assert.match(skill, /blocked again[^]*stop/);
});
