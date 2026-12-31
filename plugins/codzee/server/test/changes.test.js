// What a Codzee review would send, for each scope.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { collectChanges, isSecretPath, openRepo } from "../src/changes.js";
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
  // Windows creates symlinks only in Developer Mode or as an administrator: without that, the
  // symlink part is left out here (Linux and macOS check it) and the rest is still checked.
  const link = (target, at) => {
    try {
      fs.symlinkSync(target, path.join(root, at));
    } catch (err) {
      if (err.code !== "EPERM") throw err;
      t.diagnostic("symlinks not checked: this system doesn't allow creating them");
    }
  };
  write(root, "config/.env.local", `KEY=${SECRET}\n`);
  write(root, "logo.bin", Buffer.from([1, 0, 2, 0]));
  link("app.js", "link.js");
  git(root, "add", "-A", "-f");
  git(root, "commit", "-q", "-m", "second");
  write(root, ".env", `KEY=${SECRET}\n`);
  write(root, ".env.example", "KEY=\n");
  write(root, "new.bin", Buffer.from([1, 0, 2, 0]));
  link(".env", "innocent.txt");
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

test("files named like secrets are left out; shared copies and code are not", () => {
  const secret = [
    ".env", ".env.local", "config/.env.production", "prod.env", "prod.env.local", "id_rsa", "key.pem", ".npmrc",
    "credentials", "credentials.json", "credentials.yml", "secrets.json", "config/secrets.yml", "secret.toml",
    "service-account.json", "gcp-service-account-key.json", "terraform.tfvars", "prod.tfvars.json", "terraform.tfstate",
    ".pgpass", ".s3cfg", ".env-production", ".env_local", ".prod.env", "client_secret.json", "client_secret_123.apps.json",
    "aws-credentials.json", "app-secrets.yaml", ".secrets.yml", "credentials.json.bak", "id_rsa.bak", "foo.tfstate.backup",
    "server.example.key", "my-key.sample.pem", ".docker/config.json", "home/.kube/config", "serviceAccountKey.json",
    "firebase-adminsdk-ab12c-1234567890.json", "credentials.csv", "accessKeys.csv", ".env.sh", "key.p8", "kubeconfig.yaml",
    ".envrc.local", "prod-dist.env", "db.default.env",
  ];
  const fine = [
    "app.js", ".env.example", ".env.sample", "dev.env.example", "secrets.example.json", "credentials.template.yml",
    "env.js", "src/env.ts", "environment.ts", ".environment", "secretary.js", "credentials_test.go", "README.md",
    "config.env.ts", "process.env.js", "service-account-form.json", "serviceAccountSchema.json", "docker/config.json",
    "secrets.schema.json", "example.env", ".ssh/known_hosts", ".ssh/id_rsa.pub",
  ];
  for (const p of secret) assert.equal(isSecretPath(p), true, p);
  for (const p of fine) assert.equal(isSecretPath(p), false, p);
});

test("a file over 5 MB is left out and named, and the rest is still reviewed", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "big.log", "x".repeat(5 * 1024 * 1024 + 1));
  write(root, "app.js", "one\nedited\nthree\n");
  const r = await collectChanges(root, "all");
  assert.deepEqual(sent(r), ["app.js"]);
  assert.deepEqual(r.leftOutLarge, ["big.log"]);
  assert.doesNotMatch(r.input.diff, /big\.log/);
  // Tracked and committed too: its diff is left out as well.
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "big");
  const committed = await collectChanges(root, "committed");
  assert.deepEqual(sent(committed), ["app.js"]);
  assert.deepEqual(committed.leftOutLarge, ["big.log"]);
  assert.doesNotMatch(committed.input.diff, /big\.log/);
});

test("a remote with any name works, and its own default branch is used", async (t) => {
  const root = makeRepo(t);
  git(root, "remote", "add", "github", "https://user:pass@example.invalid/team/app.git");
  git(root, "update-ref", "refs/remotes/github/trunk", "main");
  git(root, "symbolic-ref", "refs/remotes/github/HEAD", "refs/remotes/github/trunk");
  git(root, "switch", "-q", "-c", "feature");
  write(root, "app.js", "one\nedited\nthree\n");
  const r = await collectChanges(root, "all");
  assert.deepEqual(r.input.remotes, ["https://example.invalid/team/app.git"]);
  assert.equal(r.input.baseSha, git(root, "rev-parse", "main").trim());
});

test("only: just the given files are reviewed, against the same base", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "app.js", "one\nedited\nthree\n");
  write(root, "other.js", "not this one\n");
  const r = await collectChanges(root, "all", { only: ["other.js"] });
  assert.deepEqual(sent(r), ["other.js"]);
  assert.doesNotMatch(r.input.diff, /edited/);
  assert.equal(r.input.baseSha, git(root, "rev-parse", "main").trim());
});

test("a folder that doesn't exist is named, not taken for a missing git", async (t) => {
  const root = makeRepo(t);
  const gone = path.join(root, "no-such-folder");
  await assert.rejects(openRepo(gone), (e) => /This folder doesn't exist/.test(e.message) && !/isn't installed/.test(e.message));
});

test("only: no review when the given files have no diff left", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "app.js", "one\ncommitted\nthree\n");
  git(root, "commit", "-q", "-am", "on the branch");
  write(root, "other.js", "uncommitted\n");
  await assert.rejects(collectChanges(root, "uncommitted", { only: ["app.js"] }), /No changes to review/);
});

test("a path with ' b/' in it keeps its diff", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "a b/c.js", "first\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "odd path");
  write(root, "a b/c.js", "changed\n");
  write(root, "x b/new file.js", "new\n");
  const r = await collectChanges(root, "uncommitted", { only: ["a b/c.js", "x b/new file.js"] });
  assert.match(r.input.diff, /\+changed/);
  assert.match(r.input.diff, /\+new/);
});

test("one file with a very large diff is left out, and the rest is reviewed", async (t) => {
  const root = makeRepo(t);
  startBranch(root);
  write(root, "data.json", "x\n".repeat(60_000)); // about 1 MB of diff, under 5 MB
  write(root, "app.js", "one\nedited\nthree\n");
  const r = await collectChanges(root, "all");
  assert.deepEqual(sent(r), ["app.js"]);
  assert.deepEqual(r.leftOutLarge, ["data.json"]);
  assert.doesNotMatch(r.input.diff, /data\.json/);
});
