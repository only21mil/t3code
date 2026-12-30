import { Editor, Node, type Extensions, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { expect, it, vi } from "vite-plus/test";

import {
  buildTiptapContent,
  ComposerCodeExtension,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  detectComposerTrigger,
  replaceTextRange,
  serializeComposerFileLink,
} from "@t3tools/shared/composerTrigger";
import {
  formatInlineContextReference,
  inlineContextReferenceReplacement,
  insertInlineContextReference,
  leadingBoundary,
  trailingBoundary,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { captureComposerAttachmentInsertion } from "@t3tools/client-runtime/composer-editor/attachment-insertion";
import { ComposerMarkdownSourceExtension } from "@t3tools/client-runtime/composer-editor/markdown-source";

const image = { kind: "image", contextId: "image_pending", label: "picture.png" } as const;

function createEditor(content: JSONContent, extensions: Extensions = []) {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({ trailingNode: false, code: false }),
      ComposerCodeExtension,
      Node.create({
        name: "composer-context-reference",
        group: "inline",
        inline: true,
        atom: true,
        addAttributes: () => ({
          kind: { default: "" },
          contextId: { default: "" },
          label: { default: "" },
          source: { default: "" },
        }),
      }),
      ...extensions,
    ],
    content,
  });
  editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
  return editor;
}

it.each([{ name: "continued typing", selected: "", insertedBefore: "" }])(
  "keeps the paste point and current caret after $name",
  ({ selected, insertedBefore }) => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: `Before ${selected}` }] }],
    });
    try {
      // Headless Tiptap has no mounted view, so its lifecycle getter reports destroyed.
      using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, 8, 8 + selected.length),
        ),
      );
      const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
      if (insertedBefore) editor.view.dispatch(editor.state.tr.insertText(insertedBefore, 1));
      editor.view.dispatch(editor.state.tr.insertText("yaz"));
      expect(insertion.insert([image])).toBe(true);
      expect(serializeEditorDoc(editor.state.doc).value).toContain(
        formatInlineContextReference(image),
      );
      insertion.dispose();
      editor.view.dispatch(editor.state.tr.insertText("maya"));

      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${insertedBefore}Before ${formatInlineContextReference(image)} yazmaya`,
      );
    } finally {
      editor.destroy();
    }
  },
);

it.each<{
  name: string;
  content: JSONContent[];
  select: (editor: Editor) => boolean;
  chip: boolean;
  prompt: string;
  afterType?: string;
}>([
  {
    name: "a Select All",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Draft" }] }],
    select: (editor: Editor) => editor.commands.selectAll(),
    chip: true,
    prompt: `${formatInlineContextReference(image)} `,
  },
  {
    name: "text in a code block",
    content: [{ type: "codeBlock", content: [{ type: "text", text: "code" }] }],
    select: (editor: Editor) => editor.commands.setTextSelection({ from: 1, to: 5 }),
    chip: false,
    prompt: `\`\`\`\n${formatInlineContextReference(image)} `,
  },
  {
    name: "the caret after a plain-text closing fence",
    content: ["```ts", "x", "```"].map((text) => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    })),
    select: (editor: Editor) => editor.commands.setTextSelection(14),
    chip: true,
    prompt: `\`\`\`ts\nx\n\`\`\`\n${formatInlineContextReference(image)} `,
  },
  {
    name: "the caret on the empty line below a divider",
    content: [{ type: "horizontalRule" }, { type: "paragraph" }],
    select: (editor: Editor) => editor.commands.setTextSelection(2),
    chip: true,
    prompt: `---\n${formatInlineContextReference(image)} `,
  },
  {
    name: "the caret at the start of bold text",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "bold", marks: [{ type: "bold" }] }],
      },
    ],
    select: (editor: Editor) => editor.commands.setTextSelection(1),
    chip: true,
    prompt: `${formatInlineContextReference(image)} **bold**`,
    afterType: `${formatInlineContextReference(image)} x**bold**`,
  },
  {
    name: "the caret at the start of bold text after a space",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "hi " },
          { type: "text", text: "bold", marks: [{ type: "bold" }] },
        ],
      },
    ],
    select: (editor: Editor) => editor.commands.setTextSelection(4),
    chip: true,
    prompt: `hi ${formatInlineContextReference(image)} **bold**`,
    afterType: `hi ${formatInlineContextReference(image)} x**bold**`,
  },
])("replaces $name with the pasted image", ({ content, select, chip, prompt, afterType }) => {
  const editor = createEditor({ type: "doc", content });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    select(editor);
    expect(captureComposerAttachmentInsertion(editor, () => "draft").insert([image])).toBe(true);
    let chips = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "composer-context-reference") chips++;
    });
    expect(chips).toBe(chip ? 1 : 0);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(prompt);
    expect(editor.state.selection.empty).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("x"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(afterType ?? `${prompt}x`);
  } finally {
    editor.destroy();
  }
});

