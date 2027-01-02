import { unified } from "unified";
import { describe, expect, it, vi } from "vite-plus/test";
import { markdownWithInertLinkLabels } from "@t3tools/shared/markdownNativeAutolinks";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
} from "./markdownDocument";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";

const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);

it.each([
  ...["# Heading", "> Quote", "- Task", "1. Chapter", "---", "~~~", "/tmp/notes.md"].map(
    (label) => [`[${label}](obsidian://open)`, [{ type: "Text", content: label }]] as const,
  ),
  ["[`src/a.ts`]()", [{ type: "Text", content: "src/a.ts" }]],
  ["[A](obsidian&#58;//open) [B](obs&#x69;dian\\://b)", [{ type: "Text", content: "A B" }]],
  ["A[](notion://a)[B][ref] [C]\n\n[ref]: obsidian://b\n[C]: <>", [{ content: "AB C" }]],
  ["[https://a.dev]() <obsidian://b>", [{ type: "Text", content: "https://a.dev obsidian://b" }]],
  ["[Ready!]()[Read](README.md)", [{ content: "Ready!" }, { attributes: { url: "README.md" } }]],
  [
    "$[0,1]() \\text{https://a.dev}$ [$x_1$ *b*]()",
    [
      { type: "LatexMathInline", children: [{ content: "[0,1]() \\text{https://a.dev}" }] },
      { content: " " },
      { type: "LatexMathInline", children: [{ content: "x_1" }] },
      { content: " " },
      { type: "Emphasis" },
    ],
  ],
] as const)("leaves only the label of the inert links in %j", async (markdown, children) => {
  const tree = await parseEnrichedMarkdown(
    markdownWithInertLinkLabels(render(markdown), () => false),
    { latexMath: true, permissiveAutolinks: true },
  );
  expect(tree.children).toMatchObject([{ type: "Paragraph", children }]);
});

describe("bare URLs", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
    [
      "Preview: https://demo--app.example.xyz/path.",
      "Preview: <https://demo--app.example.xyz/path>.",
    ],
    [
      "| Link | Status |\n| --- | --- |\n| https://demo--app.example.xyz|live|",
      "| Link | Status |\n| --- | --- |\n| <https://demo--app.example.xyz>|live|",
    ],
    ["Siehe https://de.example.org/wiki/Straße.", "Siehe <https://de.example.org/wiki/Straße>."],
    [
      "Log in at https://example.xyz/login?next=/repos/3 now",
      "Log in at <https://example.xyz/login?next=/repos/3> now",
    ],
    ["See **https://example.xyz/glob/*.ts**", "See **<https://example.xyz/glob/*.ts>**"],
    ["See https://example.xyz/price/$5 now", "See <https://example.xyz/price/$5> now"],
    ["参考链接：https://example.xyz/price/$5 。", "参考链接：<https://example.xyz/price/$5> 。"],
    [
      "Costs $5 to $10, see https://example.xyz/price/$5 now",
      "Costs $5 to $10, see <https://example.xyz/price/$5> now",
    ],
    [
      'Use URL="https://demo--app.example.xyz/path"',
      'Use URL="<https://demo--app.example.xyz/path>"',
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each([
    "参考：<https://example.com>",
    "[demo](https://demo--app.example.xyz) and `https://demo--app.example.xyz`",
    '<img src="https://example.xyz/a.png?a=',
    "Between $a$ and https://example.xyz/$b$",
  ])("are left alone in links, code, HTML attributes and math: %s", (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });
});

it.each([
  ["finished paragraphs", "", (n: number) => `See https://a.dev/${n}\n\n`, 2],
  // A preprocessing pass already parses the growing paragraph; reuse its tree.
  [
    "one growing paragraph",
    "See <https://example.com> and https://a.dev",
    () => " for details",
    10,
  ],
])("parses each streamed snapshot at most once: %s", (_, head, chunk, budget) => {
  const reply = [head, ...Array.from({ length: 12 }, (_, n) => chunk(n))];
  using parse = vi.spyOn(Object.getPrototypeOf(unified()) as ReturnType<typeof unified>, "parse");
  for (let end = 1; end <= reply.length; end++) {
    const text = reply.slice(0, end).join("");
    render(text);
    markdownWithInlineFileLinks(markdownForNativeParsing(text), ENRICHED_INLINE_FILE_LINK_REGEX);
  }
  const parsed = parse.mock.calls.reduce((sum, [file]) => sum + String(file).length, 0);
  expect(parsed, "characters reparsed while streaming").toBeLessThan(
    reply.join("").length * budget,
  );
});

