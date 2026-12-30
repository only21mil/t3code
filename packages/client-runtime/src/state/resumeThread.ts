import type {
  ReorderQueuedRunInput,
  ResumeThreadQueueInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  StartThreadTurnInput,
} from "../operations/index.ts";
import { managedRuntimeModeDenial } from "../contractLabels.ts";
import type { AtomCommandResult } from "./runtime.ts";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isRuntimeModeAbove,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { M } from "gt-i18n";

type Command<Input, E> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, E>>;

/** Drops a local runtime mode pick once saved, keeping any newer pick made while saving. */
export function releaseRuntimeModePick<T extends { readonly runtimeMode?: RuntimeMode }>(
  current: T,
  saved: RuntimeMode,
): T {
  if (current.runtimeMode === undefined || current.runtimeMode !== saved) return current;
  const { runtimeMode: _cleared, ...rest } = current;
  return rest as T;
}

/**
 * Enforces managed policy and persists any pending composer runtime mode change on an existing
 * thread before a turn or resumed queue runs. Calls `onSaved` once the pick is persisted (or
 * already matches the thread) so later changes from other clients are not shadowed.
 */
export async function syncThreadRuntimeMode<E>(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly currentRuntimeMode: RuntimeMode;
  readonly pickedRuntimeMode: RuntimeMode | undefined;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly resolveMessage?: M;
  readonly createdAt: string;
  readonly forceSync?: boolean;
  readonly waitForSession?: boolean;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly onSaved?: (runtimeMode: RuntimeMode) => void;
}): Promise<AtomCommandResult<RuntimeMode, E | Error>> {
  const runtimeMode = input.pickedRuntimeMode ?? input.currentRuntimeMode;
  const denial = managedRuntimeModeDenial(input.managedPolicy, runtimeMode, input.resolveMessage);
  if (denial !== undefined) {
    return AsyncResult.failure(Cause.fail(new Error(denial)));
  }
  if (
    runtimeMode !== input.currentRuntimeMode ||
    (input.forceSync === true && input.pickedRuntimeMode !== undefined)
  ) {
    const saved = await input.setRuntimeMode({
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        runtimeMode,
        createdAt: input.createdAt,
        ...(input.waitForSession ? { waitForSession: true, resendAfterSocketLoss: true } : {}),
      },
    });
    if (saved._tag === "Failure") return AsyncResult.failure(saved.cause);
    input.onSaved?.(runtimeMode);
  } else if (input.pickedRuntimeMode !== undefined) {
    input.onSaved?.(runtimeMode);
  }
  return AsyncResult.success(runtimeMode);
}

/**
 * Starts a chosen queued user message on an idle thread after syncing any runtime mode pick.
 * Lowering an unheld ceiling-blocked thread auto-starts the queue head on the server, so reorder
 * first and skip the redundant `queued-run.start`.
 */
