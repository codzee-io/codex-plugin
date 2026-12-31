// Codzee MCP server for Codex.
// Signs in through the browser (device sign-in: confirm a short code on codzee.io) and runs
// Codzee's editor reviews, which are limited per developer per month.
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CLIENT_NAME, VERSION } from "./config.js";
import { api, usageLine, DEVICE_UNSUPPORTED } from "./api.js";
import { checkFolder, openRepo, SCOPES } from "./changes.js";
import { hooksState, HOOKS_NEXT_STEP } from "./hooks-state.js";
import {
  getToken,
  setToken,
  clearToken,
  getSettings,
  updateSettings,
  getLastReview,
  getPendingSignIn,
  savePendingSignIn,
  clearPendingSignIn,
} from "./store.js";
import {
  runReview,
  waitForReview,
  requireToken,
  getUsage,
  sortFindings,
  countBySeverity,
  ReviewError,
} from "./review.js";
import { ChangeError } from "./changes.js";
import { saveLastReview } from "./store.js";

const TOOL_WAIT_MS = 4 * 60_000; // keep each tool call under ~4 minutes; get_review continues after

const text = (value) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message) => ({ isError: true, content: [{ type: "text", text: message }] });

function handle(fn) {
  return async (args, extra) => {
    try {
      return text(await fn(args ?? {}, extra ?? {}));
    } catch (err) {
      if (err instanceof ReviewError || err instanceof ChangeError) return fail(err.message);
      return fail("Something went wrong in the Codzee plugin. Try again.");
    }
  };
}

