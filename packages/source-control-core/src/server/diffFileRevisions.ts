import { cutLineNote } from "@t3tools/shared/diffCutLines";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

const ENTRY = "diff --git ";
const QUOTE = '"';

interface Entry {
  oldPath: string | null;
  newPath: string | null;
  deleted: boolean;
  revision: string | null;
  /** After the first hunk, content can resemble file headers. */
  inBody: boolean;
}

function quotedEnd(rest: string): number {
  for (let at = 1; at < rest.length; at += 1) {
    const char = rest.charAt(at);
    if (char === "\\") {
      at += 1;
      continue;
    }
    if (char === QUOTE) return at;
  }
  return -1;
}

/** Git terminates names with a literal tab and escapes tabs within names. */
function sidePath(rest: string, prefix: string): string | null {
  const tab = rest.indexOf("\t");
  const token = tab === -1 ? rest : rest.slice(0, tab);
  if (token === "/dev/null") return null;
  const path = unquoteGitPatchPath(token);
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function headerSide(token: string, prefix: string): string | null {
  const path = unquoteGitPatchPath(token);
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** Match equal sides for ambiguous unquoted paths; renames state paths separately. */
function headerPaths(rest: string): readonly [string | null, string | null] {
  if (rest.startsWith(QUOTE)) {
    const end = quotedEnd(rest);
    if (end === -1 || rest.charAt(end + 1) !== " ") return [null, null];
    return [headerSide(rest.slice(0, end + 1), "a/"), headerSide(rest.slice(end + 2), "b/")];
  }
  if (rest.endsWith(QUOTE)) {
    const opens = rest.indexOf(QUOTE);
    if (opens < 1 || rest.charAt(opens - 1) !== " ") return [null, null];
    return [headerSide(rest.slice(0, opens - 1), "a/"), headerSide(rest.slice(opens), "b/")];
  }
  if (!rest.startsWith("a/")) return [null, null];
  const splits: Array<number> = [];
  for (let at = rest.indexOf(" b/"); at !== -1; at = rest.indexOf(" b/", at + 1)) splits.push(at);
  const chosen =
    splits.find((at) => rest.slice(2, at) === rest.slice(at + 3)) ??
    (splits.length === 1 ? splits[0] : undefined);
  return chosen === undefined ? [null, null] : [rest.slice(2, chosen), rest.slice(chosen + 3)];
}

function headRevision(rest: string): string | null {
  const gap = rest.indexOf("..");
  if (gap === -1) return null;
  const after = rest.slice(gap + 2);
  const end = after.indexOf(" ");
  const head = end === -1 ? after : after.slice(0, end);
  return head.length === 0 ? null : head;
}

function parseEntries(patch: string): ReadonlyArray<Omit<Entry, "inBody">> {
  const entries: Array<Omit<Entry, "inBody">> = [];
  let entry: Entry | null = null;

  const close = () => {
    if (entry === null) return;
    const { inBody: _inBody, ...closed } = entry;
    entries.push(closed);
    entry = null;
  };

  for (const line of patch.split("\n")) {
    if (line.startsWith(ENTRY)) {
      close();
      const [oldPath, newPath] = headerPaths(line.slice(ENTRY.length));
      entry = { oldPath, newPath, deleted: false, revision: null, inBody: false };
      continue;
    }
    if (entry === null || entry.inBody) continue;
    if (line.startsWith("@@")) {
      entry.inBody = true;
    } else if (line.startsWith("index ")) {
      entry.revision = headRevision(line.slice("index ".length));
    } else if (line.startsWith("deleted file mode")) {
      entry.deleted = true;
    } else if (line.startsWith("copy from ")) {
      entry.oldPath = unquoteGitPatchPath(line.slice("copy from ".length));
    } else if (line.startsWith("copy to ")) {
      entry.newPath = unquoteGitPatchPath(line.slice("copy to ".length));
    } else if (line.startsWith("rename from ")) {
      entry.oldPath = unquoteGitPatchPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      entry.newPath = unquoteGitPatchPath(line.slice("rename to ".length));
    } else if (line.startsWith("--- ")) {
      entry.oldPath = sidePath(line.slice(4), "a/");
    } else if (line.startsWith("+++ ")) {
      const side = sidePath(line.slice(4), "b/");
      entry.newPath = side;
      if (side === null) entry.deleted = true;
    }
  }
  close();
  return entries;
}

/** Head blob IDs by head path (old path for deletions); omit files without index lines. */
export function parseDiffFileRevisions(patch: string): ReadonlyMap<string, string> {
  const revisions = new Map<string, string>();
  for (const entry of parseEntries(patch)) {
    const path = entry.deleted ? entry.oldPath : (entry.newPath ?? entry.oldPath);
    if (path !== null && path.length > 0 && entry.revision !== null) {
      revisions.set(path, entry.revision);
    }
  }
  return revisions;
}

export function parseDiffFilePaths(
  patch: string,
): ReadonlyArray<{ readonly oldPath: string | null; readonly newPath: string | null }> {
  return parseEntries(patch).flatMap(({ oldPath, newPath }) =>
    (oldPath ?? newPath) === null ? [] : [{ oldPath, newPath }],
  );
}

function nextEntry(patch: string, from: number): number {
  const at = patch.indexOf(`\n${ENTRY}`, from);
  return at === -1 ? -1 : at + 1;
}

function parseSectionHeader(section: string): Omit<Entry, "inBody"> | null {
  if (!section.startsWith(ENTRY)) return null;
  let entry: Entry | null = null;
  let lineStart = 0;
  while (lineStart < section.length) {
    const lineEnd = section.indexOf("\n", lineStart);
    const rawLine = lineEnd === -1 ? section.slice(lineStart) : section.slice(lineStart, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (entry === null) {
      const [oldPath, newPath] = headerPaths(line.slice(ENTRY.length));
      entry = { oldPath, newPath, deleted: false, revision: null, inBody: false };
    } else if (
      line.startsWith("@@") ||
      line.startsWith("Binary files ") ||
      line === "GIT binary patch"
    ) {
      break;
    } else if (line.startsWith("index ")) {
      entry.revision = headRevision(line.slice("index ".length));
    } else if (line.startsWith("deleted file mode")) {
      entry.deleted = true;
    } else if (line.startsWith("copy from ")) {
      entry.oldPath = unquoteGitPatchPath(line.slice("copy from ".length));
    } else if (line.startsWith("copy to ")) {
      entry.newPath = unquoteGitPatchPath(line.slice("copy to ".length));
    } else if (line.startsWith("rename from ")) {
      entry.oldPath = unquoteGitPatchPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      entry.newPath = unquoteGitPatchPath(line.slice("rename to ".length));
    } else if (line.startsWith("--- ")) {
      entry.oldPath = sidePath(line.slice(4), "a/");
    } else if (line.startsWith("+++ ")) {
      const side = sidePath(line.slice(4), "b/");
      entry.newPath = side;
      if (side === null) entry.deleted = true;
    }
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }
  if (entry === null) return null;
  const { inBody: _inBody, ...closed } = entry;
  return closed;
}

function entryReviewPath(entry: Omit<Entry, "inBody">): string | null {
  return entry.deleted ? (entry.oldPath ?? entry.newPath) : (entry.newPath ?? entry.oldPath);
}

/** Splits a multi-file git patch into exact per-file sections and any leading preamble. */
export function splitDiffFileSections(patch: string) {
  const first = patch.startsWith(ENTRY) ? 0 : nextEntry(patch, 0);
  if (first === -1) {
    return {
      preamble: patch,
      sections: [] as ReadonlyArray<{
        readonly oldPath: string | null;
        readonly newPath: string | null;
        readonly path: string | null;
        readonly section: string;
      }>,
    };
  }
  const preamble = patch.slice(0, first);
  const sections: Array<{
    readonly oldPath: string | null;
    readonly newPath: string | null;
    readonly path: string | null;
    readonly section: string;
  }> = [];
  let start = first;
  while (start !== -1) {
    const end = nextEntry(patch, start);
    const section = end === -1 ? patch.slice(start) : patch.slice(start, end);
    const entry = parseSectionHeader(section);
    sections.push({
      oldPath: entry?.oldPath ?? null,
      newPath: entry?.newPath ?? null,
      path: entry === null ? null : entryReviewPath(entry),
      section,
    });
    start = end;
  }
  return { preamble, sections };
}

/** Joins split sections back into a patch without letting a missing trailing newline merge headers. */
export function joinDiffFileSections(sections: ReadonlyArray<string>, preamble = ""): string {
  let result = preamble;
  for (const section of sections) {
    if (result.length > 0 && !result.endsWith("\n")) result += "\n";
    result += section;
  }
  return result;
}

/** The one file's section of a multi-file patch, or null when no section names `path`. */
export function diffFileSection(patch: string, path: string): string | null {
  let start = patch.startsWith(ENTRY) ? 0 : nextEntry(patch, 0);
  while (start !== -1) {
    const end = nextEntry(patch, start);
    const section = end === -1 ? patch.slice(start) : patch.slice(start, end);
    const entry = parseSectionHeader(section);
    if (entry !== null && entryReviewPath(entry) === path) return section;
    start = end;
  }
  return null;
}

/** Cuts hunk lines past `maxLength` and says how much was cut; headers stay whole. */
export function truncateLongDiffLines(patch: string, maxLength: number): string {
  // Jump across groups of short lines without allocating a string per line.
  if (Number.isSafeInteger(maxLength) && maxLength >= 0) {
    let start = 0;
    while (start + maxLength + 1 < patch.length) {
      const newline = patch.lastIndexOf("\n", start + maxLength + 1);
      if (newline < start) break;
      start = newline + 1;
    }
    if (patch.length - start <= maxLength + 1) return patch;
  }
  let inBody = false;
  return patch
    .split("\n")
    .map((line) => {
      if (line.startsWith(ENTRY)) inBody = false;
      else if (line.startsWith("@@")) inBody = true;
      const contentEnd = line.endsWith("\r") ? line.length - 1 : line.length;
      if (!inBody || contentEnd <= maxLength + 1) return line;
      let end = maxLength + 1;
      if ((line.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1;
      return `${line.slice(0, end)}${cutLineNote(contentEnd - end)}${line.slice(contentEnd)}`;
    })
    .join("\n");
}
