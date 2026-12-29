import {
  createImagePreparationBudget,
  downscalableImageMimeType,
  fitImageAttachmentSize,
  IMAGE_ATTACHMENT_MAX_EDGE,
  IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS,
  type ImagePreparationBudget,
  ImageAttachmentTimeoutError,
  isImageAttachmentTimeoutError,
  withImagePreparationTimeout,
} from "@t3tools/client-runtime/image-attachment-size";
import { isHeicImage } from "@t3tools/shared/image";
import { msg } from "gt-react";

import { translatableError } from "@t3tools/client-runtime/errors";
import { base64Bytes } from "./base64";
import { loadHeicDecoder } from "./heicDecoder";
import {
  createCanvas,
  type EncodeCanvas,
  encodeCanvasOnThisThread,
  fitImageToMaxEdge,
  iccProfileIsDisplayP3,
  type ImageSize,
  MAX_IMAGE_METADATA_BYTES,
  readImageColorSpace,
  renderThumbnail,
  renderThumbnailFromBitmap,
} from "./imageCanvas";
import type {
  ImageWorkerResponse,
  ImageWorkerResults,
  ImageWorkerTask,
} from "./imageCompression.worker";

const MAX_DIMENSION = IMAGE_ATTACHMENT_MAX_EDGE;
/** Attachment contracts cap names at 255 characters. */
const MAX_ATTACHMENT_NAME_LENGTH = 255;
export const MAX_STASH_IMAGE_DATA_URL_CHARS = 1_300_000;
/** Bound source decoding: enormous ImageBitmaps can OOM the tab before resizing. */
export const MAX_COMPRESSIBLE_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_HEIC_DECODE_PIXELS = 64_000_000;
const MAX_HEIC_TOP_LEVEL_BOXES = 64;
const QUALITY_STEPS = [0.92, 0.85, 0.78, 0.68] as const;
const FALLBACK_SCALE_STEPS = [0.75, 0.55] as const;

export interface CompressedStashImage {
  imageSize?: ImageSize;
  dataUrl: string;
  mimeType: string;
  sizeBytes: number;
  recompressed: boolean;
}

export type ImageCompressionFailureReason = "too-large" | "unreadable";

export type CompressStashImageResult =
  | { ok: true; image: CompressedStashImage }
  | { ok: false; reason: ImageCompressionFailureReason };

export type CompressImageFileResult =
  | { ok: true; file: File; recompressed: boolean; imageSize?: ImageSize }
  | { ok: false; reason: ImageCompressionFailureReason };

export function isHeicImageFile(file: Pick<File, "name" | "type">): boolean {
  return isHeicImage({ name: file.name, mimeType: file.type });
}

interface HeicMetadataBox {
  payloadOffset: number;
  endOffset: number;
}

function findHeicMetadataBox(
  view: DataView,
  startOffset: number,
  endOffset: number,
  type: number,
): HeicMetadataBox | null {
  let offset = startOffset;
  while (offset + 8 <= endOffset) {
    let size = view.getUint32(offset);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > endOffset) return null;
      const extendedSize = view.getBigUint64(offset + 8);
      if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(extendedSize);
      headerSize = 16;
    } else if (size === 0) {
      size = endOffset - offset;
    }
    if (size < headerSize || size > endOffset - offset) return null;

    const nextOffset = offset + size;
    if (view.getUint32(offset + 4) === type) {
      return { payloadOffset: offset + headerSize, endOffset: nextOffset };
    }
    offset = nextOffset;
  }
  return null;
}

/** `colr` is an nclx code point (12 is Display P3) or an embedded ICC profile. */
function heicColorIsDisplayP3(view: DataView, box: HeicMetadataBox): boolean {
  if (box.payloadOffset + 6 > box.endOffset) return false;
  const colorType = view.getUint32(box.payloadOffset);
  if (colorType === 0x6e636c78) return view.getUint16(box.payloadOffset + 4) === 12;
  if (colorType === 0x70726f66 || colorType === 0x72494343) {
    return iccProfileIsDisplayP3(view, box.payloadOffset + 4, box.endOffset);
  }
  return false;
}

type HeicMetadataResult =
  | { ok: true; displayP3: boolean }
  | { ok: false; reason: ImageCompressionFailureReason };

export type ImagePreparationTimeoutOptions = {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
};

function isTimeoutOrAbort(error: unknown, signal?: AbortSignal): boolean {
  return isImageAttachmentTimeoutError(error) || signal?.aborted === true;
}

