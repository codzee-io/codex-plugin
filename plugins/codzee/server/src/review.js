// Runs one editor review end to end, guarding the monthly limit:
// - refuses when no reviews are left,
// - never spends a review on changes that were already reviewed,
// - reports how many reviews are left afterwards.
import crypto from "node:crypto";
import { api, usageLine, NOT_SIGNED_IN } from "./api.js";
import { collectChanges } from "./changes.js";
import { getToken, getLastReview, saveLastReview, noteReviewsLeft } from "./store.js";

const POLL_MS = 5_000;
const NETWORK_RETRIES = 6;
const RATE_LIMIT_WAIT_MS = 10_000;

export class ReviewError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The same changes give the same hash whatever the scope that collected them, so asking for
// "all" when there are only uncommitted changes reuses the "uncommitted" review. (Review on
// finish sends only the task's files, so it matches a full review only when the task made all the changes.)
const hashInput = ({ remotes, baseSha, diff, files }) =>
  crypto.createHash("sha256").update(JSON.stringify({ remotes, baseSha, diff, files })).digest("hex");

export function requireToken() {
  const token = getToken();
  if (!token) throw new ReviewError(NOT_SIGNED_IN);
  return token;
}

export async function getUsage(token) {
  const me = await api.me(token);
  if (!me.ok) throw new ReviewError(me.message);
  return me.value;
}

// Poll until the review is done or failed, or until maxWaitMs passes.
export async function waitForReview(token, id, maxWaitMs) {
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
    leftOutLarge,
  };
  saveLastReview(root, rec);
  return rec;
}

/**
 * Review the changes in `dir` (only the paths in `only`, when given).
 * Returns { review, usage, usageText, cached } where review is the saved record.
 */
export async function runReview({ dir, scope, maxWaitMs, only }) {
  const token = requireToken();
  const { root, input, leftOut, leftOutLarge } = await collectChanges(dir, scope, { only });
  const inputHash = hashInput(input);

  // Same changes as the last review: reuse it, don't spend another review.
  const last = getLastReview(root);
  if (last && last.inputHash === inputHash) {
    if (last.status === "done") {
      const usage = await getUsage(token).catch(() => null);
      noteReviewsLeft(token, usage);
      return { review: last, usage, usageText: usageLine(usage), cached: true };
    }
    if (last.status === "running") {
      const review = await waitForReview(token, last.id, maxWaitMs);
      const rec = record(root, last.scope ?? scope, last.id, inputHash, review, leftOut, leftOutLarge);
      const usage = await getUsage(token).catch(() => null);
      noteReviewsLeft(token, usage);
      return { review: rec, usage, usageText: usageLine(usage), cached: false };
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

const ORDER = { critical: 0, major: 1, minor: 2 };

export function sortFindings(findings) {
  return [...findings].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
}

export function countBySeverity(findings) {
  const c = { critical: 0, major: 0, minor: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}

// A finding's short title: Codzee starts every finding with one in bold ("**Discount is 100 times too large.**").
// Without one, the first sentence, cut at a word.
export function findingTitle(f) {
  const body = String(f.body ?? "").trim();
  const bold = /^\*\*(.+?)\*\*/.exec(body);
  let title = (bold ? bold[1] : body.split("\n")[0].split(/(?<=\.)\s/)[0]).replace(/[*`]/g, "").trim();
  title = title.replace(/\.$/, "");
  if (title.length > 90) title = `${title.slice(0, 89).replace(/\s+\S*$/, "")}…`;
  return title || f.category || "Problem";
}

const where = (f) => (f.startLine && f.startLine !== f.line ? `${f.file}:${f.startLine}-${f.line}` : `${f.file}:${f.line}`);

export function findingLine(f) {
  return `${where(f)}  ${findingTitle(f)}`;
}

const MAX_LISTED = 8;
const LABEL = { critical: "Critical", major: "Major", minor: "Minor" };

function countWords(c) {
  const parts = ["critical", "major", "minor"].filter((s) => c[s] > 0).map((s) => `${c[s]} ${s}`);
  if (parts.length === 0) return "no problems";
  const n = c.critical + c.major + c.minor;
  return `${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]} problem${n === 1 ? "" : "s"}`;
}

/**
 * The short message shown at the end of a task (plain text: Codex shows it as it is).
 * One line per finding, grouped by severity; the full findings are one command away.
 */
/**
 * Splits findings into those on lines the task changed and the rest. `changed` maps a file to
 * its changed line ranges, or to null when the whole file counts. A finding without a line, or
 * in a file the map doesn't name, is kept. A few lines of slack: a finding is often reported on
 * the line just before or after the change that causes it.
 */
const SLACK = 3;
export function onChangedLines(findings, changed) {
  const kept = [];
  let outside = 0;
  for (const f of findings ?? []) {
    const ranges = changed?.[f.file];
    const end = f.line === null || f.line === undefined || f.line === "" ? NaN : Number(f.line);
    if (!ranges || !Number.isFinite(end)) {
      kept.push(f);
      continue;
    }
    const start = f.startLine === null || f.startLine === undefined || !Number.isFinite(Number(f.startLine)) ? end : Number(f.startLine);
    if (ranges.some(([a, b]) => start <= b + SLACK && end >= a - SLACK)) kept.push(f);
    else outside += 1;
  }
  return { kept, outside };
}

export function finishMessage(review, what, usageText, { outside = 0 } = {}) {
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
  if (findings.length > listed) lines.push(`  …and ${findings.length - listed} more`);
  if (findings.length > 0) {
    const fix = c.critical + c.major > 0 ? "$codzee:fix to fix the critical and major ones" : "$codzee:fix minor to fix them";
    lines.push("", `$codzee:show for the full details · ${fix}`);
  }
  if (outside > 0) {
    const them = outside === 1 ? "1 more finding is" : `${outside} more findings are`;
    lines.push(`${findings.length > 0 ? "" : "\n"}${them} on lines this task didn't change: $codzee:show lists every finding.`);
  }
  const notSent = [
    ...(review.leftOut ?? []).map((p) => `${p} (looks like a secret)`),
    ...(review.leftOutLarge ?? []).map((p) => `${p} (too large)`),
  ];
  if (notSent.length > 0) {
    const more = notSent.length > 3 ? `, and ${notSent.length - 3} more` : "";
    lines.push(`Not reviewed: ${notSent.slice(0, 3).join(", ")}${more}.`);
  }
  if (usageText) lines.push(`${usageText}.`);
  return lines.join("\n");
}
