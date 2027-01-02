import { visitMarkdownLines } from "./markdownLinks.ts";

export function shouldPreserveAssistantLineBreaks(text: string): boolean {
  if (!text.includes("★ Insight")) return false;
  // An insight quoted inside code or raw HTML stays literal, so it turns nothing on.
  let prose = "";
  // The scanner splits on LF only, so lone CR line endings become LF first.
  const source = text.replace(/^\uFEFF/u, "").replace(/\r(?!\n)/gu, "\n");
  visitMarkdownLines(
    source,
    (line, start, code) => {
      if (!code) prose += line + (source[start + line.length] === "\n" ? "\n" : "");
    },
    "blocks",
  );
  return (
    /^★ Insight(?:\s|─)/mu.test(prose) ||
    /(?<![^\r\n]) {0,3}(`?)★ Insight[ \t]+─{3,}\1[ \t]*(?![^\r\n])/u.test(prose)
  );
}
