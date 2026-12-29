---
name: auto-review
description: Use when the user asks to review code, check their changes, find bugs or security issues, or asks whether changes are ready to push or merge. Decides whether a Codzee review may be started, since editor reviews are limited per developer per month.
---

# Automatic Codzee reviews

Codzee editor reviews are limited per developer per month (the `status` tool shows the account's limit).
Never spend one without a reason. If the user typed `$codzee:review`, follow that skill, not this one.

What a Codzee review sends: the diff and the changed files. Files that look like they hold secrets
(`.env`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `credentials.json`, …), binary files and symlinks
are filtered out by the plugin and never sent, so an untracked `.env` is not a reason to hold off.
The result lists any file it left out in `files_left_out_as_secrets`.

1. Call the Codzee `get_settings` tool with `path` set to the absolute path of the current working directory
   (settings can differ per repository).
2. If `autoReview` is **off** (the default): do not call `review_changes`.
   Do what the user asked yourself, and mention once that they can use `$codzee:review codex` for a full
   review in this chat (uses no Codzee review, sends nothing to Codzee) or `$codzee:review codzee` for a Codzee
   review (uses 1 editor review), or turn on automatic reviews for this repository with
   `$codzee:settings auto-review on`.
3. If `autoReview` is **on** (automatic reviews always use Codzee, whatever the `engine` setting):
   - Review at most **once per task**, after all the code changes are made. Never after each edit.
   - Call `review_changes` with `trigger: "auto"` and `path`.
   - Check findings against the code before reporting them; show severity, `file:line` and the fix.
   - Always end with the `reviews_left` line.
   - Don't fix anything unless the user asks.
4. To look at a review that already exists, use `get_review` (it never uses a review).