function readBlobArrayBuffer(blob: Blob, budget: ImagePreparationBudget): Promise<ArrayBuffer> {
  return withImagePreparationTimeout(blob.arrayBuffer(), {
    timeoutMs: budget.remainingMs(),
    signal: budget.signal,
  });
}

function decodeImageBitmap(
  source: ImageBitmapSource,
  budget: ImagePreparationBudget,
  options?: ImageBitmapOptions,
): Promise<ImageBitmap> {
  const pending = options ? createImageBitmap(source, options) : createImageBitmap(source);
  return withImagePreparationTimeout(pending, {
    timeoutMs: budget.remainingMs(),
    signal: budget.signal,
    onLateResolve: (bitmap) => bitmap.close(),
  });
}

async function readHeicMetadata(
  file: File,
  budget: ImagePreparationBudget,
): Promise<HeicMetadataResult> {
  const unreadable = { ok: false, reason: "unreadable" } as const;
  // Top-level boxes such as `free` or `mdat` can precede `meta`, so skip their payloads unread.
  let metaOffset = 0;
  for (let boxes = 0; boxes < MAX_HEIC_TOP_LEVEL_BOXES && metaOffset + 8 <= file.size; boxes++) {
    const header = new DataView(
      await readBlobArrayBuffer(file.slice(metaOffset, metaOffset + 16), budget),
    );
    if (header.getUint32(4) === 0x6d657461) break;
    const extended = header.getUint32(0) === 1;
    if (extended && header.byteLength < 16) return unreadable;
    const size = extended ? Number(header.getBigUint64(8)) : header.getUint32(0);
    if (size < (extended ? 16 : 8) || size > file.size - metaOffset) return unreadable;
    metaOffset += size;
  }
  const metadata = await readBlobArrayBuffer(
    file.slice(metaOffset, metaOffset + MAX_IMAGE_METADATA_BYTES),
    budget,
  );
  const view = new DataView(metadata);
  const meta = findHeicMetadataBox(view, 0, view.byteLength, 0x6d657461);
  if (!meta || meta.payloadOffset + 4 > meta.endOffset) return unreadable;
  const properties = findHeicMetadataBox(view, meta.payloadOffset + 4, meta.endOffset, 0x69707270);
  if (!properties) return unreadable;
  const containers = findHeicMetadataBox(
    view,
    properties.payloadOffset,
    properties.endOffset,
    0x6970636f,
  );
  if (!containers) return unreadable;

  let offset = containers.payloadOffset;
  let foundImageDimensions = false;
  while (offset < containers.endOffset) {
    const image = findHeicMetadataBox(view, offset, containers.endOffset, 0x69737065);
    if (!image) break;
    if (image.payloadOffset + 12 > image.endOffset) return unreadable;
    const width = view.getUint32(image.payloadOffset + 4);
    const height = view.getUint32(image.payloadOffset + 8);
    if (width === 0 || height === 0) return unreadable;
    if (width > MAX_HEIC_DECODE_PIXELS / height) return { ok: false, reason: "too-large" };
    foundImageDimensions = true;
    offset = image.endOffset;
  }
  if (!foundImageDimensions) return unreadable;

  let displayP3 = false;
  offset = containers.payloadOffset;
  while (!displayP3 && offset < containers.endOffset) {
    const color = findHeicMetadataBox(view, offset, containers.endOffset, 0x636f6c72);
    if (!color) break;
    displayP3 = heicColorIsDisplayP3(view, color);
    offset = color.endOffset;
  }
  return { ok: true, displayP3 };
}

export function readFileAsDataUrl(
  file: Blob,
  options?: ImagePreparationTimeoutOptions,
): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS;
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("Image preparation aborted.", "AbortError"),
    );
  }
  if (timeoutMs <= 0) {
    return Promise.reject(new ImageAttachmentTimeoutError());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const abortReader = () => {
      try {
        if (typeof reader.abort === "function") reader.abort();
      } catch {
        // Ignore abort failures on completed or mocked FileReaders.
      }
    };
    const onAbort = () => {
      if (settled || !signal) return;
      settled = true;
      cleanup();
      abortReader();
      reject(signal.reason ?? new DOMException("Image preparation aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      abortReader();
      reject(new ImageAttachmentTimeoutError());
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    reader.addEventListener("load", () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(translatableError(msg("Could not read image data.")));
    });
    reader.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(reader.error ?? translatableError(msg("Failed to read image.")));
    });
    reader.addEventListener("abort", () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(translatableError(msg("Failed to read image.")));
    });
    reader.readAsDataURL(file);
  });
}