it("keeps bold text bold after pasting an image inside its shown Markdown source", () => {
  const editor = createEditor(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "hi " },
            { type: "text", text: "bold", marks: [{ type: "bold" }] },
          ],
        },
      ],
    },
    [ComposerMarkdownSourceExtension],
  );
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.commands.setTextSelection(4);
    // The caret shows `**bold**` as source; place it after the opening `**`.
    editor.commands.setTextSelection(6);
    expect(captureComposerAttachmentInsertion(editor, () => "draft").insert([image])).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("x"));
    editor.commands.setTextSelection(1);
    const ref = formatInlineContextReference(image);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`hi **${ref} xbold**`);
    const styled: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isInline && node.marks.some((mark) => mark.type.name === "bold"))
        styled.push(node.isText ? node.text! : node.type.name);
    });
    expect(styled).toEqual(["composer-context-reference", " xbold"]);
  } finally {
    editor.destroy();
  }
});

it("keeps bold text bold after pasting an image before a closing Markdown delimiter", () => {
  const second = { kind: "image", contextId: "image_second", label: "second.png" } as const;
  const editor = createEditor(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "hi " },
            { type: "text", text: "bold", marks: [{ type: "bold" }] },
          ],
        },
      ],
    },
    [ComposerMarkdownSourceExtension],
  );
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.commands.setTextSelection(4);
    // The caret shows `**bold**` as source; place it right before the closing `**`.
    editor.commands.setTextSelection(10);
    expect(captureComposerAttachmentInsertion(editor, () => "draft").insert([image, second])).toBe(
      true,
    );
    editor.commands.setTextSelection(1);
    const ref = formatInlineContextReference(image);
    const ref2 = formatInlineContextReference(second);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`hi **bold ${ref} ${ref2}**`);
    const styled: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isInline && node.marks.some((mark) => mark.type.name === "bold"))
        styled.push(node.isText ? node.text! : node.type.name);
    });
    expect(styled).toEqual([
      "bold ",
      "composer-context-reference",
      " ",
      "composer-context-reference",
    ]);
  } finally {
    editor.destroy();
  }
});

it("keeps bold text bold across concurrent async pastes before a closing delimiter", () => {
  const second = { kind: "image", contextId: "image_second", label: "second.png" } as const;
  const editor = createEditor(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "hi " },
            { type: "text", text: "bold", marks: [{ type: "bold" }] },
          ],
        },
      ],
    },
    [ComposerMarkdownSourceExtension],
  );
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.commands.setTextSelection(4);
    editor.commands.setTextSelection(10);
    const firstPaste = captureComposerAttachmentInsertion(editor, () => "draft");
    const secondPaste = captureComposerAttachmentInsertion(editor, () => "draft");
    expect(firstPaste.insert([image])).toBe(true);
    expect(secondPaste.insert([second])).toBe(true);
    editor.commands.setTextSelection(1);
    const ref = formatInlineContextReference(image);
    const ref2 = formatInlineContextReference(second);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`hi **bold ${ref} ${ref2}**`);
    const styled: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isInline && node.marks.some((mark) => mark.type.name === "bold"))
        styled.push(node.isText ? node.text! : node.type.name);
    });
    expect(styled).toEqual([
      "bold ",
      "composer-context-reference",
      " ",
      "composer-context-reference",
    ]);
  } finally {
    editor.destroy();
  }
});

it("keeps bold text bold when replacing styled text with a pasted image", () => {
  const editor = createEditor(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "hi " },
            { type: "text", text: "bold", marks: [{ type: "bold" }] },
          ],
        },
      ],
    },
    [ComposerMarkdownSourceExtension],
  );
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.commands.setTextSelection(4);
    // Select `bold` inside shown `**bold**` source.
    editor.commands.setTextSelection({ from: 6, to: 10 });
    expect(captureComposerAttachmentInsertion(editor, () => "draft").insert([image])).toBe(true);
    editor.commands.setTextSelection(1);
    const ref = formatInlineContextReference(image);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`hi **${ref}**`);
    const styled: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isInline && node.marks.some((mark) => mark.type.name === "bold"))
        styled.push(node.isText ? node.text! : node.type.name);
    });
    expect(styled).toEqual(["composer-context-reference"]);
  } finally {
    editor.destroy();
  }
});

