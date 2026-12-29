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
- **Review on finish**: when a task in which Codex changed code finishes, Codzee reviews
  those changes once (including any commits Codex made) and shows what it found. Never after
  each edit, never for changes only you made, never twice for the same changes. If the
  review takes more than about 2 minutes, you get its ID to check later with `$codzee:fix`.

Both are off by default, because each review uses one of the monthly editor reviews
(the limit comes from the account). After a change, call `status` and show the
`reviews_left` line (if signed in).

After turning review on finish on, also say: Codex runs a plugin's hooks only after you approve them. Open
`/hooks` in the Codex CLI, or Settings > Hooks in the ChatGPT desktop app, and approve the three Codzee hooks.
Codex asks again when an update changes them.