function dataUrlLength(blob: Blob): number {
  return (
    `data:${blob.type || "application/octet-stream"};base64,`.length + 4 * Math.ceil(blob.size / 3)
  );
}

export function dataUrlToFile(dataUrl: string, name: string, mimeType: string): File {
  const payload = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return new File([base64Bytes(payload)], name, { type: mimeType });
}

function fileNameForMimeType(name: string, mimeType: string): string {
  const extension = mimeType === "image/webp" ? ".webp" : ".jpg";
  const dotIndex = name.lastIndexOf(".");
  const base = (dotIndex > 0 ? name.slice(0, dotIndex) : name).slice(
    0,
    MAX_ATTACHMENT_NAME_LENGTH - extension.length,
  );
  // Don't leave half of a surrogate pair where the name was cut.
  return `${/[\uD800-\uDBFF]$/.test(base) ? base.slice(0, -1) : base}${extension}`;
}

function canRecompress(): boolean {
  return (
    typeof createImageBitmap === "function" &&
    (typeof OffscreenCanvas === "function" || typeof document !== "undefined")
  );
}

interface PendingImageWorkerTask {
  readonly worker: Worker;
  readonly task: ImageWorkerTask;
  readonly canRetryOnReset: boolean;
  readonly budget: ImagePreparationBudget;
  retried: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly onAbort: () => void;
  readonly resolve: (result: { value: ImageWorkerResults[ImageWorkerTask["kind"]] } | null) => void;
  readonly reject: (error: unknown) => void;
}

let imageWorker: Worker | null = null;
let imageWorkerUnavailable = false;
let nextImageWorkerId = 0;
const pendingImageWorkerTasks = new Map<number, PendingImageWorkerTask>();

function taskSourceBlob(task: ImageWorkerTask): Blob | null {
  return "file" in task ? task.file : null;
}

function clearPendingImageWorkerTask(id: number): PendingImageWorkerTask | undefined {
  const entry = pendingImageWorkerTasks.get(id);
  if (!entry) return undefined;
  pendingImageWorkerTasks.delete(id);
  clearTimeout(entry.timer);
  entry.budget.signal?.removeEventListener("abort", entry.onAbort);
  return entry;
}

function settleImageWorkerMessage(worker: Worker, response: ImageWorkerResponse): void {
  if (worker !== imageWorker) return;
  const entry = pendingImageWorkerTasks.get(response.id);
  if (!entry || entry.worker !== worker) return;
  clearPendingImageWorkerTask(response.id);
  entry.resolve("value" in response ? { value: response.value } : null);
}

function dispatchImageWorkerTask(input: {
  readonly worker: Worker;
  readonly task: ImageWorkerTask;
  readonly transfer: Transferable[];
  readonly budget: ImagePreparationBudget;
  readonly canRetryOnReset: boolean;
  readonly retried: boolean;
  readonly resolve: PendingImageWorkerTask["resolve"];
  readonly reject: PendingImageWorkerTask["reject"];
}): void {
  const { worker, task, transfer, budget, canRetryOnReset, retried, resolve, reject } = input;
  if (budget.signal?.aborted) {
    reject(budget.signal.reason ?? new DOMException("Image preparation aborted.", "AbortError"));
    return;
  }
  const remainingMs = budget.remainingMs();
  if (remainingMs <= 0) {
    reject(new ImageAttachmentTimeoutError());
    return;
  }
  const id = nextImageWorkerId++;
  const onAbort = () => {
    expireImageWorkerTask(
      id,
      budget.signal?.reason ?? new DOMException("Image preparation aborted.", "AbortError"),
    );
  };
  const timer = setTimeout(() => {
    expireImageWorkerTask(id, new ImageAttachmentTimeoutError());
  }, remainingMs);
  budget.signal?.addEventListener("abort", onAbort, { once: true });
  pendingImageWorkerTasks.set(id, {
    worker,
    task,
    canRetryOnReset,
    budget,
    retried,
    timer,
    onAbort,
    resolve,
    reject,
  });
  try {
    worker.postMessage({ id, task }, transfer);
  } catch {
    clearPendingImageWorkerTask(id);
    resolve(null);
  }
}

