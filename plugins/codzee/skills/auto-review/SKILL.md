---
name: auto-review
description: Use when the user asks to review code, check their changes, find bugs or security issues, or asks whether changes are ready to push or merge. Decides whether a Codzee review may be started, since editor reviews are limited per developer per month.
---

# Automatic Codzee reviews

Codzee editor reviews are limited per developer per month (the `status` tool shows the account's limit).
Never spend one without a reason. If the user typed `$codzee:review`, follow that skill, not this one.

What a Codzee review sends: the diff and the changed files. Files whose names show they usually hold secrets
(`.env`, `prod.env`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `credentials.json`, `secrets.yml`, `*.tfvars`, …), binary
files, symlinks and files too large to review (over 5 MB, or a diff over 100,000 characters) are left out by the plugin, so an untracked `.env` is not a reason to hold off.
The filter goes by file name only: a password written into a normal source file is sent with that file.
The result lists the files it left out in `files_left_out_as_secrets` and `files_left_out_too_large`.

1. Call the Codzee `get_settings` tool with `path` set to the absolute path of the current working directory
   (settings can differ per repository).
2. If `autoReview` is **off** (the default): do not call `review_changes`.
   Do what the user asked yourself, and mention once that they can use `$codzee:review` for a Codzee
   review (uses 1 editor review), or turn on automatic reviews for this repository with
   `$codzee:settings auto-review on`.
3. If `autoReview` is **on**:
   - Review at most **once per task**, after all the code changes are made. Never after each edit.
   - Call `review_changes` with `trigger: "auto"` and `path`.
   - If it says the user isn't signed in, tell them to use `$codzee:login`, then do what they asked yourself.
   - If Codex itself blocks the call, nothing was sent. Don't try again: say it was blocked and why, mention that the
     user can run `$codzee:review` to decide about sending the changes, then do what they asked yourself.
   - Check findings against the code before reporting them; show severity, `file:line` and the fix.
   - Always end with the `reviews_left` line.
   - Don't fix anything unless the user asks.
4. To look at a review that already exists, use `get_review` (it never uses a review).
