// Review on finish: runs the built hook with the input Codex gives it. Run `npm run build` first.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fakeCodzee, filesIn, git, makeRepo, startBranch, tempDir, TOKEN, write } from "./helpers.js";

const HOOK = fileURLToPath(new URL("../dist/hook.js", import.meta.url));
const FINDING = { file: "app.js", line: 2, startLine: null, severity: "major", category: "correctness", body: "Wrong value", suggestion: null };
const done = (findings) => ({ status: "done", summary: "", message: null, findings });

async function setup(t, { on = { reviewOnFinish: true }, signedIn = true, review = done([FINDING]), wait } = {}) {
  const codzee = await fakeCodzee(t, { "POST /api/editor/reviews": { id: "rev1" }, "GET /api/editor/reviews/rev1": review });
  const home = tempDir(t, "codzee-home-");
  if (signedIn) write(home, "token", TOKEN);
  write(home, "settings.json", JSON.stringify(on));
  const root = makeRepo(t);
  startBranch(root);
  const run = (event, more = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [HOOK, event], {
        env: { PATH: process.env.PATH, CODZEE_HOME: home, CODZEE_API_URL: codzee.url, ...(wait && { CODZEE_FINISH_WAIT_MS: String(wait) }) },
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code, out, message: out ? JSON.parse(out).systemMessage : undefined, keys: out ? Object.keys(JSON.parse(out)) : [] }));
      child.stdin.end(JSON.stringify({ session_id: "s1", turn_id: "t1", cwd: root, ...more }));
    });
  const patch = () => run("tool", { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** End Patch" } });
  const shell = () => run("tool", { tool_name: "Bash", tool_input: { command: "sed -i x" } });
  return { codzee, home, root, run, patch, shell, edit: (text) => write(root, "app.js", `one\n${text}\nthree\n`) };
}

test("a task in which Codex edited files gets one review, shown to the user only", async (t) => {
  const s = await setup(t);
  assert.equal((await s.run("prompt")).out, "");
  s.edit("two!");
  // At the first edit only, the user is told a review will follow.
  const first = await s.patch();
  assert.deepEqual(first.keys, ["systemMessage"]);
  assert.match(first.message, /^Codzee will review this task's changes when Codex finishes\./);
  s.edit("three!");
  assert.equal((await s.patch()).out, "");
  assert.equal((await s.shell()).out, "");
  assert.equal(s.codzee.started().length, 0); // never after each edit
  const r = await s.run("stop");
  assert.deepEqual(r.keys, ["systemMessage"]); // Codex isn't made to continue
  assert.equal(
    r.message,
    [
      "Codzee found 1 major problem in this task's changes.",
      "",
      "Major",
      "  app.js:2  Wrong value",
      "",
      "$codzee:show for the full details · $codzee:fix to fix the critical and major ones",
      "14 of 20 editor reviews left this month, resets 1 January.",
    ].join("\n")
  );
  assert.equal(s.codzee.started().length, 1);
  assert.equal(s.codzee.started()[0].body.scope, "uncommitted");

  assert.equal((await s.run("stop")).out, "");
  // A next task that changes nothing: no notice for a shell command alone.
  await s.run("prompt");
  assert.equal((await s.shell()).out, "");
  assert.equal((await s.run("stop")).out, "");
  // The notice comes again in the next task that edits a file.
  await s.run("prompt");
  assert.match((await s.patch()).message, /^Codzee will review/);
  assert.equal(s.codzee.started().length, 1);
});

test("no 'a review will follow' note while the account has no reviews left", async (t) => {
  const s = await setup(t);
  s.codzee.answers["GET /api/editor/me"] = { ...s.codzee.answers["GET /api/editor/me"], left: 0, used: 20, resetsAt: new Date(Date.now() + 86_400_000).toISOString() };
  await s.run("prompt");
  s.edit("two!");
  assert.match((await s.patch()).message, /^Codzee will review/); // not known yet
  assert.match((await s.run("stop")).message, /No editor reviews left/);
  await s.run("prompt");
  s.edit("two!!");
  assert.equal((await s.patch()).out, ""); // known now: no note
  // Reviews again (a new month, or another plan): the note comes back after the next check.
  s.codzee.answers["GET /api/editor/me"] = { ...s.codzee.answers["GET /api/editor/me"], left: 3 };
  await s.run("stop");
  await s.run("prompt");
  s.edit("two!!!");
  assert.match((await s.patch()).message, /^Codzee will review/);
  // Another account isn't affected by the first one's "none left".
  s.codzee.answers["GET /api/editor/me"] = { ...s.codzee.answers["GET /api/editor/me"], left: 0 };
  await s.run("stop");
  fs.writeFileSync(path.join(s.home, "token"), TOKEN.slice(0, -1) + (TOKEN.endsWith("a") ? "b" : "a"));
  await s.run("prompt");
  s.edit("two!!!!");
  assert.match((await s.patch()).message, /^Codzee will review/);
});

test("a change made by a shell command and committed is reviewed with its commit", async (t) => {
  const s = await setup(t, { review: done([]) });
  await s.run("prompt");
  s.edit("two!");
  git(s.root, "commit", "-q", "-am", "by Codex");
  await s.shell();
  assert.match((await s.run("stop")).message, /^Codzee found no problems in this task's changes and commits\./);
  assert.equal(s.codzee.started()[0].body.scope, "all");
});

const quiet = {
  "off, which is the default": [{ on: {} }, (s) => s.patch()],
  "not signed in": [{ signedIn: false }, (s) => s.patch()],
  "only the user changed files": [{}, () => {}],
  "another tool was used": [{}, (s) => s.run("tool", { tool_name: "mcp__codzee__status", tool_input: {} })],
};
for (const [name, [options, act]] of Object.entries(quiet)) {
  test(`nothing happens: ${name}`, async (t) => {
    const s = await setup(t, options);
    await s.run("prompt");
    s.edit("two!");
    await act(s);
    assert.deepEqual(await s.run("stop"), { code: 0, out: "", message: undefined, keys: [] });
    assert.deepEqual(s.codzee.requests, []);
  });
}

test("on for one repository only", async (t) => {
  const s = await setup(t, { on: {} });
  write(s.home, "settings.json", JSON.stringify({ repos: { [s.root]: { reviewOnFinish: true }, "/other": { reviewOnFinish: false } } }));
  await s.run("prompt");
  s.edit("two!");
  await s.patch();
  await s.run("stop");
  assert.equal(s.codzee.started().length, 1);
  write(s.home, "settings.json", JSON.stringify({ reviewOnFinish: true, repos: { [s.root]: { reviewOnFinish: false } } }));
  await s.run("prompt");
  s.edit("four!");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 1);
});

test("a review that takes too long can be seen later with $codzee:show", async (t) => {
  const s = await setup(t, { review: { status: "running" }, wait: 1000 });
  await s.run("prompt");
  s.edit("two!");
  await s.patch();
  assert.match((await s.run("stop")).message, /still reviewing.*\$codzee:show/s);
});

test("secrets are not sent, and bad input or a folder without git is ignored", async (t) => {
  const s = await setup(t, { review: done([]) });
  await s.run("prompt");
  write(s.root, ".env", "KEY=SECRET_VALUE_123\n");
  s.edit("two!");
  await s.patch();
  await s.run("stop");
  assert.equal(s.codzee.started().length, 1);
  assert.ok(![JSON.stringify(s.codzee.requests), ...filesIn(s.home)].join().includes("SECRET_VALUE_123"));
  for (const event of ["prompt", "tool", "stop"]) {
    assert.deepEqual((await s.run(event, { cwd: path.dirname(s.home) })).out, "");
  }
});

test("the user's own changes from before the task are not reviewed", async (t) => {
  const s = await setup(t, { review: done([]) });
  write(s.root, "mine.js", "the user's work in progress\n");
  s.edit("the user's edit");
  await s.run("prompt");
  write(s.root, "codex.js", "written by Codex\n");
  await s.patch();
  await s.run("stop");
  const body = s.codzee.started()[0].body;
  assert.deepEqual(body.files.map((f) => f.path), ["codex.js"]);
  assert.doesNotMatch(body.diff, /user's/);
});

test("a file the user had changed and Codex changed again is reviewed", async (t) => {
  const s = await setup(t, { review: done([]) });
  s.edit("the user's edit");
  await s.run("prompt");
  s.edit("Codex's edit");
  await s.patch();
  await s.run("stop");
  assert.deepEqual(s.codzee.started()[0].body.files.map((f) => f.path), ["app.js"]);
});

// Makes the last commit an old one, as commits brought in by a pull usually are.
function backdate(root) {
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", "commit", "-q", "--amend", "--no-edit", "--date=2020-01-01T00:00:00Z"], {
    cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" }, stdio: "ignore",
  });
}

test("a branch switch, pull or reset during a task is not reviewed", async (t) => {
  const s = await setup(t);
  git(s.root, "switch", "-q", "-c", "other");
  write(s.root, "other.js", "on another branch\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "other work");
  backdate(s.root);
  git(s.root, "switch", "-q", "feature");
  await s.run("prompt");
  git(s.root, "merge", "-q", "--ff-only", "other"); // as a pull would
  await s.shell();
  assert.equal((await s.run("stop")).out, "");
  await s.run("prompt");
  git(s.root, "reset", "-q", "--hard", "HEAD~1");
  await s.shell();
  assert.equal((await s.run("stop")).out, "");
  await s.run("prompt");
  git(s.root, "switch", "-q", "other");
  await s.shell();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
});

test("old commits brought in during a task are not counted as the task's", async (t) => {
  const s = await setup(t, { review: done([]) });
  git(s.root, "switch", "-q", "-c", "old");
  write(s.root, "old.js", "old work\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "old");
  backdate(s.root);
  git(s.root, "switch", "-q", "feature");
  await s.run("prompt");
  git(s.root, "merge", "-q", "--ff-only", "old");
  s.edit("two!");
  await s.patch();
  await s.run("stop");
  const body = s.codzee.started()[0].body;
  assert.equal(body.scope, "uncommitted");
  assert.deepEqual(body.files.map((f) => f.path), ["app.js"]);
});

test("a setting for a repository also applies in its worktrees", async (t) => {
  const s = await setup(t, { on: {}, review: done([]) });
  const main = git(s.root, "rev-parse", "--show-toplevel").trim(); // the main checkout, as git names it
  write(s.home, "settings.json", JSON.stringify({ repos: { [main]: { reviewOnFinish: true } } }));
  const tree = path.join(tempDir(t, "codzee-tree-"), "wt");
  git(s.root, "worktree", "add", "-q", "-b", "task", tree);
  await s.run("prompt", { cwd: tree });
  write(tree, "app.js", "one\nin a worktree\nthree\n");
  await s.run("tool", { cwd: tree, tool_name: "apply_patch", tool_input: {} });
  await s.run("stop", { cwd: tree });
  assert.equal(s.codzee.started().length, 1);
});

test("a soft or mixed reset during a task is not the task's work", async (t) => {
  const s = await setup(t);
  write(s.root, "user.js", "committed by the user\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "user work");
  for (const mode of ["--soft", "--mixed"]) {
    await s.run("prompt");
    git(s.root, "reset", "-q", mode, "HEAD~1");
    await s.shell();
    assert.equal((await s.run("stop")).out, "", mode);
    git(s.root, "add", "-A");
    git(s.root, "commit", "-q", "-m", "user work again");
  }
  assert.equal(s.codzee.started().length, 0);
});

test("a task that amends a commit is reviewed", async (t) => {
  const s = await setup(t, { review: done([]) });
  write(s.root, "user.js", "committed by the user\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "user work");
  await s.run("prompt");
  s.edit("two!");
  git(s.root, "commit", "-q", "-a", "--amend", "--no-edit");
  await s.shell();
  await s.run("stop");
  const body = s.codzee.started()[0].body;
  assert.equal(body.scope, "all");
  assert.ok(body.files.map((f) => f.path).includes("app.js"));
});

test("a rebase onto someone else's new commits is not the task's work", async (t) => {
  const s = await setup(t);
  write(s.root, "user.js", "committed by the user\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "user work");
  git(s.root, "switch", "-q", "main");
  write(s.root, "theirs.js", "a teammate's work\n");
  git(s.root, "add", "-A");
  execFileSync("git", ["-c", "user.name=Mate", "-c", "user.email=mate@example.com", "commit", "-q", "-m", "theirs"], { cwd: s.root, stdio: "ignore" });
  git(s.root, "update-ref", "refs/remotes/origin/main", "main"); // fetched from the remote
  git(s.root, "switch", "-q", "feature");
  await s.run("prompt");
  git(s.root, "rebase", "-q", "main");
  await s.shell();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
});

test("after an update, a task started by the older version only sets the starting point", async (t) => {
  const s = await setup(t, { review: done([]) });
  await s.run("prompt");
  // What 1.0.3 saved: no file states.
  const sessions = path.join(s.home, "sessions");
  for (const name of fs.readdirSync(sessions)) {
    const file = path.join(sessions, name);
    const turn = JSON.parse(fs.readFileSync(file, "utf8"));
    delete turn.files;
    fs.writeFileSync(file, JSON.stringify(turn));
  }
  s.edit("two!");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
  await s.run("prompt");
  s.edit("three!");
  await s.patch();
  await s.run("stop");
  assert.equal(s.codzee.started().length, 1);
});

test("a rebase by the task doesn't count the user's earlier commit, even when its patch changed", async (t) => {
  const s = await setup(t);
  write(s.root, "app.js", "one\ntwo\nthree\nfour\nfive\n");
  git(s.root, "commit", "-q", "-am", "longer");
  git(s.root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(s.root, "switch", "-q", "-c", "mine");
  write(s.root, "app.js", "one\ntwo\nthree\nfour\nFIVE by the user\n");
  git(s.root, "commit", "-q", "-am", "user work");
  backdate(s.root);
  git(s.root, "switch", "-q", "feature");
  write(s.root, "app.js", "one\ntwo\nTHREE upstream\nfour\nfive\n"); // two lines above the user's: inside its context
  execFileSync("git", ["-c", "user.name=Mate", "-c", "user.email=mate@example.com", "commit", "-q", "-am", "theirs"], { cwd: s.root, stdio: "ignore" });
  git(s.root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(s.root, "switch", "-q", "mine");
  await s.run("prompt");
  git(s.root, "-c", "merge.conflictStyle=merge", "rebase", "-q", "feature");
  await s.shell();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
});

test("a merge the task commits after resolving a conflict is reviewed", async (t) => {
  const s = await setup(t, { review: done([]) });
  git(s.root, "switch", "-q", "-c", "side");
  s.edit("side");
  git(s.root, "commit", "-q", "-am", "side");
  git(s.root, "switch", "-q", "feature");
  s.edit("feature");
  git(s.root, "commit", "-q", "-am", "feature");
  backdate(s.root);
  await s.run("prompt");
  try {
    git(s.root, "merge", "-q", "side");
  } catch {}
  s.edit("resolved by Codex");
  git(s.root, "commit", "-q", "-am", "merge side");
  await s.shell();
  await s.run("stop");
  assert.equal(s.codzee.started().length, 1);
  assert.match(s.codzee.started()[0].body.diff, /resolved by Codex/);
});

test("an empty new file uses no review", async (t) => {
  const s = await setup(t);
  await s.run("prompt");
  write(s.root, "empty.txt", "");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
});

test("a second prompt during a task keeps what the task did before it", async (t) => {
  const s = await setup(t, { review: done([]) });
  await s.run("prompt");
  s.edit("two!");
  await s.patch();
  await s.run("prompt");
  await s.run("stop");
  assert.equal(s.codzee.started().length, 1);
});
