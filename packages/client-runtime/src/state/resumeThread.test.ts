import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  releaseRuntimeModePick,
  resumeThread,
  startQueuedRun,
  syncThreadRuntimeMode,
} from "./resumeThread.ts";

const runId = RunId.make("run-limited");
const failure = AsyncResult.failure(Cause.fail(new Error("not connected")));
const supervisedPolicy: ManagedPolicySummary = {
  organization: "Acme",
  lockedSettings: [],
  limits: { maxRuntimeMode: "approval-required" },
};

function setup(options: { readonly startTurnFails?: boolean } = {}) {
  const calls: Array<{ readonly command: string; readonly input: unknown }> = [];
  const record =
    (command: string, fails = false) =>
    async (request: { readonly input: unknown }) => {
      calls.push({ command, input: request.input });
      return fails ? failure : AsyncResult.success(undefined);
    };
  const base = {
    thread: {
      environmentId: EnvironmentId.make("env"),
      id: ThreadId.make("thread"),
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    modelSelection: null,
    messageId: MessageId.make("message"),
    createdAt: "2026-10-30T00:00:00.000Z",
    setRuntimeMode: record("setRuntimeMode"),
    setInteractionMode: record("setInteractionMode"),
    startTurn: record("startTurn", options.startTurnFails),
    reorderQueuedRun: record("reorderQueuedRun"),
    resumeQueue: record("resumeQueue"),
  } as const;
  return { calls, base };
}

describe("syncThreadRuntimeMode", () => {
  it("persists a changed runtime mode and releases the local pick once saved", async () => {
    const { calls, base } = setup();
    let settings: { readonly runtimeMode?: RuntimeMode; readonly other: number } = {
      runtimeMode: "approval-required",
      other: 1,
    };

    const result = await syncThreadRuntimeMode({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: settings.runtimeMode,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      onSaved: (saved) => {
        settings = releaseRuntimeModePick(settings, saved);
      },
    });

    expect(result).toMatchObject({ _tag: "Success", value: "approval-required" });
    expect(calls).toEqual([
      {
        command: "setRuntimeMode",
        input: {
          threadId: base.thread.id,
          runtimeMode: "approval-required",
          createdAt: base.createdAt,
          waitForSession: true,
          resendAfterSocketLoss: true,
        },
      },
    ]);
    expect(settings).toEqual({ other: 1 });
  });

  it("preserves a newer local pick made while setRuntimeMode is in flight", async () => {
    const { base } = setup();
    const pending = Promise.withResolvers<AsyncResult.Success<undefined>>();
    let settings: { readonly runtimeMode?: RuntimeMode } = { runtimeMode: "approval-required" };

    const syncing = syncThreadRuntimeMode({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: settings.runtimeMode,
      createdAt: base.createdAt,
      setRuntimeMode: () => pending.promise,
      onSaved: (saved) => {
        settings = releaseRuntimeModePick(settings, saved);
      },
    });
    settings = { runtimeMode: "auto" };
    pending.resolve(AsyncResult.success(undefined));

    expect(await syncing).toMatchObject({ _tag: "Success", value: "approval-required" });
    expect(settings).toEqual({ runtimeMode: "auto" });
  });

  it("enforces managed policy before dispatching setRuntimeMode", async () => {
    const { calls, base } = setup();
    let savedCalls = 0;

    const result = await syncThreadRuntimeMode({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: undefined,
      managedPolicy: supervisedPolicy,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      onSaved: () => {
        savedCalls += 1;
      },
    });

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect((Cause.squash(result.cause) as Error).message).toBe(
        "Acme limits threads to Supervised.",
      );
    }
    expect(calls).toEqual([]);
    expect(savedCalls).toBe(0);
  });

  it("clears a redundant pick matching the thread without dispatching setRuntimeMode", async () => {
    const { calls, base } = setup();
    let settings: { readonly runtimeMode?: RuntimeMode } = { runtimeMode: "full-access" };

    const result = await syncThreadRuntimeMode({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: settings.runtimeMode,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      onSaved: (saved) => {
        settings = releaseRuntimeModePick(settings, saved);
      },
    });

    expect(result).toMatchObject({ _tag: "Success", value: "full-access" });
    expect(calls).toEqual([]);
    expect(settings).toEqual({});
  });

  it("forces setRuntimeMode when an explicit pick races an in-flight send", async () => {
    const { calls, base } = setup();
    let settings: { readonly runtimeMode?: RuntimeMode } = { runtimeMode: "full-access" };

    const result = await syncThreadRuntimeMode({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: settings.runtimeMode,
      forceSync: true,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      onSaved: (saved) => {
        settings = releaseRuntimeModePick(settings, saved);
      },
    });

    expect(result).toMatchObject({ _tag: "Success", value: "full-access" });
    expect(calls.map((call) => call.command)).toEqual(["setRuntimeMode"]);
    expect(settings).toEqual({});
  });

  it("omits waitForSession when opted out while still resending after socket loss", async () => {
    const { calls, base } = setup();
    const result = await syncThreadRuntimeMode({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: "approval-required",
      waitForSession: false,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
    });

    expect(result).toMatchObject({ _tag: "Success", value: "approval-required" });
    expect(calls).toEqual([
      {
        command: "setRuntimeMode",
        input: {
          threadId: base.thread.id,
          runtimeMode: "approval-required",
          createdAt: base.createdAt,
          resendAfterSocketLoss: true,
        },
      },
    ]);
  });
});

