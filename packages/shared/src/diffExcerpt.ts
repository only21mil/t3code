export interface DiffExcerptLine {
  readonly change: "context" | "add" | "delete";
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  /** Where the row sits on each side, including the side it does not consume. */
  readonly oldPosition: number;
  readonly newPosition: number;
  readonly content: string;
}

export const DIFF_EXCERPT_TRUNCATION_MARKER = "\n… truncated …";

export function diffChangeMarker(change: DiffExcerptLine["change"]): string {
  if (change === "add") return "+";
  if (change === "delete") return "-";
  return " ";
}

export interface FindDiffExcerptOptions {
  /** When true, the comparison base blob changed, so saved old-side coordinates are stale. */
  readonly baseChanged?: boolean;
  /** Saved index of the first quoted addition within its contiguous insertion run. */
  readonly insertionOffset?: number;
}

export function diffBaseObjectIdChanged(
  savedBaseObjectId: string | undefined,
  currentBaseObjectId: string | undefined,
): boolean {
  return (
    savedBaseObjectId !== undefined &&
    currentBaseObjectId !== undefined &&
    savedBaseObjectId !== currentBaseObjectId
  );
}

/** Index of an added line within the consecutive additions at its insertion point. */
export function diffInsertionOffset(
  lines: ReadonlyArray<Pick<DiffExcerptLine, "change" | "oldPosition">>,
  startIndex: number,
): number | undefined {
  const start = lines[startIndex];
  if (start?.change !== "add") return undefined;
  let offset = 0;
  for (let index = startIndex - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (line.change !== "add" || line.oldPosition !== start.oldPosition) break;
    offset += 1;
  }
  return offset;
}

/**
 * Finds the quoted rows at their original file line, then the copy nearest `nearIndex`.
 * Returns null when the quoted rows are gone.
 * A truncated excerpt holds only the first of the `expectedLineCount` rows it stands for, so the
 * match extends to that count, and copies with room for all of them win.
 */
