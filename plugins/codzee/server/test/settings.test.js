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

test("both options are off by default", () => {
  assert.deepEqual(getSettings("/repo"), {
    autoReview: false, reviewOnFinish: false, source: { autoReview: "default", reviewOnFinish: "default" },
  });
});

test("everywhere applies to every repository; a repository's own setting wins", () => {
  updateSettings({ autoReview: true });
  updateSettings({ autoReview: false }, "/repo");
  assert.equal(getSettings("/repo").autoReview, false);
  assert.equal(getSettings("/repo").source.autoReview, "this repository");
  assert.equal(getSettings("/other").autoReview, true);
  assert.equal(getSettings("/other").source.autoReview, "all repositories");
});

test("changing one setting leaves the other alone", () => {
  updateSettings({ autoReview: true }, "/repo");
  updateSettings({ reviewOnFinish: true }, "/repo");
  const s = getSettings("/repo");
  assert.deepEqual([s.autoReview, s.reviewOnFinish], [true, true]);
});

test("an invalid value or an unknown setting is ignored, in the file and in an update", () => {
  save({ autoReview: "yes", engine: "codex", repos: { "/repo": { reviewOnFinish: 1 } } });
  updateSettings({ autoReview: "on", engine: "codex" }, "/repo");
  const s = getSettings("/repo");
  assert.deepEqual(s, { autoReview: false, reviewOnFinish: false, source: { autoReview: "default", reviewOnFinish: "default" } });
});

test("data lives in ~/.codzee/codex, apart from the Claude Code plugin's", (t) => {
  const user = fs.mkdtempSync(path.join(os.tmpdir(), "codzee-user-"));
  t.after(() => fs.rmSync(user, { recursive: true, force: true }));
  const claude = path.join(user, ".codzee", "claude-code");
  fs.mkdirSync(claude, { recursive: true });
  fs.writeFileSync(path.join(claude, "settings.json"), '{"engine":"claude"}');
  fs.writeFileSync(path.join(claude, "token"), "claude-token");
  const code = `import(${JSON.stringify(new URL("../src/store.js", import.meta.url).href)}).then((s) => {
    s.updateSettings({ autoReview: true }); s.setToken("czed_" + "a".repeat(43)); s.clearToken(); console.log(s.HOME); })`;
  const { CODZEE_HOME, ...env } = process.env;
  const home = execFileSync(process.execPath, ["-e", code], { env: { ...env, HOME: user, USERPROFILE: user }, encoding: "utf8" }).trim();
  assert.equal(home, path.join(user, ".codzee", "codex"));
  assert.equal(fs.readFileSync(path.join(claude, "settings.json"), "utf8"), '{"engine":"claude"}');
  assert.equal(fs.readFileSync(path.join(claude, "token"), "utf8"), "claude-token");
  assert.deepEqual(fs.readdirSync(home), ["settings.json"]);
});
