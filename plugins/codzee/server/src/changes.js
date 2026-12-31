// Collects local git changes for a Codzee editor review: the chosen scope, with
// secret-looking files, binaries and symlinks left out, within Codzee's size limits.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_DIFF_CHARS = 400_000;
const MAX_FILES = 300;
const MAX_PATH = 500;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REMOTES = 5;
const SNIFF_BYTES = 8000;

const NO_REMOTE = "This folder has no git remote";
const NO_DEFAULT_BRANCH =
  "Couldn't find the remote's default branch. Run git fetch (and git remote set-head origin --auto), then try again.";
const SHALLOW = "This is a shallow clone. Run git fetch --unshallow and try again.";
const NOT_REPO = "This folder isn't inside a git repository.";
const noFolder = (dir) => `This folder doesn't exist: ${dir}`;
const NO_COMMITS = "This repository has no commits yet.";
const NO_GIT = "Git isn't installed or isn't on your PATH.";
const CANT_READ = "Couldn't read your changes from git.";
export const NOTHING = "No changes to review";
const NOTHING_UNCOMMITTED = "No uncommitted changes";
const NOTHING_COMMITTED = "No commits on this branch yet";

export const SCOPES = ["all", "committed", "uncommitted"];

export class ChangeError extends Error {}

const PRE = ["-c", "core.quotepath=off", "-c", "color.ui=false", "-c", "core.fsmonitor=false", "--no-pager"];
const DIFF = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];

function rawGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...PRE, ...args],
      { cwd, encoding: "buffer", maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr: stderr.toString("utf8") });
        if (err.code === "ENOENT") return reject(new ChangeError(NO_GIT));
        resolve({
          code: typeof err.code === "number" ? err.code : 127,
          stdout: stdout ?? Buffer.alloc(0),
          stderr: stderr ? stderr.toString("utf8") : err.message,
        });
      }
    );
  });
}

const git = (repo, args) => rawGit(args, repo.root);
const text = (r) => r.stdout.toString("utf8");

/** A folder the user named, checked before git runs in it (git would report it as "git isn't installed"). */
export function checkFolder(dir) {
  let ok = false;
  try {
    ok = existsSync(dir) && statSync(dir).isDirectory();
  } catch {}
  if (!ok) throw new ChangeError(noFolder(dir));
}

/**
 * The repository containing `dir`. `root` is this checkout's top folder; `settingsRoot` is the
 * main checkout's, the same for every git worktree of one repository, so a setting made for
 * "this repository" also applies in its worktrees (the Codex app runs tasks in worktrees).
 */
export async function openRepo(dir) {
  checkFolder(dir);
  const r = await rawGit(["rev-parse", "--show-toplevel"], dir);
  if (r.code !== 0) throw new ChangeError(NOT_REPO);
  const root = text(r).trim();
  return { root, settingsRoot: await mainCheckout(root) };
}

async function mainCheckout(root) {
  const r = await rawGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
  const common = r.code === 0 ? text(r).trim().replace(/\\/g, "/").replace(/\/+$/, "") : "";
  // Only a normal checkout's .git folder names a main checkout; anything else (a bare repository,
  // a submodule's folder inside .git/modules) keeps the checkout's own root.
  if (!common || path.posix.basename(common) !== ".git") return root;
  const main = path.posix.dirname(common);
  return sameFolder(main, root) ? root : main;
}

const sameFolder = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

// Remote addresses without any user, password or token in them.
const stripCredentials = (url) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1").replace(/[?#].*$/, "");

