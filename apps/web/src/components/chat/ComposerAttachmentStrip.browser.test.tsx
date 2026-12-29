import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import "~/index.css";

import { render, stubGlobal } from "../../../test/render";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import { DraftId } from "../../composerDraftStore";
import {
  createComposerImageThumbnail,
  readComposerImageThumbnail,
  resetImageWorkerForTests,
} from "../../lib/imageCompression";
import { ComposerAttachmentFileList, ComposerAttachmentMediaRow } from "./ComposerAttachmentStrip";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  preparingComposerImageSignal,
  removePreparingComposerImages,
  type PreparingComposerImage,
} from "./preparingComposerImages";

async function makePngFile(name: string): Promise<File> {
  const canvas = new OffscreenCanvas(4, 4);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no 2d context");
  context.fillStyle = "#336699";
  context.fillRect(0, 0, 4, 4);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return new File([blob], name, { type: "image/png" });
}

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

it("opens a picture tapped in the middle on touch screens instead of removing it", async () => {
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const image: ComposerImageAttachment = {
    type: "image",
    id: "image-1",
    name: "picture.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["image"], "picture.png", { type: "image/png" }),
  };
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={[image]}
      expandedImages={[image]}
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
      onExpandImage={() => {}}
      onFileOpen={() => {}}
      onRemoveImage={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  const preview = screen.getByRole("button", { name: "Preview picture.png" }).element();
  const remove = screen.getByRole("button", { name: "Remove picture.png" }).element();
  const buttonAtCenterOf = (element: Element) => {
    const box = element.getBoundingClientRect();
    return document
      .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      ?.closest("button");
  };
  expect(buttonAtCenterOf(preview)).toBe(preview);
  expect(buttonAtCenterOf(remove)).toBe(remove);
});

it("aborts a preparing tile's thumbnail on removal and keeps the preview URL alive across an unmodified swap to ready", async () => {
  const targetKey = DraftId.make("strip-preparing-signal");
  using _cleanup = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(targetKey);
      resetImageWorkerForTests();
      vi.restoreAllMocks();
    },
  };

  const makeRow = (props: {
    images: ReadonlyArray<ComposerImageAttachment>;
    preparingImages: ReadonlyArray<PreparingComposerImage>;
    onRemoveImage?: (imageId: string) => void;
  }) => (
    <ComposerAttachmentMediaRow
      images={props.images}
      expandedImages={props.images}
      preparingImages={props.preparingImages}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={targetKey}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={() => {}}
      onFileOpen={() => {}}
      onRemoveImage={props.onRemoveImage ?? (() => {})}
      onRemoveFile={() => {}}
    />
  );

  // 1) Removing a preparing tile aborts its in-flight HEIC thumbnail work and unblocks the queue.
  const heicFile = new File([new Uint8Array(16)], "photo.heic", { type: "image/heic" });
  const heicReadStarted = Promise.withResolvers<void>();
  vi.spyOn(heicFile, "slice").mockImplementation(() => {
    heicReadStarted.resolve();
    return { arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) } as Blob;
  });
  const removingTile: PreparingComposerImage = {
    id: "preparing-remove",
    name: "photo.heic",
    file: heicFile,
    hidden: false,
  };
  const removeSignal = preparingComposerImageSignal(removingTile);
  addPreparingComposerImages(targetKey, [removingTile]);

  await using removeScreen = await render(
    makeRow({
      images: [],
      preparingImages: [removingTile],
      onRemoveImage: (imageId) => {
        removePreparingComposerImages(targetKey, new Set([imageId]), { cancelSubmission: true });
      },
    }),
  );
  await heicReadStarted.promise;
  expect(removeSignal.aborted).toBe(false);

  const queuedHeic = new File([new Uint8Array(4)], "next.heic", { type: "image/heic" });
  const queuedThumbnail = createComposerImageThumbnail(queuedHeic);

  await removeScreen.getByRole("button", { name: "Remove photo.heic" }).click();
  expect(removeSignal.aborted).toBe(true);
  await expect(queuedThumbnail).resolves.toBeNull();
  expect(readComposerImageThumbnail(heicFile)).toBeUndefined();

  // 2) Swapping an unmodified preparing tile to ready keeps its thumbnail running and its blob URL alive.
  resetImageWorkerForTests();
  using _noWorker = stubGlobal("Worker", undefined);
  const realCreateImageBitmap = globalThis.createImageBitmap;
  const pngFile = await makePngFile("photo.png");
  const pendingBitmap = Promise.withResolvers<ImageBitmap>();
  const bitmapStarted = Promise.withResolvers<void>();
  let bitmapCalls = 0;
  using _bitmap = stubGlobal(
    "createImageBitmap",
    (source: ImageBitmapSource, options?: ImageBitmapOptions) => {
      if (source === pngFile) {
        bitmapCalls += 1;
        bitmapStarted.resolve();
        return pendingBitmap.promise;
      }
      return options ? realCreateImageBitmap(source, options) : realCreateImageBitmap(source);
    },
  );
  const completingTile: PreparingComposerImage = {
    id: "preparing-complete",
    name: "photo.png",
    file: pngFile,
    hidden: false,
  };
  const completeSignal = preparingComposerImageSignal(completingTile);
  addPreparingComposerImages(targetKey, [completingTile]);
  const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL");
  const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL");

  await using swapScreen = await render(
    makeRow({
      images: [],
      preparingImages: [completingTile],
    }),
  );
  await bitmapStarted.promise;
  expect(completeSignal.aborted).toBe(false);
  expect(bitmapCalls).toBe(1);
  expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
  const localBlobUrl = createObjectUrlSpy.mock.results[0]?.value as string;
  expect(localBlobUrl).toMatch(/^blob:/);

  const img = swapScreen.getByRole("img", { name: "photo.png" });
  await expect.element(img).toHaveAttribute("src", localBlobUrl);
  await expect.element(img).toBeVisible();

  removePreparingComposerImages(targetKey, new Set([completingTile.id]), {
    completedIds: new Set([completingTile.id]),
  });
  const readyImage: ComposerImageAttachment = {
    type: "image",
    id: completingTile.id,
    name: completingTile.name,
    mimeType: "image/png",
    sizeBytes: pngFile.size,
    previewUrl: "data:image/png;base64,AAAA",
    file: pngFile,
  };
  await swapScreen.rerender(
    makeRow({
      images: [readyImage],
      preparingImages: [],
    }),
  );

  expect(completeSignal.aborted).toBe(false);
  expect(bitmapCalls).toBe(1);
  expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
  expect(revokeObjectUrlSpy).not.toHaveBeenCalledWith(localBlobUrl);
  await expect.element(img).toHaveAttribute("src", localBlobUrl);
  await expect.element(img).toBeVisible();

  pendingBitmap.resolve(await realCreateImageBitmap(pngFile));
  await expect.poll(() => img.element().getAttribute("src")).toMatch(/^data:image\//);
  await expect.element(img).toBeVisible();

  await swapScreen.unmount();
  expect(revokeObjectUrlSpy).toHaveBeenCalledWith(localBlobUrl);
});