describe("startQueuedRun", () => {
  const firstRunId = RunId.make("run-1");
  const secondRunId = RunId.make("run-2");

  it("persists a changed runtime mode before starting a held queued run", async () => {
    const { calls, base } = setup();
    const savedModes: Array<RuntimeMode> = [];

    const result = await startQueuedRun({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      runId: secondRunId,
      firstQueuedRunId: firstRunId,
      queueHeld: true,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: "approval-required",
      managedPolicy: supervisedPolicy,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      onRuntimeModeSaved: (mode) => savedModes.push(mode),
      reorderQueuedRun: base.reorderQueuedRun,
      resumeQueue: base.resumeQueue,
    });

    expect(result._tag).toBe("Success");
    expect(calls).toEqual([
      {
        command: "setRuntimeMode",
        input: {
          threadId: base.thread.id,
          runtimeMode: "approval-required",
          createdAt: base.createdAt,
          waitForSession: true,
          resendAfterSocketLoss: true,
        },
      },
      {
        command: "resumeQueue",
        input: { threadId: base.thread.id, runId: secondRunId },
      },
    ]);
    expect(savedModes).toEqual(["approval-required"]);
  });

  it("skips redundant queued-run.start when lowering an unheld ceiling-blocked head run", async () => {
    const { calls, base } = setup();

    const result = await startQueuedRun({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      runId: firstRunId,
      firstQueuedRunId: firstRunId,
      queueHeld: false,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: "approval-required",
      managedPolicy: supervisedPolicy,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      reorderQueuedRun: base.reorderQueuedRun,
      resumeQueue: base.resumeQueue,
    });

    expect(result).toMatchObject({ _tag: "Success", value: "approval-required" });
    expect(calls.map((call) => call.command)).toEqual(["setRuntimeMode"]);
  });

  it("reorders a chosen non-head run to the front before lowering an unheld ceiling-blocked queue", async () => {
    const { calls, base } = setup();

    const result = await startQueuedRun({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      runId: secondRunId,
      firstQueuedRunId: firstRunId,
      queueHeld: false,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: "approval-required",
      managedPolicy: supervisedPolicy,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      reorderQueuedRun: base.reorderQueuedRun,
      resumeQueue: base.resumeQueue,
    });

    expect(result).toMatchObject({ _tag: "Success", value: "approval-required" });
    expect(calls).toEqual([
      {
        command: "reorderQueuedRun",
        input: {
          threadId: base.thread.id,
          runId: secondRunId,
          beforeRunId: firstRunId,
          waitForSession: true,
          resendAfterSocketLoss: true,
        },
      },
      {
        command: "setRuntimeMode",
        input: {
          threadId: base.thread.id,
          runtimeMode: "approval-required",
          createdAt: base.createdAt,
          waitForSession: true,
          resendAfterSocketLoss: true,
        },
      },
    ]);
  });

  it("does not lower runtime mode when reordering the chosen run fails", async () => {
    const { calls, base } = setup();

    const result = await startQueuedRun({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      runId: secondRunId,
      firstQueuedRunId: firstRunId,
      queueHeld: false,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: "approval-required",
      managedPolicy: supervisedPolicy,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      reorderQueuedRun: async (request) => {
        calls.push({ command: "reorderQueuedRun", input: request.input });
        return failure;
      },
      resumeQueue: base.resumeQueue,
    });

    expect(result._tag).toBe("Failure");
    expect(calls.map((call) => call.command)).toEqual(["reorderQueuedRun"]);
  });

  it("refuses a still-disallowed runtime mode before reordering or dispatching", async () => {
    const { calls, base } = setup();

    const result = await startQueuedRun({
      environmentId: base.thread.environmentId,
      threadId: base.thread.id,
      runId: secondRunId,
      firstQueuedRunId: firstRunId,
      queueHeld: false,
      currentRuntimeMode: "full-access",
      pickedRuntimeMode: "auto",
      managedPolicy: supervisedPolicy,
      createdAt: base.createdAt,
      setRuntimeMode: base.setRuntimeMode,
      reorderQueuedRun: base.reorderQueuedRun,
      resumeQueue: base.resumeQueue,
    });

    expect(result._tag).toBe("Failure");
    expect(calls).toEqual([]);
  });
});

