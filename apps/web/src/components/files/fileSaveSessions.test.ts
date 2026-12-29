import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createFileSaveSessions,
  type FileSaveSessionDeps,
  type FileSaveTarget,
} from "./fileSaveSessions";

const target: FileSaveTarget = {
  environmentId: EnvironmentId.make("file-save-sessions"),
  cwd: "/workspace",
  relativePath: "file.txt",
};

function setup() {
  vi.useFakeTimers();
  const state = {
    writable: true,
    unsaved: null as string | null,
    onWritable: [] as Array<() => void>,
  };
  const persist = vi.fn<FileSaveSessionDeps["persist"]>(async () => AsyncResult.success(undefined));
  const confirm = vi.fn((_target: FileSaveTarget, _contents: string) => true);
  const onPendingChange = vi.fn();
  const dismissFailure = vi.fn();
  const reportFailure = vi.fn<FileSaveSessionDeps["reportFailure"]>(() => dismissFailure);
  const sessions = createFileSaveSessions({
    debounceMs: 500,
    canPersist: () => state.writable,
    subscribeWritable: (_target, onWritable) => {
      state.onWritable.push(onWritable);
      return () => {
        state.onWritable = state.onWritable.filter((listener) => listener !== onWritable);
      };
    },
    persist,
    confirm,
    reportFailure,
    readUnsaved: () => state.unsaved,
  });
  const writes = () => persist.mock.calls.map(([written, contents]) => [written, contents]);
  return {
    state,
    sessions,
    persist,
    confirm,
    reportFailure,
    dismissFailure,
    onPendingChange,
    writes,
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

describe("file save sessions", () => {
  it("debounces edits and clears the pending marker once confirmed", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "a");
    h.sessions.change(target, "ab");
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "ab"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("flushes on the last release and drops edits from retired editors", async () => {
    using h = setup();
    const releaseFirst = h.sessions.acquire(target, h.onPendingChange);
    const releaseSecond = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "pending edit");
    releaseFirst();
    expect(h.persist).not.toHaveBeenCalled();
    releaseSecond();
    h.sessions.change(target, "stale editor contents");
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([[target, "pending edit"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("resumes an unsaved draft when a session is created", async () => {
    using h = setup();
    h.state.unsaved = "pending draft";
    h.sessions.acquire(target, h.onPendingChange);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "pending draft"]]);
  });

  it("writes a rejoining surface's edit last, over the released session's queued draft", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "X");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(target, "Y");
    release();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "Z");
    await vi.advanceTimersByTimeAsync(500);
    finishWrite();
    await vi.runAllTimersAsync();
    expect(h.writes().at(-1)).toEqual([target, "Z"]);
  });

  it("shows one failure at a time and reports again once it is dismissed", async () => {
    using h = setup();
    const failure = AsyncResult.failure(Cause.fail("permission denied"));
    h.persist
      .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(failure);
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "a");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledOnce();
    h.sessions.change(target, "ab");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledOnce();

    const [, , dismiss] = h.reportFailure.mock.calls[0]!;
    dismiss();
    h.sessions.change(target, "abc");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledTimes(2);
    expect(h.reportFailure).toHaveBeenLastCalledWith(target, failure, expect.any(Function));
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
  });

  it("keeps edits pending while unwritable and resumes them when access returns", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.state.writable = false;
    h.sessions.change(target, "pending edit");
    h.state.unsaved = "pending edit";
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);

    h.state.writable = true;
    for (const onWritable of h.state.onWritable) onWritable();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "pending edit"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("drops a released surface's retained listener when another surface reacquires or after release flush settles", async () => {
    using h = setup();
    let finishFirstWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirstWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );

    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const releaseA = h.sessions.acquire(target, listenerA);
    h.sessions.change(target, "from A");
    await vi.advanceTimersByTimeAsync(500);
    releaseA();
    listenerA.mockClear();

    // Surface B reacquires before Surface A's release flush settles.
    const releaseB = h.sessions.acquire(target, listenerB);
    finishFirstWrite();
    await vi.runAllTimersAsync();

    expect(listenerA).not.toHaveBeenCalled();
    expect(listenerB).toHaveBeenLastCalledWith("file.txt", false);

    // Further edits on Surface B must never reach released Surface A.
    h.sessions.change(target, "from B");
    await vi.advanceTimersByTimeAsync(500);
    expect(listenerA).not.toHaveBeenCalled();
    expect(listenerB).toHaveBeenLastCalledWith("file.txt", false);

    // Reacquiring with the same listener during a release flush must not leak its lease count.
    let finishSecondWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSecondWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    h.sessions.change(target, "flush B");
    await vi.advanceTimersByTimeAsync(500);
    releaseB();

    const releaseB2 = h.sessions.acquire(target, listenerB);
    const listenerC = vi.fn();
    const releaseC = h.sessions.acquire(target, listenerC);
    finishSecondWrite();
    await vi.runAllTimersAsync();

    releaseB2();
    listenerB.mockClear();
    h.sessions.change(target, "from C");
    await vi.advanceTimersByTimeAsync(500);
    expect(listenerB).not.toHaveBeenCalled();
    expect(listenerC).toHaveBeenLastCalledWith("file.txt", false);

    // After the final release flush settles, the session is closed and unsubscribed.
    releaseC();
    await vi.runAllTimersAsync();
    expect(h.state.onWritable).toHaveLength(0);
  });

  it("ignores a stale in-flight write after discard and cleans up a released session once it settles", async () => {
    using h = setup();
    let finishWrite!: (result: Awaited<ReturnType<FileSaveSessionDeps["persist"]>>) => void;
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = resolve;
        }),
    );

    const listener = vi.fn();
    const release = h.sessions.acquire(target, listener);
    h.sessions.change(target, "draft");
    await vi.advanceTimersByTimeAsync(500);
    release();
    h.sessions.discard(target);
    expect(listener).toHaveBeenLastCalledWith("file.txt", false);
    listener.mockClear();

    finishWrite(AsyncResult.failure(Cause.fail("stale failure")));
    await vi.runAllTimersAsync();

    expect(h.reportFailure).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.persist).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
    expect(h.state.onWritable).toHaveLength(0);
  });
});
