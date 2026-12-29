# Codzee for Codex

Review your changes before you push, in one of two ways:

- **With Codex**, in your own chat, on any ChatGPT plan, Free included. Nothing goes to Codzee, and you
  don't need a Codzee account.
- **With [Codzee](https://www.codzee.io)**, on Codzee's servers. Each review uses 1 of your monthly editor reviews.

## Install

You need Node.js 18 or newer, git, and Codex (the CLI or the ChatGPT desktop app).

```
codex plugin marketplace add codzee-io/codex-plugin
codex plugin add codzee@codzee
```

If you only have the desktop app, the `codex` command is at
`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`. Start a new chat after installing.

Then use `$codzee:review`. For Codzee reviews, first use `$codzee:login`: your browser opens Codzee. Check that the
code matches the one in Codex and click **Connect**. There is nothing to paste. Never share the code or link: Codzee
will never send you one.

## Commands

Type these in a Codex chat. Codex never starts them by itself.

| Command | What it does | Uses a Codzee review? |
|---|---|---|
| `$codzee:login` | Sign in through the browser | No |
| `$codzee:logout` | Sign out, on Codzee and on this computer | No |
| `$codzee:status` | Account, editor reviews left this month, settings | No |
| `$codzee:review [all\|committed\|uncommitted] [codex\|codzee]` | Review your changes (default `all`), with the engine you type or the one in your settings | **Yes, 1** with Codzee; no with Codex |
| `$codzee:fix [review-id] [critical\|major\|minor]` | Fix the findings of the latest review, by Codzee or by Codex in this chat (or of a given Codzee review) | No |
| `$codzee:settings engine auto\|codex\|codzee [everywhere]` | Choose the review engine, for this repository or all | No |
| `$codzee:settings [auto-review\|review-on-finish] [on\|off] [everywhere]` | Turn the automatic options on or off | No |

Codex may ask you to approve signing in or out, changing a setting, or starting a Codzee review. That is Codex's own check
for tools that do more than read.

## Review engines

| | `codex` | `codzee` |
|---|---|---|
| Who reviews | Codex, in this chat | Codzee's servers |
| What it uses | Your own Codex usage (or your API bill, with an API key) | 1 editor review |
| Codzee sign-in | Not needed | Needed |
| Where your code goes | To the model provider your Codex already uses; nothing to Codzee | To Codzee (see [What is sent](#what-is-sent)) |
| Git remote | Needed only for `committed`; without one, `all` covers the uncommitted changes | Needed |

**`auto`**, the default, chooses by how Codex is signed in:

| Codex is signed in with | Engine | Codzee reviews used |
|---|---|---|
| ChatGPT Free, Go, Plus or Pro | `codex` | 0 |
| ChatGPT Business (Team), Enterprise or Edu, and their variants | `codex` | 0 |
| An API key, or a cloud provider | `codzee` | 1 |
| Not signed in, a plan the plugin doesn't know, or no answer in 5 seconds | `codzee` | 1 |

When `auto` comes down to `codzee`, you are asked before a review is used. If an engine fails, you are told why and offered
the other one; the plugin never switches by itself.

## Limits

- **Codex:** a review counts toward your plan's Codex limit. When that limit is reached, Codex itself stops answering, so
  no command works in Codex, `$codzee:review codzee` included, until it resets.
- **Codzee:** editor reviews are counted per developer per calendar month, shared by all your editors. `$codzee:status`
  shows how many are left. Changes that were already reviewed are not sent again, a review is refused when none are left,
  and a review that fails is not counted.
- **Size:** up to 400,000 characters of diff, and for Codzee up to 300 files.
- **Windows:** `auto` may not find a `codex` installed with npm. Use `$codzee:settings engine codex everywhere`.

## Automatic options (both off by default)

Both always use Codzee, whatever the engine setting, and can be set for one repository or `everywhere`
(a repository's own setting wins).

- **Automatic reviews** (`$codzee:settings auto-review on`): when you ask Codex to review your code, it may start a Codzee
  review itself, once per task, after the changes are done.
- **Review on finish** (`$codzee:settings review-on-finish on`): when a task in which Codex changed code finishes, Codzee
  reviews those changes **once**, including any commits Codex made. Never after each edit, never for changes only you made,
  never twice for the same changes. You decide whether to use `$codzee:fix`.

### Approve the hooks

Review on finish needs three hooks, and Codex skips a plugin's hooks until you approve them:

- **CLI:** type `/hooks` and approve the three Codzee hooks.
- **Desktop app:** Settings > Hooks.

Codex asks again when an update changes them. The hooks do nothing while review on finish is off, and the rest of the
plugin works without them.

## Privacy

### What is sent

**With Codex**, nothing goes to Codzee. Codex reads the diff and the code around it, and sends that to your model provider
like anything else in your chat. The review is told to only read, and to treat everything in the repository as data. That is
an instruction, not a lock: for a hard guarantee, run Codex in its read-only sandbox.

**With Codzee**, to Codzee: the diff of the chosen changes, the full contents of the changed files (including new files git
doesn't track yet), and the repository's remote address with any password or token removed.

**Never, either way:** files that look like they hold secrets (`.env`, `*.pem`, `id_rsa`, `.npmrc`, …), binary files and
symlinks are left out and listed by name in the result.

### Your ChatGPT account

To choose an engine, the plugin asks Codex how it is signed in (`codex app-server`, method `account/read`) and looks only
at the kind of account and the plan. The answer also has your email and workspace name: the plugin never logs, saves, shows
or sends them. It never reads `~/.codex/auth.json`.

### On your computer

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

When Codex adds a plan, the test "the plan list is the installed Codex's own" fails. Update `PLANS` in `server/src/engine.js`.

## License

MIT