describe("ruby annotations", () => {
  it("keep readings apart from their base text when the markup has no rp", () => {
    expect(render("お<ruby>茶<rt>ちゃ</rt></ruby>を<ruby>飲<rt>の</rt></ruby>みます")).toBe(
      "お茶 (ちゃ) を飲 (の) みます",
    );
  });
});

describe("ruby annotations inside emphasis", () => {
  it.each([
    ["**<ruby>茶<rt>ちゃ</rt></ruby>**を", "**茶 (ちゃ)​**を"],
    ["~~<ruby>茶<rt>ちゃ</rt></ruby>~~", "~~茶 (ちゃ)​~~"],
  ])("keep the closing delimiter able to close: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });
});

describe("blocks immediately after a table", () => {
  it.each([
    [
      "h | i\n--- | ---\nz | y\n## Next | step\n\nBody",
      "h | i\n--- | ---\nz | y\n\n## Next | step\n\nBody",
      ["Table", "Heading", "Paragraph"],
    ],
    [
      "Item | Value\n--- | ---\n## A | B",
      "Item | Value\n--- | ---\n\n## A | B",
      ["Table", "Heading"],
    ],
    [
      "h | i\n--- | ---\nz | y\n## Next\n\nBody",
      "h | i\n--- | ---\nz | y\n\n## Next\n\nBody",
      ["Table", "Heading", "Paragraph"],
    ],
    [
      "h | i\n--- | ---\nz | y\n```ts\nconst x = 1;\n```",
      "h | i\n--- | ---\nz | y\n\n```ts\nconst x = 1;\n```",
      ["Table", "CodeBlock"],
    ],
  ])("inserts a blank line for md4c in %j", async (markdown, expected, expectedTypes) => {
    const rendered = render(markdown);
    expect(rendered).toBe(expected);
    const tree = await parseEnrichedMarkdown(rendered, { permissiveAutolinks: true });
    expect(tree.children?.map((node) => node.type)).toEqual(expectedTypes);
  });

  it("separates an HTML block directly after a table before HTML normalization", async () => {
    const markdown = "h | i\n--- | ---\nz | y\n<div> | x";
    const broken = markdownWithTableBreaks(markdown);
    expect(broken).toBe("h | i\n--- | ---\nz | y\n\n<div> | x");
    const tree = await parseEnrichedMarkdown(broken, { permissiveAutolinks: true });
    expect(tree.children?.map((node) => node.type)).toEqual(["Table"]);
  });

  it("keeps container markers when separating blocks inside a blockquote", async () => {
    const markdown = "> h | i\n> --- | ---\n> z | y\n> ## Next | step";
    const rendered = render(markdown);
    expect(rendered).toBe("> h | i\n> --- | ---\n> z | y\n>\n> ## Next | step");
    const tree = await parseEnrichedMarkdown(rendered, { permissiveAutolinks: true });
    expect(tree.children).toMatchObject([
      {
        type: "Blockquote",
        children: [{ type: "Table" }, { type: "Heading" }],
      },
    ]);
  });

  it("leaves rows with 10-digit numbers or inline HTML inside the table", () => {
    for (const markdown of [
      "Item | Value\n--- | ---\n1234567890. credit | ok\nnext | two",
      "h | i\n--- | ---\nz | y\n<span>x</span>",
      "h | i\n--- | ---\nz | y\n<custom-el> | x",
      "h | i\n--- | ---\nz | y\n####### not heading",
    ]) {
      expect(markdownWithTableBreaks(markdown)).toBe(markdown);
    }
  });
});