export function findDiffExcerpt(
  lines: ReadonlyArray<
    Pick<DiffExcerptLine, "change" | "content"> &
      Partial<
        Pick<DiffExcerptLine, "oldLineNumber" | "newLineNumber" | "oldPosition" | "newPosition">
      >
  >,
  excerpt: string,
  nearIndex: number,
  expectedLineCount?: number,
  options?: FindDiffExcerptOptions,
): { startIndex: number; endIndex: number } | null {
  const truncated = excerpt.endsWith(DIFF_EXCERPT_TRUNCATION_MARKER);
  const body = truncated ? excerpt.slice(0, -DIFF_EXCERPT_TRUNCATION_MARKER.length) : excerpt;
  const rawLines = body.split("\n");
  // The cut can fall after a newline or inside a hunk header, leaving no partial row to match.
  const cutBetweenRows = truncated && /^(@|$)/.test(rawLines.at(-1)!);
  if (cutBetweenRows) rawLines.pop();
  const quoted = rawLines.filter((line) => !line.startsWith("@@"));
  if (quoted.length === 0) return null;
  const contents = quoted.map((line) => line.slice(1));
  const partialIndex = truncated && !cutBetweenRows ? quoted.length - 1 : -1;
  const matchesAt = (index: number) => {
    for (let offset = 0; offset < quoted.length; offset += 1) {
      const line = lines[index + offset];
      if (line === undefined || diffChangeMarker(line.change) !== quoted[offset]![0]) return false;
      const content = contents[offset]!;
      if (offset === partialIndex) return line.content.startsWith(content);
      if (line.content !== content) return false;
    }
    return true;
  };
  const span = truncated ? Math.max(quoted.length, expectedLineCount ?? 0) : quoted.length;
  const fitsSpan = (index: number) => index + span <= lines.length;
  const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@\n([-+ ])/.exec(excerpt);
  if (header) {
    const baseChanged = options?.baseChanged === true;
    const insertionOffset = options?.insertionOffset;
    const atLine = (side: "oldLineNumber" | "newLineNumber", number: number) => {
      const index =
        lines[nearIndex]?.[side] === number
          ? nearIndex
          : lines.findIndex((line) => line[side] === number);
      return index >= 0 && fitsSpan(index) && matchesAt(index) ? index : null;
    };
    const nearestMatching = (predicate: (index: number) => boolean) => {
      let best = -1;
      for (let index = 0; fitsSpan(index); index += 1) {
        if (!predicate(index) || !matchesAt(index)) continue;
        if (best < 0 || Math.abs(index - nearIndex) < Math.abs(best - nearIndex)) best = index;
      }
      return best >= 0 ? best : null;
    };
    const atInsertionOffset = (position: number, offset: number) => {
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!;
        if (line.change !== "add" || line.oldPosition !== position) continue;
        let runEnd = index + 1;
        while (
          runEnd < lines.length &&
          lines[runEnd]!.change === "add" &&
          lines[runEnd]!.oldPosition === position
        ) {
          runEnd += 1;
        }
        const candidate = index + offset;
        if (candidate < runEnd && fitsSpan(candidate) && matchesAt(candidate)) {
          return candidate;
        }
        index = runEnd - 1;
      }
      return null;
    };
    const uniqueInsertion = (position: number) => {
      let found: number | null = null;
      for (let index = 0; fitsSpan(index); index += 1) {
        if (lines[index]!.oldPosition !== position || !matchesAt(index)) continue;
        if (found !== null) return null;
        found = index;
      }
      return found;
    };
    const hasInsertionAt = (position: number) => {
      for (let index = 0; fitsSpan(index); index += 1) {
        if (lines[index]!.oldPosition === position && matchesAt(index)) return true;
      }
      return false;
    };
    const hasSingleInsertionPosition = () => {
      let seen: number | undefined;
      for (let index = 0; fitsSpan(index); index += 1) {
        if (!matchesAt(index)) continue;
        const oldPosition = lines[index]!.oldPosition;
        if (oldPosition === undefined) return false;
        if (seen === undefined) seen = oldPosition;
        else if (seen !== oldPosition) return false;
      }
      return seen !== undefined;
    };
    const [, oldStart, oldCount, newStart, newCount, marker] = header;
    if (baseChanged) {
      if (marker === "-") {
        const newPosition = Number(newStart) + (newCount === "0" ? 1 : 0);
        const atNew = nearestMatching((index) => lines[index]!.newPosition === newPosition);
        if (atNew !== null) return { startIndex: atNew, endIndex: atNew + span - 1 };
      } else {
        const atNew = atLine("newLineNumber", Number(newStart));
        if (atNew !== null) return { startIndex: atNew, endIndex: atNew + span - 1 };
      }
    } else {
      const savedLine = marker === "-" ? null : atLine("newLineNumber", Number(newStart));
      // A zero-length old range names the line before the insertion. Repeated additions
      // at that same position use their insertion offset (or new line for legacy comments).
      const position = Number(oldStart) + (oldCount === "0" ? 1 : 0);
      const atInsertion = () => {
        if (insertionOffset !== undefined) {
          const atOffset = atInsertionOffset(position, insertionOffset);
          if (atOffset !== null) return atOffset;
        } else if (savedLine !== null && lines[savedLine]!.oldPosition === position) {
          // Pre-upgrade comments lack insertionOffset; keep an exact line match at the same
          // insertion point even if preceding rows disappeared and shifted the diff index.
          return savedLine;
        }
        const unique = uniqueInsertion(position);
        if (unique !== null) return unique;
        if (savedLine !== null && lines[savedLine]!.oldPosition === undefined) return savedLine;
        // When a comment came from an empty old file (@@ -0,0), prepending deletions shifts
        // oldPosition uniformly while keeping the new line numbers intact.
        if (
          oldStart === "0" &&
          oldCount === "0" &&
          savedLine !== null &&
          !hasInsertionAt(position) &&
          hasSingleInsertionPosition()
        ) {
          return savedLine;
        }
        return null;
      };
      const original =
        marker === "+" ? atInsertion() : (atLine("oldLineNumber", Number(oldStart)) ?? savedLine);
      if (original !== null) return { startIndex: original, endIndex: original + span - 1 };
    }
  }
  let match = nearIndex >= 0 && fitsSpan(nearIndex) && matchesAt(nearIndex) ? nearIndex : -1;
  for (let index = 0; match !== nearIndex && index + quoted.length <= lines.length; index += 1) {
    if (match >= 0 && fitsSpan(match) && !fitsSpan(index)) break;
    if (!matchesAt(index)) continue;
    if (match < 0 || Math.abs(index - nearIndex) < Math.abs(match - nearIndex)) match = index;
    // Later copies are farther away and have less room for the span.
    if (index >= nearIndex) break;
  }
  return match < 0
    ? null
    : { startIndex: match, endIndex: Math.min(match + span, lines.length) - 1 };
}

