import type { ComposerContextId, ComposerContextKind } from "@t3tools/contracts/composerContext";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
} from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  isInsideMarkdownCode,
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerFileLinksToPlainText,
} from "@t3tools/shared/composerInlineTokens";
import { composerModelMentionsToPlainText } from "../composerModelMentions.ts";
import { pastedSecretReferenceFiles } from "../secretRequest.ts";
import {
  flanksPunctuation,
  inlineMarkdownClosingDelimiters,
  inlineMarkdownUnitMarks,
  RULE_LINE,
} from "./richText.ts";

export interface ComposerContextReference {
  kind: ComposerContextKind;
  contextId: string;
  label: string;
}

export function producerIdFromComposerContextId(
  kind: ComposerContextKind,
  contextId: string,
): string {
  const prefix = `${kind}_`;
  return contextId.startsWith(prefix) ? contextId.slice(prefix.length) : contextId;
}

export function formatInlineContextReference(reference: ComposerContextReference): string {
  return formatComposerContextReference({
    kind: reference.kind,
    contextId: reference.contextId as ComposerContextId,
    label: reference.label,
  });
}

/** A later attachment's chip marks the insertion point even after the editor has remounted. */
export function firstLaterAttachmentPosition(prompt: string, ids: ReadonlySet<string>) {
  if (ids.size === 0) return undefined;
  const contextIds = new Set(
    [...ids].flatMap((id) => [
      toKindScopedComposerContextId("file", id),
      toKindScopedComposerContextId("image", id),
    ]),
  );
  return collectComposerContextReferences(prompt).find(({ contextId }) => contextIds.has(contextId))
    ?.start;
}

export function collectInlineContextIds(prompt: string): string[] {
  return Array.from(
    new Set(collectComposerContextReferences(prompt).map((occurrence) => occurrence.contextId)),
  );
}

export function stripInlineContextReferences(prompt: string): string {
  return replaceComposerContextReferences(prompt, () => "");
}

const HIDDEN_MODEL_PREFIX = "model\u0000:";

/** The first line of an unsent prompt, with its chips as plain text; empty without any text. */
export function draftPromptPreview(
  prompt: string,
  labelFor: Parameters<typeof replaceComposerContextReferences>[1],
): string {
  const firstLine = (text: string) => text.trim().split("\n", 1)[0] ?? "";
  // Only the user's own text names models: chip labels hide `model:` from the scan, and quotes expand after it.
  const prose = replaceComposerContextReferences(prompt, (reference) =>
    labelFor(reference).replaceAll("model:", HIDDEN_MODEL_PREFIX),
  );
  return firstLine(
    assistantCitationsToPlainText(
      composerModelMentionsToPlainText(
        firstLine(composerFileLinksToPlainText(prose)),
        (_source, { model }) => model,
      ).replaceAll(HIDDEN_MODEL_PREFIX, "model:"),
    ),
  );
}

const FENCE_LINE = /^[ \t>]*(?:`{3,}|~{3,})[ \t\r]*$/;
const STYLED_DELIMITER = /[*~`]/;

export function leadingBoundary(prompt: string, start: number): "" | " " | "\n" {
  // Text after a closing fence on its line keeps the code block open and swallows the chip.
  const lineStart = prompt.lastIndexOf("\n", start - 1) + 1;
  const line = prompt.slice(lineStart, start);
  if (FENCE_LINE.test(line)) {
    // A closing fence's code range also covers its trailing whitespace.
    const fenceEnd = start + prompt.slice(start).search(/[^ \t\r]|$/);
    if (!isInsideMarkdownCode(prompt, fenceEnd)) return "\n";
  }
  // The empty line drawn below a last-line divider is not in the prompt, so its caret sits here.
  if (start === prompt.length && RULE_LINE.test(line) && !isInsideMarkdownCode(prompt, start)) {
    return "\n";
  }
  const prev = prompt[start - 1] ?? " ";
  if (/\s/.test(prev)) return "";
  if (STYLED_DELIMITER.test(prev)) {
    const lineEnd = prompt.indexOf("\n", start);
    const marks = inlineMarkdownUnitMarks(
      prompt.slice(lineStart, lineEnd === -1 ? undefined : lineEnd),
    );
    const at = start - lineStart;
    if (marks[at - 1] === null && marks[at]?.length) {
      let before = at - 1;
      while (before >= 0 && marks[before] === null) before -= 1;
      const outer = marks[before] ?? [];
      // A reference starts with punctuation, so the run stays an opener only after the same flanking.
      const beforeUnits = prompt.slice(lineStart + Math.max(0, before - 1), lineStart + before + 1);
      if (
        flanksPunctuation(Array.from(beforeUnits).at(-1) ?? "") &&
        marks[at].some((mark) => !outer.includes(mark)) &&
        !isInsideMarkdownCode(prompt, lineStart)
      ) {
        return "";
      }
    }
  }
  return " ";
}

