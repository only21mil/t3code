import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { markdownLinkDestinationScanner } from "./markdownLinks.ts";
import { createMarkdownBlockFold } from "./markdownStreamBlocks.ts";

const parser = unified().use(remarkParse).use(remarkGfm);
const isSpace = (node: Root | RootContent) =>
  node.type === "break" || (node.type === "text" && node.value.trim() === "");

// Leading whitespace, blockquote marker, hard break, or HTML entity between `[` and `![`.
const LEADING_LINK_PADDING = /\[(?:[\s>]|\\(?=\r?\n)|&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);)+!\[/i;

/** Skips remark for prose, standalone images, and tight badges (`[![alt](url)](dest)`). */
function mayHavePaddedLinkedImage(markdown: string): boolean {
  if (!markdown.includes("![")) return false;
  if (LEADING_LINK_PADDING.test(markdown)) return true;
  let scanDestination: ReturnType<typeof markdownLinkDestinationScanner> | undefined;
  let budget = markdown.length * 2;
  for (let pos = markdown.indexOf("[!["); pos !== -1; pos = markdown.indexOf("[![", pos + 3)) {
    let i = pos + 3;
    let depth = 1;
    while (i < markdown.length && depth > 0) {
      if (--budget < 0) return true;
      const ch = markdown[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`" || ch === "<") return true;
      if (ch === "[") depth += 1;
      else if (ch === "]") depth -= 1;
      i += 1;
    }
    if (depth !== 0) continue;
    let imgEnd = i;
    if (markdown[i] === "(") {
      const dest = (scanDestination ??= markdownLinkDestinationScanner(markdown))(i);
      if (dest === null) {
        if (markdown.indexOf(">", i) !== -1) return true;
        continue;
      }
      imgEnd = dest.end;
    } else if (markdown[i] === "[") {
      let close = i + 1;
      while (close < markdown.length && markdown[close] !== "]") {
        if (--budget < 0) return true;
        close += markdown[close] === "\\" ? 2 : 1;
      }
      if (close >= markdown.length) continue;
      imgEnd = close + 1;
    }
    const next = markdown[imgEnd];
    if (next !== undefined && (next === "\\" || next === "&" || /\s/.test(next))) return true;
  }
  return false;
}

function parseAndTrimLinkedImages(markdown: string): string {
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = markdown.slice(bom.length);
  const parts: string[] = [bom];
  let cursor = 0;
  const visit = (node: Root | RootContent) => {
    if (node.type === "link" || node.type === "linkReference") {
      const items = node.children.filter((child) => !isSpace(child));
      const img = items.length === 1 ? items[0] : undefined;
      if (img?.type !== "image" && img?.type !== "imageReference") return;
      const start = node.position?.start.offset ?? -1;
      const end = node.position?.end.offset ?? -1;
      const imgStart = img.position?.start.offset ?? -1;
      const imgEnd = img.position?.end.offset ?? -1;
      const close = imgEnd < 0 ? -1 : source.indexOf("]", imgEnd);
      if (
        start < 0 ||
        imgStart < 0 ||
        imgEnd < 0 ||
        source[start] !== "[" ||
        close < imgEnd ||
        close >= end
      )
        return;
      if (imgStart > start + 1) {
        parts.push(source.slice(cursor, start + 1));
        cursor = imgStart;
      }
      if (close > imgEnd) {
        parts.push(source.slice(cursor, imgEnd));
        cursor = close;
      }
      return;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parser.parse(source));
  return cursor === 0 ? markdown : parts.join("") + source.slice(cursor);
}

const trimBlock = (block: string) =>
  mayHavePaddedLinkedImage(block) ? parseAndTrimLinkedImages(block) : block;

const foldTrimmedLinkedImages = createMarkdownBlockFold(
  (source) => {
    const markdown = trimBlock(source);
    return { markdown, changed: markdown !== source };
  },
  (blocks) => ({
    markdown: blocks.map((block) => block.markdown).join(""),
    changed: blocks.some((block) => block.changed),
  }),
);

/** Removes whitespace around a link's sole image so native renderers size it as a block. */
export function markdownWithTrimmedLinkedImages(markdown: string): string {
  if (!mayHavePaddedLinkedImage(markdown)) return markdown;
  if (!/\n[ \t]*\n/.test(markdown)) return parseAndTrimLinkedImages(markdown);
  const blocks = foldTrimmedLinkedImages(markdown);
  if (blocks === null) return parseAndTrimLinkedImages(markdown);
  const tail = trimBlock(blocks.tail);
  if (!blocks.finished.changed && tail === blocks.tail) return markdown;
  return blocks.finished.markdown + tail;
}
