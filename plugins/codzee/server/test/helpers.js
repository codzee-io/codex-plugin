import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PLUGIN = fileURLToPath(new URL("../../", import.meta.url));

export function tempDir(t, name = "codzee-test-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function write(root, file, content) {
  const abs = path.join(root, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

export function git(root, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

/** A repository with one commit on main. */
export function makeRepo(t) {
  const root = tempDir(t, "codzee-repo-");
  git(root, "init", "-q", "-b", "main");
  write(root, "app.js", "one\ntwo\nthree\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  return root;
}

/** Pretend main was pushed to a remote, then start a branch from it. */
export function startBranch(root) {
  git(root, "remote", "add", "origin", "https://example.invalid/team/app.git");
  git(root, "update-ref", "refs/remotes/origin/main", "main");
  git(root, "switch", "-q", "-c", "feature");
}

/** A stand-in `codex` executable: a Node script with the given body. */
export function fakeCodex(t, body) {
  const dir = tempDir(t, "codzee-codex-");
  const file = path.join(dir, "codex");
  fs.writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  return { dir, file };
}

/** The body of a fake `codex app-server` that gives `result` as the answer to account/read. */
export const answering = (result, { before = "", raw } = {}) => `
if (process.argv.slice(2).join(" ") !== "app-server") process.exit(2);
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let ready = false;
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return say({ id: m.id, result: { userAgent: "x" } });
  if (m.method === "initialized") { ready = true; return; }
  if (m.method !== "account/read" || !ready) return say({ id: m.id, error: { code: -32600, message: "bad request" } });
  if (m.params.refreshToken !== false) return say({ id: m.id, error: { code: -32600, message: "no refresh" } });
  ${before}
  ${raw === undefined ? `say({ id: m.id, result: ${JSON.stringify(result ?? null)} });` : `process.stdout.write(${JSON.stringify(raw)} + "\\n");`}
}).on("close", () => process.exit(0));`;

export const PRIVATE = {
  email: "someone@private.example",
  workspaceName: "Very Private Org",
  userId: "user-0f0f-private-id",
};

/** What account/read answers for a ChatGPT login, private details included. */
export const chatgpt = (planType, more = {}) => ({
  account: { type: "chatgpt", email: PRIVATE.email, planType, workspaceName: PRIVATE.workspaceName, ...more },
  userId: PRIVATE.userId,
  requiresOpenaiAuth: true,
});

export const TOKEN = `czed_${"a".repeat(43)}`;
const ME = { workspace: "Acme", login: "dev", limit: 20, used: 6, left: 14, resetsAt: "2027-01-01T00:00:00.000Z" };

/** A stand-in for Codzee's API. `answers` maps "METHOD /path" to a body, [status, body], or a function giving one. */
export async function fakeCodzee(t, answers = {}) {
  const requests = [];
  const all = { "GET /api/editor/me": ME, ...answers };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const key = `${req.method} ${req.url}`;
      const r = { key, headers: req.headers, body: body ? JSON.parse(body) : undefined };
      requests.push(r);
      const a = typeof all[key] === "function" ? all[key](r) : all[key];
      const [status, value] = Array.isArray(a) ? a : a ? [200, a] : [500, {}];
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, requests, started: () => requests.filter((r) => r.key === "POST /api/editor/reviews") };
}

export const filesIn = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesIn(p) : [fs.readFileSync(p, "utf8")];
  });

/** Starts the built server as Codex does: from the plugin's folder, with few variables. */
export async function startServer(t, { codex = answering(chatgpt("go")), answers, signedIn = false } = {}) {
  const codzee = await fakeCodzee(t, answers);
  const home = tempDir(t, "codzee-home-");
  if (signedIn) fs.writeFileSync(path.join(home, "token"), TOKEN);
  const { dir } = fakeCodex(t, codex);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["./server/dist/index.js"],
    cwd: PLUGIN,
    stderr: "pipe",
    env: {
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      CODZEE_HOME: home, CODZEE_API_URL: codzee.url, CODZEE_WEB_URL: codzee.url, CODZEE_OPEN_BROWSER: "0",
    },
  });
  let output = "";
  transport.stderr.on("data", (d) => (output += d));
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    output += JSON.stringify(r);
    return { error: r.isError === true, text: r.content.map((c) => c.text), json: () => JSON.parse(r.content[0].text) };
  };
  return { client, call, home, codzee, output: () => output };
}
