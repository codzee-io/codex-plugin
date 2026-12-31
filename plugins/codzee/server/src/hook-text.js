// What the prompt hook tells Codex, kept apart so tests can read it without running the hook.
//
// The findings come about a minute after Codex's answer: without a word in the answer, the user
// may think the task is over and leave. A hook message can't say it in time (the ChatGPT app
// shows hook messages only once the task's last hook has finished), so the prompt hook asks
// Codex to end its answer with this line. Codex adds the prompt hook's output to its context.
export const COMING_LINE = "Codzee is reviewing these changes now. The findings appear below in about a minute.";
export const COMING = `Codzee review on finish is on for this repository. If you create, change or delete any file of this repository in this task, end your final answer with this line, as it is: "${COMING_LINE}" If you change no file, don't write it.`;

// What it tells Codex on a $codzee:fix turn. The fix uses no review, but Codex has seen the line
// above after earlier tasks in the same chat, and without a word it may end the fix with it too.
export const FIXING = `This task is a Codzee fix: Codzee doesn't review it. Don't write "${COMING_LINE}", nor anything else that says a review is running.`;
