import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { FileSaveCoordinator } from "./fileSaveCoordinator";

function deferred<E = never>() {
  let resolve!: (result: AtomCommandResult<void, E>) => void;
  const promise = new Promise<AtomCommandResult<void, E>>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("FileSaveCoordinator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps pending state until an edit made during a write is also saved", async () => {
    vi.useFakeTimers();
    const firstWrite = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValueOnce(AsyncResult.success(undefined));
    const onPendingChange = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange,
      onConfirmed: vi.fn(),
    });

    coordinator.change("first");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.change("latest");
    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(1);

    firstWrite.resolve(AsyncResult.success(undefined));
    await vi.runAllTimersAsync();
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("latest");
    expect(onPendingChange.mock.calls.at(-1)).toEqual([false]);

    // Taking an edit back during a write leaves nothing to save after it.
    const thirdWrite = deferred();
    persist.mockReturnValueOnce(thirdWrite.promise);
    coordinator.change("third");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.change("third, more");
    coordinator.change("third");
    thirdWrite.resolve(AsyncResult.success(undefined));
    await vi.runAllTimersAsync();
    expect(persist).toHaveBeenCalledTimes(3);
    expect(onPendingChange.mock.calls.at(-1)).toEqual([false]);
  });

  it("saves an edit made inside the debounce window when the editor closes", async () => {
    vi.useFakeTimers();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("unsaved");
    coordinator.dispose();
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith("unsaved");
  });

  it("flushes an edit made while a write was in flight when the editor closes", async () => {
    vi.useFakeTimers();
    const inFlight = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(inFlight.promise)
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("first");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.change("latest");
    coordinator.dispose();
    inFlight.resolve(AsyncResult.success(undefined));
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("latest");
  });

  it("debounces edits made after a flush instead of writing each one immediately", async () => {
    vi.useFakeTimers();
    const inFlight = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(inFlight.promise)
      .mockResolvedValue(AsyncResult.success(undefined));
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange: vi.fn(),
      onConfirmed: vi.fn(),
    });

    coordinator.change("first");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.flush();
    coordinator.change("typed after flush");
    inFlight.resolve(AsyncResult.success(undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(persist).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith("typed after flush");
  });

  it("leaves the file pending when the latest write fails", async () => {
    vi.useFakeTimers();
    const onPendingChange = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist: vi
        .fn()
        .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("write failed")))),
      onPendingChange,
      onConfirmed: vi.fn(),
    });

    coordinator.change("latest");
    await vi.advanceTimersByTimeAsync(500);
    await Promise.resolve();
    expect(onPendingChange).toHaveBeenCalledWith(true);
    expect(onPendingChange).not.toHaveBeenCalledWith(false);
  });

  it("ignores a stale in-flight failure or success after discard and skips flushed retries", async () => {
    vi.useFakeTimers();
    const failedWrite = deferred<Error>();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, Error>>>()
      .mockReturnValueOnce(failedWrite.promise);
    const onPendingChange = vi.fn();
    const onConfirmed = vi.fn();
    const onFailed = vi.fn();
    const onSettled = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange,
      onConfirmed,
      onFailed,
      onSettled,
    });

    coordinator.change("discarded");
    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(1);

    // Flush sets retryFailedWrite while the write is still in flight, then discard abandons it.
    coordinator.flush();
    coordinator.discard();
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
    expect(onSettled).not.toHaveBeenCalled();

    failedWrite.resolve(AsyncResult.failure(Cause.fail(new Error("stale failure"))));
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledTimes(1);
    expect(onFailed).not.toHaveBeenCalled();
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledOnce();

    // A stale success after discard must not confirm the discarded draft either.
    const succeededWrite = deferred<Error>();
    persist.mockReturnValueOnce(succeededWrite.promise);
    coordinator.change("discarded again");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.discard();
    succeededWrite.resolve(AsyncResult.success(undefined));
    await vi.runAllTimersAsync();

    expect(persist).toHaveBeenCalledTimes(2);
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(2);
  });

  it("writes a post-discard draft after its debounce without letting the stale write confirm or fail it", async () => {
    vi.useFakeTimers();
    const staleWrite = deferred();
    const persist = vi
      .fn<(contents: string) => Promise<AtomCommandResult<void, never>>>()
      .mockReturnValueOnce(staleWrite.promise)
      .mockResolvedValueOnce(AsyncResult.success(undefined));
    const onPendingChange = vi.fn();
    const onConfirmed = vi.fn();
    const onFailed = vi.fn();
    const coordinator = new FileSaveCoordinator({
      debounceMs: 500,
      persist,
      onPendingChange,
      onConfirmed,
      onFailed,
    });

    coordinator.change("same text");
    await vi.advanceTimersByTimeAsync(500);
    coordinator.flush();
    coordinator.discard();
    coordinator.change("same text");
    expect(coordinator.isWritingOlderDraft).toBe(true);

    staleWrite.resolve(AsyncResult.success(undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(onConfirmed).toHaveBeenCalledExactlyOnceWith("same text");
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
  });
});