it("keeps bold text bold when pasting between a nested closing delimiter and the outer closer", () => {
  const editor = createEditor(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "hi " },
            { type: "text", text: "use ", marks: [{ type: "bold" }] },
            { type: "text", text: "npm", marks: [{ type: "bold" }, { type: "code" }] },
          ],
        },
      ],
    },
    [ComposerMarkdownSourceExtension],
  );
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.commands.setTextSelection(4);
    // The caret shows `**use `npm`**` as source; place it between closing `` ` `` and closing `**`.
    editor.commands.setTextSelection(15);
    expect(captureComposerAttachmentInsertion(editor, () => "draft").insert([image])).toBe(true);
    editor.commands.setTextSelection(1);
    const ref = formatInlineContextReference(image);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`hi **use \`npm\` ${ref}**`);
    const styled: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isInline && node.marks.some((mark) => mark.type.name === "bold"))
        styled.push(node.isText ? node.text! : node.type.name);
    });
    expect(styled).toEqual(["use ", "npm", " ", "composer-context-reference"]);
  } finally {
    editor.destroy();
  }
});

it("omits the leading space only after paired opening Markdown delimiters", () => {
  const ref = formatInlineContextReference(image);
  expect(insertInlineContextReference("**bold**", 2, image).prompt).toBe(`**${ref} bold**`);
  expect(insertInlineContextReference("hi **bold**", 5, image).prompt).toBe(`hi **${ref} bold**`);
  expect(insertInlineContextReference("`code`", 1, image).prompt).toBe(`\`${ref} code\``);
  expect(insertInlineContextReference("hi\n**bold**", 5, image).prompt).toBe(`hi\n**${ref} bold**`);
  for (const [prompt, start] of [
    ["(**bold**)", 3],
    ["—**bold**—", 3],
    ["(`code`)", 2],
    ["😀**bold**", 4],
    ["重要**bold**", 4],
  ] as const) {
    expect(leadingBoundary(prompt, start), JSON.stringify([prompt, start])).toBe("");
  }

  for (const [prompt, start] of [
    ["a**", 3],
    ["2*3", 2],
    ["**bold**", 8],
    ["hi**bold**", 4],
    ["\uFFFC**bold**", 3],
    ["```md\n**bold**\n```", 8],
    ["**` x ` bar**", 7],
  ] as const) {
    expect(leadingBoundary(prompt, start), JSON.stringify([prompt, start])).toBe(" ");
  }
});

