# Codzee for Codex

Review your changes before you push with [Codzee](https://www.codzee.io), from a Codex chat. Sign in once; each review
uses 1 of your monthly editor reviews.

## Install

You need Node.js 18 or newer, git, and Codex (the CLI or the ChatGPT desktop app).

```
codex plugin marketplace add codzee-io/codex-plugin
codex plugin add codzee@codzee
```

If you only have the desktop app, the `codex` command is at
`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`. Instead of the second command, you can
type `/plugins` in the Codex CLI and install Codzee there. Start a new chat after installing.

Then sign in with `$codzee:login`: your browser opens Codzee. Check that the
code matches the one in Codex and click **Connect**. There is nothing to paste. Never share the code or link: Codzee
will never send you one.

## Commands

In the Codex CLI, type these in a chat. In the ChatGPT desktop app, start typing and pick the command from the list (or type
`@Codzee`). Codex never starts them by itself.

| Command | What it does | Uses a Codzee review? |
|---|---|---|
| `$codzee:login` | Sign in through the browser | No |
| `$codzee:logout` | Sign out, on Codzee and on this computer | No |
| `$codzee:status` | Account, editor reviews left this month, settings | No |
| `$codzee:review [all\|committed\|uncommitted]` | Review your changes (default `all`) | **Yes, 1** |
| `$codzee:show [review-id]` | Show every finding of the latest review (or of a given one) in full | No |
| `$codzee:fix [review-id] [critical\|major\|minor]` | Fix the critical and major findings of the latest review (or of a given one). If there are only minor ones, it lists them and asks first. Codex then checks its own fixes and runs your tests if it can | No |
| `$codzee:settings [auto-review\|review-on-finish] [on\|off] [everywhere]` | Turn the automatic options on or off | No |

Codex may ask you to approve signing in or out, changing a setting, or starting a Codzee review. That is Codex's own check
for tools that do more than read.

Codex may also block a review because it sends your changes outside your computer. Nothing is sent and no review is used.
Codex then shows what would be sent and asks you; it tries again only if you say yes, and Codex can still block it.

## Limits

- **Reviews:** editor reviews are counted per developer per calendar month, shared by all your editors. The number depends on
  your Codzee plan; `$codzee:status` shows it and how many are left. Changes that were already reviewed are not sent again, a
  review is refused when none are left, and a review that fails is not counted.
- **Repeat reviews:** a new review can find small things an earlier one missed, so don't repeat until it finds nothing. Fix the
  critical and major findings, and any about security or data loss, then test and push.
- **Size:** up to 400,000 characters of diff and 300 files. A single file over 5 MB, or whose diff is over 100,000
  characters, is left out and named, and the rest is reviewed.
- **Git:** the repository needs a remote.
- **Codex usage:** Codzee does the review, but Codex runs the command and shows the result, so each command uses a little of
  your Codex limit. When that limit is reached, no command works in Codex until it resets.

## Automatic options (both off by default)

Both can be set for one repository or `everywhere` (a repository's own setting wins).

- **Automatic reviews** (`$codzee:settings auto-review on`): when you ask Codex to review your code, it may start a Codzee
  review itself, once per task, after the changes are done.
- **Review on finish** (`$codzee:settings review-on-finish on`): when a task in which Codex changed code finishes, Codzee
  reviews the files that task changed **once**, including any commits Codex made, and shows a short list: one line per
  finding on the lines the task changed (findings elsewhere in those files are counted, and `$codzee:show` lists them
  all). Codex ends its answer with a line saying the review is running, since the findings arrive about
  a minute after it answers. `$codzee:show` shows the full details, and `$codzee:fix` fixes them; neither uses
  a review. Never after each edit, never for changes you made before the task (unless Codex commits them), never for a branch switch or pull,
  never for the fixes `$codzee:fix` makes, never twice for the same changes.

Settings made for a repository also apply in its git worktrees, where the ChatGPT desktop app runs tasks.

### Approve the hooks

Review on finish needs three hooks, and Codex skips a plugin's hooks until you approve them:

- **CLI:** type `/hooks` and approve the three Codzee hooks.
- **Desktop app:** open Codzee's settings in the app's plugins, click **Trust all**, and check the three hooks are on.

Approving them in either one is enough: the CLI and the app use the same settings.

Then start a new chat: a chat that was already open doesn't run them. `$codzee:settings` checks whether the hooks
have run in this version, and asks until they have. Codex asks to trust them again after every plugin update, and runs
none of them until then. The hooks do nothing while review on finish is off, and the rest of the
plugin works without them.

## Privacy

### What is sent

To Codzee: the diff of the chosen changes, the full contents of the changed files (including new files git doesn't track
yet), and the repository's remote address with any password or token removed.

**Never:** files whose names show they usually hold secrets (`.env`, `prod.env`, `*.pem`, `id_rsa`, `.npmrc`,
`secrets.yml`, `service-account.json`, `*.tfvars`, `*.tfstate`, …), binary files, symlinks and files too large to review (over 5 MB, or one file's diff over 100,000
characters). The filter
goes by file name: a password written into a normal source file is sent with that file. Files left out are listed by name
in the result.

The plugin doesn't look at your ChatGPT account or how Codex is signed in.

### On your computer

For review on finish, the plugin also stores a copy of each file that differs from HEAD when a task starts or ends (your own uncommitted files too) in the repository's own git object
store (as `git stash` does; not for secret-looking files, files over 5 MB, or past 200 files or 20 MB per task), so it
can tell which lines the task changed. Nothing from it is sent.

The Codzee sign-in token, settings and last reviews are in `~/.codzee/codex`, readable only by you, apart from the Codzee
plugin for Claude Code. The token is never shown to Codex. You can see and revoke each signed-in editor in Codzee under
Settings → Your account → Editors.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `CODZEE_API_URL` | `https://api.codzee.io` | API address |
| `CODZEE_WEB_URL` | `https://www.codzee.io` | Sign-in page address |
| `CODZEE_OPEN_BROWSER` | on | `0` never opens a browser for sign-in (for SSH or headless machines) |
| `CODZEE_HOME` | `~/.codzee/codex` | Where the token, settings and last reviews are kept |

## Development

```bash
cd plugins/codzee/server
npm ci
npm run build            # bundles src/ into dist/; commit dist/
npm test                 # run after the build: some tests use dist/
```

To try it from this folder: `codex plugin marketplace add .` and `codex plugin add codzee@codzee`, at the top of the repository.
After a change, raise the version and add the plugin again: Codex keeps a copy per version.

## License

MIT
