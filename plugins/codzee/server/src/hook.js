// Hooks for "review on finish" (off by default; can be turned on per repository).
//
//   node hook.js prompt   UserPromptSubmit: remember the working tree (and HEAD) when a task starts,
//                         and ask Codex to say in its answer that a review follows if it changes files.
//   node hook.js tool     PostToolUse: remember that Codex itself edited files or ran a command.
//   node hook.js stop     Stop: if Codex changed code during the task, run ONE Codzee review
//                         of the files the task changed, and show a short list of findings.
//
// Never reviews after each edit, never the user's own changes from before the task, never
// for a branch switch, pull or rebase, never twice for the same changes, and never blocks
// Codex. Shows the user nothing unless it has something to report.
import { getSettings, getToken, getTurn, saveTurn, markHooksRan, noReviewsLeft } from "./store.js";
import { VERSION } from "./config.js";
import { snapshot, changedByTask, taskLines, openRepo, hasRemote, NOTHING, NO_REMOTE } from "./changes.js";
import { runReview, finishMessage, onChangedLines } from "./review.js";
import { COMING, FIXING } from "./hook-text.js";

// How long the end of a task may wait for the review. After that the user is told
// the review is still running and how to see it later. hooks.json allows 180 s.
const WAIT_MS = Math.min(Number(process.env.CODZEE_FINISH_WAIT_MS) || 120_000, 170_000);
// Past this, counted from the hook's start, the user is told the review is still running,
// before Codex would stop the hook (and show nothing): requests can be slow too.
const STARTED = Date.now();
const DEADLINE_MS = 170_000;
const LATE = Symbol("late");
// Codex reports every file edit as apply_patch, and every shell command as Bash.
const EDIT_TOOLS = new Set(["apply_patch"]);
// $codzee:fix uses no review: the changes it makes don't start one either. Only the command, on
// the prompt's first or last line (the ChatGPT app sends its chip as [$codzee:fix](<the skill's
// path>)), not a mention of it in a sentence or a line of pasted text.
const FIX_COMMAND = /^\[?\$codzee:fix\b/;
// Said when Codex changed files but there was nothing to review: Codex said a review follows.
const NOTHING_SAID = "Codzee had nothing to review in this task's changes.";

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());
const isFix = (prompt) => {
  // The ChatGPT app can send the chip after an escaped space ("&#x20;[$codzee:fix](...)", seen in
  // its session log): escaped spaces and tabs count as spaces, and zero-width characters as nothing.
  const text = String(prompt ?? "")
    .replace(/&(?:#x0*(?:20|a0|9)|#0*(?:32|160|9)|nbsp|tab);/gi, " ")
    .replace(/[\u200b\ufeff]/g, "");
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && (FIX_COMMAND.test(lines[0]) || FIX_COMMAND.test(lines[lines.length - 1]));
};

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
    const fixing = isFix(input.prompt);
    // A task stopped before its end (no Stop) goes on in the next prompt. But after a stopped
    // fix, another task starts afresh: the fix's changes stay unreviewed, the new task's are
    // reviewed. A fix after a stopped task that changed files joins it, and is reviewed with it:
    // no edit is lost. (One that changed nothing here, only ran commands or edited ignored files,
    // doesn't: then the fix starts afresh, and uses no review.)
    const unfinished = running && running.root === repo.root && running.files && (running.edited || running.ranBash);
    let keep = unfinished && !(running.fixing && !fixing);
    let start = null;
    if (keep && fixing && !running.fixing) {
      const task = await changedByTask(cwd, running, running.startedAt ?? Date.now());
      if (task.unknownStart || task.paths.length === 0) {
        keep = false;
        start = task.now;
      }
    }
    if (!keep) {
      saveTurn(session, { ...baseline(start ?? (await snapshot(cwd))), edited: false, ranBash: false, fixing, noRemoteSaid: running?.noRemoteSaid, startedAt: Date.now() });
    }
    const reviewing = keep ? !running.fixing : !fixing;
    // Codex adds this output to its context. Not without a git remote (no review can run), and not
    // while the account has no reviews left (known from the last time Codzee reported the usage):
    // no review would follow. A fix gets the opposite: no review follows it.
    const out = !reviewing ? FIXING : !noReviewsLeft(token) && (await hasRemote(repo)) ? COMING : "";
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

  // Only a task in which Codex edited files or ran commands (a command can write files too).
  if (!turn.edited && !turn.ranBash) return;
  const task = await changedByTask(cwd, turn, turn.startedAt ?? turn.at ?? Date.now());
  // Whatever happens next, the end of this task is the start of the next one.
  const next = { ...baseline(task.now), edited: false, ranBash: false, noRemoteSaid: turn.noRemoteSaid, startedAt: Date.now() };
  saveTurn(session, next);
  // A $codzee:fix task: its changes are the fixes of a review, and fixing uses no review.
  if (turn.fixing || task.unknownStart) return;
  if (task.paths.length === 0) {
    // Codex edited files, but none Codzee reviews (ignored ones, or outside the repository).
    // A command alone may have changed nothing, and then Codex said nothing either. Without a
    // remote Codex wasn't asked to announce a review.
    if (turn.edited && (await hasRemote(repo))) await say({ systemMessage: NOTHING_SAID });
    return;
  }

  // Commits made during the task are only in "all"; otherwise the uncommitted changes.
  const scope = task.committed ? "all" : "uncommitted";
  const what = task.committed ? "this task's changes and commits" : "this task's changes";

  let result;
  try {
    result = await Promise.race([
      runReview({ dir: cwd, scope, maxWaitMs: WAIT_MS, only: task.paths }),
      sleep(Math.max(0, DEADLINE_MS - (Date.now() - STARTED))).then(() => LATE),
    ]);
  } catch (err) {
    const msg = String(err?.message ?? err);
    // Files changed, so Codex said a review follows: say why none came (only files that look
    // like secrets, binary or empty files, or the changes were pushed meanwhile).
    if (msg.startsWith(NOTHING) || msg === "No uncommitted changes") {
      const notes = msg.startsWith(`${NOTHING}.`) ? msg.slice(NOTHING.length + 1) : "";
      await say({ systemMessage: NOTHING_SAID + notes });
      return;
    }
    // Said once per session, not after every task.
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
  const left = usageText ? `\n${usageText}.` : "";
  if (cached) {
    // These exact changes were reviewed before: no review is used, the findings are kept.
    await say({ systemMessage: `Codzee already reviewed these exact changes. Run $codzee:show to see the findings.${left}` });
    return;
  }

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
  // Only findings on lines the task changed: the review covers whole files, which can hold an
  // earlier task's or the user's own changes. $codzee:show still lists every finding.
  const lines = await taskLines(cwd, task, (review.findings ?? []).map((f) => f.file)).catch(() => ({}));
  const { kept, outside } = onChangedLines(review.findings, lines);
  await say({ systemMessage: finishMessage({ ...review, findings: kept }, what, usageText, { outside }) });
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