function expireImageWorkerTask(id: number, reason: unknown): void {
  const entry = clearPendingImageWorkerTask(id);
  if (!entry) return;
  entry.reject(reason);

  // A stalled cloud-backed File can wedge the singleton worker; terminate it so future jobs
  // start on a fresh worker instead of queueing behind the hung read.
  const wedgedWorker = entry.worker;
  if (imageWorker === wedgedWorker) {
    imageWorker = null;
    wedgedWorker.terminate();
  }

  const failedBlob = taskSourceBlob(entry.task);
  const bystanders: PendingImageWorkerTask[] = [];
  for (const [otherId, other] of pendingImageWorkerTasks) {
    if (other.worker !== wedgedWorker) continue;
    const cleared = clearPendingImageWorkerTask(otherId);
    if (cleared) bystanders.push(cleared);
  }

  for (const bystander of bystanders) {
    const bystanderBlob = taskSourceBlob(bystander.task);
    if (failedBlob !== null && bystanderBlob === failedBlob) {
      bystander.reject(reason);
      continue;
    }
    if (bystander.budget.signal?.aborted) {
      bystander.reject(
        bystander.budget.signal.reason ??
          new DOMException("Image preparation aborted.", "AbortError"),
      );
      continue;
    }
    if (bystander.budget.remainingMs() <= 0) {
      bystander.reject(new ImageAttachmentTimeoutError());
      continue;
    }
    if (!bystander.canRetryOnReset || bystander.retried) {
      bystander.resolve(null);
      continue;
    }
    const freshWorker = startImageWorker();
    if (!freshWorker) {
      bystander.resolve(null);
      continue;
    }
    dispatchImageWorkerTask({
      worker: freshWorker,
      task: bystander.task,
      transfer: [],
      budget: bystander.budget,
      canRetryOnReset: bystander.canRetryOnReset,
      retried: true,
      resolve: bystander.resolve,
      reject: bystander.reject,
    });
  }
}

function startImageWorker(): Worker | null {
  if (imageWorker || imageWorkerUnavailable || typeof Worker !== "function") return imageWorker;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./imageCompression.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    imageWorkerUnavailable = true;
    return null;
  }
  imageWorker = worker;
  worker.addEventListener("message", (event: MessageEvent<ImageWorkerResponse>) =>
    settleImageWorkerMessage(worker, event.data),
  );
  worker.addEventListener("error", () => {
    if (imageWorker !== worker) return;
    imageWorkerUnavailable = true;
    worker.terminate();
    imageWorker = null;
    for (const [id, entry] of pendingImageWorkerTasks) {
      if (entry.worker !== worker) continue;
      clearPendingImageWorkerTask(id);
      entry.resolve(null);
    }
  });
  return worker;
}

/**
 * Chromium runs main-thread canvas encodes as idle tasks (~1 s each on a page with no idle time),
 * and main-thread Blob reads wait behind every busy frame. A worker does neither.
 * `null` means the caller should do the work on the main thread; a timeout or abort rejects so
 * callers do not retry a stalled file on the main thread.
 */
async function runInImageWorker<Task extends ImageWorkerTask>(
  task: Task,
  transfer: Transferable[] = [],
  budget: ImagePreparationBudget = createImagePreparationBudget(),
): Promise<{ value: ImageWorkerResults[Task["kind"]] } | null> {
  if (budget.signal?.aborted) {
    throw budget.signal.reason ?? new DOMException("Image preparation aborted.", "AbortError");
  }
  if (budget.remainingMs() <= 0) {
    throw new ImageAttachmentTimeoutError();
  }
  const worker = startImageWorker();
  if (!worker) return null;
  const result = await new Promise<{
    value: ImageWorkerResults[ImageWorkerTask["kind"]];
  } | null>((resolve, reject) => {
    dispatchImageWorkerTask({
      worker,
      task,
      transfer,
      budget,
      canRetryOnReset: transfer.length === 0,
      retried: false,
      resolve,
      reject,
    });
  });
  return result as { value: ImageWorkerResults[Task["kind"]] } | null;
}

/** Resets singleton worker state between tests that stub global `Worker`. */
export function resetImageWorkerForTests(): void {
  imageWorker?.terminate();
  imageWorker = null;
  imageWorkerUnavailable = false;
  for (const id of pendingImageWorkerTasks.keys()) {
    clearPendingImageWorkerTask(id)?.resolve(null);
  }
}

function createBoundedEncodeCanvas(budget: ImagePreparationBudget): EncodeCanvas {
  return async (canvas, colorSpace, quality, mimeType) => {
    if (
      typeof OffscreenCanvas === "function" &&
      canvas instanceof OffscreenCanvas &&
      startImageWorker()
    ) {
      const bitmap = await decodeImageBitmap(canvas, budget);
      try {
        // The worker may have failed during the snapshot; then this falls back below.
        const encoded = await runInImageWorker(
          { kind: "encode", bitmap, colorSpace, mimeType, quality },
          [bitmap],
          budget,
        );
        if (encoded) return encoded.value;
      } finally {
        bitmap.close();
      }
    }
    return withImagePreparationTimeout(
      encodeCanvasOnThisThread(canvas, colorSpace, quality, mimeType),
      { timeoutMs: budget.remainingMs(), signal: budget.signal },
    );
  };
}