it("omits the trailing space only before paired closing Markdown delimiters", () => {
  const ref = formatInlineContextReference(image);
  expect(insertInlineContextReference("**bold**", 6, image).prompt).toBe(`**bold ${ref}**`);
  expect(insertInlineContextReference("hi **bold**", 9, image).prompt).toBe(`hi **bold ${ref}**`);
  expect(insertInlineContextReference("*italic*", 7, image).prompt).toBe(`*italic ${ref}*`);
  expect(insertInlineContextReference("~~strike~~", 8, image).prompt).toBe(`~~strike ${ref}~~`);
  expect(insertInlineContextReference("`code`", 5, image).prompt).toBe(`\`code ${ref}\``);
  expect(insertInlineContextReference("hi\n**bold**", 9, image).prompt).toBe(`hi\n**bold ${ref}**`);
  expect(inlineContextReferenceReplacement("hi **bold**", { start: 5, end: 9 }, [image])).toEqual({
    start: 5,
    end: 9,
    text: ref,
  });
  expect(inlineContextReferenceReplacement("**a `code`**", { start: 4, end: 10 }, [image])).toEqual(
    {
      start: 4,
      end: 10,
      text: ref,
    },
  );
  expect(insertInlineContextReference("**use `npm`**", 11, image).prompt).toBe(
    `**use \`npm\` ${ref}**`,
  );
  for (const [prompt, end] of [
    ["(**bold**)", 7],
    ["—**bold**—", 7],
    ["(`code`)", 6],
    ["`code`hi", 5],
    ["**bold**😀", 6],
    ["**bold**重要", 6],
    ["**bold**.", 6],
    ["**bold**\nnext", 6],
    ["**`x` bar**", 4],
    ["**a**`b`", 3],
    ["**a**~~b~~", 3],
    ["**a *b* c**", 6],
    ["**use `npm`**", 11],
    ["**a `code`**", 9],
    ["**a `code`**", 10],
    ["**bold *it***", 10],
    ["**bold *it***", 11],
    ["~~a **b**~~", 9],
    ["~~a **bold**~~", 12],
    ["**a ~~strike~~**", 14],
    ["*a `code`*", 9],
    ["**`code`**", 8],
    ["***a** b*", 4],
  ] as const) {
    expect(trailingBoundary(prompt, end), JSON.stringify([prompt, end])).toBe("");
  }

  for (const [prompt, end] of [
    ["a**", 1],
    ["2*3", 1],
    ["**bold**", 0],
    ["hi **bold**", 3],
    ["**bold**", 7],
    ["**bold**hi", 6],
    ["**bold**\uFFFC", 6],
    ["```md\n**bold**\n```", 12],
    ["```md\n**use `npm`**\n```", 17],
    ["**foo ` x `**", 6],
    ["**a *(b)* c**", 4],
    ["**a *`b`***", 4],
    ["**bold *it***", 12],
    ["**bold *it***hi", 10],
    ["**bold *it***hi", 11],
    ["**a**~~b~~", 5],
    ["**a**~~*b*~~", 7],
    ["**a****b**", 3],
    ["**a****b**", 5],
    ["***a** b*", 5],
    ["hi **bold**", 11],
    ["``code``", 6],
    ["``code``", 7],
    ["``code``", 1],
    ["``", 1],
    ["`code **bold**`", 12],
    ["a `` `code` `` b", 10],
    ["a `` **bold** `` b", 11],
  ] as const) {
    expect(trailingBoundary(prompt, end), JSON.stringify([prompt, end])).toBe(" ");
  }
  expect(trailingBoundary("`code`", 5, { code: false })).toBe(" ");
  expect(trailingBoundary("**bold**", 6, { code: false })).toBe("");
});

