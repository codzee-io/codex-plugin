// Collects local git changes for a Codzee editor review: the chosen scope, with
// secret-looking files, binaries and symlinks left out, within Codzee's size limits.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_DIFF_CHARS = 400_000;
const MAX_FILE_DIFF = 100_000; // one file's diff; larger ones are left out and named
const MAX_FILES = 300;
const MAX_PATH = 500;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REMOTES = 5;
const SNIFF_BYTES = 8000;

export const NO_REMOTE = "This folder has no git remote";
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

const PRE = ["-c", "core.quotepath=off", "-c", "color.ui=false", "-c", "core.fsmonitor=false", "--no-pager", "--literal-pathspecs"];
const DIFF = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];

function rawGit(args, cwd, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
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
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

const git = (repo, args, input) => rawGit(args, repo.root, input);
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
/** Whether the repository has a git remote: a review needs one, to find its Codzee project. */
export const hasRemote = async (repo) => (await remotes(repo)).length > 0;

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
// Keys and stores are secret whatever their name says (server.example.key too).
const SECRET_EXT = /\.(?:pem|key|p8|p12|pfx|jks|keystore|ppk|tfvars|tfvars\.json|tfstate|kdbx|asc|gpg)$/;
const SECRET_NAMES = new Set([
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".envrc", ".npmrc", ".pypirc", ".netrc",
  ".git-credentials", ".htpasswd", ".pgpass", ".s3cfg", ".boto", ".dockercfg", "kubeconfig",
  "credentials", "credential", "accesskeys.csv", "credentials.csv",
]);
// kubeconfig.yaml, .envrc.local, firebase-adminsdk-abc12-123.json
const SECRET_PREFIX = /^(?:kubeconfig|\.envrc)(?:[._-].*)?$|^[^/]*firebase-adminsdk[^/]*\.json$/;
// Files known by their folder: ~/.docker/config.json, ~/.kube/config, ~/.aws/credentials.
const SECRET_PATH = /(?:^|\/)\.docker\/config\.json$|(?:^|\/)\.kube\/config$|(?:^|\/)\.aws\/(?:credentials|config)$|(?:^|\/)\.ssh\/(?!known_hosts$|[^/]+\.pub$|config$)[^/]+$/;
// Code files are never env files, even when named like one: config.env.ts, process.env.js.
const CODE = /\.(?:[cm]?[jt]sx?|py|rb|go|java|kts?|rs|php|cs|swift|scala|dart|vue|svelte|lua|sh)$/;
// .env, .env.local, .env-production, .env_local, prod.env, .prod.env, prod.env.local
const ENV_FILE = /^\.env(?:[-_.].*)?$|^\.?[^/]+\.env(?:\.[^./]+)?$/;
// secrets.json, app-secrets.yaml, client_secret.json, client_secret_123.apps.json, aws-credentials.json, .secrets.yml
const SECRET_FILE =
  /(?:^|[._-])(?:secrets?|credentials?)(?:[._-][^/]*)?\.(?:json|ya?ml|toml|ini|txt|xml|properties|conf|cfg)$/;
// service-account.json, gcp-service-account-key.json; not service-account-form.json
const SERVICE_ACCOUNT = /(?:^|[._-])service[-_]?account(?:[-_]?(?:key|keys|creds?|credentials)|[-_][0-9a-f]{6,})*\.json$/;
// Copies meant to be shared: .env.example, secrets.sample.json, credentials.template.yml
const SAFE_COPY = /[._-](?:example|sample|template|dist|defaults?|schema)(?:\.[^.]+)?$/;
// For env files only the end counts (prod-dist.env is a real one), or a name that starts with example.
const SAFE_ENV = /[._-](?:example|sample|template|dist|defaults?)$|^(?:example|sample|template)[._-]/;
// Backups are as secret as the file: credentials.json.bak, id_rsa.old, foo.tfstate.backup
const BACKUP = /(?:\.(?:bak|backup|old|orig|save|swp)|~)+$/;

export function isSecretPath(p) {
  const full = p.toLowerCase();
  if (SECRET_PATH.test(full)) return true;
  const name = (full.split("/").pop() ?? "").replace(BACKUP, "");
  if (SECRET_NAMES.has(name) || SECRET_EXT.test(name) || SECRET_PREFIX.test(name)) return true;
  const sharedCopy = SAFE_COPY.test(name);
  // .env.sh and .env.py are env files; config.env.ts is code.
  if (ENV_FILE.test(name) && (name.startsWith(".env") || !CODE.test(name))) return !SAFE_ENV.test(name);
  if (SECRET_FILE.test(name) || SERVICE_ACCOUNT.test(name)) return !sharedCopy;
  return false;
}

// git quotes a path with unusual characters ("a/caf\303\251.js"); undo that.
function unquote(p) {
  if (!p.startsWith('"')) return p;
  const bytes = [];
  const body = p.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const n = body[++i];
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(body.slice(i, i + 3), 8));
      i += 2;
    } else bytes.push({ n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 }[n] ?? n.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

// The old and new path of one file's diff. Read from the ---/+++ lines (the header is
// ambiguous when a path has " b/" in it); for a diff without them, from the header,
// whose two halves are the same path when the file wasn't renamed (DIFF has --no-renames).
function chunkPaths(chunk) {
  const out = new Set();
  const minus = /^--- (?:"?a\/.*|\/dev\/null)$/m.exec(chunk);
  const plus = /^\+\+\+ (?:"?b\/.*|\/dev\/null)$/m.exec(chunk);
  for (const m of [minus, plus]) {
    if (!m) continue;
    const raw = m[0].slice(4);
    // git ends the name with a tab when it has a space in it.
    if (raw !== "/dev/null") out.add(unquote(raw.replace(/\t$/, "")).replace(/^[ab]\//, ""));
  }
  if (out.size > 0) return [...out];
  const header = /^diff --git (.+)$/m.exec(chunk)?.[1];
  if (!header) return [];
  if (header.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|.+)$/.exec(header);
    if (!m) return [];
    return [...new Set([unquote(m[1]).slice(2), unquote(m[2]).slice(2)])];
  }
  // "a/<p> b/<p>": split in the middle.
  const half = (header.length - 1) / 2;
  if (Number.isInteger(half) && header[half] === " ") {
    const a = header.slice(0, half);
    const b = header.slice(half + 1);
    if (a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2)) return [a.slice(2)];
  }
  return [];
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
  out += `--- /dev/null\n+++ b/${p}${p.includes(" ") ? "\t" : ""}\n@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@\n`;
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
  // One file's diff over MAX_FILE_DIFF (a generated file, a data dump, a deleted large file)
  // is left out and named, so it doesn't stop the rest from being reviewed.
  const parts = chunks.filter((c) => c.paths.some(keep) && !c.paths.some((p) => large.has(p)));
  for (const f of files) if (untrackedSet.has(f.path)) parts.push({ paths: [f.path], text: newFileDiff(f.path, f.content) });
  for (const c of parts) if (c.text.length > MAX_FILE_DIFF) for (const p of c.paths) large.add(p);
  const diff = parts.filter((c) => !c.paths.some((p) => large.has(p))).map((c) => c.text).join("");
  const sentFiles = files.filter((f) => !large.has(f.path));
  if (diff.length > MAX_DIFF_CHARS) {
    throw tooLargeDiff();
  }

  const leftOutLarge = [...large].sort();
  // Without a changed line there is nothing to review: file contents alone are only context,
  // and an empty new file or a mode change has no lines.
  if (!/^@@ /m.test(diff)) {
    const notes = [
      leftOut.length > 0 ? ` Files that look like they hold secrets are never sent: ${leftOut.join(", ")}.` : "",
      leftOutLarge.length > 0 ? ` Files too large to review are left out: ${leftOutLarge.join(", ")}.` : "",
    ].join("");
    throw new ChangeError(notes ? `${NOTHING}.${notes}` : NOTHING);
  }

  const input = { remotes: remoteList, scope, baseSha: base, diff, files: sentFiles };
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
// A file's state is its git blob id (as git would store it, line endings included),
// "link", "other" or "missing", so a working file can be compared with a commit's.

const hashOf = (data) => crypto.createHash("sha256").update(data).digest("hex");

// The content of a changed file is also stored in the repository's own object store (as
// `git stash` would), so the end of the task can tell which lines the task changed. Not for
// secret-looking or very large files: those are never sent, and their lines aren't needed.
// Stored objects that nothing points to are removed by git's own clean-up.
// At most this many files, and bytes in all, are stored per snapshot: an untracked folder that
// isn't ignored (build output, dependencies) isn't copied in. Beyond it, files are only hashed.
const KEEP_FILES = 200;
const KEEP_BYTES = 20 * 1024 * 1024;

async function workingStates(repo, paths) {
  const out = {};
  const keep = [];
  const hashOnly = [];
  let bytes = 0;
  for (const p of paths) {
    try {
      const st = await fs.lstat(path.join(repo.root, p));
      if (!st.isFile()) {
        out[p] = st.isSymbolicLink() ? "link" : "other";
        continue;
      }
      const store = !isSecretPath(p) && st.size <= MAX_BYTES && keep.length < KEEP_FILES && bytes + st.size <= KEEP_BYTES;
      if (store) bytes += st.size;
      (store ? keep : hashOnly).push(p);
    } catch {
      out[p] = "missing";
    }
  }
  const hash = async (list, flags) => {
    // One git process for all of them: a task starts with this, in every prompt. (A path with a
    // line break can't be passed this way; a file that vanished meanwhile fails the call.)
    const plain = list.filter((p) => !p.includes("\n"));
    if (plain.length > 1) {
      const r = await git(repo, ["hash-object", ...flags, "--stdin-paths"], plain.join("\n") + "\n");
      const ids = r.code === 0 ? text(r).split("\n").map((l) => l.trim()).filter(Boolean) : [];
      if (ids.length === plain.length) {
        plain.forEach((p, k) => (out[p] = ids[k]));
        list = list.filter((p) => p.includes("\n"));
      }
    }
    for (let i = 0; i < list.length; i += 100) {
      const group = list.slice(i, i + 100);
      const r = await git(repo, ["hash-object", ...flags, "--", ...group]);
      const ids = r.code === 0 ? text(r).split("\n").map((l) => l.trim()) : [];
      // A file that vanished meanwhile fails the whole call: read those one by one.
      for (const [k, p] of group.entries()) {
        if (ids[k]) out[p] = ids[k];
        else {
          // Storing can fail where hashing doesn't (a read-only .git, a full disk): then only hash.
          let one = await git(repo, ["hash-object", ...flags, "--", p]);
          if (one.code !== 0 && flags.length > 0) one = await git(repo, ["hash-object", "--", p]);
          out[p] = one.code === 0 ? text(one).trim() : "missing";
        }
      }
    }
  };
  await hash(keep, ["-w"]);
  await hash(hashOnly, []);
  return out;
}

// The lines of the new content that differ from the old, as [first, last] ranges (a deletion
// is a range of one line where it was). null when either side isn't a stored file, so the
// whole file counts: a new or deleted file, or one whose earlier content wasn't kept.
const BLOB = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
async function changedRanges(repo, from, to) {
  if (!BLOB.test(from ?? "") || !BLOB.test(to ?? "")) return null;
  const r = await git(repo, ["diff", "-U0", "--no-color", "--no-ext-diff", from, to]);
  if (r.code !== 0) return null;
  const ranges = [];
  for (const m of text(r).matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    ranges.push(count === 0 ? [Math.max(start, 1), Math.max(start, 1)] : [start, start + count - 1]);
  }
  // No line to point at (a binary file, or only a mode change): the whole file counts.
  return ranges.length > 0 ? ranges : null;
}

// The state of paths in a commit (missing when not in it).
async function commitStates(repo, sha, paths) {
  const out = Object.fromEntries(paths.map((p) => [p, "missing"]));
  if (!sha) return out;
  for (let i = 0; i < paths.length; i += 100) {
    const r = await git(repo, ["ls-tree", "-z", "--full-tree", sha, "--", ...paths.slice(i, i + 100)]);
    if (r.code !== 0) continue;
    for (const entry of text(r).split("\0")) {
      const m = /^(\d+) (\w+) (\w+)\t(.+)$/s.exec(entry);
      if (m) out[m[4]] = m[1] === "120000" ? "link" : m[2] === "blob" ? m[3] : "other";
    }
  }
  return out;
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
  const dirty = [];
  if (st.code === 0) for (const entry of text(st).split("\0")) if (entry.length >= 4) dirty.push(entry.slice(3));
  const files = await workingStates(repo, dirty);
  const fingerprint = hashOf(JSON.stringify([headSha, Object.entries(files).sort()]));
  return { root: repo.root, head: headSha, files, fingerprint };
}

// Commits made during the task: committed after it started (with a little slack for clocks),
// and not already in the history the task started from. A commit that came from a remote
// (a pull or a rebase onto fetched work) counts only if this computer's git identity made it,
// so Codex committing and pushing still counts. A branch switch, pull, reset or a rebase of
// earlier commits brings none; an amended or newly made commit counts.
// Both times come from this computer's clock, so a few seconds are enough. More would count a
// commit the user made just before the task, brought in by a branch switch or merge.
const CLOCK_SLACK_S = 5;

async function taskCommits(repo, oldHead, newHead, startedAt) {
  if (!oldHead || !newHead || oldHead === newHead) return [];
  // Commits on the new side only, leaving out any with the same patch as one on the old side
  // (a rebased copy of an earlier commit).
  const log = await git(repo, ["log", "--format=%H %ct %ce", "--cherry-pick", "--right-only", "--no-merges", `${oldHead}...${newHead}`]);
  if (log.code !== 0) return [];
  const since = Math.floor(startedAt / 1000) - CLOCK_SLACK_S;
  // A rebased copy keeps its author, author date and message, and its changed lines, even
  // when --cherry-pick misses it (upstream edited lines in its context): an earlier commit,
  // not the task's. An amend keeps the same author, date and message but changes the lines.
  const sides = async (side) => {
    const r = await git(repo, ["log", "--format=%H %an%x1f%ae%x1f%at%x1f%s", side, `${oldHead}...${newHead}`]);
    return (r.code === 0 ? text(r).split("\n").filter(Boolean) : []).map((l) => [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1)]);
  };
  const earlier = new Map();
  for (const [sha, key] of await sides("--left-only")) earlier.set(key, [...(earlier.get(key) ?? []), sha]);
  const keyOf = new Map(await sides("--right-only"));
  const rebasedCopy = async (sha) => {
    const twins = earlier.get(keyOf.get(sha));
    if (!twins) return false;
    const mine = await changedLines(repo, sha);
    for (const twin of twins) if ((await changedLines(repo, twin)) === mine) return true;
    return false;
  };
  const recent = [];
  for (const [sha, t, ce] of text(log).split("\n").map((l) => l.trim().split(" "))) {
    if (sha && Number(t) >= since && !(await rebasedCopy(sha))) recent.push([sha, t, ce]);
  }
  if (recent.length === 0) return [];
  const local = await git(repo, ["rev-list", newHead, "--not", oldHead, "--remotes"]);
  const notOnRemote = new Set(local.code === 0 ? text(local).split("\n").map((l) => l.trim()).filter(Boolean) : []);
  const ident = await git(repo, ["var", "GIT_COMMITTER_IDENT"]);
  const myEmail = ident.code === 0 ? (/<([^>]*)>/.exec(text(ident))?.[1] ?? "").toLowerCase() : "";
  return recent
    .filter(([sha, , ce]) => notOnRemote.has(sha) || (myEmail && (ce ?? "").toLowerCase() === myEmail))
    .map(([sha]) => sha);
}

// A commit's changed lines without line numbers or context: equal for a commit and its rebased copy.
async function changedLines(repo, sha) {
  const r = await git(repo, ["show", "-U0", "--format=", "--no-color", "--no-ext-diff", "--no-renames", sha]);
  if (r.code !== 0) return `?${sha}`;
  return hashOf(
    text(r)
      .split("\n")
      .filter((l) => !l.startsWith("@@") && !l.startsWith("index "))
      .join("\n")
  );
}

async function replaced(repo, old, commits) {
  const parents = async (sha) => {
    const r = await git(repo, ["rev-parse", `${sha}^@`]);
    return r.code === 0 ? text(r).trim() : null;
  };
  const was = await parents(old);
  if (was === null) return false;
  let same = false;
  for (const sha of commits) if ((await parents(sha)) === was) same = true;
  if (!same) return false;
  const r = await git(repo, ["for-each-ref", "--contains", old, "--format=%(refname)", "refs/heads"]);
  return r.code === 0 && text(r).trim() === "";
}

// The files a commit itself changed.
async function commitPaths(repo, sha) {
  const r = await git(repo, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", sha]);
  return new Set(r.code === 0 ? text(r).split("\0").filter(Boolean) : []);
}

async function taskMerges(repo, oldHead, newHead, startedAt) {
  if (!oldHead || !newHead || oldHead === newHead) return [];
  const r = await git(repo, ["log", "--format=%H %ct", "--merges", newHead, "--not", oldHead, "--remotes"]);
  if (r.code !== 0) return [];
  const since = Math.floor(startedAt / 1000) - CLOCK_SLACK_S;
  return text(r)
    .split("\n")
    .map((l) => l.trim().split(" "))
    .filter(([sha, t]) => sha && Number(t) >= since)
    .map(([sha]) => sha);
}

/**
 * The files a task changed: files whose content is different from when the task started,
 * plus files in commits the task made. The user's own changes from before the task are left
 * out, unless the task changed those files again. A file not in a snapshot was the same as
 * that snapshot's HEAD, so after a reset or a branch switch it is compared with the right commit.
 * Returns null when the start of the task is unknown (a snapshot from an older version).
 */
export async function changedByTask(dir, before, startedAt) {
  const repo = await openRepo(dir);
  const now = await snapshot(dir);
  if (!before?.files || typeof before.files !== "object") return { paths: [], committed: false, now, unknownStart: true };
  const was = before.files;
  const candidates = [...new Set([...Object.keys(was), ...Object.keys(now.files)])];
  const wasClean = await commitStates(repo, before.head, candidates.filter((p) => !(p in was)));
  const nowClean = await commitStates(repo, now.head, candidates.filter((p) => !(p in now.files)));
  const paths = new Set();
  const states = {};
  for (const p of candidates) {
    const a = p in was ? was[p] : wasClean[p];
    const b = p in now.files ? now.files[p] : nowClean[p];
    states[p] = [a, b];
    if (a !== b) paths.add(p);
  }
  const commits = await taskCommits(repo, before.head, now.head, startedAt);
  for (const sha of commits) {
    const r = await git(repo, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", sha]);
    if (r.code === 0) for (const p of text(r).split("\0").filter(Boolean)) paths.add(p);
  }
  // A merge the task committed: the files where it resolved a conflict, or changed the result.
  const merges = await taskMerges(repo, before.head, now.head, startedAt);
  for (const sha of merges) {
    const r = await git(repo, ["diff-tree", "--cc", "--no-commit-id", "--name-only", "-z", sha]);
    if (r.code === 0) for (const p of text(r).split("\0").filter(Boolean)) paths.add(p);
  }
  // After an amend (a task commit took the old HEAD's place: same parents, and the old HEAD is on
  // no branch any more), a file of the old HEAD's own commit that is the same at the start and
  // the end is not the task's change: the amend carried the user's own committed file along.
  const others = [...paths].filter((p) => !(p in states));
  const amended = others.length > 0 && before.head && (await replaced(repo, before.head, commits));
  const own = amended ? await commitPaths(repo, before.head) : new Set();
  if (others.length > 0) {
    const a = await commitStates(repo, before.head, others);
    const b = await commitStates(repo, now.head, others);
    for (const p of others) {
      states[p] = [a[p], b[p]];
      if (own.has(p) && a[p] === b[p]) paths.delete(p);
    }
  }
  const ends = Object.fromEntries([...paths].map((p) => [p, states[p] ?? null]));
  return { paths: [...paths].sort(), committed: commits.length + merges.length > 0, now, ends, from: before.head };
}

/**
 * The lines a task changed in the given files (only those: one git diff each), so findings
 * elsewhere, an earlier task's or the user's own work in the same file, aren't shown as this
 * task's. Maps each file to [first, last] ranges, or null when the whole file counts.
 */
export async function taskLines(dir, task, files) {
  const repo = await openRepo(dir);
  const lines = {};
  for (const p of new Set(files)) {
    if (!task.paths.includes(p)) continue;
    let [a, b] = task.ends?.[p] ?? [];
    if (a === undefined || b === undefined) {
      // Only in the task's commits: the file before the task and at its end.
      a = (await commitStates(repo, task.from, [p]))[p];
      b = (await commitStates(repo, task.now.head, [p]))[p];
    }
    lines[p] = await changedRanges(repo, a, b);
  }
  return lines;
}
