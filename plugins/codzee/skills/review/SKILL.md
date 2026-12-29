---
name: review
description: Review local changes with Codex in this chat (uses no Codzee review) or with Codzee (uses 1 editor review). Only when the user asks for it.
---

The user may add words after `$codzee:review`, in any order:
- scope: `all`, `committed` or `uncommitted` (if none is given, `all`)
- engine: `codex` or `codzee` (if none is given, the setting decides)

If there is any other word that isn't plainly one of these, show the usage
`$codzee:review [all|committed|uncommitted] [codex|codzee]` and stop.

Do not change any file in this skill. `path` is always the absolute path of the current working directory.

## Choose the engine

- If the user named an engine, use it for this run. Don't change the setting.
- Otherwise call the Codzee `get_settings` tool with `path` and use `resolved_engine`. If `engine` is
  `auto`, say in one line which engine is used and why (`engine_reason`).
- If `auto` came down to `codzee`, the user hasn't chosen to spend a Codzee review: say that it uses
  1 editor review and sends the changes to Codzee, ask for a yes, and wait for the answer.
  If they typed `codzee`, or `engine` is set to `codzee`, that is their yes.

Use only that engine. If it fails, say why and offer the other one
(`$codzee:review <scope> codex`, or `$codzee:review <scope> codzee`, which uses 1 editor review), then stop.
Never switch by yourself. If the Codex usage limit is reached, say so and offer a Codzee review the same way.
Having nothing to review is not a failure: just say so.

## Engine: codzee

1. Call the Codzee `review_changes` tool once, with `trigger: "user"`, that `scope`, and `path`.
   - If it says the review is still running, call `get_review` until it is done.
   - If it reports an error (not signed in, no reviews left, nothing to review), show it and stop
     (offering the other engine as above).
2. Check each finding against the actual code: read the lines it points at and drop
   any that are clearly wrong. Say how many you dropped and why.
3. Show the findings (see Layout).
4. If `files_left_out_as_secrets` is present, say those files were not sent.
5. End with the `reviews_left` line (and say no review was used if `reused_previous_review` is true),
   then ask whether to fix the findings (`$codzee:fix`).

## Engine: codex

You do this review yourself, here in this chat. Don't call `review_changes`, `get_review`, `status` or any
sign-in tool for it, and don't ask the user to sign in to Codzee.

Read [references/codex-review.md](references/codex-review.md), next to this file, completely, and follow it.
Then:

1. Show the findings (see Layout), and the `note` about the scope if there is one.
2. Say which files were skipped, and why (secrets, binary files, symlinks or submodules, unreadable files),
   and anything you couldn't review.
3. If there are findings, ask whether to fix them (`$codzee:fix`).
4. End with exactly this line:
   Reviewed by Codex in this chat. 0 Codzee reviews used.

## Layout

Show the findings grouped by severity (critical, major, minor), each with
`file:line`, the category, what's wrong, and the suggested fix if there is one.
If there are none, say "No issues found."
