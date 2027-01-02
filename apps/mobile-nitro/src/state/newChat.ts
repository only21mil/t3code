import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { rememberModelOptions } from "@t3tools/client-runtime/model-option-memory";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  modelSelectionsEqual,
  normalizeSelectionOptions,
  trimMessageText,
} from "@t3tools/shared/model";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { buildModelOptions, findModelOption } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import {
  type DraftAttachment,
  draftAttachmentsAtom,
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
} from "./composerAttachments.ts";
import {
  clearComposerDraft,
  type ComposerDraft,
  composerDraftsAtom,
  flushComposerDrafts,
  forgetNewChatTarget,
  moveComposerDraft,
  readComposerDraft,
  setComposerDraftText,
  setNewChatTarget,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { environmentPresentations } from "./environments.ts";
import { readNewChatSeed } from "./newThreadProject.ts";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment } from "./server.ts";
import {
  moveReviewComments,
  readPendingReviewComments,
  takeReviewComments,
  waitForReviewCommentsLoaded,
} from "./reviewComments.ts";
import {
  enqueueNewChat,
  holdQueuedChat,
  pendingTasksAtom as queuedTasksAtom,
  type QueuedNewChat,
  returnChatToDraft,
  startThreadOutbox,
  threadPendingMessageAtom,
} from "./threadOutbox.ts";
import {
  type ComposerSettings,
  composerSettingsAtom,
  environmentProjects,
  environmentThreadShells,
  projectHasThreadsAtom,
} from "./threads.ts";

/**
 * The new-thread draft, like apps/mobile's new-task flow: where it runs and on which branch. The
 * model and permissions sit in the composer settings of `threadId`, the id the thread is created
 * with, so the composer's model picker edits them as it does for a thread.
 */
export type NewChatDraft = {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  /** null follows the project's default (`defaultThreadEnvMode`). */
  readonly workspaceMode: "local" | "worktree" | null;
  /** The new worktree's base branch; null takes the checkout's current branch. */
  readonly baseBranch: string | null;
  /** null follows the project's `newWorktreesStartFromOrigin`. */
  readonly startFromOrigin: boolean | null;
  /** Tracked repositories the new worktree takes, by path; null leaves the choice to the server. */
  readonly repositories: ReadonlyArray<string> | null;
  /** A pull request the thread starts from, in its own worktree at the PR's head. */
  readonly pullRequestReference?: string;
  /** `/captain` armed this draft: its thread starts as a captain. */
  readonly captain?: boolean;
  /** The group the thread joins; it stays when the draft moves to another project. */
  readonly group?: ThreadGroup;
};

const freshDraft = (previous?: NewChatDraft): NewChatDraft => ({
  threadId: ThreadId.make(randomUUID()),
  environmentId: previous?.environmentId ?? null,
  projectId: previous?.projectId ?? null,
  workspaceMode: null,
  baseBranch: null,
  startFromOrigin: null,
  repositories: null,
});

function startFreshDraftOnProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  setPendingMoveSource(null);
  appAtomRegistry.set(newChatDraftAtom, { ...freshDraft(), environmentId, projectId });
}

function retainLockedDraftTarget(draft: NewChatDraft): void {
  const sourceRef = sourceRefOf(draft);
  if (sourceRef === null || draft.projectId === null) return;
  if (!isNewChatDraftVoiceActive(draft) && !isNewChatDraftMachineLocked(draft)) return;
  const sourceKey = `${sourceRef.environmentId}:${sourceRef.threadId}`;
  if (readComposerDraft(sourceKey).newChat !== undefined) return;
  const { modelSelection, runtimeMode } = appAtomRegistry.get(composerSettingsAtom(sourceRef));
  setNewChatTarget(
    { ...draft, environmentId: sourceRef.environmentId, projectId: draft.projectId },
    {
      ...(modelSelection !== undefined ? { modelSelection } : {}),
      ...(runtimeMode !== undefined ? { runtimeMode } : {}),
      ...(isModelRevalidationPending(sourceKey, modelSelection)
        ? { pendingModelRevalidation: true }
        : {}),
      attachments: readDraftAttachments(sourceKey),
    },
  );
}

/** Points the draft at another project; its branch and repository picks belonged to the old one. */
export function selectNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId === environmentId && draft.projectId === projectId) return;
  if (draft === null) {
    startFreshDraftOnProject(environmentId, projectId);
    return;
  }
  if (!updateNewChat({ environmentId, projectId, baseBranch: null, repositories: null })) {
    // Keep a machine-bound or recording draft in Unsent and start a fresh draft on the chosen project.
    Atom.batch(() => {
      retainLockedDraftTarget(draft);
      startFreshDraftOnProject(environmentId, projectId);
    });
  }
}

/** Clears a removed project from the draft, unless the draft has since moved to another one. */
export function leaveNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId !== environmentId || draft.projectId !== projectId) return;
  updateNewChat({ projectId: null, baseBranch: null, repositories: null });
}

export const newChatDraftAtom = Atom.make<NewChatDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-draft"),
);

