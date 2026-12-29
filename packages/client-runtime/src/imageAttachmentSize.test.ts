import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  fitImageAttachmentSize,
  IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS,
  ImageAttachmentTimeoutError,
  withImagePreparationTimeout,
} from "./imageAttachmentSize.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("fitImageAttachmentSize", () => {
  it("scales the longest edge down to the limit", () => {
    expect(fitImageAttachmentSize({ width: 4000, height: 2000 })).toEqual({
      width: 2000,
      height: 1000,
    });
  });
});

describe("withImagePreparationTimeout", () => {
  it("rejects stalled work after the default timeout and runs late-resolve cleanup", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<string>();
    const onLateResolve = vi.fn();

    const raced = withImagePreparationTimeout(pending.promise, { onLateResolve });
    const rejection = expect(raced).rejects.toBeInstanceOf(ImageAttachmentTimeoutError);

    await vi.advanceTimersByTimeAsync(IMAGE_ATTACHMENT_PREPARATION_TIMEOUT_MS);
    await rejection;

    pending.resolve("late-resource");
    await Promise.resolve();
    expect(onLateResolve).toHaveBeenCalledExactlyOnceWith("late-resource");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects immediately when aborted and cleans up its timer", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = Promise.withResolvers<string>();

    const raced = withImagePreparationTimeout(pending.promise, { signal: controller.signal });
    const rejection = expect(raced).rejects.toThrow();

    controller.abort(new DOMException("Cancelled", "AbortError"));
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });
});
