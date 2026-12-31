import { createRequire } from 'module'; const require = createRequire(import.meta.url);

// src/store.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
var HOME = process.env.CODZEE_HOME || path.join(os.homedir(), ".codzee", "codex");
var TOKEN_RE = /^czed_[A-Za-z0-9_-]{40,60}$/;
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 448 });
}
function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
function writeFile(file, text2) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text2, { mode: 384 });
  fs.renameSync(tmp, file);
}
var writeJSON = (file, data) => writeFile(file, JSON.stringify(data, null, 2));
var key = (text2) => crypto.createHash("sha256").update(text2).digest("hex").slice(0, 24);
var tokenFile = () => path.join(HOME, "token");
function getToken() {
  try {
    const t = fs.readFileSync(tokenFile(), "utf8").trim();
    return TOKEN_RE.test(t) ? t : null;
  } catch {
    return null;
  }
}
var settingsFile = () => path.join(HOME, "settings.json");
var isBoolean = (v) => typeof v === "boolean";
var OPTIONS = {
  autoReview: { fallback: false, valid: isBoolean },
  reviewOnFinish: { fallback: false, valid: isBoolean }
};
function readSettings() {
  const s = readJSON(settingsFile(), {});
  const all = {};
  for (const [o, { valid }] of Object.entries(OPTIONS)) if (valid(s[o])) all[o] = s[o];
  const repos = s.repos && typeof s.repos === "object" ? s.repos : {};
  return { all, repos };
}
function getSettings(root = null, checkout = null) {
  const { all, repos } = readSettings();
  const own = { ...checkout && checkout !== root && repos[checkout] || {}, ...root && repos[root] || {} };
  const out = {};
  const source = {};
  for (const [o, { fallback, valid }] of Object.entries(OPTIONS)) {
    if (valid(own[o])) {
      out[o] = own[o];
      source[o] = "this repository";
    } else if (valid(all[o])) {
      out[o] = all[o];
      source[o] = "all repositories";
    } else {
      out[o] = fallback;
      source[o] = "default";
    }
  }
  return { ...out, source };
}
var reviewFile = (root) => path.join(HOME, "reviews", `${key(root)}.json`);
function getLastReview(root) {
  return readJSON(reviewFile(root), null);
}
function saveLastReview(root, record2) {
  writeJSON(reviewFile(root), { ...record2, root, savedAt: (/* @__PURE__ */ new Date()).toISOString() });
}
var turnFile = (sessionId) => path.join(HOME, "sessions", `${key(String(sessionId || "default"))}.json`);
function getTurn(sessionId) {
  return readJSON(turnFile(sessionId), null);
}
function saveTurn(sessionId, state) {
  writeJSON(turnFile(sessionId), { ...state, at: Date.now() });
}
var hooksSeenFile = () => path.join(HOME, "hooks-seen.json");
function getHooksSeen() {
  return readJSON(hooksSeenFile(), null);
}
function markHooksRan(event, version) {
  const seen = getHooksSeen();
  const events = seen?.version === version && seen.events && typeof seen.events === "object" ? seen.events : {};
  writeJSON(hooksSeenFile(), { version, events: { ...events, [event]: Date.now() } });
}
var noneLeftFile = () => path.join(HOME, "no-reviews-left.json");
function noteReviewsLeft(token, me) {
  if (!token || !me) return;
  const until = Date.parse(me.resetsAt);
  if (me.left <= 0 && Number.isFinite(until)) writeJSON(noneLeftFile(), { account: key(token), until });
  else if (me.left > 0) fs.rmSync(noneLeftFile(), { force: true });
}
function noReviewsLeft(token) {
  const n = readJSON(noneLeftFile(), null);
  return Boolean(token && n && n.account === key(token) && n.until > Date.now());
}

// src/config.js
var DEFAULT_API = "https://api.codzee.io";
var DEFAULT_WEB = "https://www.codzee.io";
function safeOrigin(value, fallback) {
  const raw = (value ?? "").trim();
  if (!raw) return fallback;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return fallback;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const okProtocol = url.protocol === "https:" || url.protocol === "http:" && local;
  if (!okProtocol || url.username || url.password || url.search || url.hash) return fallback;
  if (url.pathname !== "/" && url.pathname !== "") return fallback;
  return url.origin;
}
var API_URL = safeOrigin(process.env.CODZEE_API_URL, DEFAULT_API);
var WEB_URL = safeOrigin(process.env.CODZEE_WEB_URL, DEFAULT_WEB);
var CLIENT = "codex";
var VERSION = "1.1.2";