/** Draft key whose voice recording or transcription is in flight, kept on its environment until settled. */
export const activeVoiceDraftKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:active-voice-draft-key"),
);

/** Draft keys with an in-flight private secret save, kept on their environment until inserted. */
export const savingSecretDraftKeysAtom = Atom.make<Readonly<Record<string, number>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:saving-secret-draft-keys"),
);

export function beginComposerSecretSave(draftKey: string): () => void {
  appAtomRegistry.update(savingSecretDraftKeysAtom, (current) => ({
    ...current,
    [draftKey]: (current[draftKey] ?? 0) + 1,
  }));
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    appAtomRegistry.update(savingSecretDraftKeysAtom, (current) => {
      const nextCount = (current[draftKey] ?? 0) - 1;
      if (nextCount > 0) return { ...current, [draftKey]: nextCount };
      const { [draftKey]: _removed, ...rest } = current;
      return rest;
    });
  };
}

// When a draft switches to an environment with no project yet, its saved content stays on the
// original key until a destination project is chosen, so leaving or relaunching keeps it in Unsent.
export const pendingMoveSourceAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-pending-move-source"),
);

function setPendingMoveSource(next: ScopedThreadRef | null): void {
  appAtomRegistry.set(pendingMoveSourceAtom, next);
}

function sourceRefOf(draft: NewChatDraft): ScopedThreadRef | null {
  const pendingMoveSource = appAtomRegistry.get(pendingMoveSourceAtom);
  if (pendingMoveSource?.threadId === draft.threadId) return pendingMoveSource;
  return draft.environmentId === null
    ? null
    : { environmentId: draft.environmentId, threadId: draft.threadId };
}

export function newChatDraftSourceEnvironmentId(draft: NewChatDraft): EnvironmentId | null {
  return sourceRefOf(draft)?.environmentId ?? null;
}

export function newChatDraftSourceKey(draft: NewChatDraft): string | null {
  const sourceRef = sourceRefOf(draft);
  return sourceRef === null ? null : `${sourceRef.environmentId}:${sourceRef.threadId}`;
}

export function isNewChatDraftMachineLocked(draft: NewChatDraft | null): boolean {
  if (draft === null) return false;
  const sourceKey = newChatDraftSourceKey(draft);
  return (
    sourceKey !== null &&
    (pastedSecretReferenceFiles(readComposerDraft(sourceKey).text).length > 0 ||
      (appAtomRegistry.get(savingSecretDraftKeysAtom)[sourceKey] ?? 0) > 0)
  );
}

export function isNewChatDraftVoiceActive(draft: NewChatDraft | null): boolean {
  if (draft === null) return false;
  const sourceKey = newChatDraftSourceKey(draft);
  return sourceKey !== null && appAtomRegistry.get(activeVoiceDraftKeyAtom) === sourceKey;
}

function newChatTitle(text: string, attachments: ReadonlyArray<DraftAttachment>) {
  return deriveThreadTitleSeed(
    {
      text,
      attachments: attachments.map((attachment) => ({
        type: attachment.kind === "image" ? "image" : "file",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      })),
    },
    mNow,
  );
}

const creationStartedAtom = Atom.family(({ environmentId, threadId }: ScopedThreadRef) =>
  Atom.make(
    (get) =>
      get(threadPendingMessageAtom(`${environmentId}:${threadId}`)) !== null ||
      get(environmentThreadShells.threadShellAtom({ environmentId, threadId })) !== null,
  ),
);

const unsentNewChatsReadyAtom = Atom.make(false).pipe(Atom.keepAlive);
export const newChatReadyAtom = Atom.family((key: string) =>
  Atom.make(
    (get) => get(unsentNewChatsReadyAtom) || !get(composerDraftsAtom)[key]?.newChatFromCache,
  ),
);

/** `activeDraftKey` is the composer key of the draft open beside the list, which it leaves out. */
export const pendingTasksAtom = Atom.family((activeDraftKey: string | undefined) => {
  const saved = Atom.map(composerDraftsAtom, (drafts) =>
    Object.values(drafts).filter(
      ({ newChat }) => newChat && `${newChat.environmentId}:${newChat.threadId}` !== activeDraftKey,
    ),
  ).pipe(
    Atom.withEquality<ReadonlyArray<ComposerDraft>>(
      (a, b) => a.length === b.length && a.every((draft, i) => draft === b[i]),
    ),
  );
  return Atom.make((get) => {
    const drafts = get(saved).flatMap(({ text, newChat }) => {
      if (!newChat) return [];
      const draftKey = `${newChat.environmentId}:${newChat.threadId}`;
      if (!get(newChatReadyAtom(draftKey)) || get(creationStartedAtom(newChat))) return [];
      const attachments = get(draftAttachmentsAtom(draftKey));
      if (text.trim() === "" && attachments.length === 0) return [];
      return [
        {
          key: `draft-task:${draftKey}`,
          draftKey,
          draft: newChat,
          environmentId: newChat.environmentId,
          projectId: newChat.projectId,
          branch: newChat.workspaceMode === "local" ? null : newChat.baseBranch,
          title: newChatTitle(text, attachments),
        },
      ];
    });
    return [...drafts.reverse(), ...get(queuedTasksAtom)];
  });
});