function openBrowser(url) {
  // CODZEE_OPEN_BROWSER=0: never open a browser (SSH sessions, headless machines, tests).
  if (process.env.CODZEE_OPEN_BROWSER === "0") return false;
  try {
    // On Windows, never go through cmd: it treats the "&" in the URL as a command separator
    // and would open a cut-off address. rundll32 hands the whole URL to the default browser.
    const [cmd, args] =
      process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
          : ["xdg-open", [url]];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function reviewResult({ review, usageText, cached }) {
  const findings = sortFindings(review.findings ?? []);
  return {
    review_id: review.id,
    status: review.status,
    scope: review.scope,
    reviewed_at: review.savedAt,
    reused_previous_review: cached || undefined,
    note:
      review.status === "failed"
        ? "The review FAILED, so there are no findings: never say no issues were found. Show the message. A failed review is not counted."
        : cached
          ? "These changes were already reviewed, so the earlier result is shown and no review was used."
          : review.status === "running"
            ? "The review is still running. Call get_review in a minute to get the result."
            : undefined,
    summary: review.summary,
    message: review.message,
    counts: countBySeverity(findings),
    findings,
    files_left_out_as_secrets: review.leftOut?.length ? review.leftOut : undefined,
    files_left_out_too_large: review.leftOutLarge?.length ? review.leftOutLarge : undefined,
    reviews_left: usageText ?? "unknown",
  };
}

const server = new McpServer({ name: "codzee", version: VERSION });

// Sign-in ------------------------------------------------------------------
const SIGN_IN_WAIT_MS = 4 * 60_000; // per wait_for_sign_in call; call again to keep waiting
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deviceName = () => `${CLIENT_NAME} on ${os.hostname()}`.slice(0, 100);

async function signedInResult(token) {
  const me = await getUsage(token).catch(() => null);
  return {
    signed_in: true,
    workspace: me?.workspace,
    login: me?.login,
    device_name: deviceName(),
    reviews_left: usageLine(me),
  };
}

// Someone could start a sign-in and send another person the link with their code: if that person
// clicked Connect, the sender's Codex would be signed in to their workspace.
const SHARE_WARNING = "Never share this code or link with anyone. Codzee will never send you one.";

server.registerTool(
  "sign_in",
  {
    title: "Start Codzee sign-in",
    description:
      "Start signing in to Codzee and open the sign-in page in the browser. " +
      "Show the user the url and user_code, then call wait_for_sign_in right away (nothing is pasted back). " +
      "Only call this when the user asked to sign in to Codzee.",
    inputSchema: {},
  },
  handle(async () => {
    const already = getToken() ? true : undefined;

    // Device sign-in: the user confirms a short code on codzee.io.
    const start = await api.deviceStart(deviceName());
    if (start.ok) {
      const d = start.value;
      if (activeWait) activeWait.cancelled = true; // an older code's wait stops; it no longer owns the pending file
      const url = d.verificationUriComplete || d.verificationUri;
      savePendingSignIn({
        deviceCode: d.deviceCode,
        userCode: d.userCode,
        url,
        interval: d.interval,
        expiresAt: Date.now() + d.expiresIn * 1000,
      });
      return {
        method: "device",
        url,
        user_code: d.userCode,
        browser_opened: openBrowser(url),
        expires_in_minutes: Math.round(d.expiresIn / 60),
        warning: SHARE_WARNING,
        next_step: `Tell the user: open ${url}, check that the code shown there is ${d.userCode}, and click Connect. Also tell them: ${SHARE_WARNING} Then call wait_for_sign_in.`,
        already_signed_in: already,
      };
    }
    throw new ReviewError(
      DEVICE_UNSUPPORTED.has(start.status) ? "This Codzee server doesn't support signing in from Codex. Update it and try again." : start.message
    );
  })
);

server.registerTool(
  "wait_for_sign_in",
  {
    title: "Wait for Codzee sign-in",
    description:
      "After sign_in: wait until the user clicks Connect on the Codzee page, then finish signing in. " +
      "Waits up to 4 minutes per call; if the result's status is 'waiting', call it again.",
    inputSchema: {},
  },
  handle(async (_args, { signal }) => {
    const pending = getPendingSignIn();
    if (!pending) {
      // An earlier wait may have finished the sign-in after its call was given up.
      const token = getToken();
      if (token && signInDoneAt > Date.now() - 15 * 60_000) return await signedInResult(token);
      throw new ReviewError("No sign-in is in progress, or it expired. Run $codzee:login to start again.");
    }
    // One wait per sign-in: a second call (after a timeout or a retry) joins the running one
    // instead of polling the same code in parallel, which Codzee answers with slow_down and,
    // after Connect, with "expired" for the loser.
    if (!activeWait || activeWait.deviceCode !== pending.deviceCode || activeWait.cancelled) {
      const wait = { deviceCode: pending.deviceCode, cancelled: false, waiters: 0 };
      wait.promise = waitForConnect(pending, wait).finally(() => {
        if (activeWait === wait) activeWait = null;
      });
      activeWait = wait;
    }
    const wait = activeWait;
    wait.waiters++;
    // When every call waiting on it was cancelled by Codex, stop polling, so nothing keeps running unseen.
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      if (--wait.waiters === 0) wait.cancelled = true;
    };
    signal?.addEventListener?.("abort", leave, { once: true });
    try {
      return await wait.promise;
    } finally {
      signal?.removeEventListener?.("abort", leave);
      if (!left) {
        left = true;
        wait.waiters--;
      }
    }
  })
);

let activeWait = null;
let signInDoneAt = 0;

// The pending sign-in file belongs to the newest code: a wait only changes or clears its own.
const ownsPending = (deviceCode) => getPendingSignIn()?.deviceCode === deviceCode;
const clearOwnPending = (deviceCode) => {
  if (ownsPending(deviceCode)) clearPendingSignIn();
};

async function waitForConnect(pending, wait) {
  {
    const tokenBefore = getToken();
    let interval = pending.interval * 1000;
    let retries = 0;
    const until = Math.min(Date.now() + SIGN_IN_WAIT_MS, pending.expiresAt);
    while (Date.now() < until && !wait.cancelled) {
      await sleep(interval);
      if (wait.cancelled) break;
      const r = await api.deviceToken(pending.deviceCode);
      if (r.state === "done") {
        setToken(r.token);
        clearOwnPending(pending.deviceCode);
        signInDoneAt = Date.now();
        return await signedInResult(r.token);
      }
      if (r.state === "pending") continue;
      if (r.state === "slow_down") {
        // Keep the slower pace for later calls too, up to once a minute.
        interval = Math.min(interval + 5000, 60_000);
        if (ownsPending(pending.deviceCode)) savePendingSignIn({ ...pending, interval: interval / 1000 });
        continue;
      }
      if (r.state === "expired") {
        // Another Codex window may have finished this sign-in with the same code: then a new
        // token was saved meanwhile. An old token from before this sign-in doesn't count.
        const token = getToken();
        if (token && token !== tokenBefore) return await signedInResult(token);
        clearOwnPending(pending.deviceCode);
        throw new ReviewError("The sign-in code expired before it was confirmed. Run $codzee:login to get a new one.");
      }
      if (r.state === "denied") {
        clearOwnPending(pending.deviceCode);
        throw new ReviewError("The sign-in was cancelled on the Codzee page. Run $codzee:login to try again.");
      }
      if (r.state === "retry" && ++retries < 6) continue;
      throw new ReviewError(r.message);
    }
    if (wait.cancelled && !ownsPending(pending.deviceCode)) {
      throw new ReviewError("A newer sign-in was started. Call wait_for_sign_in again to wait for it.");
    }
    if (Date.now() >= pending.expiresAt) {
      clearOwnPending(pending.deviceCode);
      throw new ReviewError("The sign-in code expired before it was confirmed. Run $codzee:login to get a new one.");
    }
    return {
      status: "waiting",
      url: pending.url,
      user_code: pending.userCode,
      next_step: "Still waiting for Connect on the Codzee page. Call wait_for_sign_in again.",
    };
  }
}

server.registerTool(
  "sign_out",
  {
    title: "Sign out of Codzee",
    description: "End this computer's Codzee sign-in, on Codzee and locally. Only call this when the user asked to sign out.",
    inputSchema: {},
  },
  handle(async () => {
    const token = getToken();
    let note;
    if (token) {
      const r = await api.revoke(token);
      if (!r.ok && r.status !== 401)
        note = "Signed out on this computer, but Codzee couldn't be reached to end the sign-in. Revoke it in Codzee settings if needed.";
    }
    clearToken();
    return { signed_out: true, note };
  })
);

// Status and settings --------------------------------------------------------
// This server runs in the plugin's own folder, so there is no sensible default for the path.
const PATH_ARG = z.string().describe("Absolute path of the user's current working directory, or of any folder in the repository. Required.");

function folder(dir) {
  if (!path.isAbsolute(dir)) throw new ChangeError("Give the absolute path of the user's working directory.");
  checkFolder(dir);
  return dir;
}

// The repository for a path ({ root, settingsRoot }), or null when it isn't inside a git repository.
async function repoAt(dir) {
  folder(dir);
  try {
    return await openRepo(dir);
  } catch {
    return null;
  }
}

// Settings are kept for the repository's main checkout, so they apply in all its worktrees too.
const settingsFor = (repo) => (repo ? getSettings(repo.settingsRoot, repo.root) : getSettings(null));
const shownRoot = (repo) => repo?.settingsRoot ?? null;

const describeSettings = (settings, root) => {
  // Only while review on finish is on: whether Codex runs the hooks, and what to do if it doesn't.
  const hooks = settings.reviewOnFinish ? hooksState() : undefined;
  return {
    repository: root ?? "(not in a git repository: showing the settings for all repositories)",
    autoReview: settings.autoReview,
    reviewOnFinish: settings.reviewOnFinish,
    set_for: settings.source,
    hooks,
    hooks_next_step: hooks ? HOOKS_NEXT_STEP[hooks] : undefined,
  };
};

server.registerTool(
  "status",
  {
    title: "Codzee status",
    description: "Show the Codzee account, how many editor reviews are left this month, and the plugin settings for this repository. Does not use a review.",
    annotations: { readOnlyHint: true },
    inputSchema: { path: PATH_ARG },
  },
  handle(async ({ path: dir }) => {
    const repo = await repoAt(dir);
    const token = getToken();
    const settings = describeSettings(settingsFor(repo), shownRoot(repo));
    if (!token) return { signed_in: false, next_step: "Run $codzee:login to sign in.", settings };
    const me = await getUsage(token);
    return {
      signed_in: true,
      workspace: me.workspace,
      login: me.login,
      used: me.used,
      limit: me.limit,
      left: me.left,
      resets_at: me.resetsAt,
      reviews_left: usageLine(me),
      settings,
    };
  })
);

server.registerTool(
  "get_settings",
  {
    title: "Get Codzee settings",
    description:
      "Read the plugin settings for this repository: autoReview (Codex may start a Codzee review by itself) and reviewOnFinish (one Codzee review when a task in which Codex changed code finishes). Both are off by default. Works without a Codzee sign-in and sends nothing to Codzee. set_for says whether each value comes from this repository, all repositories, or the default.",
    annotations: { readOnlyHint: true },
    inputSchema: { path: PATH_ARG },
  },
  handle(async ({ path: dir }) => {
    const repo = await repoAt(dir);
    return describeSettings(settingsFor(repo), shownRoot(repo));
  })
);

server.registerTool(
  "update_settings",
  {
    title: "Change Codzee settings",
    description:
      "Turn autoReview and/or reviewOnFinish on or off for this repository (default) or, with everywhere: true, for all repositories. A repository's own setting wins over the all-repositories one. Only call this when the user asks to change a setting.",
    inputSchema: {
      autoReview: z.boolean().optional(),
      reviewOnFinish: z.boolean().optional(),
      everywhere: z.boolean().default(false).describe("true = all repositories; false = only this repository"),
      path: PATH_ARG,
    },
  },
  handle(async ({ autoReview, reviewOnFinish, everywhere = false, path: dir }) => {
    const here = await repoAt(dir);
    const root = everywhere ? null : shownRoot(here);
    if (!everywhere && !root) {
      throw new ReviewError("This folder isn't inside a git repository. Use everywhere: true to change the setting for all repositories.");
    }
    const updated = updateSettings({ autoReview, reviewOnFinish }, root);
    return {
      changed_for: everywhere ? "all repositories" : root,
      settings: describeSettings(here ? settingsFor(here) : updated, shownRoot(here)),
      note: "Each Codzee review uses one of the developer's monthly editor reviews (the limit comes from the account; status shows it).",
    };
  })
);

// Reviews ----------------------------------------------------------------
server.registerTool(
  "review_changes",
  {
    title: "Review local changes with Codzee",
    description:
      "Send the local git changes to Codzee for review. USES ONE of the developer's limited monthly editor reviews (unless the same changes were already reviewed). " +
      "Set trigger to 'user' only when the user explicitly asked for a Codzee review (for example ran $codzee:review); otherwise use 'auto', which is refused unless the user turned autoReview on. " +
      "Review at most once per task, after all changes are made, never after each edit. " +
      "Files that look like they hold secrets (.env, *.pem, *.key, id_rsa, .npmrc, credentials.json, ...), binaries and symlinks are never sent; the result lists them in files_left_out_as_secrets.",
    inputSchema: {
      path: PATH_ARG,
      scope: z.enum(SCOPES).default("all").describe("all = everything since the branch left the default branch; committed = commits on the branch; uncommitted = staged, unstaged and new files"),
      trigger: z.enum(["user", "auto"]).default("auto"),
    },
  },
  handle(async ({ path: dir, scope = "all", trigger = "auto" }) => {
    if (trigger === "auto" && !settingsFor(await repoAt(dir)).autoReview) {
      throw new ReviewError(
        "Automatic Codzee reviews are off, to save the monthly review limit. Don't start a Codzee review now. " +
          "Tell the user they can run $codzee:review, or turn automatic reviews on for this repository with $codzee:settings auto-review on."
      );
    }
    const result = await runReview({ dir: folder(dir), scope, maxWaitMs: TOOL_WAIT_MS });
    return reviewResult(result);
  })
);

server.registerTool(
  "get_review",
  {
    title: "Get a Codzee review",
    description: "Get the findings of a Codzee review: by ID, or the latest review of this repository. Does not use a review.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      review_id: z.string().optional(),
      path: PATH_ARG,
    },
  },
  handle(async ({ review_id, path: dir }) => {
    const token = requireToken();
    // With an ID, the folder only matters for the files left out, so it may be outside a repository.
    const repo = review_id ? await repoAt(dir) : await openRepo(folder(dir));
    const root = repo?.root ?? null;
    const last = root ? getLastReview(root) : null;
    const id = review_id || last?.id;
    if (!id) throw new ReviewError("No Codzee review yet for this repository. Run $codzee:review first.");

    let review;
    if (last && last.id === id && last.status === "done") {
      review = last;
    } else {
      const r = await api.getReview(token, id);
      if (!r.ok) throw new ReviewError(r.message);
      review = r.value.status === "running" ? await waitForReview(token, id, TOOL_WAIT_MS) : r.value;
      const mine = last?.id === id;
      review = { ...review, id, scope: mine ? last.scope : undefined, leftOut: mine ? last.leftOut : [], leftOutLarge: mine ? last.leftOutLarge : [] };
      if (last && last.id === id) saveLastReview(root, { ...last, ...review });
    }
    const usage = await getUsage(token).catch(() => null);
    return reviewResult({ review, usageText: usageLine(usage), cached: false });
  })
);

await server.connect(new StdioServerTransport());
