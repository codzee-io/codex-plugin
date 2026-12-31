// Review on finish: runs the built hook with the input Codex gives it. Run `npm run build` first.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fakeCodzee, filesIn, git, makeRepo, startBranch, tempDir, TOKEN, write } from "./helpers.js";

const HOOK = fileURLToPath(new URL("../dist/hook.js", import.meta.url));
const { COMING, FIXING } = await import("../src/hook-text.js");
const FINDING = { file: "app.js", line: 2, startLine: null, severity: "major", category: "correctness", body: "Wrong value", suggestion: null };
const done = (findings) => ({ status: "done", summary: "", message: null, findings });

async function setup(t, { on = { reviewOnFinish: true }, signedIn = true, review = done([FINDING]), wait } = {}) {
  const codzee = await fakeCodzee(t, { "POST /api/editor/reviews": { id: "rev1" }, "GET /api/editor/reviews/rev1": review });
  const home = tempDir(t, "codzee-home-");
  if (signedIn) write(home, "token", TOKEN);
  write(home, "settings.json", JSON.stringify(on));
  const root = makeRepo(t);
  startBranch(root);
  const run = (event, { env = {}, ...more } = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [HOOK, event], {
        env: { PATH: process.env.PATH, CODZEE_HOME: home, CODZEE_API_URL: codzee.url, ...(wait && { CODZEE_FINISH_WAIT_MS: String(wait) }), ...env },
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve(event === "prompt" ? { code, out } : { code, out, message: out ? JSON.parse(out).systemMessage : undefined, keys: out ? Object.keys(JSON.parse(out)) : [] }));
      child.stdin.end(JSON.stringify({ session_id: "s1", turn_id: "t1", cwd: root, ...more }));
    });
  const patch = () => run("tool", { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** End Patch" } });
  const shell = () => run("tool", { tool_name: "Bash", tool_input: { command: "sed -i x" } });
  return { codzee, home, root, run, patch, shell, prompt: () => run("prompt"), edit: (text) => write(root, "app.js", `one\n${text}\nthree\n`) };
}

test("a task in which Codex edited files gets one review, shown to the user only", async (t) => {
  const s = await setup(t);
  // Codex is asked to say in its answer that a review will follow, if it changes files.
  assert.equal((await s.prompt()).out, COMING);
  s.edit("two!");
  assert.equal((await s.patch()).out, "");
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
  // A next task that changes nothing.
  await s.run("prompt");
  await s.shell();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 1);
});

test("Codex isn't asked to announce a review while the account has no reviews left", async (t) => {
  const s = await setup(t);
  s.codzee.answers["GET /api/editor/me"] = { ...s.codzee.answers["GET /api/editor/me"], left: 0, used: 20, resetsAt: new Date(Date.now() + 86_400_000).toISOString() };
  assert.equal((await s.prompt()).out, COMING); // not known yet
  s.edit("two!");
  await s.patch();
  assert.match((await s.run("stop")).message, /No editor reviews left/);
  assert.equal((await s.prompt()).out, ""); // known now
  s.edit("two!!");
  await s.patch();
  // Reviews again (a new month, or another plan): asked again after the next check.
  s.codzee.answers["GET /api/editor/me"] = { ...s.codzee.answers["GET /api/editor/me"], left: 3 };
  await s.run("stop");
  assert.equal((await s.prompt()).out, COMING);
  s.edit("two!!!");
  await s.patch();
  // Another account isn't affected by the first one's "none left".
  s.codzee.answers["GET /api/editor/me"] = { ...s.codzee.answers["GET /api/editor/me"], left: 0 };
  await s.run("stop");
  assert.equal((await s.prompt()).out, "");
  fs.writeFileSync(path.join(s.home, "token"), TOKEN.slice(0, -1) + (TOKEN.endsWith("a") ? "b" : "a"));
  assert.equal((await s.prompt()).out, COMING);
});

test("a $codzee:fix task uses no review, and Codex isn't asked to announce one", async (t) => {
  const s = await setup(t);
  assert.equal((await s.run("prompt", { prompt: "$codzee:fix minor" })).out, FIXING);
  s.edit("fixed");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
  // The fix's changes are the start of the next task, not reviewed with it.
  assert.equal((await s.prompt()).out, COMING);
  write(s.root, "other.js", "next task\n");
  await s.patch();
  await s.run("stop");
  assert.deepEqual(s.codzee.started()[0].body.files.map((x) => x.path), ["other.js"]);
});

