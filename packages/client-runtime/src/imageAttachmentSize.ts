// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Promise-based image preparation deadlines run outside an Effect runtime across web, desktop, and mobile.
import * as Schema from "effect/Schema";

/**
 * Anthropic rejects an image over 2000px on a side once a request holds more than 20 images, and
 * Claude Code forwards images sent into a running turn unchanged, so one large paste breaks
 * every later request in that thread.
 */
export const IMAGE_ATTACHMENT_MAX_EDGE = 2000;

/**
 * Bounds local and cloud-backed image reads/decodes so an evicted iCloud file whose bytes never
 * arrive fails instead of leaving the composer stuck on "Preparing" and holding send forever.
 * Real iCloud downloads of multi-megabyte images take ~6 s; 20 s leaves ample headroom.
 */
export const IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS = 20_000;

/**
 * Bounds file-picker and shared attachment copies (such as 50 MB PDFs or videos on slower links)
 * so healthy slow transfers finish while a stalled provider still fails instead of hanging.
 */
export const FILE_ATTACHMENT_PREPARATION_TIMEOUT_MS = 120_000;

export class ImageAttachmentTimeoutError extends Schema.TaggedError<ImageAttachmentTimeoutError>()(
  "ImageAttachmentTimeoutError",
  {},
) {}

export const isImageAttachmentTimeoutError = Schema.is(ImageAttachmentTimeoutError);

export interface ImagePreparationBudget {
  readonly signal?: AbortSignal | undefined;
  remainingMs(): number;
}

export function createImagePreparationBudget(options?: {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}): ImagePreparationBudget {
  const deadline = Date.now() + (options?.timeoutMs ?? IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS);
  return {
    ...(options?.signal ? { signal: options.signal } : {}),
    remainingMs: () => Math.max(0, deadline - Date.now()),
  };
}

export function imagePreparationAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Image preparation aborted.", "AbortError");
}

function runLateResolve<T>(value: T, onLateResolve?: (value: T) => void): void {
  try {
    onLateResolve?.(value);
  } catch {
    // Ignore cleanup failures for work that settled after timeout or abort.
  }
}

export function withImagePreparationTimeout<T>(
  promise: Promise<T>,
  options?: {
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly onLateResolve?: ((value: T) => void) | undefined;
  },
): Promise<T> {
  const {
    timeoutMs = IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS,
    signal,
    onLateResolve,
  } = options ?? {};

  if (signal?.aborted || timeoutMs <= 0) {
    void promise.then(
      (value) => runLateResolve(value, onLateResolve),
      () => undefined,
    );
    return Promise.reject(
      signal?.aborted ? imagePreparationAbortError(signal) : new ImageAttachmentTimeoutError(),
    );
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => settle(() => reject(imagePreparationAbortError(signal!)));
    const timer = setTimeout(
      () => settle(() => reject(new ImageAttachmentTimeoutError())),
      timeoutMs,
    );

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => (settled ? runLateResolve(value, onLateResolve) : settle(() => resolve(value))),
      (error) => settle(() => reject(error)),
    );
  });
}

export type DownscalableImageMimeType = "image/png" | "image/jpeg";

export function downscalableImageMimeType(mimeType: string): DownscalableImageMimeType | null {
  const normalized = mimeType.toLowerCase();
  if (normalized === "image/png") return "image/png";
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "image/jpeg";
  return null;
}

export function fitImageAttachmentSize(size: {
  readonly width: number;
  readonly height: number;
}): { width: number; height: number } | null {
  const longestEdge = Math.max(size.width, size.height);
  if (longestEdge <= IMAGE_ATTACHMENT_MAX_EDGE) return null;
  const scale = IMAGE_ATTACHMENT_MAX_EDGE / longestEdge;
  return {
    width: Math.max(1, Math.min(IMAGE_ATTACHMENT_MAX_EDGE, Math.round(size.width * scale))),
    height: Math.max(1, Math.min(IMAGE_ATTACHMENT_MAX_EDGE, Math.round(size.height * scale))),
  };
}
