// Review on finish: runs the built hook with the input Codex gives it. Run `npm run build` first.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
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
  assert.equal((await s.patch()).out, "");
  s.edit("three!");
  await s.patch();
  assert.equal(s.codzee.started().length, 0); // never after each edit
  const r = await s.run("stop");
  assert.deepEqual(r.keys, ["systemMessage"]); // Codex isn't made to continue
  assert.match(r.message, /1 major/);
  assert.match(r.message, /app\.js:2/);
  assert.match(r.message, /\$codzee:fix rev1/);
  assert.match(r.message, /14 of 20 editor reviews left/);
  assert.equal(s.codzee.started().length, 1);
  assert.equal(s.codzee.started()[0].body.scope, "uncommitted");

  assert.equal((await s.run("stop")).out, "");
  // A next task that changes nothing.
  await s.run("prompt");
  await s.shell();
  assert.equal((await s.run("stop")).out, "");
  assert.equal(s.codzee.started().length, 1);
});

test("a change made by a shell command and committed is reviewed with its commit", async (t) => {
  const s = await setup(t, { review: done([]) });
  await s.run("prompt");
  s.edit("two!");
  git(s.root, "commit", "-q", "-am", "by Codex");
  await s.shell();
  assert.match((await s.run("stop")).message, /no issues found/);
  assert.equal(s.codzee.started()[0].body.scope, "all");
});

test("the engine setting doesn't matter: review on finish always uses Codzee", async (t) => {
  const s = await setup(t, { on: { reviewOnFinish: true, engine: "codex" }, review: done([]) });
  await s.run("prompt");
  s.edit("two!");
  await s.patch();
  await s.run("stop");
  assert.equal(s.codzee.started().length, 1);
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

test("a review that takes too long is handed over with its ID", async (t) => {
  const s = await setup(t, { review: { status: "running" }, wait: 1000 });
  await s.run("prompt");
  s.edit("two!");
  await s.patch();
  assert.match((await s.run("stop")).message, /still reviewing.*\$codzee:fix rev1/s);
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
