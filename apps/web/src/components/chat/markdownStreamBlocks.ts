import { githubHeadingSlug } from "./markdownFragments";

// Footnotes, raw HTML, container directives and display math can tie blocks together.
const DOCUMENT_WIDE_SYNTAX = /^ {0,3}(?:<[A-Za-z!?/]|:::|\$\$|\\\[)|\[\^/m;
// Link definitions apply document-wide, even inside quotes or list items and with multiline labels.
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_PATTERN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
// Raw HTML that closes or scopes a paragraph in wordsHast can stay open past the next blank line.
const UNCLOSED_HTML_PATTERN =
  /<(?:address|applet|article|aside|blockquote|button|caption|center|d[dlt]|details|dialog|dir|div|fieldset|fig(?:caption|ure)|footer|form|h[1-6]|header|hgroup|hr|li|listing|main|marquee|menu|nav|object|ol|p|plaintext|pre|search|section|summary|t[dh]|table|template|ul|xmp)(?![\w:-])/i;
// A complete tag shaped like wordsHast's TAG, so it may span lines; groups are name and attributes.
const HTML_TAG_PATTERN =
  /<([A-Za-z][\w:-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g;
// Line indents and `>` markers, so a tag that continues on a quoted line still matches.
const LINE_INDENT_PATTERN = /^[ \t>]*/gm;
const htmlMatches = (html: string) => {
  if (UNCLOSED_HTML_PATTERN.test(html)) return true;
  // An `id` joins the heading ids numbered across the whole text, and a bare `<a>` is a link only
  // when a later `</a>` closes it.
  for (const [, name, attributes] of html.matchAll(HTML_TAG_PATTERN)) {
    if (attributes ? /\sid\s*=/i.test(attributes) : name === "a" || name === "A") return true;
  }
  return false;
};
// A deeply indented `>` may close a tag rather than open a quote, and the lines may be separate
// blocks whose code spans never pair, so any reading that leaves the HTML keeps the text whole.
const paragraphNeedsWholeDocument = (paragraph: string) =>
  [paragraph, paragraph.replace(LINE_INDENT_PATTERN, "")].some(
    (html) =>
      htmlMatches(html) &&
      (htmlMatches(stripCodeSpans(html)) ||
        htmlMatches(html.split("\n").map(stripCodeSpans).join("\n"))),
  );
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// After a blank line these still continue the previous block: a list item or indented content.
const CONTINUATION_PATTERN = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
// Claude insight fences render as one callout, so they stay in one block until the closing rule.
const INSIGHT_OPEN_PATTERN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSE_PATTERN = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;
// An ATX heading, also inside a list item or blockquote; group 1 is its text.
const ATX_HEADING_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
// Setext headings may span a paragraph and containers, so leave their parsing to the renderer.
const SETEXT_UNDERLINE_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(?:=+|-+)[ \t]*$/;

// Pairs a paragraph's backtick runs as CommonMark does, ignoring HTML: a backslash escapes a
// backtick only outside a code span. A length that found no closer never will, so it scans once.
function stripCodeSpans(markdown: string): string {
  const unclosed = new Set<number>();
  const token = /\\[\s\S]|`+/g;
  let result = "";
  let start = 0;
  for (let match = token.exec(markdown); match; match = token.exec(markdown)) {
    const length = match[0].length;
    if (match[0][0] !== "`" || unclosed.has(length)) continue;
    const closer = /`+/g;
    closer.lastIndex = token.lastIndex;
    let close = closer.exec(markdown);
    while (close && close[0].length !== length) close = closer.exec(markdown);
    if (!close) {
      unclosed.add(length);
      continue;
    }
    result += markdown.slice(start, match.index);
    start = token.lastIndex = closer.lastIndex;
  }
  return result + markdown.slice(start);
}

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it
 * would inside the whole text. Returns null when the text uses syntax that spans blocks, such as
 * headings with the same slug, whose ids are numbered across the whole text.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  // remark-parse strips a leading BOM before recognizing the first heading.
  if (
    text.startsWith("\ufeff") ||
    text.includes("\r") ||
    DOCUMENT_WIDE_SYNTAX.test(text) ||
    REFERENCE_DEFINITION_PATTERN.test(text)
  )
    return null;
  const blocks: string[] = [];
  let blockStart = 0;
  let lineStart = 0;
  let fence: string | null = null;
  let fenceIndent = 0;
  let afterBlankLine = false;
  let insightIndent: string | null = null;
  let paragraph = "";
  const headingKeys = new Set<string>();
  const needsWholeHeading = (headingText: string | undefined) => {
    if (headingText === undefined) return false;
    // Inline syntax and path/directive colons need the renderer before their slug is known.
    if (/[`*_~[\]<&\\!$]|:(?!\s|$)/.test(headingText)) return true;
    const key = githubHeadingSlug(headingText);
    if (!key) return false;
    if (headingKeys.has(key)) return true;
    headingKeys.add(key);
    return false;
  };
  const headingNeedsWholeDocument = (line: string, mayUnderline = true) =>
    (mayUnderline && SETEXT_UNDERLINE_PATTERN.test(line)) ||
    needsWholeHeading(ATX_HEADING_PATTERN.exec(line)?.[1]);
  // Only a line right after paragraph text can underline it; elsewhere "---" is a thematic break.
  let afterContentLine = false;
  for (const line of text.split("\n")) {
    const opener = FENCE_PATTERN.exec(line)?.[1];
    const mayUnderline = afterContentLine;
    afterContentLine = false;
    if (fence !== null) {
      // A line left of an indented fence may end the list item holding it, which isn't tracked.
      if (/\S/.test(line.slice(0, fenceIndent))) {
        const rest = text.slice(lineStart);
        if (rest.split(/\n[ \t]*\n/).some(paragraphNeedsWholeDocument)) return null;
        for (const restLine of rest.split("\n")) {
          if (headingNeedsWholeDocument(restLine)) return null;
        }
        break;
      }
      if (
        opener &&
        opener[0] === fence[0] &&
        opener.length >= fence.length &&
        BLANK_LINE_PATTERN.test(line.slice(line.indexOf(opener) + opener.length))
      ) {
        fence = null;
      }
    } else if (insightIndent !== null && INSIGHT_CLOSE_PATTERN.exec(line)?.[1] === insightIndent) {
      insightIndent = null;
      afterBlankLine = false;
    } else if (BLANK_LINE_PATTERN.test(line)) {
      afterBlankLine = true;
      if (paragraphNeedsWholeDocument(paragraph)) return null;
      paragraph = "";
    } else {
      if (headingNeedsWholeDocument(line, mayUnderline)) return null;
      if (opener === undefined) paragraph += `${line}\n`;
      else if (paragraphNeedsWholeDocument(paragraph)) return null;
      else paragraph = "";
      afterContentLine = opener === undefined;
      if (
        afterBlankLine &&
        insightIndent === null &&
        lineStart > blockStart &&
        !CONTINUATION_PATTERN.test(line) &&
        // A block starting with a BOM would treat it as the document's leading one.
        !line.startsWith("\ufeff")
      ) {
        blocks.push(text.slice(blockStart, lineStart));
        blockStart = lineStart;
      }
      afterBlankLine = false;
      const insightOpener = INSIGHT_OPEN_PATTERN.exec(line)?.[1];
      if (insightIndent === null) insightIndent = insightOpener ?? null;
      // The renderer skips an opener that isn't a quote's first line and may open this one instead.
      else if (insightOpener !== undefined && insightOpener !== insightIndent) return null;
      fence = opener ?? null;
      if (opener) fenceIndent = line.indexOf(opener);
    }
    lineStart += line.length + 1;
  }
  if (paragraphNeedsWholeDocument(paragraph)) return null;
  blocks.push(text.slice(blockStart));
  return blocks;
}