// Replace inline chips with punctuation-preserving placeholders (`![x](y)` / `[x](y)`, never
// `\uFFFC`) so delimiters inside labels or URLs cannot perturb Markdown flanking on either side.
function maskInlineChips(text: string): string {
  if (!text.includes("](") && !text.includes("never print it)")) return text;
  const scanned = `${text} `;
  const references = collectComposerContextReferences(scanned);
  const tokens: Array<{ start: number; end: number; replacement: string }> = [
    ...references.map((reference) => ({
      start: reference.start,
      end: reference.end,
      replacement: reference.image ? "![x](y)" : "[x](y)",
    })),
    ...collectAssistantCitations(scanned).map((citation) => ({
      start: citation.start,
      end: citation.end,
      replacement: "[x](y)",
    })),
    ...collectComposerInlineTokens(scanned, { contextReferences: references })
      .filter((token) => token.type === "mention" && token.source.startsWith("["))
      .map((token) => ({
        start: token.start,
        end: token.end,
        replacement: "[x](y)",
      })),
    ...pastedSecretReferenceFiles(scanned).map((secret) => ({
      start: secret.start,
      end: secret.end,
      replacement: "x(y)",
    })),
  ];
  if (tokens.length === 0) return text;
  tokens.sort((left, right) => left.start - right.start || right.end - left.end);
  let masked = "";
  let cursor = 0;
  for (const token of tokens) {
    if (token.start < cursor || token.end > text.length) continue;
    masked += `${text.slice(cursor, token.start)}${token.replacement}`;
    cursor = token.end;
  }
  return `${masked}${text.slice(cursor)}`;
}

export function trailingBoundary(
  prompt: string,
  end: number,
  options?: { code?: boolean; start?: number; replacement?: string },
) {
  const delimiter = prompt[end] ?? "";
  if (!STYLED_DELIMITER.test(delimiter) || (delimiter === "`" && options?.code === false))
    return " ";
  const start =
    options?.start === undefined ? end : Math.max(0, Math.min(end, Math.floor(options.start)));
  const before = prompt.slice(0, start);
  const after = prompt.slice(end);
  const beforeLineStart = before.lastIndexOf("\n") + 1;
  const afterLineEnd = after.indexOf("\n");
  const maskedBeforeLine = maskInlineChips(before.slice(beforeLineStart));
  const maskedReplacement = maskInlineChips(options?.replacement ?? "[x](y)");
  const maskedAfterLine = maskInlineChips(
    afterLineEnd === -1 ? after : after.slice(0, afterLineEnd),
  );
  const replacementBreak = maskedReplacement.lastIndexOf("\n");
  const lineBeforeEnd =
    replacementBreak === -1
      ? `${maskedBeforeLine}${maskedReplacement}`
      : maskedReplacement.slice(replacementBreak + 1);
  const line = `${lineBeforeEnd}${maskedAfterLine}`;
  if (!inlineMarkdownClosingDelimiters(line).has(lineBeforeEnd.length)) return " ";
  const nextPrompt = `${before.slice(0, beforeLineStart)}${maskedBeforeLine}${maskedReplacement}${maskedAfterLine}${afterLineEnd === -1 ? "" : after.slice(afterLineEnd)}`;
  const nextLineStart =
    replacementBreak === -1
      ? beforeLineStart
      : beforeLineStart + maskedBeforeLine.length + replacementBreak + 1;
  return isInsideMarkdownCode(nextPrompt, nextLineStart) ? " " : "";
}

export function inlineContextReferenceReplacement(
  prompt: string,
  selection: { start: number; end: number },
  references: ReadonlyArray<ComposerContextReference>,
): { start: number; end: number; text: string } {
  const start = Math.max(0, Math.min(prompt.length, Math.floor(selection.start)));
  const end = Math.max(start, Math.min(prompt.length, Math.floor(selection.end)));
  const replacement = `${leadingBoundary(prompt, start)}${references.map(formatInlineContextReference).join(" ")}`;
  return {
    start,
    end: prompt[end] === " " ? end + 1 : end,
    text: `${replacement}${trailingBoundary(prompt, end, { start, replacement })}`,
  };
}

export function insertInlineContextReference(
  prompt: string,
  cursorInput: number,
  reference: ComposerContextReference,
): { prompt: string; cursor: number } {
  const edit = inlineContextReferenceReplacement(prompt, { start: cursorInput, end: cursorInput }, [
    reference,
  ]);
  return {
    prompt: `${prompt.slice(0, edit.start)}${edit.text}${prompt.slice(edit.end)}`,
    cursor: edit.start + edit.text.length,
  };
}

export function appendInlineContextReference(
  prompt: string,
  reference: ComposerContextReference,
): string {
  return insertInlineContextReference(prompt, prompt.length, reference).prompt;
}

export function removeInlineContextReference(
  prompt: string,
  contextId: string | ReadonlySet<string>,
): { prompt: string; cursor: number } {
  const occurrences = collectComposerContextReferences(prompt).filter((candidate) =>
    typeof contextId === "string"
      ? candidate.contextId === contextId
      : contextId.has(candidate.contextId),
  );
  if (occurrences.length === 0) return { prompt, cursor: prompt.length };
  let result = prompt;
  let cursor = prompt.length;
  for (const occurrence of occurrences.reverse()) {
    let { start, end } = occurrence;
    if (result[end] === " ") end += 1;
    else if (result[start - 1] === " ") start -= 1;
    result = `${result.slice(0, start)}${result.slice(end)}`;
    cursor = start;
  }
  if (cursor >= result.length) {
    result = result.trimEnd();
    cursor = result.length;
  }
  return { prompt: result, cursor };
}

export function ensureInlineContextReferences(
  prompt: string,
  references: ReadonlyArray<ComposerContextReference>,
  laterAttachmentIds?: ReadonlySet<string>,
): string {
  const referenced = new Set(collectInlineContextIds(prompt));
  let cursor = laterAttachmentIds
    ? (firstLaterAttachmentPosition(prompt, laterAttachmentIds) ?? prompt.length)
    : prompt.length;
  let result = prompt;
  for (const reference of references) {
    if (referenced.has(reference.contextId)) continue;
    referenced.add(reference.contextId);
    const inserted = insertInlineContextReference(result, cursor, reference);
    result = inserted.prompt;
    cursor = inserted.cursor;
  }
  return result;
}