export const encodeCanvas: EncodeCanvas = (canvas, colorSpace, quality, mimeType) =>
  createBoundedEncodeCanvas(createImagePreparationBudget())(canvas, colorSpace, quality, mimeType);

const composerThumbnails = new WeakMap<File, Promise<string | null>>();
const settledComposerThumbnails = new WeakMap<File, string | null>();

function cacheComposerImageThumbnail(
  file: File,
  thumbnail: Promise<string | null>,
): Promise<string | null> {
  composerThumbnails.set(file, thumbnail);
  void thumbnail.then((src) => settledComposerThumbnails.set(file, src));
  return thumbnail;
}

/** `undefined` until the thumbnail settles, so a tile can paint a known thumbnail immediately. */
export function readComposerImageThumbnail(file: File): string | null | undefined {
  return settledComposerThumbnails.get(file);
}

export function createComposerImageThumbnail(
  file: File,
  options?: { readonly resize?: boolean } & ImagePreparationTimeoutOptions,
): Promise<string | null> {
  return (
    composerThumbnails.get(file) ??
    cacheComposerImageThumbnail(
      file,
      renderComposerImageThumbnail(file, options?.resize ?? true, options),
    )
  );
}

/**
 * Pasted images are re-encoded after their placeholder already shows the source's thumbnail.
 * Reusing it keeps the tile from flashing back to its fallback while the new file is decoded.
 * Resolves once the target's thumbnail is readable, so a tile swapped to it paints at once even
 * when compression finished before the source's thumbnail did.
 */
export async function inheritComposerImageThumbnail(source: File, target: File): Promise<void> {
  const sourceThumbnail = composerThumbnails.get(source);
  if (source === target || !sourceThumbnail || composerThumbnails.has(target)) return;
  cacheComposerImageThumbnail(
    target,
    sourceThumbnail.then((src) => src ?? renderComposerImageThumbnail(target)),
  );
  const src = await sourceThumbnail;
  if (src) settledComposerThumbnails.set(target, src);
}

async function renderComposerImageThumbnail(
  file: File,
  resize = true,
  options?: ImagePreparationTimeoutOptions,
): Promise<string | null> {
  if (isHeicImageFile(file)) return prepareHeicImage(file, resize, options).thumbnail;
  // Placeholders thumbnail the uncompressed source, which can be big enough to OOM the decode.
  if (!canRecompress() || file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) return null;
  const budget = createImagePreparationBudget(options);
  try {
    const inWorker = await runInImageWorker({ kind: "thumbnail", file }, [], budget);
    if (inWorker) return inWorker.value;
    const blob = await withImagePreparationTimeout(
      renderThumbnail(file, createBoundedEncodeCanvas(budget)),
      { timeoutMs: budget.remainingMs(), signal: budget.signal },
    );
    return blob
      ? await readFileAsDataUrl(blob, { timeoutMs: budget.remainingMs(), signal: budget.signal })
      : null;
  } catch {
    return null;
  }
}

async function renderComposerImageThumbnailFromBitmap(
  bitmap: ImageBitmap,
  colorSpace: PredefinedColorSpace,
  budget: ImagePreparationBudget,
): Promise<string | null> {
  try {
    const blob = await withImagePreparationTimeout(
      renderThumbnailFromBitmap(bitmap, colorSpace, createBoundedEncodeCanvas(budget)),
      { timeoutMs: budget.remainingMs(), signal: budget.signal },
    );
    return blob
      ? await readFileAsDataUrl(blob, { timeoutMs: budget.remainingMs(), signal: budget.signal })
      : null;
  } catch {
    return null;
  }
}