export type PendingTask = Atom.Type<ReturnType<typeof pendingTasksAtom>>[number];

let threadFilesRestored = false;

// An existing thread's unsent files, once: a later pass would bring back files a send has taken.
function restoreThreadDraftFiles() {
  if (threadFilesRestored) return;
  threadFilesRestored = true;
  for (const [key, { files, newChat }] of Object.entries(appAtomRegistry.get(composerDraftsAtom))) {
    if (files && !newChat && readDraftAttachments(key).length === 0) {
      restoreDraftAttachments(key, files.environmentId, files.attachments);
    }
  }
}

/** Gives each unsent new chat back the model, permissions and files it was saved with. */
export async function restoreUnsentNewChats(): Promise<void> {
  const [outboxReady] = await Promise.all([
    startThreadOutbox(),
    // With the drafts' text, so a thread's draft is never shown without its files.
    waitForComposerDraftsLoaded().then(restoreThreadDraftFiles),
    waitForReviewCommentsLoaded(),
  ]);
  if (!outboxReady || appAtomRegistry.get(unsentNewChatsReadyAtom)) return;
  const drafts = appAtomRegistry.get(composerDraftsAtom);
  for (const [key, { text, newChat, newChatPicks, newChatFromCache }] of Object.entries(drafts)) {
    if (!newChatFromCache || !newChat) continue;
    if (appAtomRegistry.get(creationStartedAtom(newChat))) {
      forgetNewChatTarget(key);
      // A kill during the send can leave its text here too; anything else is a follow-up.
      if (appAtomRegistry.get(threadPendingMessageAtom(key))?.text === trimMessageText(text)) {
        clearComposerDraft(key);
      }
      continue;
    }
    if (!newChatPicks) continue;
    const { attachments, pendingModelRevalidation, ...picks } = newChatPicks;
    // A composer opened before the file was read keeps what was picked in it since.
    const settings = composerSettingsAtom(newChat);
    if (Object.keys(appAtomRegistry.get(settings)).length === 0) {
      appAtomRegistry.set(settings, picks);
    }
    if (readDraftAttachments(key).length === 0) {
      restoreDraftAttachments(key, newChat.environmentId, attachments);
    }
    if (pendingModelRevalidation && picks.modelSelection !== undefined) {
      const currentSettings = appAtomRegistry.get(settings);
      const activeSelection = currentSettings.modelSelection ?? picks.modelSelection;
      if (modelSelectionsEqual(activeSelection, picks.modelSelection)) {
        scheduleMigratedModelRevalidation(newChat, newChat.projectId, picks.modelSelection);
      } else {
        clearSavedPendingModelRevalidation(key, picks.modelSelection);
      }
    }
  }
  appAtomRegistry.set(unsentNewChatsReadyAtom, true);
}

const sending = new Map<ThreadId, Promise<unknown>>();

/** Marks the draft as sending until `run` (handoff, navigation and reset) settles. */
export function sendNewChat<T>(threadId: ThreadId, run: () => Promise<T>): Promise<T> {
  const pending: Promise<T> = run().finally(() => {
    if (sending.get(threadId) === pending) sending.delete(threadId);
  });
  sending.set(threadId, pending);
  return pending;
}

/** Settles once the draft's send has handed off and reset, or failed. */
export function newChatSent(threadId: ThreadId): Promise<void> {
  return (sending.get(threadId) ?? Promise.resolve()).then(
    () => undefined,
    () => undefined,
  );
}

