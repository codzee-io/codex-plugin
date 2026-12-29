import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { collectLocalChanges, collectChanges } from "../src/changes.js";
import { pagesOf } from "../src/pages.js";
import { git, makeRepo, startBranch, write } from "./helpers.js";

const SECRET = "SECRET_VALUE_123";

test("uncommitted: tracked and untracked changes, without a remote", async (t) => {
  const root = makeRepo(t);
  write(root, "app.js", "one\nTWO\nthree\n");
  write(root, "new.js", "brand new\n");
  const r = await collectLocalChanges(root, "uncommitted");
  assert.equal(r.scope, "uncommitted");
  assert.deepEqual(r.files, ["app.js", "new.js"]);
  assert.match(r.diff, /\+TWO/);
  assert.match(r.diff, /\+brand new/);
});

test("scopes match a Codzee review's", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "committed.js", "in a commit\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "second");
  write(root, "app.js", "one\nedited\nthree\n");
  write(root, "new.js", "untracked\n");
  for (const scope of ["all", "committed", "uncommitted"]) {
    const local = await collectLocalChanges(root, scope);
    assert.equal(local.scope, scope);
    assert.equal(local.diff, (await collectChanges(root, scope)).input.diff);
  }
  assert.deepEqual((await collectLocalChanges(root, "all")).files, ["app.js", "committed.js", "new.js"]);
  assert.deepEqual((await collectLocalChanges(root, "committed")).files, ["committed.js"]);
  assert.deepEqual((await collectLocalChanges(root, "uncommitted")).files, ["app.js", "new.js"]);
});

test("without a remote: all covers uncommitted changes and says so, committed explains why not", async (t) => {
  const root = makeRepo(t);
  write(root, "new.js", "x\n");
  const r = await collectLocalChanges(root, "all");
  assert.equal(r.scope, "uncommitted");
  assert.match(r.note, /no git remote/);
  await assert.rejects(collectLocalChanges(root, "committed"), /no git remote/);
  // A Codzee review still needs a remote.
  await assert.rejects(collectChanges(root, "uncommitted"), /no git remote/);
});

test("secrets, binaries and symlinks are skipped and reported, tracked or not", async (t) => {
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
  const r = await collectLocalChanges(root, "all");
  assert.deepEqual(r.files, [".env.example"]);
  assert.deepEqual(r.skipped, {
    secrets: [".env", "config/.env.local"],
    binaries: ["logo.bin", "new.bin"],
    symlinks: ["innocent.txt", "link.js"],
    unreadable: [],
  });
  assert.ok(!JSON.stringify(r).includes(SECRET));
});

test("only skipped files: nothing to review, but they are named", async (t) => {
  const root = makeRepo(t);
  write(root, ".env", `KEY=${SECRET}\n`);
  await assert.rejects(collectLocalChanges(root, "uncommitted"), (err) => {
    assert.match(err.message, /No changes to review/);
    assert.match(err.message, /\.env/);
    return !err.message.includes(SECRET);
  });
});

test("no changes at all, and an unknown scope", async (t) => {
  const root = makeRepo(t);
  await assert.rejects(collectLocalChanges(root, "uncommitted"), /No uncommitted changes/);
  await assert.rejects(collectLocalChanges(root, "everything"), /Unknown scope/);
});

test("committed: files edited since the commit are named, as the file on disk differs", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "app.js", "one\ncommitted\nthree\n");
  git(root, "commit", "-q", "-am", "second");
  write(root, "app.js", "zero\none\ncommitted\nthree\n");
  const r = await collectLocalChanges(root, "committed");
  assert.deepEqual(r.editedSince, ["app.js"]);
  assert.doesNotMatch(r.diff, /zero/);
});

test("pages number lines as in the new file and lose nothing when a file is split", () => {
  const added = Array.from({ length: 50 }, (_, i) => `+line ${i + 10}`);
  const diff = [
    "diff --git a/a.js b/a.js", "--- a/a.js", "+++ b/a.js", "@@ -9,2 +9,51 @@ fn()", " before", "-gone", ...added, "",
  ].join("\n");
  const pages = pagesOf(diff, 300);
  assert.ok(pages.length > 1);
  for (const p of pages) {
    assert.ok(p.length <= 300 + 60);
    assert.match(p, /a\.js/);
  }
  const all = pages.join("\n");
  assert.match(all, /^\s*9 {2}before$/m);
  assert.match(all, /^\s+-gone$/m);
  for (let i = 10; i < 60; i++) assert.match(all, new RegExp(`^\\s*${i} \\+line ${i}$`, "m"));
});

test("pages: added lines that look like diff headers are still numbered, long lines are cut", () => {
  const diff = `diff --git a/a.md b/a.md\nnew file mode 100644\n--- /dev/null\n+++ b/a.md\n@@ -0,0 +1,3 @@\n+++ b/x\n+@@ -1 +1 @@\n+${"x".repeat(5000)}\n`;
  const [page] = pagesOf(diff);
  assert.match(page, /^\s*1 \+\+\+ b\/x$/m);
  assert.match(page, /^\s*2 \+@@ -1 \+1 @@$/m);
  assert.match(page, /line cut: 3001 more characters/);
});

test("a page stays under Codex's 40,000 byte limit for tool output, whatever is in it", () => {
  const nasty = ['\\"'.repeat(30), "\u65e5\u672c\u8a9e".repeat(20), "\t\t\t"];
  const lines = Array.from({ length: 3000 }, (_, i) => `+${nasty[i % 3]}${i}`);
  const pages = pagesOf(`diff --git a/a.md b/a.md\n--- /dev/null\n+++ b/a.md\n@@ -0,0 +1,3000 @@\n${lines.join("\n")}\n`);
  assert.ok(pages.length > 1);
  for (const p of pages) assert.ok(Buffer.byteLength(JSON.stringify(p)) < 30_000);
  assert.equal(pages.join("\n").match(/^ *\d+ \+/gm).length, 3000);
});
