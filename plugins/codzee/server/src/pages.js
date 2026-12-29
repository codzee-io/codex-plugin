// Lays out a diff for Codex to read: each line carries its line number in the new version of
// the file (deleted lines have none), in pages small enough for one tool result.
// Codex cuts a tool result at about 40,000 bytes, counted after JSON escaping: stay well below.
const PAGE_BYTES = 24_000;
const MAX_LINE = 2_000;

const cut = (line) =>
  line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)} [line cut: ${line.length - MAX_LINE} more characters]` : line;

const bytes = (line) => Buffer.byteLength(JSON.stringify(line)); // its two quotes stand for the escaped newline

export function pagesOf(diff, pageBytes = PAGE_BYTES) {
  const pages = [];
  let page = [];
  let size = 0;
  let file = "";
  // Lines still to come in the current hunk; outside a hunk both are 0.
  let oldLeft = 0;
  let newLeft = 0;
  let number = 0;

  const add = (line) => {
    if (size > 0 && size + bytes(line) > pageBytes) {
      pages.push(page.join("\n"));
      page = [];
      size = 0;
      if (!line.startsWith("diff --git ")) {
        page.push(`(continued) ${cut(file)}`);
        size = bytes(page[0]);
      }
    }
    page.push(line);
    size += bytes(line);
  };
  const numbered = (n, line) => add(`${String(n).padStart(6)} ${cut(line)}`);

  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+")) {
        numbered(number++, line);
        newLeft--;
        continue;
      }
      if (line.startsWith("-")) {
        numbered("", line);
        oldLeft--;
        continue;
      }
      if (!line.startsWith("\\")) {
        numbered(number++, line);
        oldLeft--;
        newLeft--;
        continue;
      }
    }
    const hunk = line.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      number = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    } else if (line.startsWith("diff --git ")) {
      file = line.slice("diff --git ".length);
    }
    add(cut(line));
  }
  if (page.length > 0) pages.push(page.join("\n"));
  return pages;
}