/** Moves a removed checkout's unsent new chats, files included, to another checkout of its project. */
export async function moveUnsentNewChats(
  from: ScopedProjectRef,
  to: ScopedProjectRef,
): Promise<void> {
  await restoreUnsentNewChats();
  const readUnsent = () =>
    Object.entries(appAtomRegistry.get(composerDraftsAtom)).flatMap(
      ([key, { newChat, newChatPicks }]) =>
        newChat?.environmentId === from.environmentId &&
        newChat.projectId === from.projectId &&
        !appAtomRegistry.get(creationStartedAtom(newChat))
          ? [{ key, newChat, picks: newChatPicks ?? { attachments: [] } }]
          : [],
    );
  // A send that fails puts its content back, so it moves only once settled.
  await Promise.all(readUnsent().map(({ newChat }) => newChatSent(newChat.threadId)));

  const sameMachine = to.environmentId === from.environmentId;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(to.environmentId));
  const models = buildModelOptions(config, null, to.projectId);
  const unsent = readUnsent();
  Atom.batch(() => {
    for (const { key, newChat, picks } of unsent) {
      const moved = {
        ...newChat,
        ...to,
        // Another machine may lack the branch.
        baseBranch: sameMachine ? newChat.baseBranch : null,
        repositories: null,
      };
      if (sameMachine) {
        setNewChatTarget(moved, picks);
      } else {
        const { modelSelection, attachments, pendingModelRevalidation: _pending, ...rest } = picks;
        const settings = {
          ...rest,
          ...(modelSelection && findModelOption(config, models, modelSelection)
            ? { modelSelection }
            : {}),
        };
        const movedKey = `${to.environmentId}:${newChat.threadId}`;
        moveComposerDraft(key, movedKey);
        moveDraftAttachments(key, movedKey, to.environmentId);
        moveReviewComments(newChat, moved);
        appAtomRegistry.set(composerSettingsAtom(moved), settings);
        setNewChatTarget(moved, { ...settings, attachments });
        forgetNewChatTarget(key);
      }
      if (appAtomRegistry.get(newChatDraftAtom)?.threadId === newChat.threadId) {
        appAtomRegistry.set(newChatDraftAtom, moved);
      }
    }
  });
}

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  setPendingMoveSource(null);
  const preferences = readPreferences();
  const previous = appAtomRegistry.get(newChatDraftAtom);
  const remembered = preferences.lastThreadProject;
  const seed = !preferences.useLastProjectForNewThreads
    ? null
    : remembered !== null
      ? {
          environmentId: EnvironmentId.make(remembered.environmentId),
          projectId: ProjectId.make(remembered.projectId),
        }
      : previous;
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    ...readNewChatSeed({
      environmentId: seed?.environmentId ?? null,
      projectId: seed?.projectId ?? null,
    }),
  });
}

/** Opens a draft on the pull request's project, to run in the PR's worktree. */
export function beginNewChatFromPullRequest(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly pullRequestReference: string;
}): NewChatDraft {
  setPendingMoveSource(null);
  const draft: NewChatDraft = {
    ...freshDraft(),
    environmentId: input.environmentId,
    projectId: input.projectId,
    workspaceMode: "worktree",
    pullRequestReference: input.pullRequestReference,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  return draft;
}

/** Opens a draft on one of a group's projects, for a thread that joins the group. */
export function beginNewChatInGroup(projectRef: ScopedProjectRef, group: ThreadGroup): void {
  setPendingMoveSource(null);
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    group,
  });
}

type PendingMigratedModel = {
  readonly projectId: ProjectId;
  readonly selection: ModelSelection;
  readonly stop: () => void;
};

const pendingModelRevalidations = new Map<string, PendingMigratedModel>();

// Gate on real connection phase plus the current session's bootstrap config so neither
// app-return display masking nor a retained pre-reconnect projection can cancel early.
const liveRevalidationConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ServerConfig | null => {
    const phase = get(environmentPresentations.connectionPhaseAtom(environmentId));
    const initialConfig = get(environmentSession.initialConfigValueAtom(environmentId));
    return phase === "connected" && initialConfig !== null ? initialConfig : null;
  }).pipe(Atom.withLabel(`nitro:live-revalidation-config:${environmentId}`)),
);

function readLiveRevalidationConfig(environmentId: EnvironmentId): ServerConfig | null {
  return appAtomRegistry.get(liveRevalidationConfigAtom(environmentId));
}

export function isModelRevalidationPending(
  key: string,
  selection: ModelSelection | undefined,
): boolean {
  if (selection === undefined) return false;
  const entry = pendingModelRevalidations.get(key);
  return entry !== undefined && modelSelectionsEqual(entry.selection, selection);
}

function clearSavedPendingModelRevalidation(key: string, selection: ModelSelection): void {
  const saved = readComposerDraft(key);
  if (
    saved.newChat === undefined ||
    saved.newChatPicks?.pendingModelRevalidation !== true ||
    saved.newChatPicks.modelSelection === undefined ||
    !modelSelectionsEqual(saved.newChatPicks.modelSelection, selection)
  ) {
    return;
  }
  const { pendingModelRevalidation: _cleared, ...restPicks } = saved.newChatPicks;
  setNewChatTarget(saved.newChat, restPicks);
}

function cancelPendingModelRevalidation(key: string): void {
  const entry = pendingModelRevalidations.get(key);
  if (entry === undefined) return;
  pendingModelRevalidations.delete(key);
  entry.stop();
}

