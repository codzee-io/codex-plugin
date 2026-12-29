// Which engine does a review: Codex, in the user's own session, or Codzee's servers.
// "auto" asks Codex how it is signed in (`codex app-server`, method account/read). Only the kind
// of account and the plan are looked at. The answer also holds the user's email, workspace and
// user ID, which must never be logged, saved, returned or sent. So nothing from the answer,
// stderr or an error is ever passed on: every reason below is fixed text, and a plan is named
// only from PLANS. ~/.codex/auth.json is never read.
import { spawn } from "node:child_process";
import { VERSION } from "./config.js";

const TIMEOUT_MS = 5_000;
const MAX_OUTPUT = 1024 * 1024;

export const CODEX_COMMANDS = ["codex", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"];

// Every plan in Codex's own protocol (PlanType, `codex app-server generate-ts`, 0.180.0) but "unknown".
// A test compares this list with the installed Codex.
export const PLANS = [
  "free", "go", "plus", "pro", "prolite", "promax",
  "team", "self_serve_business_prolite", "self_serve_business_usage_based", "business",
  "ent26", "hc_consumption", "law", "finserv", "enterprise_cbp_automation", "enterprise_cbp_usage_based", "enterprise",
  "edu", "edu_plus", "edu_pro", "sci", "sci_plus",
];

const UNREADABLE = "Codex's sign-in status couldn't be read";
const codzee = (reason) => ({ resolved: "codzee", reason });

// Asks one Codex command. Resolves to { result }, { failure } or { missing: true }.
function readAccount(command, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
      child?.kill("SIGKILL");
      child?.stdout?.destroy();
      child?.stdin?.destroy();
    };
    const timer = setTimeout(() => finish({ failure: "Codex didn't say how it is signed in in time" }), timeoutMs);
    try {
      child = spawn(command, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell: false });
    } catch {
      return finish({ failure: "Codex couldn't be run" });
    }
    child.on("error", (err) => finish(err.code === "ENOENT" ? { missing: true } : { failure: "Codex couldn't be run" }));
    child.on("close", () => finish({ failure: UNREADABLE }));
    child.stdin.on("error", () => {});

    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const onLine = (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return finish({ failure: UNREADABLE });
      }
      if (!message || typeof message !== "object") return finish({ failure: UNREADABLE });
      if (message.method !== undefined || (message.id !== 1 && message.id !== 2)) return; // a notification
      if (message.error) return finish({ failure: UNREADABLE });
      if (message.id === 2) return finish({ result: message.result });
      send({ method: "initialized" });
      send({ id: 2, method: "account/read", params: { refreshToken: false } });
    };

    let buffer = "";
    let received = 0;
    child.stdout.setEncoding("utf8");
    child.stdout.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      received += chunk.length;
      if (received > MAX_OUTPUT) return finish({ failure: UNREADABLE });
      buffer += chunk;
      let end;
      while (!done && (end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line) onLine(line);
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "codzee_codex_plugin", title: "Codzee", version: VERSION }, capabilities: null } });
  });
}

function fromAccount(result) {
  if (!result || typeof result !== "object" || result.account === undefined) return codzee(UNREADABLE);
  const { account } = result;
  if (account === null) return codzee("Codex isn't signed in with ChatGPT");
  if (typeof account !== "object") return codzee(UNREADABLE);
  if (account.type === "apiKey") return codzee("Codex uses an API key, not a ChatGPT plan");
  if (account.type === "amazonBedrock" || account.type === "gcp") return codzee("Codex uses a cloud provider, not a ChatGPT plan");
  // Codex says "unknown" for a plan it doesn't know; a newer Codex may name one this plugin doesn't.
  const plan = account.type === "chatgpt" ? PLANS.find((p) => p === account.planType) : undefined;
  if (!plan) return codzee("Codex reported an account or plan this plugin doesn't know");
  return { resolved: "codex", reason: `Codex is signed in with ChatGPT (plan: ${plan})` };
}

/** The engine a review will use for the `engine` setting: { resolved, reason }. */
export async function resolveEngine(engine, { commands = CODEX_COMMANDS, timeoutMs = TIMEOUT_MS } = {}) {
  if (engine !== "auto") return { resolved: engine, reason: `the engine setting is ${engine}` };
  for (const command of commands) {
    const { result, failure, missing } = await readAccount(command, timeoutMs);
    if (missing) continue; // only a Codex that isn't there: the answer of one that is counts
    return failure ? codzee(failure) : fromAccount(result);
  }
  return codzee("the codex command was not found");
}
