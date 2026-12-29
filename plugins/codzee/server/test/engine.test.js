import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { resolveEngine, PLANS, CODEX_COMMANDS } from "../src/engine.js";
import { answering, chatgpt, fakeCodex, filesIn, makeRepo, PRIVATE, startServer, tempDir, write } from "./helpers.js";

const skip = process.platform === "win32" && "uses an executable script";
const auto = (t, body, more) => resolveEngine("auto", { commands: [fakeCodex(t, body).file], ...more });
const noSecrets = (text) => {
  for (const secret of Object.values(PRIVATE)) assert.ok(!text.includes(secret), text);
};

for (const plan of PLANS) {
  test(`auto: ChatGPT ${plan} means codex`, { skip }, async (t) => {
    const r = await auto(t, answering(chatgpt(plan)));
    assert.deepEqual(r, { resolved: "codex", reason: `Codex is signed in with ChatGPT (plan: ${plan})` });
  });
}

test("the plans the user can have are all there", () => {
  for (const p of ["free", "go", "plus", "pro", "team", "business", "enterprise", "edu"]) assert.ok(PLANS.includes(p), p);
  assert.ok(!PLANS.includes("unknown"));
});

test("the plan list is the installed Codex's own", async (t) => {
  const out = tempDir(t);
  const found = CODEX_COMMANDS.some((command) => {
    try {
      execFileSync(command, ["app-server", "generate-ts", "--out", out], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  if (!found) return t.skip("Codex is not installed");
  const names = [...fs.readFileSync(path.join(out, "PlanType.ts"), "utf8").matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...PLANS].sort(), names.filter((n) => n !== "unknown").sort());
});

const { planType, ...noPlan } = chatgpt("go").account;
const codzeeCases = {
  "an API key": [{ account: { type: "apiKey" } }, /API key/],
  "an API key that still carries a plan": [{ account: { type: "apiKey", planType: "pro" } }, /API key/],
  "Amazon Bedrock": [{ account: { type: "amazonBedrock", usesCodexManagedCredentials: false } }, /cloud provider/],
  "Google Cloud": [{ account: { type: "gcp" } }, /cloud provider/],
  "an unknown kind of account": [{ account: { type: "somethingNew", planType: "pro" } }, /doesn't know/],
  "signed out": [{ account: null, requiresOpenaiAuth: true }, /isn't signed in/],
  "the plan unknown": [chatgpt("unknown"), /doesn't know/],
  "a new plan": [chatgpt("platinum"), /doesn't know/],
  "a plan named like an object property": [chatgpt("constructor"), /doesn't know/],
  "a plan that is not text": [chatgpt(["pro"]), /doesn't know/],
  "a plan in other letters": [chatgpt("Pro"), /doesn't know/],
  "no plan": [{ account: noPlan }, /doesn't know/],
  "an answer without an account": [{}, /couldn't be read/],
  "an empty answer": [null, /couldn't be read/],
};
for (const [name, [result, reason]] of Object.entries(codzeeCases)) {
  test(`auto: ${name} means codzee`, { skip }, async (t) => {
    const r = await auto(t, answering(result));
    assert.equal(r.resolved, "codzee");
    assert.match(r.reason, reason);
    noSecrets(JSON.stringify(r));
  });
}

const broken = {
  "output that is not JSON": answering(null, { raw: `${PRIVATE.email} { not json` }),
  "a JSON line that is not an object": answering(null, { raw: "null" }),
  "an error from Codex": answering(null, { raw: JSON.stringify({ id: 2, error: { code: 1, message: PRIVATE.email } }) }),
  "a command that stops at once": `process.stderr.write(${JSON.stringify(PRIVATE.email)}); process.exit(1);`,
  "a command that stops before it answers": answering(chatgpt("pro"), { before: "process.exit(0);" }),
  "endless output": answering(chatgpt("pro"), { before: 'process.stdout.write("x".repeat(3e6)); return;' }),
};
for (const [name, body] of Object.entries(broken)) {
  test(`auto: ${name} means codzee, soon and without details`, { skip }, async (t) => {
    const began = Date.now();
    const r = await auto(t, body);
    assert.equal(r.resolved, "codzee");
    assert.ok(Date.now() - began < 4000);
    noSecrets(JSON.stringify(r));
  });
}

test("auto: notifications before the answer are ignored", { skip }, async (t) => {
  const before = `say({ method: "account/updated", params: { planType: "free" } }); say({ id: 99, result: {} });`;
  assert.equal((await auto(t, answering(chatgpt("plus"), { before }))).resolved, "codex");
});

test("auto: no answer in time means codzee, and Codex is stopped", { skip }, async (t) => {
  const pidFile = path.join(tempDir(t), "pid");
  // A second process holds the output open after the first is killed.
  const body = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: "inherit" }); setTimeout(() => {}, 3000);`;
  const began = Date.now();
  const r = await auto(t, body, { timeoutMs: 600 });
  assert.equal(r.resolved, "codzee");
  assert.match(r.reason, /in time/);
  assert.ok(Date.now() - began < 2000);
  await new Promise((done) => setTimeout(done, 200));
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0));
});

test("Codex is looked for on PATH, then inside the ChatGPT app", { skip }, async (t) => {
  assert.deepEqual(CODEX_COMMANDS, ["codex", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"]);
  const { file } = fakeCodex(t, answering(chatgpt("free")));
  assert.equal((await resolveEngine("auto", { commands: ["/nonexistent/codex", file] })).resolved, "codex");
  const missing = await resolveEngine("auto", { commands: ["/nonexistent/codex", "/nonexistent/app/codex"] });
  assert.equal(missing.resolved, "codzee");
  assert.match(missing.reason, /not found/);
});

test("a first Codex that fails is believed: the second is not asked", { skip }, async (t) => {
  const first = fakeCodex(t, answering({ account: { type: "apiKey" } })).file;
  const second = fakeCodex(t, answering(chatgpt("pro"))).file;
  assert.equal((await resolveEngine("auto", { commands: [first, second] })).resolved, "codzee");
});

test("a chosen engine is used as it is, without running Codex", async () => {
  for (const engine of ["codex", "codzee"]) {
    assert.deepEqual(await resolveEngine(engine, { commands: ["/nonexistent/codex"] }), {
      resolved: engine, reason: `the engine setting is ${engine}`,
    });
  }
});

test("through the server: engine, settings and local changes need no Codzee sign-in, send nothing and leak nothing", { skip }, async (t) => {
  const s = await startServer(t);
  const root = makeRepo(t);
  const other = makeRepo(t);
  write(root, "app.js", "one\nchanged\nthree\n");
  write(root, ".env", "KEY=SECRET_VALUE_123\n");

  let r = (await s.call("get_settings", { path: root })).json();
  assert.deepEqual([r.engine, r.resolved_engine, r.set_for.engine], ["auto", "codex", "default"]);
  assert.match(r.engine_reason, /plan: go/);

  await s.call("update_settings", { engine: "codzee", everywhere: true, path: root });
  await s.call("update_settings", { engine: "codex", path: root });
  r = (await s.call("get_settings", { path: root })).json();
  assert.deepEqual([r.engine, r.set_for.engine], ["codex", "this repository"]);
  r = (await s.call("get_settings", { path: other })).json();
  assert.deepEqual([r.engine, r.set_for.engine], ["codzee", "all repositories"]);

  r = (await s.call("status", { path: root })).json();
  assert.equal(r.signed_in, false);
  assert.match(r.next_step, /\$codzee:login/);

  const changes = await s.call("local_changes", { path: root, scope: "uncommitted" });
  assert.deepEqual(changes.json().skipped.secrets, [".env"]);
  assert.match(changes.text[1], /^\s*2 \+changed$/m);
  assert.equal((await s.call("local_changes", { path: root, scope: "uncommitted", page: 9 })).error, true);

  assert.deepEqual(s.codzee.requests, []);
  const everything = [s.output(), ...filesIn(s.home)].join("\n");
  assert.ok(!everything.includes("SECRET_VALUE_123"));
  noSecrets(everything);
});

test("nothing private reaches Codzee with a review either", { skip }, async (t) => {
  const s = await startServer(t, { signedIn: true });
  const root = makeRepo(t);
  await s.call("get_settings", { path: root });
  await s.call("status", { path: root });
  noSecrets(JSON.stringify(s.codzee.requests.map((r) => [r.headers, r.body])) + s.output());
});