it("evaluates trailingBoundary against the resulting text for selection replacements", () => {
  const ref = formatInlineContextReference(image);
  const replace = (prompt: string, start: number, end: number) => {
    const edit = inlineContextReferenceReplacement(prompt, { start, end }, [image]);
    return `${prompt.slice(0, edit.start)}${edit.text}${prompt.slice(edit.end)}`;
  };

  // CodeRabbit case: replacing the opener leaves the remaining closer unpaired.
  expect(replace("**bold**", 0, 6)).toBe(`${ref} **`);
  expect(replace("**bold**", 2, 6)).toBe(`**${ref}**`);
  expect(replace("`code`", 0, 5)).toBe(`${ref} \``);
  expect(replace("`code`", 1, 5)).toBe(`\`${ref}\``);

  // Cross-span selection replacements: surviving outer opener pairs with the trailing closer.
  expect(replace("**alpha** and **beta**", 4, 20)).toBe(`**al ${ref}**`);
  expect(replace("`a` and `b`", 2, 10)).toBe(`\`a ${ref}\``);
  expect(replace("**bold\nstill**", 4, 12)).toBe(`**bo ${ref}**`);

  // Nested closers: outer bold still closes on the remaining `***` run, but not on a lone `*` or removed opener.
  expect(replace("**bold *it***", 4, 10)).toBe(`**bo ${ref}***`);
  expect(replace("**bold *it***", 4, 12)).toBe(`**bo ${ref} *`);
  expect(replace("**bold *it***", 0, 10)).toBe(`${ref} ***`);

  // Unclosed inner delimiters block the outer closer on the resulting stack.
  expect(replace("**~~bold~~**", 4, 10)).toBe(`**~~${ref} **`);
  expect(replace("**a ~~bold~~**", 4, 12)).toBe(`**a ${ref}**`);
  // When leadingBoundary inserts a space after `**`, the resulting `**` cannot open either.
  expect(replace("**~~bold~~**", 2, 10)).toBe(`** ${ref} **`);
  expect(trailingBoundary("**~~bold~~**", 10, { start: 2, leading: "" })).toBe("");

  // Split `***` runs and leading-space-broken openers do not leave a paired closer.
  expect(replace("***a** b*", 2, 8)).toBe(`** ${ref} *`);
  expect(replace("hi***bold***", 5, 10)).toBe(`hi*** ${ref} **`);
  expect(replace("hi***bold***", 6, 9)).toBe(`hi***b ${ref}***`);

  // Backtick runs and code-fence boundaries.
  expect(replace("`a``b`", 3, 5)).toBe(`\`a\` ${ref} \``);
  expect(replace("`a``b`", 2, 3)).toBe(`\`a ${ref}\`b\``);
  expect(replace("```\ncode\n```\n**bold**", 9, 19)).toBe(`\`\`\`\ncode\n${ref} **`);

  // Explicit replacement text evaluates unmatched delimiters outside chips while shielding chip payloads.
  const delimiterLabeledRef = formatInlineContextReference({
    kind: "file",
    contextId: "file_1",
    label: "foo~~bar.txt",
  });
  const delimiterCitation = serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    text: "foo **bar",
    start: 0,
    end: 9,
    prefix: "",
    suffix: "",
  });
  const delimiterFileLink = serializeComposerFileLink("src/foo~~bar/app.ts");
  expect(
    trailingBoundary("**prefix**", 8, {
      start: 2,
      leading: "",
      replacement: `~~foo ${ref}`,
    }),
  ).toBe(" ");
  expect(
    trailingBoundary("**prefix**", 8, {
      start: 2,
      leading: "",
      replacement: `~~foo~~ ${ref}`,
    }),
  ).toBe("");
  expect(
    trailingBoundary("**prefix**", 8, {
      start: 2,
      leading: "",
      replacement: `line1\n${ref}`,
    }),
  ).toBe(" ");
  expect(
    trailingBoundary("**prefix**", 8, {
      start: 2,
      leading: "",
      replacement: delimiterLabeledRef,
    }),
  ).toBe("");
  expect(
    trailingBoundary("**prefix**", 8, {
      start: 2,
      leading: "",
      replacement: delimiterCitation,
    }),
  ).toBe("");
  expect(
    trailingBoundary("**bold @src**", 11, {
      code: false,
      start: 7,
      leading: "",
      replacement: delimiterFileLink,
    }),
  ).toBe("");

  for (const [prompt, start, end, expected] of [
    ["**bold**", 0, 6, " "],
    ["**bold**", 2, 6, ""],
    ["**alpha** and **beta**", 4, 20, ""],
    ["**bold *it***", 4, 10, ""],
    ["**~~bold~~**", 4, 10, " "],
    ["***a** b*", 2, 8, " "],
    ["hi***bold***", 5, 10, " "],
    ["`a``b`", 3, 5, " "],
    ["`a``b`", 2, 3, ""],
  ] as const) {
    expect(trailingBoundary(prompt, end, { start }), JSON.stringify([prompt, start, end])).toBe(
      expected,
    );
  }
});

it("keeps both file chips and inline styles when completing a file path before closing delimiters", () => {
  for (const [draft, cursor, expectedText, expectedMark] of [
    ["**bold @src**", 11, "**bold [app.ts](src/app.ts)**", "bold"],
    ["*x @src*", 7, "*x [app.ts](src/app.ts)*", "italic"],
    ["~~x @src~~", 8, "~~x [app.ts](src/app.ts)~~", "strike"],
    ["**bold @src**-hi", 11, "**bold [app.ts](src/app.ts)**-hi", "bold"],
    ["`x @src` hi", 7, "`x [app.ts](src/app.ts) ` hi", "code"],
  ] as const) {
    const trigger = detectComposerTrigger(draft, cursor);
    if (!trigger) throw new Error(`Expected trigger in ${draft}`);
    const link = serializeComposerFileLink("src/app.ts");
    const replacement = `${link}${trailingBoundary(draft, trigger.rangeEnd, {
      code: false,
      start: trigger.rangeStart,
      leading: "",
      replacement: link,
    })}`;
    const result = replaceTextRange(draft, trigger.rangeStart, trigger.rangeEnd, replacement);
    expect(result.text, draft).toBe(expectedText);
    const [paragraph] = buildTiptapContent(result.text, () => null);
    const content = (paragraph?.content ?? []) as Array<{
      type?: string;
      attrs?: { path?: string };
      marks?: Array<{ type: string }>;
    }>;
    expect(content, draft).toContainEqual(
      expect.objectContaining({
        type: "composer-mention",
        attrs: expect.objectContaining({ path: "src/app.ts" }),
        marks: [{ type: expectedMark }],
      }),
    );
  }
});