// src/changes.js
import { execFile } from "node:child_process";
import fs2 from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import path2 from "node:path";
import crypto2 from "node:crypto";
var MAX_DIFF_CHARS = 4e5;
var MAX_FILE_DIFF = 1e5;
var MAX_FILES = 300;
var MAX_PATH = 500;
var MAX_BYTES = 5 * 1024 * 1024;
var MAX_REMOTES = 5;
var SNIFF_BYTES = 8e3;
var NO_REMOTE = "This folder has no git remote";
var NO_DEFAULT_BRANCH = "Couldn't find the remote's default branch. Run git fetch (and git remote set-head origin --auto), then try again.";
var SHALLOW = "This is a shallow clone. Run git fetch --unshallow and try again.";
var NOT_REPO = "This folder isn't inside a git repository.";
var noFolder = (dir) => `This folder doesn't exist: ${dir}`;
var NO_COMMITS = "This repository has no commits yet.";
var NO_GIT = "Git isn't installed or isn't on your PATH.";
var CANT_READ = "Couldn't read your changes from git.";
var NOTHING = "No changes to review";
var NOTHING_UNCOMMITTED = "No uncommitted changes";
var NOTHING_COMMITTED = "No commits on this branch yet";
var SCOPES = ["all", "committed", "uncommitted"];
var ChangeError = class extends Error {
};
var PRE = ["-c", "core.quotepath=off", "-c", "color.ui=false", "-c", "core.fsmonitor=false", "--no-pager", "--literal-pathspecs"];
var DIFF = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];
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
          stderr: stderr ? stderr.toString("utf8") : err.message
        });
      }
    );
    if (input !== void 0) {
      child.stdin.on("error", () => {
      });
      child.stdin.end(input);
    }
  });
}
var git = (repo, args, input) => rawGit(args, repo.root, input);
var text = (r) => r.stdout.toString("utf8");
function checkFolder(dir) {
  let ok = false;
  try {
    ok = existsSync(dir) && statSync(dir).isDirectory();
  } catch {
  }
  if (!ok) throw new ChangeError(noFolder(dir));
}
var hasRemote = async (repo) => (await remotes(repo)).length > 0;
async function openRepo(dir) {
  checkFolder(dir);
  const r = await rawGit(["rev-parse", "--show-toplevel"], dir);
  if (r.code !== 0) throw new ChangeError(NOT_REPO);
  const root = text(r).trim();
  return { root, settingsRoot: await mainCheckout(root) };
}
async function mainCheckout(root) {
  const r = await rawGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
  const common = r.code === 0 ? text(r).trim().replace(/\\/g, "/").replace(/\/+$/, "") : "";
  if (!common || path2.posix.basename(common) !== ".git") return root;
  const main2 = path2.posix.dirname(common);
  return sameFolder(main2, root) ? root : main2;
}
var sameFolder = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
var stripCredentials = (url) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1").replace(/[?#].*$/, "");
async function remoteNames(repo) {
  const r = await git(repo, ["remote"]);
  const names = r.code === 0 ? text(r).split("\n").map((n) => n.trim()).filter(Boolean) : [];
  const rank = (n) => n === "origin" ? 0 : n === "upstream" ? 1 : 2;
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
var SECRET_EXT = /\.(?:pem|key|p8|p12|pfx|jks|keystore|ppk|tfvars|tfvars\.json|tfstate|kdbx|asc|gpg)$/;
var SECRET_NAMES = /* @__PURE__ */ new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".envrc",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".htpasswd",
  ".pgpass",
  ".s3cfg",
  ".boto",
  ".dockercfg",
  "kubeconfig",
  "credentials",
  "credential",
  "accesskeys.csv",
  "credentials.csv"
]);
var SECRET_PREFIX = /^(?:kubeconfig|\.envrc)(?:[._-].*)?$|^[^/]*firebase-adminsdk[^/]*\.json$/;
var SECRET_PATH = /(?:^|\/)\.docker\/config\.json$|(?:^|\/)\.kube\/config$|(?:^|\/)\.aws\/(?:credentials|config)$|(?:^|\/)\.ssh\/(?!known_hosts$|[^/]+\.pub$|config$)[^/]+$/;
var CODE = /\.(?:[cm]?[jt]sx?|py|rb|go|java|kts?|rs|php|cs|swift|scala|dart|vue|svelte|lua|sh)$/;
var ENV_FILE = /^\.env(?:[-_.].*)?$|^\.?[^/]+\.env(?:\.[^./]+)?$/;
var SECRET_FILE = /(?:^|[._-])(?:secrets?|credentials?)(?:[._-][^/]*)?\.(?:json|ya?ml|toml|ini|txt|xml|properties|conf|cfg)$/;
var SERVICE_ACCOUNT = /(?:^|[._-])service[-_]?account(?:[-_]?(?:key|keys|creds?|credentials)|[-_][0-9a-f]{6,})*\.json$/;
var SAFE_COPY = /[._-](?:example|sample|template|dist|defaults?|schema)(?:\.[^.]+)?$/;
var SAFE_ENV = /[._-](?:example|sample|template|dist|defaults?)$|^(?:example|sample|template)[._-]/;
var BACKUP = /(?:\.(?:bak|backup|old|orig|save|swp)|~)+$/;
function isSecretPath(p) {
  const full = p.toLowerCase();
  if (SECRET_PATH.test(full)) return true;
  const name = (full.split("/").pop() ?? "").replace(BACKUP, "");
  if (SECRET_NAMES.has(name) || SECRET_EXT.test(name) || SECRET_PREFIX.test(name)) return true;
  const sharedCopy = SAFE_COPY.test(name);
  if (ENV_FILE.test(name) && (name.startsWith(".env") || !CODE.test(name))) return !SAFE_ENV.test(name);
  if (SECRET_FILE.test(name) || SERVICE_ACCOUNT.test(name)) return !sharedCopy;
  return false;
}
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
function chunkPaths(chunk) {
  const out = /* @__PURE__ */ new Set();
  const minus = /^--- (?:"?a\/.*|\/dev\/null)$/m.exec(chunk);
  const plus = /^\+\+\+ (?:"?b\/.*|\/dev\/null)$/m.exec(chunk);
  for (const m of [minus, plus]) {
    if (!m) continue;
    const raw = m[0].slice(4);
    if (raw !== "/dev/null") out.add(unquote(raw.replace(/\t$/, "")).replace(/^[ab]\//, ""));
  }
  if (out.size > 0) return [...out];
  const header = /^diff --git (.+)$/m.exec(chunk)?.[1];
  if (!header) return [];
  if (header.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|.+)$/.exec(header);
    if (!m) return [];
    return [.../* @__PURE__ */ new Set([unquote(m[1]).slice(2), unquote(m[2]).slice(2)])];
  }
  const half = (header.length - 1) / 2;
  if (Number.isInteger(half) && header[half] === " ") {
    const a = header.slice(0, half);
    const b = header.slice(half + 1);
    if (a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2)) return [a.slice(2)];
  }
  return [];
}
var LINK_MODES = /* @__PURE__ */ new Set(["120000", "160000"]);
async function changedEntries(repo, from, to) {
  const range = [from, ...to ? [to] : [], "--"];
  const numstat = await git(repo, ["diff", "--numstat", "-z", ...DIFF, ...range]);
  const raw = await git(repo, ["diff", "--raw", "-z", ...DIFF, ...range]);
  if (numstat.code !== 0 || raw.code !== 0) throw new ChangeError(CANT_READ);
  const links = /* @__PURE__ */ new Set();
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
var changedPaths = async (repo, from, to) => (await changedEntries(repo, from, to)).filter((f) => !f.link);
async function diffChunks(repo, from, to) {
  const r = await git(repo, ["diff", ...DIFF, from, ...to ? [to] : [], "--"]);
  if (r.code !== 0) throw new ChangeError(CANT_READ);
  return text(r).split(/^(?=diff --git )/m).filter(
    (c) => c.trim() !== "" && !/^Binary files .* differ$/m.test(c) && !/^GIT binary patch$/m.test(c) && !/^(?:(?:old|new|deleted file|new file) mode|index \S+) (?:120000|160000)$/m.test(c) && !/^Subproject commit /m.test(c) && chunkPaths(c).length > 0 && !chunkPaths(c).some(isSecretPath)
  ).map((c) => ({ paths: chunkPaths(c), text: c }));
}
function newFileDiff(p, content) {
  let out = `diff --git a/${p} b/${p}
new file mode 100644
`;
  if (content === "") return out;
  const endsWithNewline = content.endsWith("\n");
  const lines = (endsWithNewline ? content.slice(0, -1) : content).split("\n");
  out += `--- /dev/null
+++ b/${p}${p.includes(" ") ? "	" : ""}
@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@
`;
  out += lines.map((l) => `+${l}
`).join("");
  if (!endsWithNewline) out += "\\ No newline at end of file\n";
  return out;
}
var LARGE = "large";
async function readWorkingFile(root, p) {
  const abs = path2.join(root, p);
  let st;
  try {
    st = await fs2.lstat(abs);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return "skip";
  if (!st.isFile()) return null;
  try {
    const fh = await fs2.open(abs, "r");
    try {
      const buf = Buffer.alloc(Math.min(SNIFF_BYTES, st.size));
      await fh.read(buf, 0, buf.length, 0);
      if (buf.includes(0)) return "skip";
    } finally {
      await fh.close();
    }
    if (st.size > MAX_BYTES) return LARGE;
    return (await fs2.readFile(abs)).toString("utf8");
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
  const st = await fs2.lstat(abs);
  if (!st.isFile()) return false;
  const fh = await fs2.open(abs, "r");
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
      if (await isTextFile(path2.join(repo.root, p))) out.push(p);
    } catch {
    }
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
async function availability(repo) {
  if ((await remotes(repo)).length === 0) return { all: NO_REMOTE, committed: NO_REMOTE, uncommitted: NO_REMOTE };
  let base;
  try {
    base = await mergeBase(repo);
  } catch (err) {
    if (!(err instanceof ChangeError)) throw err;
    return { all: err.message, committed: err.message, uncommitted: err.message };
  }
  const committed = await commitsSince(repo, base) > 0;
  const uncommitted = await hasUncommitted(repo);
  return {
    all: committed || uncommitted ? null : NOTHING,
    committed: committed ? null : NOTHING_COMMITTED,
    uncommitted: uncommitted ? null : NOTHING_UNCOMMITTED
  };
}
async function collectChanges(dir, scope, { only } = {}) {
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
    committedToo = await changedPaths(repo, base, "HEAD");
    untracked = await untrackedFiles(repo);
  }
  changed = changed.filter((f) => keep(f.path));
  untracked = untracked.filter(keep);
  if (wanted) committedToo = committedToo.filter((f) => keep(f.path));
  const leftOut = [
    ...new Set([...changed, ...committedToo].map((f) => f.path).concat(untracked).filter(isSecretPath))
  ].sort();
  untracked = untracked.filter((p) => !isSecretPath(p));
  const toSend = /* @__PURE__ */ new Set();
  for (const f of [...changed, ...committedToo]) if (!f.binary && !isSecretPath(f.path)) toSend.add(f.path);
  for (const p of untracked) toSend.add(p);
  if (toSend.size > MAX_FILES) throw new ChangeError(`Too many changed files to review at once (${MAX_FILES} at most).`);
  const longPath = [...toSend].find((p) => p.length > MAX_PATH);
  if (longPath) throw new ChangeError(`A file path is too long to review (over ${MAX_PATH} characters): ${longPath.slice(0, 60)}...`);
  const large = /* @__PURE__ */ new Set();
  const files = [];
  const untrackedSet = new Set(untracked);
  for (const p of toSend) {
    const read = fromHead && !untrackedSet.has(p) ? await readHeadFile(repo, p) : await readWorkingFile(repo.root, p);
    if (read === LARGE) {
      large.add(p);
      continue;
    }
    if (read === "skip" || read === null && untrackedSet.has(p)) continue;
    files.push({ path: p, content: read });
  }
  const chunks = scope === "committed" ? await diffChunks(repo, base, "HEAD") : scope === "all" ? await diffChunks(repo, base) : await diffChunks(repo, "HEAD");
  const parts = chunks.filter((c) => c.paths.some(keep) && !c.paths.some((p) => large.has(p)));
  for (const f of files) if (untrackedSet.has(f.path)) parts.push({ paths: [f.path], text: newFileDiff(f.path, f.content) });
  for (const c of parts) if (c.text.length > MAX_FILE_DIFF) for (const p of c.paths) large.add(p);
  const diff = parts.filter((c) => !c.paths.some((p) => large.has(p))).map((c) => c.text).join("");
  const sentFiles = files.filter((f) => !large.has(f.path));
  if (diff.length > MAX_DIFF_CHARS) {
    throw tooLargeDiff();
  }
  const leftOutLarge = [...large].sort();
  if (!/^@@ /m.test(diff)) {
    const notes = [
      leftOut.length > 0 ? ` Files that look like they hold secrets are never sent: ${leftOut.join(", ")}.` : "",
      leftOutLarge.length > 0 ? ` Files too large to review are left out: ${leftOutLarge.join(", ")}.` : ""
    ].join("");
    throw new ChangeError(notes ? `${NOTHING}.${notes}` : NOTHING);
  }
  const input = { remotes: remoteList, scope, baseSha: base, diff, files: sentFiles };
  if (Buffer.byteLength(JSON.stringify(input), "utf8") > MAX_BYTES) {
    throw new ChangeError("These changes are too large to send for review (over 5 MB). Review fewer files at a time.");
  }
  return { root: repo.root, input, leftOut, leftOutLarge };
}
var tooLargeDiff = () => new ChangeError(
  `These changes are too large to review (over ${MAX_DIFF_CHARS.toLocaleString("en-US")} characters of diff). Review fewer files at a time.`
);
var hashOf = (data) => crypto2.createHash("sha256").update(data).digest("hex");
var KEEP_FILES = 200;
var KEEP_BYTES = 20 * 1024 * 1024;
async function workingStates(repo, paths) {
  const out = {};
  const keep = [];
  const hashOnly = [];
  let bytes = 0;
  for (const p of paths) {
    try {
      const st = await fs2.lstat(path2.join(repo.root, p));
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
    const plain = list.filter((p) => !p.includes("\n"));
    if (plain.length > 1) {
      const r = await git(repo, ["hash-object", ...flags, "--stdin-paths"], plain.join("\n") + "\n");
      const ids = r.code === 0 ? text(r).split("\n").map((l) => l.trim()).filter(Boolean) : [];
      if (ids.length === plain.length) {
        plain.forEach((p, k) => out[p] = ids[k]);
        list = list.filter((p) => p.includes("\n"));
      }
    }
    for (let i = 0; i < list.length; i += 100) {
      const group = list.slice(i, i + 100);
      const r = await git(repo, ["hash-object", ...flags, "--", ...group]);
      const ids = r.code === 0 ? text(r).split("\n").map((l) => l.trim()) : [];
      for (const [k, p] of group.entries()) {
        if (ids[k]) out[p] = ids[k];
        else {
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
var BLOB = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
async function changedRanges(repo, from, to) {
  if (!BLOB.test(from ?? "") || !BLOB.test(to ?? "")) return null;
  const r = await git(repo, ["diff", "-U0", "--no-color", "--no-ext-diff", from, to]);
  if (r.code !== 0) return null;
  const ranges = [];
  for (const m of text(r).matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === void 0 ? 1 : Number(m[2]);
    ranges.push(count === 0 ? [Math.max(start, 1), Math.max(start, 1)] : [start, start + count - 1]);
  }
  return ranges.length > 0 ? ranges : null;
}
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
async function snapshot(dir) {
  const repo = await openRepo(dir);
  const head = await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const headSha = head.code === 0 ? text(head).trim() : null;
  const st = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const dirty = [];
  if (st.code === 0) {
    for (const entry of text(st).split("\0")) if (entry.length >= 4) dirty.push(entry.slice(3));
  }
  const files = await workingStates(repo, dirty);
  const fingerprint = hashOf(JSON.stringify([headSha, Object.entries(files).sort()]));
  return { root: repo.root, head: headSha, files, fingerprint };
}
var CLOCK_SLACK_S = 5;
async function taskCommits(repo, oldHead, newHead, startedAt) {
  if (!oldHead || !newHead || oldHead === newHead) return [];
  const log = await git(repo, ["log", "--format=%H %ct %ce", "--cherry-pick", "--right-only", "--no-merges", `${oldHead}...${newHead}`]);
  if (log.code !== 0) return [];
  const since = Math.floor(startedAt / 1e3) - CLOCK_SLACK_S;
  const sides = async (side) => {
    const r = await git(repo, ["log", "--format=%H %an%x1f%ae%x1f%at%x1f%s", side, `${oldHead}...${newHead}`]);
    return (r.code === 0 ? text(r).split("\n").filter(Boolean) : []).map((l) => [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1)]);
  };
  const earlier = /* @__PURE__ */ new Map();
  for (const [sha, key2] of await sides("--left-only")) earlier.set(key2, [...earlier.get(key2) ?? [], sha]);
  const keyOf = new Map(await sides("--right-only"));
  const rebasedCopy = async (sha) => {
    const twins = earlier.get(keyOf.get(sha));
    if (!twins) return false;
    const mine = await changedLines(repo, sha);
    for (const twin of twins) if (await changedLines(repo, twin) === mine) return true;
    return false;
  };
  const recent = [];
  for (const [sha, t, ce] of text(log).split("\n").map((l) => l.trim().split(" "))) {
    if (sha && Number(t) >= since && !await rebasedCopy(sha)) recent.push([sha, t, ce]);
  }
  if (recent.length === 0) return [];
  const local = await git(repo, ["rev-list", newHead, "--not", oldHead, "--remotes"]);
  const notOnRemote = new Set(local.code === 0 ? text(local).split("\n").map((l) => l.trim()).filter(Boolean) : []);
  const ident = await git(repo, ["var", "GIT_COMMITTER_IDENT"]);
  const myEmail = ident.code === 0 ? (/<([^>]*)>/.exec(text(ident))?.[1] ?? "").toLowerCase() : "";
  return recent.filter(([sha, , ce]) => notOnRemote.has(sha) || myEmail && (ce ?? "").toLowerCase() === myEmail).map(([sha]) => sha);
}
async function changedLines(repo, sha) {
  const r = await git(repo, ["show", "-U0", "--format=", "--no-color", "--no-ext-diff", "--no-renames", sha]);
  if (r.code !== 0) return `?${sha}`;
  return hashOf(
    text(r).split("\n").filter((l) => !l.startsWith("@@") && !l.startsWith("index ")).join("\n")
  );
}
async function replaced(repo, old, commits) {
  const parents = async (sha) => {
    const r2 = await git(repo, ["rev-parse", `${sha}^@`]);
    return r2.code === 0 ? text(r2).trim() : null;
  };
  const was = await parents(old);
  if (was === null) return false;
  let same = false;
  for (const sha of commits) if (await parents(sha) === was) same = true;
  if (!same) return false;
  const r = await git(repo, ["for-each-ref", "--contains", old, "--format=%(refname)", "refs/heads"]);
  return r.code === 0 && text(r).trim() === "";
}
async function commitPaths(repo, sha) {
  const r = await git(repo, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", sha]);
  return new Set(r.code === 0 ? text(r).split("\0").filter(Boolean) : []);
}
async function taskMerges(repo, oldHead, newHead, startedAt) {
  if (!oldHead || !newHead || oldHead === newHead) return [];
  const r = await git(repo, ["log", "--format=%H %ct", "--merges", newHead, "--not", oldHead, "--remotes"]);
  if (r.code !== 0) return [];
  const since = Math.floor(startedAt / 1e3) - CLOCK_SLACK_S;
  return text(r).split("\n").map((l) => l.trim().split(" ")).filter(([sha, t]) => sha && Number(t) >= since).map(([sha]) => sha);
}
async function changedByTask(dir, before, startedAt) {
  const repo = await openRepo(dir);
  const now = await snapshot(dir);
  if (!before?.files || typeof before.files !== "object") return { paths: [], committed: false, now, unknownStart: true };
  const was = before.files;
  const candidates = [.../* @__PURE__ */ new Set([...Object.keys(was), ...Object.keys(now.files)])];
  const wasClean = await commitStates(repo, before.head, candidates.filter((p) => !(p in was)));
  const nowClean = await commitStates(repo, now.head, candidates.filter((p) => !(p in now.files)));
  const paths = /* @__PURE__ */ new Set();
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
  const merges = await taskMerges(repo, before.head, now.head, startedAt);
  for (const sha of merges) {
    const r = await git(repo, ["diff-tree", "--cc", "--no-commit-id", "--name-only", "-z", sha]);
    if (r.code === 0) for (const p of text(r).split("\0").filter(Boolean)) paths.add(p);
  }
  const others = [...paths].filter((p) => !(p in states));
  const amended = others.length > 0 && before.head && await replaced(repo, before.head, commits);
  const own = amended ? await commitPaths(repo, before.head) : /* @__PURE__ */ new Set();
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
async function taskLines(dir, task, files) {
  const repo = await openRepo(dir);
  const lines = {};
  for (const p of new Set(files)) {
    if (!task.paths.includes(p)) continue;
    let [a, b] = task.ends?.[p] ?? [];
    if (a === void 0 || b === void 0) {
      a = (await commitStates(repo, task.from, [p]))[p];
      b = (await commitStates(repo, task.now.head, [p]))[p];
    }
    lines[p] = await changedRanges(repo, a, b);
  }
  return lines;
}

// src/review.js
import crypto3 from "node:crypto";

// src/api.js
var NOT_SIGNED_IN = "Not signed in to Codzee. Run $codzee:login to sign in.";
var UNREACHABLE = "Could not reach Codzee. Check your connection and try again.";
var UNEXPECTED = "Codzee sent an answer this version of the plugin does not understand. Update the plugin and try again.";
var SEVERITIES = /* @__PURE__ */ new Set(["critical", "major", "minor"]);
var isStr = (v) => typeof v === "string";
var isNum = (v) => typeof v === "number" && Number.isFinite(v);
var isLine = (v) => typeof v === "number" && Number.isInteger(v) && v >= 1;
var OWN = {
  0: UNREACHABLE,
  401: NOT_SIGNED_IN,
  413: "These changes are too large to send for review. Review fewer files at a time."
};
var NAMES_OTHER_APP = /\b(?:VS ?Code|vscode|extension|claude)\b/i;
function errorMessage(status, body) {
  const msg = body && typeof body === "object" && isStr(body.message) ? body.message.trim() : "";
  const usable = msg !== "" && !NAMES_OTHER_APP.test(msg);
  if (OWN[status]) return OWN[status];
  if (status >= 500) return "Codzee is not available right now. Try again in a few minutes.";
  if (usable) return msg.slice(0, 500);
  if (status === 429) return "Too many requests. Wait a minute and try again.";
  return `Codzee answered with an error (${status}). Try again, or update the plugin.`;
}
async function call(path3, { method = "GET", body, token } = {}, parse) {
  const headers = { Accept: "application/json", "User-Agent": `codzee-codex-plugin/${VERSION}` };
  if (body !== void 0) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(API_URL + path3, {
      method,
      headers,
      body: body === void 0 ? void 0 : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(6e4)
    });
  } catch {
    return { ok: false, status: 0, message: UNREACHABLE };
  }
  let data = null;
  try {
    data = JSON.parse(await res.text());
  } catch {
    data = null;
  }
  if (!res.ok) return { ok: false, status: res.status, message: errorMessage(res.status, data), data };
  const value = parse(data);
  return value === null ? { ok: false, status: res.status, message: UNEXPECTED } : { ok: true, value };
}
function parseMe(d) {
  if (!d || typeof d !== "object") return null;
  const { workspace, login, limit, used, left, resetsAt } = d;
  if (!isStr(workspace) || !isStr(login) || !isStr(resetsAt) || !isNum(limit) || !isNum(used) || !isNum(left))
    return null;
  return { workspace, login, limit, used, left, resetsAt };
}
function parseFinding(f) {
  if (!f || typeof f !== "object") return null;
  if (!isStr(f.file) || f.file === "" || !isLine(f.line)) return null;
  if (!(f.startLine === null || isLine(f.startLine))) return null;
  if (!isStr(f.severity) || !SEVERITIES.has(f.severity) || !isStr(f.category) || !isStr(f.body)) return null;
  if (!(f.suggestion === null || isStr(f.suggestion))) return null;
  return {
    file: f.file,
    line: f.line,
    startLine: f.startLine,
    severity: f.severity,
    category: f.category,
    body: f.body,
    suggestion: f.suggestion
  };
}
function parseReview(d) {
  if (!d || typeof d !== "object") return null;
  if (d.status !== "running" && d.status !== "done" && d.status !== "failed") return null;
  const findings = Array.isArray(d.findings) ? d.findings.map(parseFinding).filter(Boolean) : [];
  return {
    status: d.status,
    summary: isStr(d.summary) ? d.summary : null,
    message: isStr(d.message) ? d.message.slice(0, 500) : null,
    findings
  };
}
var TOKEN_RE2 = /^czed_[A-Za-z0-9_-]{40,60}$/;
var pick = (d, ...keys) => {
  for (const k of keys) if (d && typeof d === "object" && d[k] !== void 0) return d[k];
  return void 0;
};
var clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
function codzeePage(value) {
  if (!isStr(value)) return null;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    const hosts = [new URL(WEB_URL).host, new URL(API_URL).host];
    if (!(url.protocol === "https:" || local && url.protocol === "http:")) return null;
    if (url.username || url.password || !hosts.includes(url.host)) return null;
    return url.href;
  } catch {
    return null;
  }
}
function parseDeviceStart(d) {
  const deviceCode = pick(d, "deviceCode", "device_code");
  const userCode = pick(d, "userCode", "user_code");
  const verificationUri = codzeePage(pick(d, "verificationUri", "verification_uri"));
  if (!isStr(deviceCode) || deviceCode.length < 20 || deviceCode.length > 512) return null;
  if (!isStr(userCode) || !/^[A-Za-z0-9-]{4,24}$/.test(userCode) || !verificationUri) return null;
  const interval = pick(d, "interval");
  const expiresIn = pick(d, "expiresIn", "expires_in");
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete: codzeePage(pick(d, "verificationUriComplete", "verification_uri_complete")),
    interval: isNum(interval) ? clamp(interval, 2, 60) : 5,
    expiresIn: isNum(expiresIn) ? clamp(expiresIn, 60, 1800) : 600
  };
}
var api = {
  me: (token) => call("/api/editor/me", { token }, parseMe),
  revoke: (token) => call("/api/editor/token", { method: "DELETE", token }, (d) => d?.ok === true ? true : null),
  startReview: (token, input) => call(
    "/api/editor/reviews",
    { method: "POST", body: input, token },
    (d) => isStr(d?.id) && d.id !== "" ? { id: d.id } : null
  ),
  getReview: (token, id) => call(`/api/editor/reviews/${encodeURIComponent(id)}`, { token }, parseReview),
  deviceStart: (deviceName) => call(
    "/api/editor/device/start",
    { method: "POST", body: { deviceName, client: CLIENT } },
    parseDeviceStart
  ),
  // Returns { state: "done", token } | "pending" | "slow_down" | "expired" | "denied" | "retry" | "error".
  async deviceToken(deviceCode) {
    const r = await call(
      "/api/editor/device/token",
      { method: "POST", body: { deviceCode } },
      (d2) => d2 && typeof d2 === "object" ? d2 : null
    );
    const d = r.ok ? r.value : r.data;
    const token = pick(d, "token", "access_token");
    if (r.ok && isStr(token) && TOKEN_RE2.test(token)) return { state: "done", token };
    const err = pick(d, "error", "status");
    if (err === "authorization_pending" || err === "pending") return { state: "pending" };
    if (err === "slow_down") return { state: "slow_down" };
    if (err === "expired_token" || err === "expired") return { state: "expired" };
    if (err === "access_denied" || err === "denied") return { state: "denied" };
    if (r.status === 0 || r.status === 429 || r.status >= 500) return { state: "retry", message: r.message };
    return { state: "error", message: r.ok ? UNEXPECTED : r.message };
  }
};
var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function usageLine(me) {
  if (!me) return null;
  const d = new Date(me.resetsAt);
  const resets = Number.isNaN(d.getTime()) ? "" : `, resets ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return `${me.left} of ${me.limit} editor reviews left this month${resets}`;
}

// src/review.js
var POLL_MS = 5e3;
var NETWORK_RETRIES = 6;
var RATE_LIMIT_WAIT_MS = 1e4;
var ReviewError = class extends Error {
};
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var hashInput = ({ remotes: remotes2, baseSha, diff, files }) => crypto3.createHash("sha256").update(JSON.stringify({ remotes: remotes2, baseSha, diff, files })).digest("hex");
function requireToken() {
  const token = getToken();
  if (!token) throw new ReviewError(NOT_SIGNED_IN);
  return token;
}
async function getUsage(token) {
  const me = await api.me(token);
  if (!me.ok) throw new ReviewError(me.message);
  return me.value;
}
async function waitForReview(token, id, maxWaitMs) {
  const start = Date.now();
  let failures = 0;
  while (Date.now() - start < maxWaitMs) {
    await sleep(POLL_MS);
    const r = await api.getReview(token, id);
    if (r.ok) {
      failures = 0;
      if (r.value.status !== "running") return r.value;
      continue;
    }
    if (r.status === 429) {
      await sleep(RATE_LIMIT_WAIT_MS);
      continue;
    }
    if (r.status === 0 && ++failures < NETWORK_RETRIES) continue;
    throw new ReviewError(r.message);
  }
  return { status: "running", summary: null, message: null, findings: [] };
}
function record(root, scope, id, inputHash, review, leftOut, leftOutLarge) {
  const rec = {
    id,
    scope,
    inputHash,
    status: review.status,
    summary: review.summary,
    message: review.message,
    findings: review.findings,
    leftOut,
    leftOutLarge
  };
  saveLastReview(root, rec);
  return rec;
}
async function runReview({ dir, scope, maxWaitMs, only }) {
  const token = requireToken();
  const { root, input, leftOut, leftOutLarge } = await collectChanges(dir, scope, { only });
  const inputHash = hashInput(input);
  const last = getLastReview(root);
  if (last && last.inputHash === inputHash) {
    if (last.status === "done") {
      const usage2 = await getUsage(token).catch(() => null);
      noteReviewsLeft(token, usage2);
      return { review: last, usage: usage2, usageText: usageLine(usage2), cached: true };
    }
    if (last.status === "running") {
      const review2 = await waitForReview(token, last.id, maxWaitMs);
      const rec2 = record(root, last.scope ?? scope, last.id, inputHash, review2, leftOut, leftOutLarge);
      const usage2 = await getUsage(token).catch(() => null);
      noteReviewsLeft(token, usage2);
      return { review: rec2, usage: usage2, usageText: usageLine(usage2), cached: false };
    }
  }
  const before = await getUsage(token);
  noteReviewsLeft(token, before);
  if (before.left <= 0) {
    throw new ReviewError(`No editor reviews left. ${usageLine(before)}.`);
  }
  const started = await api.startReview(token, input);
  if (!started.ok) throw new ReviewError(started.message);
  const id = started.value.id;
  saveLastReview(root, { id, scope, inputHash, status: "running", findings: [], leftOut, leftOutLarge });
  const review = await waitForReview(token, id, maxWaitMs);
  const rec = record(root, scope, id, inputHash, review, leftOut, leftOutLarge);
  const usage = await getUsage(token).catch(() => null);
  noteReviewsLeft(token, usage);
  return { review: rec, usage, usageText: usageLine(usage), cached: false };
}
var ORDER = { critical: 0, major: 1, minor: 2 };
function sortFindings(findings) {
  return [...findings].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
}
function countBySeverity(findings) {
  const c = { critical: 0, major: 0, minor: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}
function findingTitle(f) {
  const body = String(f.body ?? "").trim();
  const bold = /^\*\*(.+?)\*\*/.exec(body);
  let title = (bold ? bold[1] : body.split("\n")[0].split(/(?<=\.)\s/)[0]).replace(/[*`]/g, "").trim();
  title = title.replace(/\.$/, "");
  if (title.length > 90) title = `${title.slice(0, 89).replace(/\s+\S*$/, "")}\u2026`;
  return title || f.category || "Problem";
}
var where = (f) => f.startLine && f.startLine !== f.line ? `${f.file}:${f.startLine}-${f.line}` : `${f.file}:${f.line}`;
function findingLine(f) {
  return `${where(f)}  ${findingTitle(f)}`;
}
var MAX_LISTED = 8;
var LABEL = { critical: "Critical", major: "Major", minor: "Minor" };
function countWords(c) {
  const parts = ["critical", "major", "minor"].filter((s) => c[s] > 0).map((s) => `${c[s]} ${s}`);
  if (parts.length === 0) return "no problems";
  const n = c.critical + c.major + c.minor;
  return `${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]} problem${n === 1 ? "" : "s"}`;
}
var SLACK = 1;
function onChangedLines(findings, changed) {
  const kept = [];
  let outside = 0;
  for (const f of findings ?? []) {
    const ranges = changed?.[f.file];
    const end = f.line === null || f.line === void 0 || f.line === "" ? NaN : Number(f.line);
    if (!ranges || !Number.isFinite(end)) {
      kept.push(f);
      continue;
    }
    const start = f.startLine === null || f.startLine === void 0 || !Number.isFinite(Number(f.startLine)) ? end : Number(f.startLine);
    if (ranges.some(([a, b]) => start <= b + SLACK && end >= a - SLACK)) kept.push(f);
    else outside += 1;
  }
  return { kept, outside };
}
function finishMessage(review, what, usageText, { outside = 0 } = {}) {
  const findings = sortFindings(review.findings ?? []);
  const c = countBySeverity(findings);
  const lines = [`Codzee found ${countWords(c)} in ${what}.`];
  let listed = 0;
  for (const sev of ["critical", "major", "minor"]) {
    const group = findings.filter((f) => f.severity === sev);
    if (group.length === 0 || listed >= MAX_LISTED) continue;
    lines.push("", LABEL[sev]);
    for (const f of group.slice(0, MAX_LISTED - listed)) lines.push(`  ${findingLine(f)}`);
    listed += Math.min(group.length, MAX_LISTED - listed);
  }
  if (findings.length > listed) lines.push(`  \u2026and ${findings.length - listed} more`);
  if (findings.length > 0) {
    const fix = c.critical + c.major > 0 ? "$codzee:fix to fix the critical and major ones" : "$codzee:fix minor to fix them";
    lines.push("", `$codzee:show for the full details \xB7 ${fix}`);
  }
  if (outside > 0) {
    const them = outside === 1 ? "1 more finding is" : `${outside} more findings are`;
    lines.push(`${findings.length > 0 ? "" : "\n"}${them} on lines this task didn't change: $codzee:show lists every finding.`);
  }
  const notSent = [
    ...(review.leftOut ?? []).map((p) => `${p} (looks like a secret)`),
    ...(review.leftOutLarge ?? []).map((p) => `${p} (too large)`)
  ];
  if (notSent.length > 0) {
    const more = notSent.length > 3 ? `, and ${notSent.length - 3} more` : "";
    lines.push(`Not reviewed: ${notSent.slice(0, 3).join(", ")}${more}.`);
  }
  if (usageText) lines.push(`${usageText}.`);
  return lines.join("\n");
}

// src/hook-text.js
var COMING_LINE = "Codzee is reviewing these changes now. The findings appear below in about a minute.";
var COMING = `Codzee review on finish is on for this repository. If you create, change or delete any file of this repository in this task, end your final answer with this line, as it is: "${COMING_LINE}" If you change no file, don't write it.`;
var FIXING = `This task is a Codzee fix: Codzee doesn't review it. Don't write "${COMING_LINE}", nor anything else that says a review is running.`;

// src/hook.js
var WAIT_MS = Math.min(Number(process.env.CODZEE_FINISH_WAIT_MS) || 12e4, 17e4);
var STARTED = Date.now();
var DEADLINE_MS = 17e4;
var LATE = Symbol("late");
var EDIT_TOOLS = /* @__PURE__ */ new Set(["apply_patch"]);
var FIX_COMMAND = /^\[?\$codzee:fix\b/;
var NOTHING_SAID = "Codzee had nothing to review in this task's changes.";
async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  try {
    return JSON.parse(data);
  } catch {
    return {};
  }
}
var say = (obj) => new Promise((resolve) => process.stdout.write(JSON.stringify(obj), resolve));
var sleep2 = (ms) => new Promise((r) => setTimeout(r, ms).unref());
var isFix = (prompt) => {
  const text2 = String(prompt ?? "").replace(/&(?:#x0*(?:20|a0|9)|#0*(?:32|160|9)|nbsp|tab);/gi, " ").replace(/[\u200b\ufeff]/g, "");
  const lines = text2.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && (FIX_COMMAND.test(lines[0]) || FIX_COMMAND.test(lines[lines.length - 1]));
};
var baseline = (snap) => ({ root: snap.root, head: snap.head, files: snap.files, fingerprint: snap.fingerprint });
async function main() {
  const event = process.argv[2];
  const input = await readStdin();
  if (["prompt", "tool", "stop"].includes(event)) {
    try {
      markHooksRan(event, VERSION);
    } catch {
    }
  }
  const token = getToken();
  if (!token) return;
  const cwd = input.cwd || process.cwd();
  let repo;
  try {
    repo = await openRepo(cwd);
  } catch {
    return;
  }
  if (!getSettings(repo.settingsRoot, repo.root).reviewOnFinish) return;
  const session = input.session_id;
  if (event === "prompt") {
    const running = getTurn(session);
    const fixing = isFix(input.prompt);
    const unfinished = running && running.root === repo.root && running.files && (running.edited || running.ranBash);
    let keep = unfinished && !(running.fixing && !fixing);
    let start = null;
    if (keep && fixing && !running.fixing) {
      const task2 = await changedByTask(cwd, running, running.startedAt ?? Date.now());
      if (task2.unknownStart || task2.paths.length === 0) {
        keep = false;
        start = task2.now;
      }
    }
    if (!keep) {
      saveTurn(session, { ...baseline(start ?? await snapshot(cwd)), edited: false, ranBash: false, fixing, noRemoteSaid: running?.noRemoteSaid, startedAt: Date.now() });
    }
    const reviewing = keep ? !running.fixing : !fixing;
    const out = !reviewing ? FIXING : !noReviewsLeft(token) && await hasRemote(repo) ? COMING : "";
    if (out) await new Promise((r) => process.stdout.write(out, r));
    return;
  }
  const turn = getTurn(session);
  if (!turn || turn.root !== repo.root) return;
  if (event === "tool") {
    const name = input.tool_name;
    if (EDIT_TOOLS.has(name)) turn.edited = true;
    else if (name === "Bash") turn.ranBash = true;
    else return;
    saveTurn(session, turn);
    return;
  }
  if (event !== "stop") return;
  if (!turn.edited && !turn.ranBash) return;
  const task = await changedByTask(cwd, turn, turn.startedAt ?? turn.at ?? Date.now());
  const next = { ...baseline(task.now), edited: false, ranBash: false, noRemoteSaid: turn.noRemoteSaid, startedAt: Date.now() };
  saveTurn(session, next);
  if (turn.fixing || task.unknownStart) return;
  if (task.paths.length === 0) {
    if (turn.edited && await hasRemote(repo)) await say({ systemMessage: NOTHING_SAID });
    return;
  }
  const scope = task.committed ? "all" : "uncommitted";
  const what = task.committed ? "this task's changes and commits" : "this task's changes";
  let result;
  try {
    result = await Promise.race([
      runReview({ dir: cwd, scope, maxWaitMs: WAIT_MS, only: task.paths }),
      sleep2(Math.max(0, DEADLINE_MS - (Date.now() - STARTED))).then(() => LATE)
    ]);
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (msg.startsWith(NOTHING) || msg === "No uncommitted changes") {
      const notes = msg.startsWith(`${NOTHING}.`) ? msg.slice(NOTHING.length + 1) : "";
      await say({ systemMessage: NOTHING_SAID + notes });
      return;
    }
    if (msg.startsWith(NO_REMOTE)) {
      if (turn.noRemoteSaid) return;
      saveTurn(session, { ...next, noRemoteSaid: true });
    }
    await say({ systemMessage: `Codzee review on finish skipped: ${msg}` });
    return;
  }
  if (result === LATE) {
    await say({ systemMessage: `Codzee is still reviewing ${what}. Run $codzee:show in a minute to see the findings.` });
    return;
  }
  const { review, usageText, cached } = result;
  const left = usageText ? `
${usageText}.` : "";
  if (cached) {
    await say({ systemMessage: `Codzee already reviewed these exact changes. Run $codzee:show to see the findings.${left}` });
    return;
  }
  if (review.status === "running") {
    await say({
      systemMessage: `Codzee is still reviewing ${what}. Run $codzee:show in a minute to see the findings.${left}`
    });
    return;
  }
  if (review.status === "failed") {
    await say({ systemMessage: `Codzee review failed: ${review.message ?? "unknown error"}. A failed review is not counted.${left}` });
    return;
  }
  const lines = await taskLines(cwd, task, (review.findings ?? []).map((f) => f.file)).catch(() => ({}));
  const { kept, outside } = onChangedLines(review.findings, lines);
  await say({ systemMessage: finishMessage({ ...review, findings: kept }, what, usageText, { outside }) });
}
main().catch(() => {
}).finally(() => process.exit(0));