test("a $codzee:fix chip from the ChatGPT app counts as a fix too", async (t) => {
  const s = await setup(t);
  const chip = "[$codzee:fix](<C:\\Users\\me\\.codex\\plugins\\codzee\\skills\\fix\\SKILL.md>) minor";
  // As the app sent it in a real chat: after an escaped space.
  const s2 = await setup(t);
  assert.equal((await s2.run("prompt", { prompt: "&#x20;[$codzee:fix](<C:\\Users\\me\\.codex\\plugins\\cache\\codzee\\codzee\\1.1.0\\skills\\fix\\SKILL.md>) " })).out, FIXING);
  s2.edit("fixed");
  await s2.patch();
  assert.equal((await s2.run("stop")).out, "");
  assert.equal(s2.codzee.started().length, 0);
  // Other escaped or invisible characters before it count as nothing too.
  for (const before of ["&#x20;&#x20;", "&nbsp;", "&#9;", "​"]) {
    const s3 = await setup(t);
    assert.equal((await s3.run("prompt", { prompt: `${before}[$codzee:fix](<x>)` })).out, FIXING, before);
  }
  assert.equal((await s.run("prompt", { prompt: chip })).out, FIXING);
  s.edit("fixed");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
});

test("a fix stopped before its end isn't reviewed with the next task, which is announced and reviewed", async (t) => {
  const s = await setup(t);
  await s.run("prompt", { prompt: "$codzee:fix" });
  s.edit("fixed");
  await s.patch(); // the user stops the fix here: no Stop
  assert.equal((await s.prompt()).out, COMING);
  write(s.root, "other.js", "next task\n");
  await s.patch();
  await s.run("stop");
  assert.deepEqual(s.codzee.started()[0].body.files.map((x) => x.path), ["other.js"]);
});

test("a fix after a task stopped before its end is reviewed with that task: no edit is lost", async (t) => {
  const s = await setup(t);
  await s.prompt();
  s.edit("two!");
  await s.patch(); // stopped here: no Stop
  assert.equal((await s.run("prompt", { prompt: "$codzee:fix" })).out, COMING);
  write(s.root, "other.js", "fixed\n");
  await s.patch();
  await s.run("stop");
  assert.deepEqual(s.codzee.started()[0].body.files.map((x) => x.path).sort(), ["app.js", "other.js"]);
});

test("only the command starts a fix: a mention in a sentence doesn't", async (t) => {
  const s = await setup(t);
  assert.equal((await s.run("prompt", { prompt: "Rename foo. ($codzee:fix missed it.)" })).out, COMING);
  s.edit("two!");
  await s.patch();
  assert.match((await s.run("stop")).message, /^Codzee found/);
  // On a line of its own, after other text (an editor can put the open file first), it does.
  const s2 = await setup(t);
  assert.equal((await s2.run("prompt", { prompt: "src/app.js\n$codzee:fix minor" })).out, FIXING);
  s2.edit("fixed");
  await s2.patch();
  assert.equal((await s2.run("stop")).out, "");
  assert.equal(s2.codzee.started().length, 0);
});

test("only files that look like secrets changed: the user is told nothing was sent", async (t) => {
  const s = await setup(t);
  await s.prompt();
  write(s.root, ".env", "KEY=SECRET_VALUE_123\n");
  await s.patch();
  assert.equal(
    (await s.run("stop")).message,
    "Codzee had nothing to review in this task's changes. Files that look like they hold secrets are never sent: .env."
  );
  assert.equal(s.codzee.started().length, 0);
});

test("without a git remote: no review is announced, and the user is told once", async (t) => {
  const s = await setup(t);
  git(s.root, "remote", "remove", "origin");
  assert.equal((await s.prompt()).out, "");
  s.edit("two!");
  await s.patch();
  assert.match((await s.run("stop")).message, /^Codzee review on finish skipped: This folder has no git remote/);
  await s.prompt();
  s.edit("two!!");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
});

test("a fix after a stopped task that only ran a command, changing nothing, uses no review", async (t) => {
  const s = await setup(t);
  await s.prompt();
  await s.shell(); // stopped here: no Stop, and nothing changed
  assert.equal((await s.run("prompt", { prompt: "$codzee:fix" })).out, FIXING);
  s.edit("fixed");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
});

