import { visitLineCodeSpans, visitMarkdownLines } from "./markdownLinks.ts";

interface ProseLine {
  readonly line: string;
  readonly start: number;
  readonly inBlockquote: boolean;
}

export function shouldPreserveAssistantLineBreaks(text: string): boolean {
  if (!text.includes("★ Insight")) return false;
  // An insight quoted inside code, raw HTML, or a blockquote stays literal, so it turns nothing on.
  let prose = "";
  let paragraph: ProseLine[] = [];
  let expectedNextStart = -1;
  // The scanner splits on LF only, so lone CR line endings become LF first.
  const source = text.replace(/^\uFEFF/u, "").replace(/\r(?!\n)/gu, "\n");
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const lines = paragraph;
    paragraph = [];
    expectedNextStart = -1;
    let joined = "";
    const starts: number[] = [];
    for (const [i, entry] of lines.entries()) {
      if (i > 0) joined += "\n";
      starts.push(joined.length);
      joined += entry.line;
    }
    const lineBlocked =
      lines.length > 1 && joined.includes("`") && joined.includes("★ Insight")
        ? new Array<boolean>(lines.length).fill(false)
        : undefined;
    if (lineBlocked) {
      let lineIndex = 1;
      visitLineCodeSpans(joined, (open, close, ticks) => {
        const end = close + ticks;
        while (lineIndex < lines.length && starts[lineIndex]! <= open) lineIndex += 1;
        while (lineIndex < lines.length && starts[lineIndex]! < end) {
          lineBlocked[lineIndex] = true;
          lineIndex += 1;
        }
      });
    }
    for (const [i, entry] of lines.entries()) {
      if (lineBlocked?.[i] || entry.inBlockquote) continue;
      prose += entry.line + (source[entry.start + entry.line.length] === "\n" ? "\n" : "");
    }
  };
  visitMarkdownLines(
    source,
    (line, start, code, boundary, _containerLine, inBlockquote) => {
      if (code) {
        flushParagraph();
        return;
      }
      if (boundary === "around") {
        flushParagraph();
        if (!inBlockquote) {
          prose += line + (source[start + line.length] === "\n" ? "\n" : "");
        }
        return;
      }
      if (boundary === "start" || start !== expectedNextStart) {
        flushParagraph();
      }
      paragraph.push({ line, start, inBlockquote: Boolean(inBlockquote) });
      expectedNextStart = start + line.length + 1;
    },
    "blocks",
  );
  flushParagraph();
  return (
    /^★ Insight(?:\s|─)/mu.test(prose) ||
    /(?<![^\r\n]) {0,3}(`?)★ Insight[ \t]+─{3,}\1[ \t]*(?![^\r\n])/u.test(prose)
  );
}