// Remote names, origin first, then upstream, then any others (a remote may be called anything).
async function remoteNames(repo) {
  const r = await git(repo, ["remote"]);
  const names = r.code === 0 ? text(r).split("\n").map((n) => n.trim()).filter(Boolean) : [];
  const rank = (n) => (n === "origin" ? 0 : n === "upstream" ? 1 : 2);
  return [...new Set(names)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

async function remotes(repo) {
  const out = [];
  for (const name of await remoteNames(repo)) {
    const r = await git(repo, ["remote", "get-url", name]);
    const url = r.code === 0 ? stripCredentials(text(r).trim()) : "";
    if (url && url.length <= MAX_PATH && !out.includes(url)) out.push(url);
    if (out.length >= MAX_REMOTES) break;
  }
  return out;
}

async function mergeBase(repo) {
  const head = await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.code !== 0) throw new ChangeError(NO_COMMITS);
  // Each remote's own default branch first (refs/remotes/<name>/HEAD), then main and master.
  const names = await remoteNames(repo);
  const refs = [...names.map((n) => `${n}/HEAD`), ...names.flatMap((n) => [`${n}/main`, `${n}/master`])];
  for (const ref of refs) {
    const r = await git(repo, ["merge-base", "HEAD", ref]);
    const sha = text(r).trim();
    if (r.code === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha)) return sha;
  }
  const shallow = await git(repo, ["rev-parse", "--is-shallow-repository"]);
  throw new ChangeError(text(shallow).trim() === "true" ? SHALLOW : NO_DEFAULT_BRANCH);
}

// Files that look like they hold secrets are never sent.
// Found by name only: a password written inside a normal code file is sent with that file.
const SECRET_EXT = /\.(?:pem|key|p12|pfx|jks|keystore|ppk|tfvars|tfstate|kdbx)$/;
const SECRET_NAMES = new Set([
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".envrc", ".npmrc", ".pypirc", ".netrc",
  ".git-credentials", ".htpasswd", ".pgpass", ".s3cfg", ".boto", ".dockercfg", "kubeconfig",
  "terraform.tfstate.backup", "tfvars.json",
]);
// .env, .env.local, prod.env, prod.env.local
const ENV_FILE = /^\.env(?:\..+)?$|^[^.][^/]*\.env(?:\.[^.]+)?$/;
// secrets.json, secret.yml, credentials, credentials.yaml, service-account.json, gcp-service-account-key.json
const SECRET_FILE =
  /^(?:secrets?|credentials?)(?:[._-][^/]*)?\.(?:json|ya?ml|toml|ini|txt|xml|properties|conf|cfg)$|^credentials?$|service[-_]?account[^/]*\.json$|\.tfvars\.json$/;
// Copies meant to be shared: .env.example, secrets.sample.json, credentials.template.yml
const SAFE_COPY = /\.(?:example|sample|template|dist|defaults?)$|[._-](?:example|sample|template)\.[^.]+$/;

export function isSecretPath(p) {
  const name = (p.split("/").pop() ?? "").toLowerCase();
  if (SAFE_COPY.test(name)) return false;
  return ENV_FILE.test(name) || SECRET_NAMES.has(name) || SECRET_EXT.test(name) || SECRET_FILE.test(name);
}

function chunkPaths(chunk) {
  const m = chunk.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/m);
  return m ? [m[1], m[2]] : [];
}

const LINK_MODES = new Set(["120000", "160000"]);

// Changed paths between two points; `link` marks symlinks and submodules.
async function changedEntries(repo, from, to) {
  const range = [from, ...(to ? [to] : []), "--"];
  const numstat = await git(repo, ["diff", "--numstat", "-z", ...DIFF, ...range]);
  const raw = await git(repo, ["diff", "--raw", "-z", ...DIFF, ...range]);
  if (numstat.code !== 0 || raw.code !== 0) throw new ChangeError(CANT_READ);
  const links = new Set();
  const parts = text(raw).split("\0");
  for (let i = 0; i + 1 < parts.length; i++) {
    const m = parts[i].match(/^:(\d+) (\d+) /);
    if (m) {
      if (LINK_MODES.has(m[1]) || LINK_MODES.has(m[2])) links.add(parts[i + 1]);
      i++;
    }
  }
  const out = [];
  for (const entry of text(numstat).split("\0")) {
    if (!entry) continue;
    const m = entry.match(/^(\S+)\t(\S+)\t([\s\S]+)$/);
    if (m) out.push({ path: m[3], binary: m[1] === "-" && m[2] === "-", link: links.has(m[3]) });
  }
  return out;
}

const changedPaths = async (repo, from, to) => (await changedEntries(repo, from, to)).filter((f) => !f.link);

