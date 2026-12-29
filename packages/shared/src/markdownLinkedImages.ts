import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);
const isSpace = (node: Root | RootContent) =>
  node.type === "break" || (node.type === "text" && node.value.trim() === "");

/** Removes whitespace around a link's sole image so native renderers size it as a block. */
export function markdownWithTrimmedLinkedImages(markdown: string): string {
  if (!/\[[^[\]]*!\[/.test(markdown)) return markdown;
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