function revalidateMigratedModelPick(
  ref: ScopedThreadRef,
  projectId: ProjectId | null,
  config: ServerConfig,
): void {
  const key = `${ref.environmentId}:${ref.threadId}`;
  const entry = pendingModelRevalidations.get(key);
  if (entry === undefined) return;
  const currentSettings = appAtomRegistry.get(composerSettingsAtom(ref));
  const saved = readComposerDraft(key);
  const activeSelection = currentSettings.modelSelection ?? saved.newChatPicks?.modelSelection;
  if (activeSelection === undefined || !modelSelectionsEqual(activeSelection, entry.selection)) {
    cancelPendingModelRevalidation(key);
    clearSavedPendingModelRevalidation(key, entry.selection);
    return;
  }
  const effectiveProjectId = projectId ?? saved.newChat?.projectId ?? entry.projectId;
  const models = buildModelOptions(config, entry.selection, effectiveProjectId);
  if (findModelOption(config, models, entry.selection) !== null) {
    cancelPendingModelRevalidation(key);
    clearSavedPendingModelRevalidation(key, entry.selection);
    return;
  }
  cancelPendingModelRevalidation(key);
  Atom.batch(() => {
    if (
      currentSettings.modelSelection !== undefined &&
      modelSelectionsEqual(currentSettings.modelSelection, entry.selection)
    ) {
      const { modelSelection: _dropped, ...restSettings } = currentSettings;
      appAtomRegistry.set(composerSettingsAtom(ref), restSettings);
    }
    if (
      saved.newChat !== undefined &&
      saved.newChatPicks?.modelSelection !== undefined &&
      modelSelectionsEqual(saved.newChatPicks.modelSelection, entry.selection)
    ) {
      const {
        modelSelection: _savedDropped,
        pendingModelRevalidation: _pendingDropped,
        ...restPicks
      } = saved.newChatPicks;
      setNewChatTarget(saved.newChat, restPicks);
    } else {
      clearSavedPendingModelRevalidation(key, entry.selection);
    }
  });
}

function scheduleMigratedModelRevalidation(
  toRef: ScopedThreadRef,
  projectId: ProjectId,
  selection: ModelSelection,
): void {
  const toKey = `${toRef.environmentId}:${toRef.threadId}`;
  cancelPendingModelRevalidation(toKey);
  const liveConfig = readLiveRevalidationConfig(toRef.environmentId);
  if (liveConfig !== null) {
    pendingModelRevalidations.set(toKey, { projectId, selection, stop: () => {} });
    revalidateMigratedModelPick(toRef, projectId, liveConfig);
    return;
  }
  const stop = appAtomRegistry.subscribe(
    liveRevalidationConfigAtom(toRef.environmentId),
    (nextLiveConfig) => {
      if (nextLiveConfig === null) return;
      const liveDraft = appAtomRegistry.get(newChatDraftAtom);
      const liveProjectId =
        liveDraft?.threadId === toRef.threadId && liveDraft.environmentId === toRef.environmentId
          ? liveDraft.projectId
          : null;
      revalidateMigratedModelPick(toRef, liveProjectId, nextLiveConfig);
    },
  );
  pendingModelRevalidations.set(toKey, { projectId, selection, stop });
}

type UpdateNewChatOptions = {
  /** Prepared prompt from the destination machine so a triage draft updates its playbook link before moving. */
  readonly preparedTriagePrompt?: string;
};

function readMoveSourceState(fromRef: ScopedThreadRef) {
  const fromKey = `${fromRef.environmentId}:${fromRef.threadId}`;
  const source = readComposerDraft(fromKey);
  const ready = appAtomRegistry.get(newChatReadyAtom(fromKey));
  const liveAttachments = readDraftAttachments(fromKey);
  const cachedPicks = !ready ? source.newChatPicks : undefined;
  const {
    attachments: cachedAttachments,
    pendingModelRevalidation: _cachedPending,
    ...cachedSettings
  } = cachedPicks ?? {
    attachments: [],
  };
  const sourceSettings = appAtomRegistry.get(composerSettingsAtom(fromRef));
  const hasSourceSettings = Object.keys(sourceSettings).length > 0;
  const hadPendingImports = draftImportsPending(fromKey);
  const hasSource =
    source.text !== "" ||
    source.records.length > 0 ||
    source.newChat !== undefined ||
    source.newChatPicks !== undefined ||
    liveAttachments.length > 0 ||
    cachedAttachments.length > 0 ||
    hadPendingImports ||
    readPendingReviewComments(fromRef).length > 0 ||
    hasSourceSettings;
  return {
    fromKey,
    source,
    liveAttachments,
    cachedAttachments,
    cachedSettings,
    sourceSettings,
    hasSourceSettings,
    hadPendingImports,
    hasSource,
  };
}

function canSwitchNewChatEnvironment(
  fromRef: ScopedThreadRef,
  toEnv: EnvironmentId,
  options: UpdateNewChatOptions | undefined,
): boolean {
  if (fromRef.environmentId === toEnv) return true;
  const fromKey = `${fromRef.environmentId}:${fromRef.threadId}`;
  const text = readComposerDraft(fromKey).text;
  if (pastedSecretReferenceFiles(text).length > 0) return false;
  if ((appAtomRegistry.get(savingSecretDraftKeysAtom)[fromKey] ?? 0) > 0) return false;
  if (appAtomRegistry.get(activeVoiceDraftKeyAtom) === fromKey) return false;
  if (isTriagePrompt(text) && options?.preparedTriagePrompt === undefined) return false;
  return true;
}

