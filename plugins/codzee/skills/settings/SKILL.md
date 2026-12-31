---
name: settings
description: Turn automatic reviews and review-on-finish on or off, for this repository or everywhere. Only when the user asks for it.
---

Read the words the user typed after `$codzee:settings`. Always pass `path` = the absolute path of the current working directory.

- With no words: call the Codzee `get_settings` tool and show both settings for this
  repository, and where each comes from (`set_for`: this repository, all repositories, or the default).
- `auto-review on|off`: call `update_settings` with `autoReview` true or false.
- `review-on-finish on|off`: call `update_settings` with `reviewOnFinish` true or false.
- Add `everywhere` at the end to change it for all repositories (`everywhere: true`);
  without it, the change is for this repository only. A repository's own setting wins
  over the all-repositories one.
- Anything else: show the usage:
  `$codzee:settings auto-review|review-on-finish on|off [everywhere]`

After a change, say whether it applies to this repository or to all repositories, show both
settings, and explain in one line each:
- **Automatic reviews**: Codex may start a Codzee review by itself when you ask it to review code,
  once per task after the changes are done.
- **Review on finish**: when a task in which Codex changed code finishes, Codzee reviews the files
  that task changed once (including any commits Codex made) and shows a short list of the findings on the
  lines it changed.
  `$codzee:show` shows the full details and `$codzee:fix` fixes them, without using a review. Never after
  each edit, never for changes you made before the task (unless Codex commits them), never twice for the same changes. If the
  review takes more than about 2 minutes, `$codzee:show` shows it later.

Both are off by default, because each review uses one of the monthly editor reviews
(the limit comes from the account). After a change, call `status` and show the
`reviews_left` line (if signed in).

While review on finish is on, the settings include `hooks`: whether Codex runs the Codzee hooks it needs.
- `working`: say nothing about hooks.
- `not_approved` or `not_confirmed`: show `hooks_next_step` once, as it is. Don't leave it out and don't add other steps.
Never tell the user to approve the hooks or to start a new chat when `hooks` is `working` or missing.

The setting is kept for the repository, so it also applies in its git worktrees (where the ChatGPT desktop app runs tasks).
