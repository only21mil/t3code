import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { ComposerFileAttachment } from "../../composerDraftStore";
import { DraftId } from "../../composerDraftStore";
import { ComposerAttachmentFileList, ComposerAttachmentMediaRow } from "./ComposerAttachmentStrip";

it("lays a right-to-left attached file name out right to left", async () => {
  const name = "تقرير المبيعات للربع الأول من السنة المالية الحالية.pdf";
  const file = {
    type: "file",
    id: "file-1",
    name,
    mimeType: "application/pdf",
    sizeBytes: 5,
    file: new File(["%PDF-"], name, { type: "application/pdf" }),
  } satisfies ComposerFileAttachment;
  await using screen = await render(
    <ComposerAttachmentFileList
      files={[file]}
      resolvedTheme="light"
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      fileStagingLimit={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onPreviewFile={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  await expect.element(screen.getByText(name, { exact: true })).toHaveAttribute("dir", "rtl");
});

it("keeps attachment preview taps separate from the remove target on touch screens", async () => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  const image = (id: string, name: string) =>
    ({
      type: "image",
      id,
      name,
      mimeType: "image/png",
      sizeBytes: 1,
      previewUrl: "data:image/png;base64,AAAA",
      file: new File(["image"], name, { type: "image/png" }),
    }) satisfies Parameters<typeof ComposerAttachmentMediaRow>[0]["images"][number];
  const images = [image("image-1", "picture.png"), image("image-2", "second.png")];
  const opened: string[] = [];
  const removed: string[] = [];
  await using _screen = await render(
    <ComposerAttachmentMediaRow
      images={images}
      expandedImages={images}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={(preview) => opened.push(preview.images[preview.index]!.name)}
      onFileOpen={() => {}}
      onRemoveImage={(id) => removed.push(id)}
      onRemoveFile={() => {}}
    />,
  );
  const preview = page.getByRole("button", { name: "Preview picture.png" }).element();
  const secondPreview = page.getByRole("button", { name: "Preview second.png" }).element();
  const remove = page.getByRole("button", { name: "Remove picture.png" }).element();
  const box = preview.getBoundingClientRect();
  const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
  const middle = hit(box.left + box.width / 2, box.top + box.height / 2);
  const nearMiddle = hit(box.left + box.width / 2 + 2, box.top + box.height / 2 + 2);
  const corner = hit(box.right - 7, box.top + 7);
  expect(middle).toBe(preview);
  expect(nearMiddle).toBe(preview);
  expect(corner).toBe(remove);
  expect(hit(secondPreview.getBoundingClientRect().left + 2, box.top + box.height / 2)).toBe(
    secondPreview,
  );
  (middle as HTMLButtonElement).click();
  (nearMiddle as HTMLButtonElement).click();
  (corner as HTMLButtonElement).click();
  expect(opened).toEqual(["picture.png", "picture.png"]);
  expect(removed).toEqual(["image-1"]);
});
