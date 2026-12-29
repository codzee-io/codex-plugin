// Runs the built server (dist/) against a stand-in for Codzee's API. Run `npm run build` first.
import test from "node:test";
import assert from "node:assert/strict";
import { git, makeRepo, startBranch, startServer, TOKEN, write, filesIn } from "./helpers.js";

const FINDING = { file: "app.js", line: 2, startLine: null, severity: "major", category: "correctness", body: "Wrong value", suggestion: null };
const REVIEWS = {
  "POST /api/editor/reviews": { id: "rev1" },
  "GET /api/editor/reviews/rev1": { status: "done", summary: "One problem", message: null, findings: [FINDING] },
};
function changedRepo(t) {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "app.js", "one\nchanged\nthree\n");
  return root;
}

test("sign-in names Codex, waits for Connect, and never shows the token", async (t) => {
  const start = { deviceCode: "d".repeat(43), userCode: "WDJB-MJHT", interval: 2, expiresIn: 600 };
  const s = await startServer(t, {
    answers: {
      "POST /api/editor/device/start": (r) => ({ ...start, verificationUri: `http://${r.headers.host}/activate` }),
      "POST /api/editor/device/token": { token: TOKEN },
    },
  });
  const r = (await s.call("sign_in")).json();
  assert.equal(r.method, "device");
  assert.equal(r.user_code, "WDJB-MJHT");
  assert.match(r.warning, /Never share/);
  const [req] = s.codzee.requests;
  assert.equal(req.body.client, "codex");
  assert.match(req.body.deviceName, /^Codex on /);
  assert.match(req.headers["user-agent"], /^codzee-codex-plugin\/1\./);
  const done = (await s.call("wait_for_sign_in")).json();
  assert.equal(done.signed_in, true);
  assert.equal(done.reviews_left, "14 of 20 editor reviews left this month, resets 1 January");
  assert.ok(!s.output().includes(TOKEN));
  assert.ok(!s.output().includes(start.deviceCode));
});

test("a Codzee without device sign-in says so; there is no code to paste", async (t) => {
  const s = await startServer(t, { answers: { "POST /api/editor/device/start": [404, {}] } });
  const r = await s.call("sign_in");
  assert.equal(r.error, true);
  assert.match(r.text[0], /doesn't support signing in from Codex/);
  const names = (await s.client.listTools()).tools.map((x) => x.name);
  assert.ok(!names.includes("finish_sign_in"));
});

test("signing out ends the sign-in on Codzee and here", async (t) => {
  const s = await startServer(t, { signedIn: true, answers: { "DELETE /api/editor/token": { ok: true } } });
  assert.equal((await s.call("sign_out")).json().signed_out, true);
  assert.equal(s.codzee.requests[0].key, "DELETE /api/editor/token");
  assert.deepEqual(filesIn(s.home), []);
});

test("a repository path is required: the server runs in the plugin's own folder", async (t) => {
  const s = await startServer(t, { signedIn: true });
  for (const name of ["status", "get_settings", "update_settings", "review_changes", "get_review"]) {
    assert.equal((await s.call(name, {})).error, true, name);
    const r = await s.call(name, { path: ".", trigger: "user" });
    assert.equal(r.error, true, name);
    assert.match(r.text[0], /absolute path/, name);
  }
  assert.deepEqual(s.codzee.requests, []);
});

test("a Codzee review: secrets stay here, and the same changes are never sent twice", async (t) => {
  const s = await startServer(t, { signedIn: true, answers: REVIEWS });
  const root = changedRepo(t);
  write(root, ".env", "KEY=SECRET_VALUE_123\n");
  const first = (await s.call("review_changes", { path: root, trigger: "user" })).json();
  assert.equal(first.status, "done");
  assert.deepEqual(first.findings, [FINDING]);
  assert.deepEqual(first.files_left_out_as_secrets, [".env"]);
  assert.match(first.reviews_left, /^14 of 20/);
  assert.equal(s.codzee.started().length, 1);
  assert.deepEqual(s.codzee.started()[0].body.files.map((f) => f.path), ["app.js"]);
  assert.ok(!JSON.stringify(s.codzee.requests).includes("SECRET_VALUE_123"));

  const again = (await s.call("review_changes", { path: root, trigger: "user" })).json();
  assert.equal(again.reused_previous_review, true);
  assert.equal(s.codzee.started().length, 1);
  assert.deepEqual((await s.call("get_review", { path: root })).json().findings, [FINDING]);
});

test("an automatic review is refused unless it was turned on, for this repository or everywhere", async (t) => {
  const s = await startServer(t, { signedIn: true, answers: REVIEWS });
  const root = changedRepo(t);
  for (const args of [{ path: root }, { path: root, trigger: "auto" }]) {
    const r = await s.call("review_changes", args);
    assert.equal(r.error, true);
    assert.match(r.text[0], /Automatic Codzee reviews are off/);
  }
  assert.deepEqual(s.codzee.requests, []);
  await s.call("update_settings", { path: root, autoReview: true });
  assert.equal((await s.call("review_changes", { path: root, trigger: "auto" })).error, false);
  assert.equal(s.codzee.started().length, 1);
});

test("no reviews left: refused before anything is sent", async (t) => {
  const me = { workspace: "Acme", login: "dev", limit: 5, used: 5, left: 0, resetsAt: "2027-01-01T00:00:00.000Z" };
  const s = await startServer(t, { signedIn: true, answers: { ...REVIEWS, "GET /api/editor/me": me } });
  const r = await s.call("review_changes", { path: changedRepo(t), trigger: "user" });
  assert.equal(r.error, true);
  assert.match(r.text[0], /No editor reviews left/);
  assert.equal(s.codzee.started().length, 0);
});

test("a failed Codzee review doesn't turn into another kind of review", async (t) => {
  const s = await startServer(t, { signedIn: true, answers: { "POST /api/editor/reviews": [500, {}] } });
  const r = await s.call("review_changes", { path: changedRepo(t), trigger: "user" });
  assert.equal(r.error, true);
  assert.match(r.text[0], /not available right now/);
  assert.equal(r.text.length, 1);
});

test("tools that only read say so; Codex asks before the others", async (t) => {
  const s = await startServer(t);
  const { tools } = await s.client.listTools();
  const readOnly = tools.filter((x) => x.annotations?.readOnlyHint).map((x) => x.name).sort();
  assert.deepEqual(readOnly, ["get_review", "get_settings", "status"]);
  assert.deepEqual(tools.map((x) => x.name).sort(), [
    "get_review", "get_settings", "review_changes", "sign_in", "sign_out", "status", "update_settings", "wait_for_sign_in",
  ]);
});

test("not signed in: a review sends nothing and says how to sign in; status and settings still work", async (t) => {
  const s = await startServer(t);
  const root = changedRepo(t);
  const r = await s.call("review_changes", { path: root, trigger: "user" });
  assert.equal(r.error, true);
  assert.match(r.text[0], /\$codzee:login/);
  const status = (await s.call("status", { path: root })).json();
  assert.equal(status.signed_in, false);
  assert.match(status.next_step, /\$codzee:login/);
  const settings = (await s.call("get_settings", { path: root })).json();
  assert.deepEqual(Object.keys(settings), ["repository", "autoReview", "reviewOnFinish", "set_for"]);
  assert.deepEqual(settings.set_for, { autoReview: "default", reviewOnFinish: "default" });
  assert.deepEqual(s.codzee.requests, []);
});
