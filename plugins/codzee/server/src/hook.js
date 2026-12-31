// Hooks for "review on finish" (off by default; can be turned on per repository).
//
//   node hook.js prompt   UserPromptSubmit: remember the working tree (and HEAD) when a task starts.
//   node hook.js tool     PostToolUse: remember that Codex itself edited files or ran a command.
//                         At the task's first file edit, tell the user a review will follow.
//   node hook.js stop     Stop: if Codex changed code during the task, run ONE Codzee review
//                         of the files the task changed, and show a short list of findings.
//
// Never reviews after each edit, never the user's own changes from before the task, never
// for a branch switch, pull or rebase, never twice for the same changes, and never blocks
// Codex. Prints nothing else unless it has something to report.
import { getSettings, getToken, getTurn, saveTurn, markHooksRan, noReviewsLeft } from "./store.js";
import { VERSION } from "./config.js";
import { snapshot, changedByTask, openRepo, NOTHING } from "./changes.js";
import { runReview, finishMessage } from "./review.js";

// How long the end of a task may wait for the review. After that the user is told
// the review is still running and how to see it later. hooks.json allows 180 s.
const WAIT_MS = Math.min(Number(process.env.CODZEE_FINISH_WAIT_MS) || 120_000, 170_000);
// Codex reports every file edit as apply_patch, and every shell command as Bash.
const EDIT_TOOLS = new Set(["apply_patch"]);
// Shown once per task, at Codex's first file edit: the findings come after Codex's answer,
// so without it the user may think the task is over and leave before they arrive.
export const COMING =
  "Codzee will review this task's changes when Codex finishes. The findings appear here about a minute later.";

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  try {
    return JSON.parse(data);
  } catch {
    return {};
  }
}

// Wait for the write to flush: on macOS a pipe write can still be pending at exit.
const say = (obj) => new Promise((resolve) => process.stdout.write(JSON.stringify(obj), resolve));

const baseline = (snap) => ({ root: snap.root, head: snap.head, files: snap.files, fingerprint: snap.fingerprint });

async function main() {
  const event = process.argv[2];
  const input = await readStdin();
  // Proof that Codex runs the hooks, so settings stop asking to approve them.
  if (["prompt", "tool", "stop"].includes(event)) {
    try {
      markHooksRan(event, VERSION);
    } catch {}
  }
  const token = getToken();
  if (!token) return;

  const cwd = input.cwd || process.cwd();
  let repo;
  try {
    repo = await openRepo(cwd);
  } catch {
    return; // not a git repository, or git missing: nothing to do
  }
  // Settings are kept per repository, the same for all its worktrees.
  if (!getSettings(repo.settingsRoot, repo.root).reviewOnFinish) return;

  const session = input.session_id;

  if (event === "prompt") {
    const running = getTurn(session);
    if (running && running.root === repo.root && running.files && (running.edited || running.ranBash)) return;
    saveTurn(session, { ...baseline(await snapshot(cwd)), edited: false, ranBash: false, startedAt: Date.now() });
    return; // stdout must stay empty: it would be added to Codex's context
  }

  const turn = getTurn(session);
  if (!turn || turn.root !== repo.root) return;

  if (event === "tool") {
    const name = input.tool_name;
    if (EDIT_TOOLS.has(name)) turn.edited = true;
    else if (name === "Bash") turn.ranBash = true;
    else return;
    // Only for file edits: a shell command is often just a read. Not while the account has no
    // reviews left (known from the last time Codzee was asked): no review would follow.
    const tell = turn.edited && !turn.told && !noReviewsLeft(token);
    if (tell) turn.told = true;
    saveTurn(session, turn);
    if (tell) await say({ systemMessage: COMING });
    return;
  }

  if (event !== "stop" || input.stop_hook_active) return;

  // Only a task in which Codex edited files or ran commands (a command can write files too).
  if (!turn.edited && !turn.ranBash) return;
  const task = await changedByTask(cwd, turn, turn.startedAt ?? turn.at ?? Date.now());
  // Whatever happens next, the end of this task is the start of the next one.
  saveTurn(session, { ...baseline(task.now), edited: false, ranBash: false, startedAt: Date.now() });
  if (task.unknownStart || task.paths.length === 0) return;

  // Commits made during the task are only in "all"; otherwise the uncommitted changes.
  const scope = task.committed ? "all" : "uncommitted";
  const what = task.committed ? "this task's changes and commits" : "this task's changes";

  let result;
  try {
    result = await runReview({ dir: cwd, scope, maxWaitMs: WAIT_MS, only: task.paths });
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (msg.startsWith(NOTHING) || msg === "No uncommitted changes") return;
    await say({ systemMessage: `Codzee review on finish skipped: ${msg}` });
    return;
  }

  const { review, usageText, cached } = result;
  if (cached) return; // these exact changes were already reviewed and reported
  const left = usageText ? `\n${usageText}.` : "";

  if (review.status === "running") {
    await say({
      systemMessage: `Codzee is still reviewing ${what}. Run $codzee:show in a minute to see the findings.${left}`,
    });
    return;
  }
  if (review.status === "failed") {
    await say({ systemMessage: `Codzee review failed: ${review.message ?? "unknown error"}. A failed review is not counted.${left}` });
    return;
  }

  // Shown to the user only. Codex is not made to continue: the user decides whether to
  // look ($codzee:show) or fix ($codzee:fix), and neither uses another review.
  await say({ systemMessage: finishMessage(review, what, usageText) });
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
