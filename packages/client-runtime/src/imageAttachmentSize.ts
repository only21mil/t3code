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
 * Bounds non-image file copies (such as 50 MB PDFs or videos from cloud providers on slower links)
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
  const timeoutMs = options?.timeoutMs ?? IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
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

function settleLate<T>(promise: Promise<T>, onLateResolve?: (value: T) => void): void {
  void promise.then(
    (value) => runLateResolve(value, onLateResolve),
    () => undefined,
  );
}

export function withImagePreparationTimeout<T>(
  promise: Promise<T>,
  options?: {
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly onLateResolve?: ((value: T) => void) | undefined;
  },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS;
  const signal = options?.signal;
  const onLateResolve = options?.onLateResolve;

  if (signal?.aborted) {
    settleLate(promise, onLateResolve);
    return Promise.reject(imagePreparationAbortError(signal));
  }
  if (timeoutMs <= 0) {
    settleLate(promise, onLateResolve);
    return Promise.reject(new ImageAttachmentTimeoutError());
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled || !signal) return;
      settled = true;
      cleanup();
      reject(imagePreparationAbortError(signal));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ImageAttachmentTimeoutError());
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        if (settled) {
          runLateResolve(value, onLateResolve);
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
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