describe("resumeThread", () => {
  it("continues the limited run before resuming its held queue", async () => {
    const { calls, base } = setup();
    const result = await resumeThread({ ...base, resumableRunId: runId, queueHeld: true });

    expect(result._tag).toBe("Success");
    expect(calls.map((call) => call.command)).toEqual(["startTurn", "resumeQueue"]);
    expect(calls[0]?.input).toMatchObject({
      manualContinuationOfRunId: runId,
      dispatchMode: "start",
    });
  });

  it("does not resume the queue when the continuation fails", async () => {
    const { calls, base } = setup({ startTurnFails: true });
    const result = await resumeThread({ ...base, resumableRunId: runId, queueHeld: true });

    expect(result).toBe(failure);
    expect(calls.map((call) => call.command)).toEqual(["startTurn"]);
  });

  it("saves changed modes to the thread before continuing and notifies onRuntimeModeSaved", async () => {
    const { calls, base } = setup();
    const savedModes: Array<RuntimeMode> = [];
    await resumeThread({
      ...base,
      runtimeMode: "approval-required",
      pickedRuntimeMode: "approval-required",
      onRuntimeModeSaved: (mode) => savedModes.push(mode),
      interactionMode: "plan",
      resumableRunId: runId,
      queueHeld: false,
    });

    expect(calls.map((call) => call.command)).toEqual([
      "setRuntimeMode",
      "setInteractionMode",
      "startTurn",
    ]);
    expect(savedModes).toEqual(["approval-required"]);
  });

  it("resumes a held queue directly when no run needs continuing", async () => {
    const { calls, base } = setup();
    await resumeThread({ ...base, resumableRunId: null, queueHeld: true });

    expect(calls.map((call) => call.command)).toEqual(["resumeQueue"]);
  });

  it("saves changed runtime mode without overwriting interaction mode before resuming a held queue without a resumable run", async () => {
    const { calls, base } = setup();
    const result = await resumeThread({
      ...base,
      thread: { ...base.thread, interactionMode: "plan" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      resumableRunId: null,
      queueHeld: true,
    });

    expect(result._tag).toBe("Success");
    expect(calls).toEqual([
      {
        command: "setRuntimeMode",
        input: {
          threadId: base.thread.id,
          runtimeMode: "approval-required",
          createdAt: base.createdAt,
          waitForSession: true,
          resendAfterSocketLoss: true,
        },
      },
      {
        command: "resumeQueue",
        input: { threadId: base.thread.id },
      },
    ]);
  });

  it("does not resume the queue when saving runtimeMode fails", async () => {
    const { calls, base } = setup();
    const result = await resumeThread({
      ...base,
      runtimeMode: "approval-required",
      resumableRunId: null,
      queueHeld: true,
      setRuntimeMode: async (request) => {
        calls.push({ command: "setRuntimeMode", input: request.input });
        return failure;
      },
    });

    expect(result._tag).toBe("Failure");
    expect(calls.map((call) => call.command)).toEqual(["setRuntimeMode"]);
  });

  it("enforces managed policy before resuming", async () => {
    const { calls, base } = setup();
    const result = await resumeThread({
      ...base,
      managedPolicy: supervisedPolicy,
      resumableRunId: runId,
      queueHeld: true,
    });

    expect(result._tag).toBe("Failure");
    expect(calls).toEqual([]);
  });
});
