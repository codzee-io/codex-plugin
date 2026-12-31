// The short message shown when a task finishes.
import test from "node:test";
import assert from "node:assert/strict";
import { finishMessage, findingTitle, onChangedLines } from "../src/review.js";

const F = (severity, line, body) => ({ file: "lib/a.rb", line, startLine: null, severity, category: "correctness", body, suggestion: null });

test("a finding's title is its bold first sentence, or its first sentence, without markdown", () => {
  assert.equal(findingTitle(F("minor", 1, "**short_age raises on NaN.** It calls round on it.")), "short_age raises on NaN");
  assert.equal(findingTitle(F("minor", 1, "The `total` is wrong. Because of x.")), "The total is wrong");
  const long = findingTitle(F("minor", 1, "word ".repeat(40)));
  assert.ok(long.length <= 90 && long.endsWith("…"), long);
  assert.equal(findingTitle(F("minor", 1, "")), "correctness");
});

test("grouped by severity, one line each, at most 8, with what to do next", () => {
  const findings = [
    ...Array.from({ length: 6 }, (_, i) => F("minor", i + 10, "**Small thing.** x")),
    F("critical", 1, "**Discount is 100 times too large.** x"),
    ...Array.from({ length: 3 }, (_, i) => F("major", i + 2, "**Bigger thing.** x")),
  ];
  const m = finishMessage({ findings }, "this task's changes", "3 of 5 editor reviews left this month, resets 1 January");
  const lines = m.split("\n");
  assert.equal(lines[0], "Codzee found 1 critical, 3 major and 6 minor problems in this task's changes.");
  assert.deepEqual(lines.filter((l) => /^(Critical|Major|Minor)$/.test(l)), ["Critical", "Major", "Minor"]);
  assert.equal(lines.filter((l) => /^  lib\/a\.rb:/.test(l)).length, 8);
  assert.ok(lines.includes("  …and 2 more"));
  assert.ok(lines.includes("$codzee:show for the full details · $codzee:fix to fix the critical and major ones"));
  assert.equal(lines.at(-1), "3 of 5 editor reviews left this month, resets 1 January.");
  assert.doesNotMatch(m, /\*\*|correctness|rev1/);
});

test("only minor findings point at $codzee:fix minor", () => {
  const m = finishMessage({ findings: [F("minor", 3, "**Small.** x")] }, "this task's changes", null);
  assert.match(m, /^Codzee found 1 minor problem in this task's changes\./);
  assert.match(m, /\$codzee:fix minor to fix them$/);
});

test("findings are kept on changed lines, the line next to them, or when lines are unknown", () => {
  const F = (file, line, startLine = null) => ({ file, line, startLine });
  const { kept, outside } = onChangedLines(
    [F("a.js", 10), F("a.js", 12), F("a.js", 14), F("a.js", 2, 1), F("a.js", 30, 5), F("b.js", 99), F("c.js", 1), { file: "a.js", line: null }],
    { "a.js": [[10, 11]], "b.js": null }
  );
  // 10, 12 (1 below 11) and 5..30 (spans the change) are kept; 14 (3 below) and 1..2 are not.
  assert.deepEqual(kept.map((f) => `${f.file}:${f.line}`), ["a.js:10", "a.js:12", "a.js:30", "b.js:99", "c.js:1", "a.js:null"]);
  assert.equal(outside, 2);
});