// The diff split per file: [{ paths, text }], binaries, links, submodules and secrets left out.
async function diffChunks(repo, from, to) {
  const r = await git(repo, ["diff", ...DIFF, from, ...(to ? [to] : []), "--"]);
  if (r.code !== 0) throw new ChangeError(CANT_READ);
  return text(r)
    .split(/^(?=diff --git )/m)
    .filter(
      (c) =>
        c.trim() !== "" &&
        !/^Binary files .* differ$/m.test(c) &&
        !/^GIT binary patch$/m.test(c) &&
        !/^(?:(?:old|new|deleted file|new file) mode|index \S+) (?:120000|160000)$/m.test(c) &&
        !/^Subproject commit /m.test(c) &&
        chunkPaths(c).length > 0 &&
        !chunkPaths(c).some(isSecretPath)
    )
    .map((c) => ({ paths: chunkPaths(c), text: c }));
}

function newFileDiff(p, content) {
  let out = `diff --git a/${p} b/${p}\nnew file mode 100644\n`;
  if (content === "") return out;
  const endsWithNewline = content.endsWith("\n");
  const lines = (endsWithNewline ? content.slice(0, -1) : content).split("\n");
  out += `--- /dev/null\n+++ b/${p}\n@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@\n`;
  out += lines.map((l) => `+${l}\n`).join("");
  if (!endsWithNewline) out += "\\ No newline at end of file\n";
  return out;
}

// A file over 5 MB is left out of the review and named in the result, so one large file
// (a log, a data dump) doesn't stop the rest from being reviewed.
const LARGE = "large";