interface DiffExcerptMatch {
  readonly startIndex: number;
  readonly endIndex: number;
}

const rowsExcerptCache = new WeakMap<
  ReadonlyArray<object>,
  { readonly lines: ReadonlyArray<object>; readonly found: Map<string, DiffExcerptMatch | null> }
>();

/**
 * `findDiffExcerpt` over a rendered file's line rows. Rendering and draft relocation hold the same
 * rows after a refresh, so each quote, a miss included, is searched once per rows array.
 */
export function findDiffExcerptInRows<Line extends DiffExcerptLine & { readonly kind: "line" }>(
  rows: ReadonlyArray<Line | { readonly kind: "hunk" }>,
  excerpt: string,
  nearIndex: number,
  expectedLineCount?: number,
  options?: FindDiffExcerptOptions,
): { readonly lines: ReadonlyArray<Line>; readonly found: DiffExcerptMatch | null } {
  let entry = rowsExcerptCache.get(rows);
  if (!entry) {
    entry = { lines: rows.filter((row): row is Line => row.kind === "line"), found: new Map() };
    rowsExcerptCache.set(rows, entry);
  }
  const lines = entry.lines as ReadonlyArray<Line>;
  const key = `${nearIndex}\n${expectedLineCount ?? ""}\n${options?.baseChanged ? 1 : 0}\n${options?.insertionOffset ?? ""}\n${excerpt}`;
  let found = entry.found.get(key);
  if (found === undefined) {
    found = findDiffExcerpt(lines, excerpt, nearIndex, expectedLineCount, options);
    entry.found.set(key, found);
  }
  return { lines, found };
}

function diffRange(
  lines: ReadonlyArray<DiffExcerptLine>,
  side: "old" | "new",
): { start: number; count: number } {
  const [numberKey, positionKey] =
    side === "old"
      ? (["oldLineNumber", "oldPosition"] as const)
      : (["newLineNumber", "newPosition"] as const);
  const count = lines.filter((line) => line[numberKey] !== null).length;
  const position = lines[0]?.[positionKey] ?? 1;
  // A side with no lines names the line before the change, as unified diffs do.
  return { start: count === 0 ? position - 1 : position, count };
}

/**
 * Formats selected diff rows as a unified diff. A selection can span hunks whose gap is not
 * loaded, so each run of consecutive lines gets its own header to keep the line numbers.
 */
export function formatDiffExcerpt(lines: ReadonlyArray<DiffExcerptLine>): string {
  const runs: DiffExcerptLine[][] = [];
  let previous: DiffExcerptLine | undefined;
  for (const line of lines) {
    const run = runs.at(-1);
    if (
      !run ||
      !previous ||
      line.oldPosition !== previous.oldPosition + (previous.oldLineNumber === null ? 0 : 1) ||
      line.newPosition !== previous.newPosition + (previous.newLineNumber === null ? 0 : 1)
    ) {
      runs.push([line]);
    } else {
      run.push(line);
    }
    previous = line;
  }
  return runs
    .flatMap((run) => {
      const oldRange = diffRange(run, "old");
      const newRange = diffRange(run, "new");
      return [
        `@@ -${oldRange.start},${oldRange.count} +${newRange.start},${newRange.count} @@`,
        ...run.map((line) => `${diffChangeMarker(line.change)}${line.content}`),
      ];
    })
    .join("\n");
}