export async function startQueuedRun<E>(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly firstQueuedRunId: RunId | undefined;
  readonly queueHeld: boolean;
  readonly currentRuntimeMode: RuntimeMode;
  readonly pickedRuntimeMode: RuntimeMode | undefined;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly resolveMessage?: M;
  readonly createdAt: string;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly onRuntimeModeSaved?: (runtimeMode: RuntimeMode) => void;
  readonly reorderQueuedRun: Command<ReorderQueuedRunInput, E>;
  readonly resumeQueue: Command<ResumeThreadQueueInput, E>;
}): Promise<AtomCommandResult<unknown, E | Error>> {
  const nextRuntimeMode = input.pickedRuntimeMode ?? input.currentRuntimeMode;
  const denial = managedRuntimeModeDenial(
    input.managedPolicy,
    nextRuntimeMode,
    input.resolveMessage,
  );
  if (denial !== undefined) {
    return AsyncResult.failure(Cause.fail(new Error(denial)));
  }
  const maxRuntimeMode = input.managedPolicy?.limits?.maxRuntimeMode;
  const loweringUnheldCeiling =
    !input.queueHeld &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(input.currentRuntimeMode, maxRuntimeMode) &&
    nextRuntimeMode !== input.currentRuntimeMode;
  if (
    loweringUnheldCeiling &&
    input.firstQueuedRunId !== undefined &&
    input.firstQueuedRunId !== input.runId
  ) {
    const moved = await input.reorderQueuedRun({
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        runId: input.runId,
        beforeRunId: input.firstQueuedRunId,
      },
    });
    if (moved._tag === "Failure") return moved;
  }
  const syncedMode = await syncThreadRuntimeMode({
    environmentId: input.environmentId,
    threadId: input.threadId,
    currentRuntimeMode: input.currentRuntimeMode,
    pickedRuntimeMode: input.pickedRuntimeMode,
    managedPolicy: input.managedPolicy,
    ...(input.resolveMessage === undefined ? {} : { resolveMessage: input.resolveMessage }),
    createdAt: input.createdAt,
    setRuntimeMode: input.setRuntimeMode,
    ...(input.onRuntimeModeSaved === undefined ? {} : { onSaved: input.onRuntimeModeSaved }),
  });
  if (syncedMode._tag === "Failure" || loweringUnheldCeiling) return syncedMode;
  return input.resumeQueue({
    environmentId: input.environmentId,
    input: { threadId: input.threadId, runId: input.runId },
  });
}

/** Resolves to the first failed command's result, or the last successful one. */
export async function resumeThread<E>(input: {
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  };
  readonly resumableRunId: RunId | null;
  readonly queueHeld: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly pickedRuntimeMode?: RuntimeMode | undefined;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly resolveMessage?: M;
  readonly onRuntimeModeSaved?: (runtimeMode: RuntimeMode) => void;
  readonly interactionMode: ProviderInteractionMode;
  readonly modelSelection: ModelSelection | null;
  readonly messageId: MessageId;
  readonly createdAt: string;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly setInteractionMode: Command<SetThreadInteractionModeInput, E>;
  readonly startTurn: Command<StartThreadTurnInput, E>;
  readonly resumeQueue: Command<ResumeThreadQueueInput, E>;
}): Promise<AtomCommandResult<unknown, E | Error>> {
  const { thread, interactionMode, createdAt } = input;
  const environmentId = thread.environmentId;
  // A turn or resumed queue on an existing thread runs with the thread's saved runtime mode.
  const syncedMode = await syncThreadRuntimeMode({
    environmentId,
    threadId: thread.id,
    currentRuntimeMode: thread.runtimeMode,
    pickedRuntimeMode:
      input.pickedRuntimeMode !== undefined
        ? input.pickedRuntimeMode
        : input.runtimeMode !== thread.runtimeMode
          ? input.runtimeMode
          : undefined,
    managedPolicy: input.managedPolicy,
    ...(input.resolveMessage === undefined ? {} : { resolveMessage: input.resolveMessage }),
    createdAt,
    setRuntimeMode: input.setRuntimeMode,
    ...(input.onRuntimeModeSaved === undefined ? {} : { onSaved: input.onRuntimeModeSaved }),
  });
  if (syncedMode._tag === "Failure") return syncedMode;
  const runtimeMode = syncedMode.value;
  // The server holds the queue behind a stopped or usage-limited run until that run is continued.
  if (input.resumableRunId !== null) {
    if (interactionMode !== thread.interactionMode) {
      const saved = await input.setInteractionMode({
        environmentId,
        input: { threadId: thread.id, interactionMode, createdAt },
      });
      if (saved._tag === "Failure") return saved;
    }
    const continued = await input.startTurn({
      environmentId,
      input: {
        creationSource: "mobile",
        threadId: thread.id,
        manualContinuationOfRunId: input.resumableRunId,
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
        message: {
          messageId: input.messageId,
          role: "user",
          text: "",
          attachments: [],
        },
        runtimeMode,
        interactionMode,
        dispatchMode: "start",
      },
    });
    if (continued._tag === "Failure" || !input.queueHeld) return continued;
  }
  return input.resumeQueue({ environmentId, input: { threadId: thread.id } });
}