async function readWorkingFile(root, p) {
  const abs = path.join(root, p);
  let st;
  try {
    st = await fs.lstat(abs);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return "skip";
  if (!st.isFile()) return null;
  try {
    const fh = await fs.open(abs, "r");
    try {
      const buf = Buffer.alloc(Math.min(SNIFF_BYTES, st.size));
      await fh.read(buf, 0, buf.length, 0);
      if (buf.includes(0)) return "skip";
    } finally {
      await fh.close();
    }
    if (st.size > MAX_BYTES) return LARGE;
    return (await fs.readFile(abs)).toString("utf8");
  } catch {
    return null;
  }
}

async function readHeadFile(repo, p) {
  const size = await git(repo, ["cat-file", "-s", `HEAD:${p}`]);
  if (size.code !== 0) return null;
  if (Number(text(size).trim()) > MAX_BYTES) return LARGE;
  const r = await git(repo, ["show", `HEAD:${p}`]);
  if (r.code !== 0) return null;
  return r.stdout.subarray(0, SNIFF_BYTES).includes(0) ? "skip" : text(r);
}

async function isTextFile(abs) {
  const st = await fs.lstat(abs);
  if (!st.isFile()) return false;
  const fh = await fs.open(abs, "r");
  try {
    const buf = Buffer.alloc(Math.min(SNIFF_BYTES, st.size));
    await fh.read(buf, 0, buf.length, 0);
    return !buf.includes(0);
  } finally {
    await fh.close();
  }
}

async function untrackedPaths(repo) {
  const r = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (r.code !== 0) throw new ChangeError(CANT_READ);
  return text(r).split("\0").filter(Boolean);
}

async function untrackedFiles(repo) {
  const out = [];
  for (const p of await untrackedPaths(repo)) {
    try {
      if (await isTextFile(path.join(repo.root, p))) out.push(p);
    } catch {}
  }
  return out;
}

async function commitsSince(repo, base) {
  const r = await git(repo, ["rev-list", "--count", `${base}..HEAD`]);
  return r.code === 0 ? Number(text(r).trim()) : 0;
}

async function hasUncommitted(repo) {
  const r = await git(repo, ["status", "--porcelain", "-z"]);
  return r.code === 0 && r.stdout.length > 0;
}

// For each scope: null when there is something to review, otherwise the reason.
async function availability(repo) {
  if ((await remotes(repo)).length === 0) return { all: NO_REMOTE, committed: NO_REMOTE, uncommitted: NO_REMOTE };
  let base;
  try {
    base = await mergeBase(repo);
  } catch (err) {
    if (!(err instanceof ChangeError)) throw err;
    return { all: err.message, committed: err.message, uncommitted: err.message };
  }
  const committed = (await commitsSince(repo, base)) > 0;
  const uncommitted = await hasUncommitted(repo);
  return {
    all: committed || uncommitted ? null : NOTHING,
    committed: committed ? null : NOTHING_COMMITTED,
    uncommitted: uncommitted ? null : NOTHING_UNCOMMITTED,
  };
}

/**
 * Build the review request for `scope` in the repository containing `dir`.
 * `only` (optional): review only these paths (review on finish: the files a task changed).
 * Returns { root, input, leftOut, leftOutLarge } where input is the POST /api/editor/reviews body.
 */
export async function collectChanges(dir, scope, { only } = {}) {
  if (!SCOPES.includes(scope)) throw new ChangeError(`Unknown scope "${scope}". Use all, committed or uncommitted.`);
  const repo = await openRepo(dir);
  const remoteList = await remotes(repo);
  if (remoteList.length === 0) throw new ChangeError(NO_REMOTE);
  const base = await mergeBase(repo);
  const reason = (await availability(repo))[scope];
  if (reason) throw new ChangeError(reason);
  const wanted = only ? new Set(only) : null;
  const keep = (p) => !wanted || wanted.has(p);

  let changed;
  let committedToo = [];
  let untracked = [];
  const fromHead = scope === "committed";
  if (scope === "committed") {
    changed = await changedPaths(repo, base, "HEAD");
  } else if (scope === "all") {
    changed = await changedPaths(repo, base);
    untracked = await untrackedFiles(repo);
  } else {
    changed = await changedPaths(repo, "HEAD");
    // The branch's committed files go along as context: the diff is against HEAD.
    committedToo = await changedPaths(repo, base, "HEAD");
    untracked = await untrackedFiles(repo);
  }
  changed = changed.filter((f) => keep(f.path));
  untracked = untracked.filter(keep);
  if (wanted) committedToo = committedToo.filter((f) => keep(f.path));

  const leftOut = [
    ...new Set([...changed, ...committedToo].map((f) => f.path).concat(untracked).filter(isSecretPath)),
  ].sort();
  untracked = untracked.filter((p) => !isSecretPath(p));

  const toSend = new Set();
  for (const f of [...changed, ...committedToo]) if (!f.binary && !isSecretPath(f.path)) toSend.add(f.path);
  for (const p of untracked) toSend.add(p);
  if (toSend.size > MAX_FILES) throw new ChangeError(`Too many changed files to review at once (${MAX_FILES} at most).`);
  const longPath = [...toSend].find((p) => p.length > MAX_PATH);
  if (longPath) throw new ChangeError(`A file path is too long to review (over ${MAX_PATH} characters): ${longPath.slice(0, 60)}...`);

  // Read every file first, so a file over 5 MB can be left out of the diff too.
  const large = new Set();
  const files = [];
  const untrackedSet = new Set(untracked);
  for (const p of toSend) {
    const read = fromHead && !untrackedSet.has(p) ? await readHeadFile(repo, p) : await readWorkingFile(repo.root, p);
    if (read === LARGE) {
      large.add(p);
      continue;
    }
    if (read === "skip" || (read === null && untrackedSet.has(p))) continue;
    files.push({ path: p, content: read });
  }

  const chunks =
    scope === "committed"
      ? await diffChunks(repo, base, "HEAD")
      : scope === "all"
        ? await diffChunks(repo, base)
        : await diffChunks(repo, "HEAD");
  let diff = chunks
    .filter((c) => c.paths.some(keep) && !c.paths.some((p) => large.has(p)))
    .map((c) => c.text)
    .join("");
  for (const f of files) if (untrackedSet.has(f.path)) diff += newFileDiff(f.path, f.content);
  if (diff.length > MAX_DIFF_CHARS) {
    throw tooLargeDiff();
  }

  const leftOutLarge = [...large].sort();
  if (diff.trim() === "" && files.length === 0) {
    const notes = [
      leftOut.length > 0 ? ` Files that look like they hold secrets are never sent: ${leftOut.join(", ")}.` : "",
      leftOutLarge.length > 0 ? ` Files over 5 MB are left out: ${leftOutLarge.join(", ")}.` : "",
    ].join("");
    throw new ChangeError(notes ? `${NOTHING}.${notes}` : NOTHING);
  }

  const input = { remotes: remoteList, scope, baseSha: base, diff, files };
  if (Buffer.byteLength(JSON.stringify(input), "utf8") > MAX_BYTES) {
    throw new ChangeError("These changes are too large to send for review (over 5 MB). Review fewer files at a time.");
  }
  return { root: repo.root, input, leftOut, leftOutLarge };
}

const tooLargeDiff = () =>
  new ChangeError(
    `These changes are too large to review (over ${MAX_DIFF_CHARS.toLocaleString("en-US")} characters of diff). Review fewer files at a time.`
  );

// What a task changed -------------------------------------------------------------
// Nothing here is sent anywhere: it only decides what review on finish looks at.

const hashOf = (data) => crypto.createHash("sha256").update(data).digest("hex");

async function fileState(root, p) {
  try {
    const st = await fs.lstat(path.join(root, p));
    if (!st.isFile()) return st.isSymbolicLink() ? "link" : "other";
    return st.size > MAX_BYTES ? `size:${st.size}:${st.mtimeMs}` : hashOf(await fs.readFile(path.join(root, p)));
  } catch {
    return "missing";
  }
}

/**
 * The working tree at one moment: HEAD, and the state of every file that differs from HEAD
 * (changed, staged, deleted or new and not ignored). Taken when a task starts and when it ends.
 */
export async function snapshot(dir) {
  const repo = await openRepo(dir);
  const head = await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const headSha = head.code === 0 ? text(head).trim() : null;
  const st = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const files = {};
  if (st.code === 0) {
    for (const entry of text(st).split("\0")) {
      if (entry.length < 4) continue;
      const p = entry.slice(3);
      files[p] = await fileState(repo.root, p);
    }
  }
  const fingerprint = hashOf(JSON.stringify([headSha, Object.entries(files).sort()]));
  return { root: repo.root, head: headSha, files, fingerprint };
}

// Commits made during the task: on top of the starting HEAD, and committed after the task
// started. A branch switch, pull, rebase or reset brings no commits of the task's own.
const CLOCK_SLACK_S = 120;

async function taskCommits(repo, before, startedAt) {
  if (!before.head || !before.headNow || before.head === before.headNow) return [];
  const ancestor = await git(repo, ["merge-base", "--is-ancestor", before.head, before.headNow]);
  if (ancestor.code !== 0) return [];
  const log = await git(repo, ["log", "--format=%H %ct", `${before.head}..${before.headNow}`]);
  if (log.code !== 0) return [];
  const since = Math.floor(startedAt / 1000) - CLOCK_SLACK_S;
  return text(log)
    .split("\n")
    .map((l) => l.trim().split(" "))
    .filter(([sha, t]) => sha && Number(t) >= since)
    .map(([sha]) => sha);
}

/**
 * The files a task changed, comparing the snapshot taken when it started with the tree now:
 * files whose content changed in the working tree, plus files in commits made during the task.
 * The user's own changes from before the task are left out, unless the task changed those files too.
 */
export async function changedByTask(dir, before, startedAt) {
  const repo = await openRepo(dir);
  const now = await snapshot(dir);
  const paths = new Set();
  const was = before.files ?? {};
  for (const p of new Set([...Object.keys(was), ...Object.keys(now.files)])) {
    // Not in a snapshot means the file was the same as HEAD then.
    if ((was[p] ?? "clean") !== (now.files[p] ?? "clean")) paths.add(p);
  }
  const commits = await taskCommits(repo, { head: before.head, headNow: now.head }, startedAt);
  const committed = new Set();
  for (const sha of commits) {
    const r = await git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", sha]);
    if (r.code === 0) for (const p of text(r).split("\0").filter(Boolean)) committed.add(p);
  }
  // After a branch switch, pull or reset, a file that is the same as HEAD now only differs from
  // the old HEAD: the task didn't write it. Keep files that still differ from HEAD or that the task committed.
  if (before.head !== now.head) {
    for (const p of [...paths]) if (!(p in now.files) && !committed.has(p)) paths.delete(p);
  }
  for (const p of committed) paths.add(p);
  return { paths: [...paths].sort(), committed: commits.length > 0, now };
}