async function encodeWithinBudget(
  bitmap: ImageBitmap,
  colorSpace: PredefinedColorSpace,
  maxDimension: number,
  budgetChars: number,
  budget: ImagePreparationBudget,
  preferredMimeType?: "image/jpeg",
): Promise<{ blob: Blob; mimeType: string; imageSize: ImageSize } | null> {
  const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const target = createCanvas(width, height, colorSpace);
  if (!target) return null;
  const encode = createBoundedEncodeCanvas(budget);

  // Probe the codec before drawing; JPEG needs a white matte because it has no alpha.
  const mimeType =
    preferredMimeType ??
    ((await encode(target.canvas, colorSpace, QUALITY_STEPS[0], "image/webp"))
      ? "image/webp"
      : "image/jpeg");

  if (mimeType === "image/jpeg") {
    target.context.fillStyle = "#ffffff";
    target.context.fillRect(0, 0, width, height);
  }
  target.context.drawImage(bitmap, 0, 0, width, height);

  for (const quality of QUALITY_STEPS) {
    const encoded = await encode(target.canvas, colorSpace, quality, mimeType);
    if (!encoded) break;
    if (dataUrlLength(encoded) <= budgetChars) {
      return { blob: encoded, mimeType, imageSize: { width, height } };
    }
  }
  return null;
}

type ReencodeResult =
  | { ok: true; blob: Blob; mimeType: string; imageSize: ImageSize }
  | { ok: false; reason: ImageCompressionFailureReason };

