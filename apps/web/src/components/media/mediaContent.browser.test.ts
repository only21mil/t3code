import { setLocale } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { downloadBlob, downloadMedia, readMediaBlob } from "./mediaContent";

it("reports a failed fetch in the language on screen when it fails", async () => {
  await setLocale("en");
  await using _english = { [Symbol.asyncDispose]: () => setLocale("en") };
  const response = Promise.withResolvers<Response>();
  const switched = Promise.withResolvers<void>();
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    void setLocale("de").then(switched.resolve);
    return response.promise;
  });

  const read = readMediaBlob("https://example.com/image.png");
  await switched.promise;
  response.resolve(new Response(null, { status: 404 }));

  await expect(read).rejects.toThrow("Die Datei konnte nicht abgerufen werden (HTTP 404).");
});

it("clicks download anchors in the pop-out document and falls back when the pop-out is closed", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  using _frame = { [Symbol.dispose]: () => frame.remove() };
  const popoutWin = frame.contentWindow!;
  const popoutDoc = frame.contentDocument!;
  // Pop-outs bind createElement to the main document so nodes keep the main window's prototypes.
  popoutDoc.createElement = document.createElement.bind(document);

  const clicked: Array<{ readonly ownerDocument: Document; readonly download: string }> = [];
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicked.push({ ownerDocument: this.ownerDocument, download: this.download });
  });

  await downloadMedia("data:text/plain,hello", "note.txt", popoutWin);
  downloadBlob(new Blob(["pdf"], { type: "application/pdf" }), "doc.pdf", {
    closed: true,
    document: popoutDoc,
  } as unknown as Window);

  expect(clicked).toEqual([
    { ownerDocument: popoutDoc, download: "note.txt" },
    { ownerDocument: document, download: "doc.pdf" },
  ]);
});