function moveNewChatDraftContent(
  fromRef: ScopedThreadRef,
  to: NewChatDraft,
  options: UpdateNewChatOptions | undefined,
): void {
  const fromEnv = fromRef.environmentId;
  const toEnv = to.environmentId;
  if (toEnv === null) return;
  const pendingMoveSource = appAtomRegistry.get(pendingMoveSourceAtom);
  if (fromEnv === toEnv) {
    if (pendingMoveSource?.threadId === to.threadId) setPendingMoveSource(null);
    return;
  }
  const sourceState = readMoveSourceState(fromRef);
  if (!sourceState.hasSource) {
    if (pendingMoveSource?.threadId === to.threadId) setPendingMoveSource(null);
    return;
  }
  // Keep the draft and its Unsent target on the original environment until a destination project is chosen.
  if (to.projectId === null) {
    setPendingMoveSource(fromRef);
    return;
  }
  setPendingMoveSource(null);

  const {
    fromKey,
    source,
    liveAttachments,
    cachedAttachments,
    cachedSettings,
    sourceSettings,
    hasSourceSettings,
    hadPendingImports,
  } = sourceState;
  const toRef: ScopedThreadRef = { environmentId: toEnv, threadId: to.threadId };
  const toKey = `${toEnv}:${to.threadId}`;
  const effectiveSettings: ComposerSettings = hasSourceSettings ? sourceSettings : cachedSettings;

  const { modelSelection, ...restSettings } = effectiveSettings;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(toEnv));
  const liveConfig = readLiveRevalidationConfig(toEnv);
  const models = buildModelOptions(config, modelSelection ?? null, to.projectId);
  const nextSettings: ComposerSettings = {
    ...restSettings,
    ...(modelSelection && (config === null || findModelOption(config, models, modelSelection))
      ? { modelSelection }
      : {}),
  };
  const needsModelRevalidation = nextSettings.modelSelection !== undefined && liveConfig === null;

  // Forget the old target before moving text so moveComposerDraft does not copy the old env target.
  forgetNewChatTarget(fromKey);
  if (source.text !== "" || source.records.length > 0) {
    moveComposerDraft(fromKey, toKey);
  }
  if (options?.preparedTriagePrompt !== undefined) {
    const movedText = readComposerDraft(toKey).text;
    const nextText = replaceTriagePlaybookLink(movedText, options.preparedTriagePrompt);
    if (nextText !== movedText) setComposerDraftText(toKey, nextText);
  }
  const persistedAttachments = liveAttachments.length > 0 ? liveAttachments : cachedAttachments;
  const shouldPersistTarget =
    readComposerDraft(toKey).text.trim() !== "" ||
    persistedAttachments.length > 0 ||
    hadPendingImports;
  // Set the destination target before moving attachments so setDraft never writes an orphan thread `files` entry.
  if (shouldPersistTarget) {
    setNewChatTarget(
      { ...to, environmentId: toEnv, projectId: to.projectId },
      {
        ...nextSettings,
        attachments: persistedAttachments,
        ...(needsModelRevalidation ? { pendingModelRevalidation: true } : {}),
      },
    );
  }
  moveDraftAttachments(fromKey, toKey, toEnv);
  if (liveAttachments.length === 0 && cachedAttachments.length > 0) {
    restoreDraftAttachments(toKey, toEnv, cachedAttachments);
  }
  if (
    shouldPersistTarget &&
    readComposerDraft(toKey).text.trim() === "" &&
    readDraftAttachments(toKey).length === 0 &&
    cachedAttachments.length === 0 &&
    !draftImportsPending(toKey)
  ) {
    forgetNewChatTarget(toKey);
  }
  moveReviewComments(fromRef, toRef);

  if (hasSourceSettings || Object.keys(nextSettings).length > 0) {
    appAtomRegistry.set(composerSettingsAtom(toRef), nextSettings);
  }
  if (hasSourceSettings) {
    appAtomRegistry.set(composerSettingsAtom(fromRef), {});
  }
  cancelPendingModelRevalidation(fromKey);
  if (needsModelRevalidation && nextSettings.modelSelection !== undefined) {
    scheduleMigratedModelRevalidation(toRef, to.projectId, nextSettings.modelSelection);
  } else {
    cancelPendingModelRevalidation(toKey);
  }
}

export function updateNewChat(
  patch: Partial<Omit<NewChatDraft, "threadId">>,
  options?: UpdateNewChatOptions,
): boolean {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return false;
  // A pull request belongs to the project it was opened on.
  const sameProject =
    (patch.environmentId === undefined || patch.environmentId === current.environmentId) &&
    (patch.projectId === undefined || patch.projectId === current.projectId);
  const { pullRequestReference, ...rest } = {
    ...current,
    ...(sameProject ? {} : { pullRequestReference: undefined }),
    ...patch,
  };
  // The saved draft's schema takes a missing key, not an undefined one.
  const next: NewChatDraft = {
    ...rest,
    ...(pullRequestReference !== undefined ? { pullRequestReference } : {}),
  };
  const fromRef = sourceRefOf(current);
  if (
    fromRef !== null &&
    next.environmentId !== null &&
    !canSwitchNewChatEnvironment(fromRef, next.environmentId, options)
  ) {
    return false;
  }
  Atom.batch(() => {
    if (fromRef !== null) moveNewChatDraftContent(fromRef, next, options);
    appAtomRegistry.set(newChatDraftAtom, next);
  });
  return true;
}

