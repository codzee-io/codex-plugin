import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "codzee-home-"));
process.env.CODZEE_HOME = home;
const { getSettings, updateSettings } = await import("../src/store.js");
const file = path.join(home, "settings.json");
const save = (s) => fs.writeFileSync(file, JSON.stringify(s));

test.beforeEach(() => fs.rmSync(file, { force: true }));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test("engine defaults to auto", () => {
  const s = getSettings("/repo");
  assert.equal(s.engine, "auto");
  assert.equal(s.source.engine, "default");
  assert.equal(s.autoReview, false);
  assert.equal(s.reviewOnFinish, false);
});

test("settings saved without an engine keep working", () => {
  save({ autoReview: true, repos: { "/repo": { reviewOnFinish: true } } });
  const s = getSettings("/repo");
  assert.deepEqual([s.autoReview, s.reviewOnFinish, s.engine], [true, true, "auto"]);
});

test("everywhere applies to every repository; a repository's own engine wins", () => {
  updateSettings({ engine: "auto" });
  updateSettings({ engine: "codex" }, "/repo");
  assert.equal(getSettings("/repo").engine, "codex");
  assert.equal(getSettings("/repo").source.engine, "this repository");
  assert.equal(getSettings("/other").engine, "auto");
  assert.equal(getSettings("/other").source.engine, "all repositories");
  updateSettings({ engine: "codzee" });
  assert.equal(getSettings("/repo").engine, "codex");
});

test("a repository can go back to codzee when everywhere is codex", () => {
  updateSettings({ engine: "codex" });
  updateSettings({ engine: "codzee" }, "/repo");
  assert.equal(getSettings("/repo").engine, "codzee");
  assert.equal(getSettings("/repo").source.engine, "this repository");
});

test("changing one setting leaves the others alone", () => {
  updateSettings({ autoReview: true }, "/repo");
  updateSettings({ engine: "codex" }, "/repo");
  const s = getSettings("/repo");
  assert.deepEqual([s.autoReview, s.engine], [true, "codex"]);
});

test("an invalid engine is ignored, in the file and in an update", () => {
  save({ engine: "auto", repos: { "/repo": { engine: "gpt" } } });
  assert.equal(getSettings("/repo").engine, "auto");
  updateSettings({ engine: "other" }, "/repo");
  assert.equal(getSettings("/repo").engine, "auto");
  save({ engine: "claude" });
  assert.equal(getSettings("/repo").engine, "auto");
});

test("data lives in ~/.codzee/codex, apart from the Claude Code plugin's", (t) => {
  const user = fs.mkdtempSync(path.join(os.tmpdir(), "codzee-user-"));
  t.after(() => fs.rmSync(user, { recursive: true, force: true }));
  const claude = path.join(user, ".codzee", "claude-code");
  fs.mkdirSync(claude, { recursive: true });
  fs.writeFileSync(path.join(claude, "settings.json"), '{"engine":"claude"}');
  fs.writeFileSync(path.join(claude, "token"), "claude-token");
  const code = `import(${JSON.stringify(new URL("../src/store.js", import.meta.url).href)}).then((s) => {
    s.updateSettings({ engine: "codex" }); s.setToken("czed_" + "a".repeat(43)); s.clearToken(); console.log(s.HOME); })`;
  const { CODZEE_HOME, ...env } = process.env;
  const home = execFileSync(process.execPath, ["-e", code], { env: { ...env, HOME: user, USERPROFILE: user }, encoding: "utf8" }).trim();
  assert.equal(home, path.join(user, ".codzee", "codex"));
  assert.equal(fs.readFileSync(path.join(claude, "settings.json"), "utf8"), '{"engine":"claude"}');
  assert.equal(fs.readFileSync(path.join(claude, "token"), "utf8"), "claude-token");
  assert.deepEqual(fs.readdirSync(home), ["settings.json"]);
});