test("a fix command in pasted text in the middle of a prompt doesn't make it a fix", async (t) => {
  const s = await setup(t);
  assert.equal((await s.run("prompt", { prompt: "Look at this log:\n    $codzee:fix minor\nthen add a feature" })).out, COMING);
});

test("files changed only where Codzee doesn't review: the user is told", async (t) => {
  const s = await setup(t);
  write(s.root, ".gitignore", "build/\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "ignore build");
  await s.prompt();
  write(s.root, "build/out.js", "generated\n");
  await s.patch();
  assert.equal((await s.run("stop")).message, "Codzee had nothing to review in this task's changes.");
  assert.equal(s.codzee.started().length, 0);
});

test("a branch switch and a commit that ends where the task started is still the task's", async (t) => {
  const s = await setup(t, { review: done([]) });
  await s.prompt();
  git(s.root, "switch", "-q", "-c", "other", "main");
  write(s.root, "app.js", "one\ntwo!\nthree\n");
  git(s.root, "commit", "-q", "-a", "-m", "port a change");
  git(s.root, "switch", "-q", "feature");
  write(s.root, "app.js", "one\ntwo!\nthree\n");
  git(s.root, "commit", "-q", "-a", "-m", "the change here too");
  await s.shell();
  await s.run("stop");
  assert.deepEqual(s.codzee.started()[0].body.files.map((x) => x.path), ["app.js"]);
});

test("a hand-ported change committed on a new branch counts, though the old tip had the same file", async (t) => {
  const s = await setup(t, { review: done([]) });
  // The task starts on a branch whose tip changed app.js and y.js.
  s.edit("two!");
  write(s.root, "y.js", "y\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "user work");
  await s.prompt();
  // It starts a new branch from main and makes only the app.js change again.
  git(s.root, "switch", "-q", "-c", "port", "main");
  s.edit("two!");
  git(s.root, "commit", "-q", "-a", "-m", "port");
  await s.shell();
  await s.run("stop");
  assert.deepEqual(s.codzee.started()[0].body.files.map((x) => x.path), ["app.js"]);
});

test("a fix after a stopped task whose edits changed nothing here uses no review", async (t) => {
  const s = await setup(t);
  write(s.root, ".gitignore", "build/\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "ignore build");
  await s.prompt();
  write(s.root, "build/out.js", "generated\n");
  await s.patch(); // stopped here: no Stop
  assert.equal((await s.run("prompt", { prompt: "$codzee:fix" })).out, FIXING);
  s.edit("fixed");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 0);
});

test("without a git remote, edits to ignored files say nothing", async (t) => {
  const s = await setup(t);
  git(s.root, "remote", "remove", "origin");
  write(s.root, ".gitignore", "build/\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-q", "-m", "ignore build");
  await s.prompt();
  write(s.root, "build/out.js", "generated\n");
  await s.patch();
  assert.equal((await s.run("stop")).out, "");
});

test("a stop another hook blocked is still reviewed: the task may have changed more", async (t) => {
  const s = await setup(t);
  await s.prompt();
  s.edit("two!");
  await s.patch();
  assert.match((await s.run("stop", { stop_hook_active: true })).message, /^Codzee found/);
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
  // Settings are kept under the repository's folder as git gives it (C:/... on Windows).
  const here = git(s.root, "rev-parse", "--show-toplevel").trim();
  write(s.home, "settings.json", JSON.stringify({ repos: { [here]: { reviewOnFinish: true }, "/other": { reviewOnFinish: false } } }));
  await s.run("prompt");
  s.edit("two!");
  await s.patch();
  await s.run("stop");
  assert.equal(s.codzee.started().length, 1);
  write(s.home, "settings.json", JSON.stringify({ reviewOnFinish: true, repos: { [here]: { reviewOnFinish: false } } }));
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

test("secrets are not sent, and a folder without git is ignored", async (t) => {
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

// A file of 30 lines, "line 1" to "line 30", with some lines replaced.
const lines30 = (changes = {}) => Array.from({ length: 30 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";
const at = (line, body) => ({ ...FINDING, line, body });

test("only findings on lines the task changed are shown; $codzee:show keeps them all", async (t) => {
  const s = await setup(t, { review: done([at(3, "**Earlier work.** x"), at(20, "**This task.** y"), at(25, "**Near it.** z"), at(27, "**Three away.** w")]) });
  // An earlier task (or the user) changed line 3 and left it uncommitted.
  write(s.root, "app.js", lines30({ 3: "earlier" }));
  await s.prompt();
  write(s.root, "app.js", lines30({ 3: "earlier", 20: "this task", 24: "this task too" }));
  await s.patch();
  const m = (await s.run("stop")).message;
  assert.match(m, /^Codzee found 2 major problems in this task's changes\./);
  assert.match(m, /app\.js:20  This task/);
  assert.match(m, /app\.js:25  Near it/); // the line after a change
  assert.doesNotMatch(m, /Three away/); // 3 lines from one: like an old function near a changed export line
  assert.doesNotMatch(m, /Earlier work/);
  assert.match(m, /2 more findings are on lines this task didn't change: \$codzee:show lists every finding\./);
  // The whole file is still what was reviewed, and the saved review has every finding.
  assert.match(s.codzee.started()[0].body.diff, /\+earlier/);
  const saved = JSON.parse(filesIn(s.home).find((t) => t.includes('"rev1"') && t.includes("Earlier work")) ?? "null");
  assert.equal(saved?.findings.length, 4);
});

test("a task that only commits the user's earlier work shows its findings", async (t) => {
  const s = await setup(t, { review: done([at(3, "**User's line.** x")]) });
  write(s.root, "app.js", lines30({ 3: "the user's" }));
  await s.prompt();
  git(s.root, "commit", "-qam", "commit the user's work");
  await s.shell();
  const m = (await s.run("stop")).message;
  assert.match(m, /app\.js:3  User's line/);
  assert.doesNotMatch(m, /didn't change/);
});

test("a repository whose objects can't be written is still reviewed, whole files", async (t) => {
  const s = await setup(t, { review: done([at(3, "**Earlier.** x")]) });
  write(s.root, "app.js", lines30({ 3: "earlier" }));
  // Reads come from the real object store; every write fails (the object folder is a file).
  const blocked = path.join(s.root, "not-a-folder");
  fs.writeFileSync(blocked, "");
  fs.appendFileSync(path.join(s.root, ".git", "info", "exclude"), "not-a-folder\n");
  const env = { GIT_OBJECT_DIRECTORY: blocked, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(s.root, ".git", "objects") };
  // Some git builds (Linux) don't open a repository set up like this at all: nothing to test there.
  try {
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: s.root, env: { ...process.env, ...env }, stdio: "ignore" });
  } catch {
    return t.skip("this git won't open a repository whose object folder is a file");
  }
  await s.run("prompt", { env });
  write(s.root, "app.js", lines30({ 3: "earlier", 20: "task" }));
  await s.patch();
  assert.match((await s.run("stop", { env })).message, /app\.js:3  Earlier/);
});

test("a task whose findings are all on other lines says so", async (t) => {
  const s = await setup(t, { review: done([at(3, "**Earlier work.** x")]) });
  write(s.root, "app.js", lines30({ 3: "earlier" }));
  await s.prompt();
  write(s.root, "app.js", lines30({ 3: "earlier", 20: "this task" }));
  await s.patch();
  const m = (await s.run("stop")).message;
  assert.match(m, /^Codzee found no problems in this task's changes\.\n\n1 more finding is on lines this task didn't change/);
});

test("a committed task and a new file: findings are filtered by the task's lines, a new file keeps all", async (t) => {
  const s = await setup(t, { review: done([at(3, "**Old.** x"), at(20, "**New.** y"), { ...FINDING, file: "new.js", line: 1, body: "**In new file.** z" }]) });
  write(s.root, "app.js", lines30());
  git(s.root, "commit", "-qam", "thirty lines");
  git(s.root, "update-ref", "refs/remotes/origin/main", "HEAD");
  await s.prompt();
  write(s.root, "app.js", lines30({ 20: "this task" }));
  write(s.root, "new.js", "fresh\n");
  git(s.root, "add", "-A");
  git(s.root, "commit", "-qm", "task");
  await s.shell();
  const m = (await s.run("stop")).message;
  assert.match(m, /app\.js:20  New/);
  assert.match(m, /new\.js:1  In new file/);
  assert.doesNotMatch(m, /Old/);
  assert.match(m, /1 more finding is on lines/);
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
  // The user's own file came along in the amended commit, unchanged: not the task's.
  assert.deepEqual(body.files.map((f) => f.path), ["app.js"]);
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
  // Codex said a review follows, so the user is told there was nothing to review.
  assert.equal((await s.run("stop")).message, "Codzee had nothing to review in this task's changes.");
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