async function reencodeWithinBudget(
  file: File,
  budgetChars: number,
  budget: ImagePreparationBudget,
  preferredMimeType?: "image/jpeg",
  resize = true,
): Promise<ReencodeResult> {
  if (!canRecompress()) {
    return { ok: false, reason: "too-large" };
  }

  let bitmap: ImageBitmap;
  let colorSpace: PredefinedColorSpace;
  try {
    colorSpace = await withImagePreparationTimeout(readImageColorSpace(file), {
      timeoutMs: budget.remainingMs(),
      signal: budget.signal,
    });
    bitmap = await decodeImageBitmap(file, budget);
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  try {
    // Shrink the previous target; using MAX_DIMENSION leaves smaller images unchanged.
    const originalDimension = Math.max(bitmap.width, bitmap.height);
    const baseDimension = resize ? Math.min(MAX_DIMENSION, originalDimension) : originalDimension;
    const targetDimensions = [1, ...FALLBACK_SCALE_STEPS].map((dimensionScale) =>
      Math.max(1, Math.round(baseDimension * dimensionScale)),
    );
    if (!resize && originalDimension > MAX_DIMENSION) {
      for (const dimensionScale of [1, ...FALLBACK_SCALE_STEPS]) {
        const targetDimension = Math.max(1, Math.round(MAX_DIMENSION * dimensionScale));
        if (targetDimension < (targetDimensions.at(-1) ?? Number.POSITIVE_INFINITY)) {
          targetDimensions.push(targetDimension);
        }
      }
    }
    let encodeFailed = false;
    for (const targetDimension of targetDimensions) {
      let encoded: Awaited<ReturnType<typeof encodeWithinBudget>>;
      try {
        encoded = await encodeWithinBudget(
          bitmap,
          colorSpace,
          targetDimension,
          budgetChars,
          budget,
          preferredMimeType,
        );
      } catch (error) {
        if (isTimeoutOrAbort(error, budget.signal)) {
          return { ok: false, reason: "unreadable" };
        }
        encodeFailed = true;
        continue;
      }
      encodeFailed = false;
      if (encoded) {
        return {
          ok: true,
          blob: encoded.blob,
          mimeType: encoded.mimeType,
          imageSize: encoded.imageSize,
        };
      }
    }
    return { ok: false, reason: encodeFailed ? "unreadable" : "too-large" };
  } finally {
    bitmap.close();
  }
}

export async function compressImageForStash(
  file: File,
  budgetChars: number = MAX_STASH_IMAGE_DATA_URL_CHARS,
  options?: { resize?: boolean } & ImagePreparationTimeoutOptions,
): Promise<CompressStashImageResult> {
  const budget = createImagePreparationBudget(options);
  try {
    if (dataUrlLength(file) <= budgetChars) {
      return {
        ok: true,
        image: {
          dataUrl: await readFileAsDataUrl(file, {
            timeoutMs: budget.remainingMs(),
            signal: budget.signal,
          }),
          mimeType: file.type,
          sizeBytes: file.size,
          recompressed: false,
        },
      };
    }
    const reencoded = await reencodeWithinBudget(
      file,
      budgetChars,
      budget,
      undefined,
      options?.resize ?? true,
    );
    if (!reencoded.ok) {
      return reencoded;
    }
    return {
      ok: true,
      image: {
        dataUrl: await readFileAsDataUrl(reencoded.blob, {
          timeoutMs: budget.remainingMs(),
          signal: budget.signal,
        }),
        mimeType: reencoded.mimeType,
        sizeBytes: reencoded.blob.size,
        recompressed: true,
        imageSize: reencoded.imageSize,
      },
    };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

async function fitImageFileToMaxEdge(
  file: File,
  budget: ImagePreparationBudget,
): Promise<{ file: File; imageSize: ImageSize } | null> {
  const mimeType = downscalableImageMimeType(file.type);
  if (!mimeType || !canRecompress() || file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) return null;
  try {
    const inWorker = await runInImageWorker(
      { kind: "fit", file, mimeType, quality: QUALITY_STEPS[0] },
      [],
      budget,
    );
    const fitted =
      inWorker ??
      ({
        value: await withImagePreparationTimeout(
          fitImageToMaxEdge(file, mimeType, QUALITY_STEPS[0], createBoundedEncodeCanvas(budget)),
          { timeoutMs: budget.remainingMs(), signal: budget.signal },
        ),
      } as const);
    if (!fitted.value) return null;
    return {
      file: new File([fitted.value.blob], file.name, {
        type: mimeType,
        lastModified: file.lastModified,
      }),
      imageSize: fitted.value.imageSize,
    };
  } catch (error) {
    if (isTimeoutOrAbort(error, budget.signal)) throw error;
    return null;
  }
}

/** A readable header is not proof: a truncated file keeps its dimensions but fails to decode. */
async function isDecodableImage(file: File, budget: ImagePreparationBudget): Promise<boolean> {
  if (typeof createImageBitmap !== "function") return true;
  try {
    const inWorker = await runInImageWorker({ kind: "decode", file }, [], budget);
    if (inWorker) return inWorker.value;
    (await decodeImageBitmap(file, budget)).close();
    return true;
  } catch {
    return false;
  }
}

export async function compressImageToByteLimit(
  file: File,
  maxBytes: number,
  options?: {
    preferredMimeType?: "image/jpeg";
    sourceSizeBytes?: number;
    resize?: boolean;
  } & ImagePreparationTimeoutOptions,
): Promise<CompressImageFileResult> {
  if (file.size === 0) return { ok: false, reason: "unreadable" };
  const budget = createImagePreparationBudget(options);
  const resize = options?.resize ?? true;
  let fitted: { file: File; imageSize: ImageSize } | null;
  try {
    fitted = resize ? await fitImageFileToMaxEdge(file, budget) : null;
  } catch (error) {
    if (isTimeoutOrAbort(error, budget.signal)) {
      return { ok: false, reason: "unreadable" };
    }
    fitted = null;
  }
  if (fitted && fitted.file.size <= maxBytes) {
    return { ok: true, file: fitted.file, recompressed: true, imageSize: fitted.imageSize };
  }
  if (!fitted && file.size <= maxBytes) {
    return (await isDecodableImage(file, budget))
      ? { ok: true, file, recompressed: false }
      : { ok: false, reason: "unreadable" };
  }
  if ((options?.sourceSizeBytes ?? file.size) > MAX_COMPRESSIBLE_SOURCE_BYTES) {
    return { ok: false, reason: "too-large" };
  }
  const budgetChars = Math.floor(maxBytes / 3) * 4;
  const reencoded = await reencodeWithinBudget(
    fitted?.file ?? file,
    budgetChars,
    budget,
    options?.preferredMimeType,
    resize,
  );
  if (!reencoded.ok) {
    return reencoded;
  }
  return {
    ok: true,
    file: new File(
      [reencoded.blob],
      fileNameForMimeType(file.name || "image", reencoded.mimeType),
      { type: reencoded.mimeType },
    ),
    recompressed: true,
    imageSize: reencoded.imageSize,
  };
}

const heicPreparations = new WeakMap<
  File,
  {
    resize: boolean;
    image: Promise<CompressImageFileResult>;
    thumbnail: Promise<string | null>;
  }
>();
// Preparing tiles share full-size decodes, so keep only one HEIC bitmap alive at a time.
let heicPreparationQueue = Promise.resolve();

function prepareHeicImage(file: File, resize = true, options?: ImagePreparationTimeoutOptions) {
  const cached = heicPreparations.get(file);
  if (cached && cached.resize === resize) return cached;
  let resolveThumbnail!: (src: string | null) => void;
  const thumbnail = new Promise<string | null>((resolve) => {
    resolveThumbnail = resolve;
  });
  const image = heicPreparationQueue
    .then(() =>
      convertHeicImage(file, resolveThumbnail, resize, createImagePreparationBudget(options)),
    )
    .finally(() => resolveThumbnail(null));
  heicPreparationQueue = image.then(
    () => undefined,
    () => undefined,
  );
  const preparation = { resize, image, thumbnail };
  heicPreparations.set(file, preparation);
  return preparation;
}

async function readPixelsAsDisplayP3(
  bitmap: ImageBitmap,
  { width, height }: ImageSize,
  budget: ImagePreparationBudget,
): Promise<ImageBitmap | undefined> {
  const raw = createCanvas(width, height, "srgb");
  if (!raw) return undefined;
  raw.context.drawImage(bitmap, 0, 0, width, height);
  const pixels = raw.context.getImageData(0, 0, width, height);
  return decodeImageBitmap(
    new ImageData(pixels.data, width, height, { colorSpace: "display-p3" }),
    budget,
  );
}

async function convertHeicImage(
  file: File,
  onThumbnail: (src: string | null) => void,
  resize = true,
  budget: ImagePreparationBudget = createImagePreparationBudget(),
): Promise<CompressImageFileResult> {
  if (file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) {
    return { ok: false, reason: "too-large" };
  }

  let bitmap: ImageBitmap | undefined;
  try {
    const metadata = await readHeicMetadata(file, budget);
    if (!metadata.ok) return metadata;
    bitmap =
      typeof createImageBitmap === "function"
        ? await decodeImageBitmap(file, budget).catch((error) => {
            if (isTimeoutOrAbort(error, budget.signal)) throw error;
            return undefined;
          })
        : undefined;
    const decodedNatively = bitmap !== undefined;
    if (!bitmap) {
      const { heicTo } = await withImagePreparationTimeout(loadHeicDecoder(), {
        timeoutMs: budget.remainingMs(),
        signal: budget.signal,
      });
      bitmap = await withImagePreparationTimeout(heicTo({ blob: file, type: "bitmap" }), {
        timeoutMs: budget.remainingMs(),
        signal: budget.signal,
        onLateResolve: (lateBitmap) => lateBitmap.close(),
      });
    }
    const imageSize = (resize ? fitImageAttachmentSize(bitmap) : null) ?? {
      width: bitmap.width,
      height: bitmap.height,
    };
    // heic-to ignores the color profile and hands back the raw Display P3 values as sRGB.
    if (!decodedNatively && metadata.displayP3) {
      const source = bitmap;
      bitmap = await readPixelsAsDisplayP3(source, imageSize, budget);
      source.close();
      if (!bitmap) return { ok: false, reason: "unreadable" };
    }
    const colorSpace = metadata.displayP3 ? "display-p3" : "srgb";
    const surface = createCanvas(imageSize.width, imageSize.height, colorSpace);
    if (!surface) return { ok: false, reason: "unreadable" };
    surface.context.drawImage(bitmap, 0, 0, imageSize.width, imageSize.height);
    const encode = createBoundedEncodeCanvas(budget);
    const [converted] = await Promise.all([
      encode(surface.canvas, colorSpace, QUALITY_STEPS[0], "image/jpeg"),
      renderComposerImageThumbnailFromBitmap(bitmap, colorSpace, budget).then(onThumbnail),
    ]);
    if (!converted) return { ok: false, reason: "unreadable" };
    return {
      ok: true,
      file: new File([converted], fileNameForMimeType(file.name || "image", "image/jpeg"), {
        type: "image/jpeg",
        lastModified: file.lastModified,
      }),
      recompressed: true,
      imageSize,
    };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    bitmap?.close();
  }
}

export async function prepareImageForAttachment(
  file: File,
  maxBytes: number,
  options?: { resize?: boolean } & ImagePreparationTimeoutOptions,
): Promise<CompressImageFileResult> {
  const resize = options?.resize ?? true;
  if (!isHeicImageFile(file)) {
    return compressImageToByteLimit(file, maxBytes, {
      resize,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
  }
  const budget = createImagePreparationBudget(options);
  let prepared: CompressImageFileResult;
  try {
    prepared = await withImagePreparationTimeout(prepareHeicImage(file, resize, options).image, {
      timeoutMs: budget.remainingMs(),
      signal: budget.signal,
    });
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (!prepared.ok || prepared.file.size <= maxBytes) return prepared;
  const result = await compressImageToByteLimit(prepared.file, maxBytes, {
    preferredMimeType: "image/jpeg",
    sourceSizeBytes: file.size,
    resize,
    timeoutMs: budget.remainingMs(),
    ...(budget.signal !== undefined ? { signal: budget.signal } : {}),
  });

  return result.ok ? { ...result, recompressed: true } : result;
}
