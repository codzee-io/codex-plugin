// What a Codzee review would send, for each scope.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { collectChanges } from "../src/changes.js";
import { git, makeRepo, startBranch, write } from "./helpers.js";

const SECRET = "SECRET_VALUE_123";
const sent = (r) => r.input.files.map((f) => f.path).sort();

test("each scope covers its own changes", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "committed.js", "in a commit\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "second");
  write(root, "app.js", "one\nedited\nthree\n");
  write(root, "new.js", "untracked\n");
  const all = await collectChanges(root, "all");
  assert.deepEqual(sent(all), ["app.js", "committed.js", "new.js"]);
  assert.match(all.input.diff, /\+in a commit[^]*\+untracked/);
  const committed = await collectChanges(root, "committed");
  assert.deepEqual(sent(committed), ["committed.js"]);
  assert.doesNotMatch(committed.input.diff, /edited|untracked/);
  const uncommitted = await collectChanges(root, "uncommitted");
  assert.match(uncommitted.input.diff, /\+edited[^]*\+untracked/);
  assert.doesNotMatch(uncommitted.input.diff, /in a commit/);
});

test("secrets, binaries and symlinks are never sent, tracked or not", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "config/.env.local", `KEY=${SECRET}\n`);
  write(root, "logo.bin", Buffer.from([1, 0, 2, 0]));
  fs.symlinkSync("app.js", path.join(root, "link.js"));
  git(root, "add", "-A", "-f");
  git(root, "commit", "-q", "-m", "second");
  write(root, ".env", `KEY=${SECRET}\n`);
  write(root, ".env.example", "KEY=\n");
  write(root, "new.bin", Buffer.from([1, 0, 2, 0]));
  fs.symlinkSync(".env", path.join(root, "innocent.txt"));
  const r = await collectChanges(root, "all");
  assert.deepEqual(sent(r), [".env.example"]);
  assert.deepEqual(r.leftOut, [".env", "config/.env.local"]);
  assert.ok(!JSON.stringify(r).includes(SECRET));
  assert.doesNotMatch(r.input.diff, /logo\.bin|new\.bin|link\.js|innocent/);
});

test("nothing to review, no remote and an unknown scope are explained", async (t) => {
  const root = makeRepo(t);
  await assert.rejects(collectChanges(root, "all"), /no git remote/);
  startBranch(root);
  await assert.rejects(collectChanges(root, "all"), /No changes to review/);
  await assert.rejects(collectChanges(root, "committed"), /No commits on this branch/);
  await assert.rejects(collectChanges(root, "uncommitted"), /No uncommitted changes/);
  await assert.rejects(collectChanges(root, "everything"), /Unknown scope/);
  write(root, ".env", `KEY=${SECRET}\n`);
  await assert.rejects(collectChanges(root, "uncommitted"), (e) => /\.env/.test(e.message) && !e.message.includes(SECRET));
});
