import { type RtfCharacterStyle, rtfStyleFlag } from "./rtf.ts";

// Control words match as the RTF readers match them, so offsets from here line up with theirs.
// Ignored CR/LF stays inside a text token so wrapped names like FORM\r\nDROPDOWN match whole.
const RTF_FIELD_TOKEN =
  /[{}]|\\(?:([a-z]+)(-?\d+)? ?|[^])|[^{}\\\r\n ]+(?:[\r\n]+[^{}\\\r\n ]+)*/gi;
// Word stores this \ffres until someone picks an entry; the field then shows \ffdefres.
const RTF_UNSET_CHOICE = 25;
// Both readers print a starred character style's run, {\*\cs7 text}, a shape's text box under
// {\*\shpinst or {\*\do, and these named characters.
const RTF_KEPT_STARRED = /[\r\n]*\\(?:cs-?\d|(?:shpinst|do)(?![a-z]))/iy;
const RTF_SKIPPED_DESTINATION = /^(?:pict|object|sp|shprslt|comment|bkmkstart|bkmkend)$/;
const RTF_NAMED_CHARACTER = /^(?:e[mn]dash|bullet|[lr](?:dbl)?quote|e[mn]space|qmspace)$/;
const RTF_UNICODE_HEADER = /[\r\n]*\{[\r\n]*\\\*[\r\n]*\\ud(?![A-Za-z]|-?\d) ?/y;
const RTF_FORM_FIELD_KIND = /^FORM(?:CHECKBOX|DROPDOWN)$/i;

export interface RtfFormFieldFormat {
  deleted?: boolean | undefined;
  hiddenText?: boolean | undefined;
  styleDeleted?: boolean;
  styleHidden?: boolean;
  inheritedDeleted?: boolean;
  inheritedHidden?: boolean;
}

const isUnseen = (format: RtfFormFieldFormat) =>
  Boolean((format.deleted ?? format.styleDeleted) || (format.hiddenText ?? format.styleHidden));

// A drop-down form field keeps its choice in the instruction: \ffres indexes the {\*\ffl entry}
// groups. Given the offset after a \fldinst word, the returned function answers with the offset
// after the chosen entry's \ffl word, or nothing when the field caches result text to show instead.
// A check box (\fftype1) keeps its state in the same words; the answer for one is its mark.
export function rtfFormFieldChoices(
  source: string,
  characterStyles: Map<number, RtfCharacterStyle> = new Map(),
) {
  const token = new RegExp(RTF_FIELD_TOKEN);
  // An instruction is scanned once, however many \fldinst words it repeats.
  let scannedThrough = 0;
  // A \bin length that does not fit the document ends the scan; the reader reports it on arrival.
  const next = () => {
    const match = token.exec(source);
    if (match?.[1] !== "bin") return match;
    const length = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isSafeInteger(length) || length < 0 || length > source.length - token.lastIndex)
      return null;
    token.lastIndex += length;
    return match;
  };
  const unicodeBody = (start: number) => {
    token.lastIndex = start;
    if (next()?.[0] !== "{") return;
    let groupDepth = 1;
    for (let match; groupDepth > 0 && (match = next());) {
      if (match[0] === "{") groupDepth++;
      else if (match[0] === "}") groupDepth--;
    }
    if (groupDepth > 0) return;
    RTF_UNICODE_HEADER.lastIndex = token.lastIndex;
    return RTF_UNICODE_HEADER.test(source) ? RTF_UNICODE_HEADER.lastIndex : undefined;
  };
  const applyFormat = (format: RtfFormFieldFormat, match: RegExpExecArray): RtfFormFieldFormat => {
    const word = match[1];
    if (word === "plain") return {};
    if (word === "v" || word === "deleted") {
      const value = Number(match[2] ?? 1) !== 0;
      return word === "v" ? { ...format, hiddenText: value } : { ...format, deleted: value };
    }
    if (word === "cs" && match[2] !== undefined) {
      const id = Number(match[2]);
      return {
        ...format,
        styleHidden:
          rtfStyleFlag(characterStyles, id, "hiddenText") ?? Boolean(format.inheritedHidden),
        styleDeleted:
          rtfStyleFlag(characterStyles, id, "deleted") ?? Boolean(format.inheritedDeleted),
      };
    }
    return format;
  };

  return (
    instruction: number,
    fieldFormat: RtfFormFieldFormat = {},
    instructionFormat: RtfFormFieldFormat = fieldFormat,
  ): number | "☒" | "☐" | undefined => {
    if (instruction < scannedThrough) return;
    token.lastIndex = instruction;
    scannedThrough = source.length;
    const entries: number[] = [];
    let chosen: number | undefined;
    let byDefault = 0;
    let checkBox = false;
    let instructionHidden = false;
    let formFieldDepth: number | undefined;
    let format = instructionFormat;
    const formats: RtfFormFieldFormat[] = [];
    const enterFormat = () => {
      formats.push(format);
      format = {
        ...format,
        inheritedDeleted: Boolean(format.styleDeleted),
        inheritedHidden: Boolean(format.styleHidden),
      };
    };
    let depth = 1;
    for (let match; depth > 0 && (match = next());) {
      if (match[0] === "{") {
        depth++;
        enterFormat();
      } else if (match[0] === "}") {
        format = formats.pop() ?? fieldFormat;
        if (--depth < (formFieldDepth ?? 0)) formFieldDepth = undefined;
      } else if (match[1] === "formfield") formFieldDepth ??= depth;
      else if (match[1] === "ffl") entries.push(token.lastIndex);
      else if (match[1] === "fftype") {
        checkBox = match[2] === "1";
        if (isUnseen(format)) instructionHidden = true;
      } else if (match[1] === "ffres") {
        chosen = Number(match[2]);
        if (isUnseen(format)) instructionHidden = true;
      } else if (match[1] === "ffdefres") {
        byDefault = Number(match[2]);
        if (isUnseen(format)) instructionHidden = true;
      } else if (
        formFieldDepth === undefined &&
        match[1] === undefined &&
        isUnseen(format) &&
        RTF_FORM_FIELD_KIND.test(match[0].replaceAll(/[\r\n]/g, ""))
      )
        instructionHidden = true;
      else format = applyFormat(format, match);
    }
    if (depth > 0) return;
    scannedThrough = token.lastIndex;
    if (instructionHidden) return;
    const choice = chosen === undefined || chosen === RTF_UNSET_CHOICE ? byDefault : chosen;
    const shown = checkBox ? (choice ? "☒" : "☐") : entries[choice];
    if (shown === undefined) return;

    // The rest of the field is its result. Text there is what the field shows, unless it sits in
    // an ignorable destination such as a bookmark, in a picture, object or shape copy, which the
    // readers skip, or is hidden or deleted. Stopping at a nested field keeps the scans of a run
    // of fields linear.
    let ignoredFrom: number | undefined;
    for (let match; depth >= 0 && (match = next());) {
      if (match[0] === "{") {
        depth++;
        enterFormat();
      } else if (match[0] === "}") {
        format = formats.pop() ?? format;
        if (--depth < (ignoredFrom ?? 0)) ignoredFrom = undefined;
      } else if (match[0] === "\\*") {
        RTF_KEPT_STARRED.lastIndex = token.lastIndex;
        if (!RTF_KEPT_STARRED.test(source)) ignoredFrom ??= depth;
      } else if (RTF_SKIPPED_DESTINATION.test(match[1] ?? "")) ignoredFrom ??= depth;
      else if (match[1] === "fldinst") return;
      else if (match[1] === "upr" && ignoredFrom === undefined) {
        const start = token.lastIndex;
        const body = unicodeBody(start);
        if (body !== undefined) {
          depth++;
          enterFormat();
          token.lastIndex = body;
        } else token.lastIndex = start;
      } else if (
        match[1] === "plain" ||
        match[1] === "v" ||
        match[1] === "deleted" ||
        match[1] === "cs"
      )
        format = applyFormat(format, match);
      else if (
        ignoredFrom === undefined &&
        !isUnseen(format) &&
        (match[1] === undefined || match[1] === "u" || RTF_NAMED_CHARACTER.test(match[1]))
      )
        return;
    }
    return depth < 0 ? shown : undefined;
  };
}