export function projectSettingsOf(config: ServerConfig | null, project: EnvironmentProject | null) {
  return resolveProjectSettings(
    config?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
  ).settings;
}

/**
 * The model a new thread starts on when the composer has no pick, as apps/mobile resolves it:
 * the project's default, else the model last used for a new chat (`lastUsed`), else the provider
 * default. A default is swapped for the fallback while its limit is spent. The t3.json project
 * file's overrides are not read.
 */
export function defaultNewThreadModel(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
  lastUsed: ModelSelection | null,
): ModelSelection | null {
  const settings = projectSettingsOf(config, project);
  const options = buildModelOptions(config, null, project?.id ?? null);
  const projectDefault = settings.defaultModelSelection ?? null;
  const usableDefault =
    projectDefault !== null && findModelOption(config, options, projectDefault) !== null
      ? projectDefault
      : null;
  const lastOption = findModelOption(config, options, lastUsed);
  const usableLast =
    lastUsed !== null &&
    lastOption !== null &&
    (!lastOption.isLegacy || lastOption.driver === "antigravity")
      ? normalizeSelectionOptions(lastUsed, lastOption.driver, lastOption.capabilities)
      : null;
  const defaultSelection =
    usableDefault ??
    options.find((option) => option.isDefault)?.selection ??
    options[0]?.selection ??
    null;
  return resolveNewThreadModelSelection({
    defaultSelection,
    explicitSelection: usableDefault === null ? usableLast : null,
    fallbackSelection: config?.settings.fallbackModelSelection ?? null,
    providers: config?.providers ?? [],
    now: Date.now(),
    ...(config ? { settings: config.settings } : {}),
    projectId: project?.id ?? null,
  }).selection;
}

/** Keeps a pick's options for its model and, in a new chat, the pick for the next new chat. */
export function rememberModelPick(threadId: ThreadId, pick: ModelSelection): void {
  void savePreferences({
    modelOptionMemory: rememberModelOptions(readPreferences().modelOptionMemory, pick),
    ...(appAtomRegistry.get(newChatDraftAtom)?.threadId === threadId
      ? { lastModelSelection: pick }
      : {}),
  });
}

export function defaultNewThreadRuntimeMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): RuntimeMode {
  return projectSettingsOf(config, project).defaultRuntimeMode;
}

/** Where a project's new thread runs unless the draft picks: its first may stay in a new folder. */
export const defaultWorkspaceModeAtom = Atom.family(
  ({ environmentId, projectId }: ScopedProjectRef) =>
    Atom.make((get) => {
      const config = get(serverEnvironment.configValueAtom(environmentId));
      const project = get(environmentProjects.projectAtom({ environmentId, projectId }));
      const projectSettings = resolveProjectSettings(
        config?.settings ?? DEFAULT_SERVER_SETTINGS,
        projectId,
        project,
        null,
      );
      const modeWhen = (projectHasThreads: boolean) =>
        resolveNewThreadEnvMode({
          projectId,
          projectSettings,
          workspaceRoot: project?.workspaceRoot ?? null,
          newProjectsRoot: config?.newProjectsRoot,
          projectHasThreads,
        });
      const first = modeWhen(false);
      const later = modeWhen(true);
      // Grouping every thread by project is only worth it when the answer depends on it.
      return first !== later && get(projectHasThreadsAtom({ environmentId, projectId }))
        ? later
        : first;
    }).pipe(Atom.withLabel(`nitro:default-workspace-mode:${environmentId}:${projectId}`)),
);

/**
 * Saves the thread with its first message to the outbox, which creates it as apps/mobile's outbox
 * delivers a new task. Resolves once it is saved: why it could not be, else whether it waits for
 * its environment (`queued`) rather than starting now.
 */
export async function startNewChat(input: {
  readonly draft: NewChatDraft;
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  /** The records the text's mention chips name. */
  readonly mentions?: OrchestrationMessageContext | undefined;
  readonly currentBranch: string | null;
  /** null while the project's refs are unread, as when its environment is offline. */
  readonly isGitRepo: boolean | null;
  /** A non-Git project folder whose tracked Git repositories can still get a worktree. */
  readonly tracksGitRepositories: boolean;
}): Promise<
  | { readonly failure: string; readonly discardDraft?: boolean }
  | { readonly failure: null; readonly queued: boolean }
> {
  const { draft, text } = input;
  if (draft.environmentId === null || draft.projectId === null) {
    return { failure: mNow(msg("Choose a project first.")) };
  }
  const environmentId = draft.environmentId;
  // Read live: a `/captain` in this same send armed it after the last render.
  const current = appAtomRegistry.get(newChatDraftAtom);
  const captain = (current?.threadId === draft.threadId ? current : draft).captain === true;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId: draft.projectId }),
  );
  if (project === null) return { failure: mNow(msg("This project is not loaded yet.")) };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const settings = appAtomRegistry.get(
    composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
  const lastModel = readPreferences().lastModelSelection;
  const modelSelection =
    settings.modelSelection ?? defaultNewThreadModel(config, project, lastModel);
  if (modelSelection === null) {
    return { failure: mNow(msg("No model is available on this environment.")) };
  }
  const runtimeMode =
    settings.runtimeMode !== undefined &&
    managedRuntimeModeDenial(config?.managedPolicy, settings.runtimeMode) === undefined
      ? settings.runtimeMode
      : defaultNewThreadRuntimeMode(config, project);
  const canWorktree = input.isGitRepo !== false || input.tracksGitRepositories;
  const workspaceMode = canWorktree
    ? (draft.workspaceMode ??
      appAtomRegistry.get(defaultWorkspaceModeAtom({ environmentId, projectId: project.id })))
    : "local";
  const branch =
    workspaceMode === "worktree" ? (draft.baseBranch ?? input.currentBranch) : input.currentBranch;
  const startFromOrigin =
    input.isGitRepo !== false &&
    (draft.startFromOrigin ?? projectSettingsOf(config, project).newWorktreesStartFromOrigin);
  // Context chips added to the draft, such as the pull request it starts from.
  const chips = takeReviewComments(
    { environmentId, threadId: draft.threadId },
    text,
    undefined,
    input.mentions?.records.length,
  );
  const records = [...(input.mentions?.records ?? []), ...(chips.context?.records ?? [])];
  const title = newChatTitle(text, input.attachments);
  const outcome = await enqueueNewChat({
    environmentId,
    threadId: draft.threadId,
    messageId: MessageId.make(randomUUID()),
    commandId: CommandId.make(randomUUID()),
    text: chips.text,
    ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
    ...(workspaceMode === "worktree" && draft.pullRequestReference
      ? { pullRequestReference: draft.pullRequestReference }
      : {}),
    ...(draft.group ? { group: draft.group } : {}),
    attachments: input.attachments,
    title,
    modelSelection,
    runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    projectId: project.id,
    projectTitle: project.title,
    projectCwd: project.workspaceRoot,
    workspaceMode,
    branch,
    startFromOrigin,
    ...(workspaceMode === "worktree" && draft.repositories !== null
      ? { repositories: draft.repositories }
      : {}),
    ...(captain && config?.settings.captainsEnabled !== false ? { captain: true } : {}),
    createdAt: new Date().toISOString(),
  }).catch((error: unknown) => {
    chips.restore();
    throw error;
  });
  if (outcome === null) chips.restore();
  else chips.commit();
  if (outcome === null || outcome === "removed") {
    return {
      failure: mNow(msg("The task could not be saved to the outbox.")),
      discardDraft: outcome === "removed",
    };
  }
  if (!appAtomRegistry.get(unsentNewChatsReadyAtom)) void restoreUnsentNewChats();
  armLiveActivityForLocalWork({
    environmentId,
    threadTitle: title,
    projectTitle: project.title,
  });
  // The last pick can belong to another draft than the one sent.
  const picked = settings.modelSelection;
  if (picked && !(lastModel && modelSelectionsEqual(lastModel, picked))) {
    void savePreferences({ lastModelSelection: picked });
  }
  if (!isScratchProject(project, config?.scratchWorkspaceRoot)) {
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId !== environmentId || last?.projectId !== project.id) {
      void savePreferences({ lastThreadProject: { environmentId, projectId: project.id } });
    }
  }
  return { failure: null, queued: outcome.queued };
}

/** Opens a chat the outbox has not sent as the new-chat draft; resolves what became of the chat. */
export async function editQueuedChat(chat: QueuedNewChat) {
  const release = chat.attempted ? null : holdQueuedChat(chat.messageId);
  if (release === null) return "sending";
  try {
    const outcome = await returnChatToDraft(chat, ThreadId.make(randomUUID()));
    if (typeof outcome === "string") return outcome;
    appAtomRegistry.set(newChatDraftAtom, outcome);
    return "unsent";
  } finally {
    release();
  }
}

/** Starts the next draft once the sent one has left the screen, so it never shows blank. */
export function resetNewChat(sent: NewChatDraft): void {
  const pendingMoveSource = appAtomRegistry.get(pendingMoveSourceAtom);
  if (pendingMoveSource?.threadId === sent.threadId) setPendingMoveSource(null);
  if (sent.environmentId !== null) {
    cancelPendingModelRevalidation(`${sent.environmentId}:${sent.threadId}`);
  }
  forgetNewChatTarget(`${sent.environmentId}:${sent.threadId}`);
  // The outbox already holds the chat; a kill before the delayed save would bring the draft back.
  void flushComposerDrafts();
  // A draft opened since is the user's next thread; only the one sent is replaced.
  if (appAtomRegistry.get(newChatDraftAtom)?.threadId !== sent.threadId) return;
  appAtomRegistry.set(
    newChatDraftAtom,
    readPreferences().useLastProjectForNewThreads ? freshDraft(sent) : freshDraft(),
  );
}
