import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TRIAGE_PROMPT_FILE_NAME } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const {
  attachmentStore,
  configAtoms,
  draftImportsPending,
  enqueueNewChat,
  initialConfigAtoms,
  moveDraftAttachments,
  phaseAtoms,
  readDraftAttachments,
  restoreDraftAttachments,
  saved,
  settingsAtoms,
} = vi.hoisted(() => {
  const attachmentStore = new Map<string, ReadonlyArray<typeof photo>>();
  const configAtoms = new Map<string, Atom.Writable<object | null>>();
  const initialConfigAtoms = new Map<string, Atom.Writable<object | null>>();
  const phaseAtoms = new Map<string, Atom.Writable<string | undefined>>();
  const settingsAtoms = new Map<string, Atom.Writable<object>>();
  return {
    attachmentStore,
    configAtoms,
    initialConfigAtoms,
    phaseAtoms,
    saved: {
      config: null as object | null,
      configs: new Map<string, object | null>(),
      initialConfigs: new Map<string, object | null>(),
      phases: new Map<string, string | undefined>(),
      extraDrafts: {} as Record<string, object>,
      preferences: { useLastProjectForNewThreads: false, lastThreadProject: null } as object,
    },
    settingsAtoms,
    draftImportsPending: vi.fn<(key: string) => boolean>(() => false),
    enqueueNewChat: vi.fn<typeof import("./threadOutbox.ts").enqueueNewChat>(async () => ({
      queued: true,
    })),
    readDraftAttachments: vi.fn((key: string) => attachmentStore.get(key) ?? []),
    moveDraftAttachments: vi.fn((from: string, to: string, _environmentId: EnvironmentId) => {
      const moved = attachmentStore.get(from) ?? [];
      if (moved.length === 0) return;
      attachmentStore.set(to, [...(attachmentStore.get(to) ?? []), ...moved]);
      attachmentStore.delete(from);
    }),
    restoreDraftAttachments: vi.fn(
      (key: string, _environmentId: EnvironmentId, attachments: ReadonlyArray<typeof photo>) => {
        attachmentStore.set(key, [...attachments]);
      },
    ),
  };
});

const photo = {
  id: "photo",
  path: "composer-attachments/photo.png",
  name: "photo.png",
  mimeType: "image/png",
  sizeBytes: 10,
  kind: "image" as const,
  width: 1,
  height: 1,
  thumbnailPath: "",
};

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "thread",
  t3Platform: () => ({
    readDocumentFile: async () => {
      const draft = appAtomRegistry.get(newChatDraftAtom);
      const newChat = { ...draft, threadId: "unsent", baseBranch: "release" };
      return JSON.stringify({
        version: 1,
        drafts: {
          "env:existing": { text: "Follow-up" },
          "env:queued": {
            text: "Queued",
            newChat: { ...newChat, threadId: "queued" },
            newChatPicks: { attachments: [photo] },
          },
          "env:sent": { text: "Sent", newChat: { ...newChat, threadId: "sent" } },
          "env:unsent": {
            text: "Check the build",
            newChat,
            newChatPicks: {
              modelSelection: { instanceId: "claude", model: "haiku" },
              runtimeMode: "approval-required",
              attachments: [photo],
            },
          },
          ...saved.extraDrafts,
        },
      });
    },
    writeDocumentFile: async () => {},
  }),
}));
vi.mock("./composerAttachments.ts", () => ({
  draftAttachmentsAtom: () => Atom.make([]),
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./newThreadProject.ts", () => ({ readNewChatSeed: (seed: object) => seed }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => saved.preferences,
  savePreferences: async (patch: object) => {
    saved.preferences = { ...saved.preferences, ...patch };
  },
}));
vi.mock("./environments.ts", () => ({
  environmentPresentations: {
    connectionPhaseAtom: (environmentId: string) => {
      let atom = phaseAtoms.get(environmentId);
      if (atom === undefined) {
        atom = Atom.make<string | undefined>(saved.phases.get(environmentId)).pipe(Atom.keepAlive);
        phaseAtoms.set(environmentId, atom);
      }
      return atom;
    },
  },
}));
vi.mock("./server.ts", () => ({
  environmentSession: {
    initialConfigValueAtom: (environmentId: string) => {
      let atom = initialConfigAtoms.get(environmentId);
      if (atom === undefined) {
        atom = Atom.make<object | null>(saved.initialConfigs.get(environmentId) ?? null).pipe(
          Atom.keepAlive,
        );
        initialConfigAtoms.set(environmentId, atom);
      }
      return atom;
    },
  },
  serverEnvironment: {
    configValueAtom: (environmentId: string | null) => {
      const key = environmentId ?? "__null__";
      let atom = configAtoms.get(key);
      if (atom === undefined) {
        const initial =
          environmentId !== null && saved.configs.has(environmentId)
            ? (saved.configs.get(environmentId) ?? null)
            : saved.config;
        atom = Atom.make<object | null>(initial).pipe(Atom.keepAlive);
        configAtoms.set(key, atom);
      }
      return atom;
    },
  },
}));
vi.mock("./threadOutbox.ts", () => ({
  enqueueNewChat,
  pendingTasksAtom: Atom.make([]),
  startThreadOutbox: vi.fn(async () => true).mockImplementationOnce(() => outboxReady.promise),
  threadPendingMessageAtom: (key: string) => (key === "env:queued" ? queued : Atom.make(null)),
}));
vi.mock("./threads.ts", () => ({
  projectHasThreadsAtom: () => projectHasThreads,
  environmentThreadShells: {
    threadShellAtom: ({ threadId }: { threadId: string }) =>
      Atom.make(threadId === "sent" ? {} : null),
  },
  composerSettingsAtom: ({
    environmentId,
    threadId,
  }: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => {
    if (threadId.startsWith("switch")) {
      const key = `${environmentId}:${threadId}`;
      let atom = settingsAtoms.get(key);
      if (atom === undefined) {
        atom = Atom.make<object>({}).pipe(Atom.keepAlive);
        settingsAtoms.set(key, atom);
      }
      return atom;
    }
    return threadId === "unsent"
      ? unsentSettings
      : threadId === "unpicked"
        ? Atom.make({})
        : threadId === "picked"
          ? Atom.make({ modelSelection: lastUsed })
          : Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } });
  },
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/projects/repo", scripts: [] }),
  },
}));

import * as drafts from "./composerDrafts.ts";
import {
  activeVoiceDraftKeyAtom,
  beginComposerSecretSave,
  beginNewChat,
  beginNewChatFromPullRequest,
  isModelRevalidationPending,
  isNewChatDraftMachineLocked,
  moveUnsentNewChats,
  newChatDraftAtom,
  newChatDraftSourceEnvironmentId,
  newChatSent,
  pendingMoveSourceAtom,
  pendingTasksAtom,
  resetNewChat,
  selectNewChatProject,
  restoreUnsentNewChats,
  sendNewChat,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { addPullRequestContext, readPendingReviewComments } from "./reviewComments.ts";

const lastUsed = {
  instanceId: "claudeAgent",
  model: "fable",
  options: [{ id: "effort", value: "max" }],
};
const unsentSettings = Atom.make<object>({}).pipe(Atom.keepAlive);
const queued = Atom.make<object | null>({}).pipe(Atom.keepAlive);
const projectHasThreads = Atom.make(false).pipe(Atom.keepAlive);
const outboxReady = Promise.withResolvers<boolean>();

const pullRequestReference = "https://github.com/acme/repo/pull/123";

const setEnvConfig = (environmentId: string, config: object | null) => {
  saved.configs.set(environmentId, config);
  const existing = configAtoms.get(environmentId);
  if (existing !== undefined) appAtomRegistry.set(existing, config);
};

const setEnvInitialConfig = (environmentId: string, config: object | null) => {
  saved.initialConfigs.set(environmentId, config);
  const existing = initialConfigAtoms.get(environmentId);
  if (existing !== undefined) appAtomRegistry.set(existing, config);
};

const setEnvPhase = (environmentId: string, phase: string | undefined) => {
  saved.phases.set(environmentId, phase);
  const existing = phaseAtoms.get(environmentId);
  if (existing !== undefined) appAtomRegistry.set(existing, phase);
};

const setDefaultConfig = (config: object | null) => {
  saved.config = config;
  for (const [key, atom] of configAtoms) {
    if (key !== "__null__" && !saved.configs.has(key)) appAtomRegistry.set(atom, config);
  }
};

beforeEach(() => {
  enqueueNewChat.mockClear();
  moveDraftAttachments.mockClear();
  restoreDraftAttachments.mockClear();
  draftImportsPending.mockReset();
  draftImportsPending.mockReturnValue(false);
  attachmentStore.clear();
  settingsAtoms.clear();
  saved.configs.clear();
  saved.initialConfigs.clear();
  saved.phases.clear();
  saved.extraDrafts = {};
  for (const [key, atom] of configAtoms) {
    appAtomRegistry.set(atom, key === "__null__" ? null : saved.config);
  }
  for (const atom of initialConfigAtoms.values()) {
    appAtomRegistry.set(atom, null);
  }
  for (const atom of phaseAtoms.values()) {
    appAtomRegistry.set(atom, undefined);
  }
  appAtomRegistry.set(activeVoiceDraftKeyAtom, null);
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
});

const send = (overrides: { readonly isGitRepo?: boolean; readonly threadId?: string } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft: { ...draft, threadId: ThreadId.make(overrides.threadId ?? "thread") },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("reopens only the unsent draft and moves its content when switching environments", async () => {
  const pending = () => appAtomRegistry.get(pendingTasksAtom(undefined));
  const restoring = restoreUnsentNewChats();
  await drafts.waitForComposerDraftsLoaded();
  expect(pending()).toEqual([]);
  outboxReady.resolve(false);
  await restoring;
  expect(pending()).toEqual([]);
  expect(restoreDraftAttachments).not.toHaveBeenCalled();
  const saved = drafts.readComposerDraft("env:unsent").newChat!;
  const fresh = { ...saved, threadId: ThreadId.make("fresh") };
  drafts.setComposerDraftText("env:fresh", "Typed offline");
  drafts.setNewChatTarget(fresh, { runtimeMode: "approval-required", attachments: [] });
  expect(pending()).toMatchObject([{ title: "Typed offline", draft: fresh }]);
  await restoreUnsentNewChats();
  expect(appAtomRegistry.get(unsentSettings)).toEqual({
    modelSelection: { instanceId: "claude", model: "haiku" },
    runtimeMode: "approval-required",
  });
  expect(restoreDraftAttachments).toHaveBeenCalledWith("env:unsent", "env", [photo]);
  expect(restoreDraftAttachments).toHaveBeenCalledTimes(1);
  appAtomRegistry.set(queued, null);
  expect(appAtomRegistry.get(pendingTasksAtom("env:unsent"))).toMatchObject([{ draft: fresh }]);
  expect(drafts.readComposerDraft("env:sent")).toEqual({ text: "Sent", records: [] });
  drafts.forgetNewChatTarget("env:fresh");
  expect(saved.baseBranch).toBe("release");
  expect(pending()).toMatchObject([{ title: "Check the build", draft: saved }]);

  appAtomRegistry.set(newChatDraftAtom, saved);
  const other = EnvironmentId.make("other");
  expect(updateNewChat({ environmentId: other, projectId: null })).toBe(true);
  // While the destination has no project yet, the draft and its Unsent target stay on the source env.
  expect(drafts.readComposerDraft("env:unsent")).toMatchObject({
    text: "Check the build",
    newChat: saved,
  });
  expect(drafts.readComposerDraft("other:unsent")).toEqual({ text: "", records: [] });
  expect(pending()).toMatchObject([{ title: "Check the build", draftKey: "env:unsent" }]);
  selectNewChatProject(other, ProjectId.make("next"));
  expect(drafts.readComposerDraft("env:unsent")).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft("other:unsent")).toMatchObject({
    text: "Check the build",
    records: [],
    newChat: { environmentId: other, projectId: ProjectId.make("next"), threadId: "unsent" },
  });
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    environmentId: other,
    projectId: ProjectId.make("next"),
  });
  expect(appAtomRegistry.get(newChatDraftAtom)).not.toHaveProperty("pullRequestReference");
  const retargeted = appAtomRegistry.get(newChatDraftAtom)!;
  expect(pending()).toMatchObject([
    {
      title: "Check the build",
      draftKey: "other:unsent",
      draft: { ...retargeted, environmentId: other, projectId: ProjectId.make("next") },
    },
  ]);
  drafts.setComposerDraftText("other:unsent", " ");
  expect(pending()).toEqual([]);
});

it("keeps an unsent draft recoverable in Unsent after switching to projectId null and starting a new chat", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const threadId = ThreadId.make("switch-null");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, "Save me");
  attachmentStore.set(fromKey, [photo]);
  drafts.setNewChatTarget(draft, { attachments: [photo] });

  expect(updateNewChat({ environmentId: envB, projectId: null })).toBe(true);

  expect(drafts.readComposerDraft(fromKey)).toMatchObject({
    text: "Save me",
    newChat: draft,
    newChatPicks: { attachments: [photo] },
  });
  expect(drafts.readComposerDraft(toKey)).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft(toKey).files).toBeUndefined();
  expect(attachmentStore.get(fromKey)).toEqual([photo]);
  expect(attachmentStore.get(toKey)).toBeUndefined();

  beginNewChat();
  expect(appAtomRegistry.get(pendingTasksAtom(undefined))).toMatchObject([
    {
      draftKey: fromKey,
      environmentId: envA,
      projectId: projA,
      title: "Save me",
    },
  ]);
  drafts.forgetNewChatTarget(fromKey);
  drafts.clearComposerDraft(fromKey);
});

it("sets the destination newChat target before moving live attachments", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-order");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  attachmentStore.set(fromKey, [photo]);
  drafts.setNewChatTarget(draft, { attachments: [photo] });

  let destinationHadNewChatTarget = false;
  moveDraftAttachments.mockImplementationOnce((from, to) => {
    destinationHadNewChatTarget = drafts.readComposerDraft(to).newChat !== undefined;
    const moved = attachmentStore.get(from) ?? [];
    attachmentStore.set(to, [...moved]);
    attachmentStore.delete(from);
  });

  selectNewChatProject(envB, projB);

  expect(destinationHadNewChatTarget).toBe(true);
  expect(drafts.readComposerDraft(toKey).files).toBeUndefined();
  expect(drafts.readComposerDraft(toKey).newChat).toMatchObject({
    environmentId: envB,
    projectId: projB,
  });
  drafts.forgetNewChatTarget(toKey);
  drafts.clearComposerDraft(toKey);
});

it("refuses to move a draft containing a pasted secret reference across environments", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-secret");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  const secretText = `Use ${pastedSecretReference("API_KEY", "/Users/dev/.t3/secrets/files/0123456789abcdef0123456789abcdef")}`;
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, secretText);
  attachmentStore.set(fromKey, [photo]);
  drafts.setNewChatTarget(draft, { attachments: [photo] });

  expect(isNewChatDraftMachineLocked(draft)).toBe(true);
  expect(updateNewChat({ environmentId: envB, projectId: null })).toBe(false);
  expect(updateNewChat({ environmentId: envB, projectId: projB })).toBe(false);
  expect(appAtomRegistry.get(newChatDraftAtom)).toEqual(draft);
  expect(drafts.readComposerDraft(fromKey)).toMatchObject({ text: secretText, newChat: draft });
  expect(drafts.readComposerDraft(toKey)).toEqual({ text: "", records: [] });
  expect(attachmentStore.get(fromKey)).toEqual([photo]);

  // Choosing a project on another machine keeps the tied draft in Unsent and starts a fresh draft.
  selectNewChatProject(envB, projB);
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    environmentId: envB,
    projectId: projB,
  });
  expect(appAtomRegistry.get(newChatDraftAtom)?.threadId).not.toBe(threadId);
  expect(drafts.readComposerDraft(fromKey)).toMatchObject({ text: secretText, newChat: draft });
  expect(drafts.readComposerDraft(toKey)).toEqual({ text: "", records: [] });
  expect(attachmentStore.get(fromKey)).toEqual([photo]);
  drafts.forgetNewChatTarget(fromKey);
  drafts.clearComposerDraft(fromKey);
});

it("locks machine switching while a pasted secret save is in flight", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-saving-secret");
  const fromKey = `${envA}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, "Deploy with ");
  drafts.setNewChatTarget(draft, { attachments: [] });

  const endSave = beginComposerSecretSave(fromKey);
  expect(isNewChatDraftMachineLocked(draft)).toBe(true);
  expect(updateNewChat({ environmentId: envB, projectId: projB })).toBe(false);
  expect(appAtomRegistry.get(newChatDraftAtom)).toEqual(draft);
  expect(drafts.readComposerDraft(fromKey).text).toBe("Deploy with ");

  // Choosing a project on another machine leaves the draft on envA and opens a fresh one on envB.
  selectNewChatProject(envB, projB);
  expect(appAtomRegistry.get(newChatDraftAtom)?.threadId).not.toBe(threadId);
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    environmentId: envB,
    projectId: projB,
  });
  expect(drafts.readComposerDraft(fromKey)).toMatchObject({ text: "Deploy with ", newChat: draft });

  // Once the save finishes without inserting a reference, the lock releases.
  appAtomRegistry.set(newChatDraftAtom, draft);
  endSave();
  expect(isNewChatDraftMachineLocked(draft)).toBe(false);
  expect(updateNewChat({ environmentId: envB, projectId: projB })).toBe(true);
  drafts.forgetNewChatTarget(`${envB}:${threadId}`);
  drafts.clearComposerDraft(`${envB}:${threadId}`);
});

it("tracks pendingMoveSource only for deferred moves and merges content already on the destination key", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-pending-share");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  expect(appAtomRegistry.get(pendingMoveSourceAtom)).toBeNull();
  expect(newChatDraftSourceEnvironmentId(draft)).toBe(envA);

  drafts.setComposerDraftText(fromKey, "Review this");
  drafts.setNewChatTarget(draft, { attachments: [] });

  expect(updateNewChat({ environmentId: envB, projectId: null })).toBe(true);
  const pendingDraft = appAtomRegistry.get(newChatDraftAtom)!;
  expect(appAtomRegistry.get(pendingMoveSourceAtom)).toEqual({ environmentId: envA, threadId });
  expect(newChatDraftSourceEnvironmentId(pendingDraft)).toBe(envA);

  // Even if text lands on the destination key before the project pick, it is preserved on move.
  drafts.setComposerDraftText(toKey, "https://example.com");
  selectNewChatProject(envB, projB);
  expect(appAtomRegistry.get(pendingMoveSourceAtom)).toBeNull();
  expect(drafts.readComposerDraft(fromKey)).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft(toKey)).toMatchObject({
    text: "Review this\n\nhttps://example.com",
    newChat: { environmentId: envB, projectId: projB, threadId },
  });
  drafts.forgetNewChatTarget(toKey);
  drafts.clearComposerDraft(toKey);
});

it("leaves pendingMoveSource null when a draft merely points at a disabled environment", () => {
  const disabledEnv = EnvironmentId.make("disabled-env");
  const enabledEnv = EnvironmentId.make("enabled-env");
  const draft = {
    threadId: ThreadId.make("disabled-seed"),
    environmentId: disabledEnv,
    projectId: ProjectId.make("old-proj"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  // NewChatScreen checks pendingMoveSourceAtom against the resolved environmentId.
  const pending = appAtomRegistry.get(pendingMoveSourceAtom);
  const awaitingMove =
    pending !== null && pending.threadId === draft.threadId && pending.environmentId !== enabledEnv;
  expect(awaitingMove).toBe(false);
});

it("keeps a triage draft on its source environment until a destination prompt is prepared", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-triage");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  const sourcePrompt = `Read [${TRIAGE_PROMPT_FILE_NAME}](file:///machine-a/playbook.md).\nExtra note.`;
  const destPrompt = `Read [${TRIAGE_PROMPT_FILE_NAME}](file:///machine-b/playbook.md).`;
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, sourcePrompt);
  drafts.setNewChatTarget(draft, { attachments: [] });

  expect(updateNewChat({ environmentId: envB, projectId: projB })).toBe(false);
  expect(appAtomRegistry.get(newChatDraftAtom)).toEqual(draft);
  expect(drafts.readComposerDraft(fromKey).text).toBe(sourcePrompt);
  expect(drafts.readComposerDraft(toKey)).toEqual({ text: "", records: [] });

  // Picking a project on another machine keeps the triage draft in Unsent and opens a fresh draft.
  selectNewChatProject(envB, projB);
  expect(appAtomRegistry.get(newChatDraftAtom)?.threadId).not.toBe(threadId);
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    environmentId: envB,
    projectId: projB,
  });
  expect(drafts.readComposerDraft(fromKey)).toMatchObject({ text: sourcePrompt, newChat: draft });
  expect(drafts.readComposerDraft(toKey)).toEqual({ text: "", records: [] });

  appAtomRegistry.set(newChatDraftAtom, draft);
  expect(
    updateNewChat({ environmentId: envB, projectId: projB }, { preparedTriagePrompt: destPrompt }),
  ).toBe(true);
  expect(drafts.readComposerDraft(fromKey)).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft(toKey).text).toBe(
    `Read [${TRIAGE_PROMPT_FILE_NAME}](file:///machine-b/playbook.md).\nExtra note.`,
  );
  drafts.forgetNewChatTarget(toKey);
  drafts.clearComposerDraft(toKey);
});

it("keeps a draft on its source environment while voice dictation is active", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-voice");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, "Initial text");
  drafts.setNewChatTarget(draft, { attachments: [] });
  appAtomRegistry.set(activeVoiceDraftKeyAtom, fromKey);

  expect(updateNewChat({ environmentId: envB, projectId: projB })).toBe(false);
  expect(appAtomRegistry.get(newChatDraftAtom)).toEqual(draft);
  expect(drafts.readComposerDraft(fromKey).text).toBe("Initial text");

  // Picking a project on another machine keeps the active recording draft on envA and opens a fresh draft.
  selectNewChatProject(envB, projB);
  expect(appAtomRegistry.get(newChatDraftAtom)?.threadId).not.toBe(threadId);
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    environmentId: envB,
    projectId: projB,
  });
  expect(drafts.readComposerDraft(fromKey)).toMatchObject({ text: "Initial text", newChat: draft });

  // Transcription lands on the preserved source key before clearing the active flag.
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, "Initial text and transcript");
  appAtomRegistry.set(activeVoiceDraftKeyAtom, null);

  expect(updateNewChat({ environmentId: envB, projectId: projB })).toBe(true);
  expect(drafts.readComposerDraft(fromKey)).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft(toKey).text).toBe("Initial text and transcript");
  drafts.forgetNewChatTarget(toKey);
  drafts.clearComposerDraft(toKey);
});

it("validates a migrated model pick against the destination fallback project once it resolves", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const soleB = ProjectId.make("soleB");
  const threadId = ThreadId.make("switch-fallback-model");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const modelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };
  setEnvConfig(envB, {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [soleB]: {
          providerInstances: {
            claudeAgent: { enabled: false },
          },
        },
      },
    },
    providers: [
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [
          { slug: "opus", name: "opus", isCustom: false, isDefault: true, capabilities: null },
        ],
      },
    ],
  });
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, "Run on fallback");
  const fromSettings = Atom.make<object>({
    modelSelection,
    runtimeMode: "full-access",
  }).pipe(Atom.keepAlive);
  settingsAtoms.set(fromKey, fromSettings);
  drafts.setNewChatTarget(draft, {
    modelSelection,
    runtimeMode: "full-access",
    attachments: [],
  });

  // Switching to envB with null project keeps the draft and pick on envA.
  expect(updateNewChat({ environmentId: envB, projectId: null })).toBe(true);
  expect(appAtomRegistry.get(fromSettings)).toEqual({
    modelSelection,
    runtimeMode: "full-access",
  });
  expect(drafts.readComposerDraft(toKey)).toEqual({ text: "", records: [] });

  // Once envB's sole fallback project resolves, the disabled provider's pick is dropped.
  expect(updateNewChat({ environmentId: envB, projectId: soleB })).toBe(true);
  expect(appAtomRegistry.get(fromSettings)).toEqual({});
  expect(appAtomRegistry.get(settingsAtoms.get(toKey)!)).toEqual({
    runtimeMode: "full-access",
  });
  expect(drafts.readComposerDraft(toKey)).toMatchObject({
    text: "Run on fallback",
    newChat: { ...draft, environmentId: envB, projectId: soleB },
    newChatPicks: { runtimeMode: "full-access", attachments: [] },
  });
  drafts.forgetNewChatTarget(toKey);
  drafts.clearComposerDraft(toKey);
});

it("moves text, attachments, review comments, and compatible settings across environments without leaving an orphan", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-env");
  const fromRef = { environmentId: envA, threadId };
  const toRef = { environmentId: envB, threadId };
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const provider = (instanceId: string, model: string) => ({
    instanceId,
    driver: instanceId,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [{ slug: model, name: model, isCustom: false, isDefault: true, capabilities: null }],
  });
  setEnvConfig(envB, {
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [provider("claudeAgent", "opus")],
  });

  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  const modelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, "Refactor auth middleware");
  attachmentStore.set(fromKey, [photo]);
  const chip = pullRequestComposerContext(
    {
      number: 42,
      title: "Auth refactor",
      url: "https://github.com/acme/repo/pull/42",
      headBranch: "auth",
      baseBranch: "main",
      state: "open",
      isDraft: false,
    },
    "pr-42",
  );
  addPullRequestContext(fromRef, chip);
  const fromSettings = settingsAtoms.get(fromKey) ?? Atom.make<object>({}).pipe(Atom.keepAlive);
  settingsAtoms.set(fromKey, fromSettings);
  appAtomRegistry.set(fromSettings, { modelSelection, runtimeMode: "full-access" });
  drafts.setNewChatTarget(draft, {
    modelSelection,
    runtimeMode: "full-access",
    attachments: [photo],
  });

  selectNewChatProject(envB, projB);

  expect(drafts.readComposerDraft(fromKey)).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft(toKey)).toMatchObject({
    text: "Refactor auth middleware",
    records: [],
    newChat: { ...draft, environmentId: envB, projectId: projB },
    newChatPicks: {
      modelSelection,
      runtimeMode: "full-access",
      attachments: [photo],
    },
  });
  expect(attachmentStore.get(fromKey)).toBeUndefined();
  expect(attachmentStore.get(toKey)).toEqual([photo]);
  expect(readPendingReviewComments(fromRef)).toEqual([]);
  expect(readPendingReviewComments(toRef).map((item) => item.record)).toEqual([chip]);
  expect(appAtomRegistry.get(settingsAtoms.get(fromKey)!)).toEqual({});
  expect(appAtomRegistry.get(settingsAtoms.get(toKey)!)).toEqual({
    modelSelection,
    runtimeMode: "full-access",
  });
  const pending = appAtomRegistry.get(pendingTasksAtom(undefined));
  expect(pending).toContainEqual(
    expect.objectContaining({
      draftKey: toKey,
      environmentId: envB,
      projectId: projB,
      title: "Refactor auth middleware",
    }),
  );
  expect(pending).not.toContainEqual(expect.objectContaining({ draftKey: fromKey }));
  drafts.forgetNewChatTarget(toKey);
  drafts.clearComposerDraft(toKey);
});

it("drops an unavailable model pick when the target environment config is loaded and revalidates when offline envB reconnects", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const envC = EnvironmentId.make("envC");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-model");
  const draft = {
    threadId,
    environmentId: envA,
    projectId: ProjectId.make("projA"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  const onlyOnEnvA = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
  const liveWithoutCodex = (disabledProjectId: ProjectId) => ({
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [disabledProjectId]: {
          providerInstances: {
            codex: { enabled: false },
          },
        },
      },
    },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [
          { slug: "gpt-5", name: "gpt-5", isCustom: false, isDefault: true, capabilities: null },
        ],
      },
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [
          { slug: "opus", name: "opus", isCustom: false, isDefault: true, capabilities: null },
        ],
      },
    ],
  });
  setEnvConfig(envB, null);
  setEnvPhase(envB, "reconnecting");
  setEnvInitialConfig(envB, null);
  setEnvConfig(envC, liveWithoutCodex(ProjectId.make("projC")));
  setEnvPhase(envC, "connected");
  setEnvInitialConfig(envC, liveWithoutCodex(ProjectId.make("projC")));

  const envAKey = `${envA}:${threadId}`;
  const envBKey = `${envB}:${threadId}`;
  const envCKey = `${envC}:${threadId}`;
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(envAKey, "Keep settings");
  const settingsA = Atom.make<object>({
    modelSelection: onlyOnEnvA,
    runtimeMode: "approval-required",
  }).pipe(Atom.keepAlive);
  settingsAtoms.set(envAKey, settingsA);
  drafts.setNewChatTarget(draft, {
    modelSelection: onlyOnEnvA,
    runtimeMode: "approval-required",
    attachments: [],
  });

  // Offline target keeps the selected model and marks it pending revalidation until a live session config arrives.
  updateNewChat({ environmentId: envB, projectId: projB });
  expect(appAtomRegistry.get(settingsAtoms.get(envAKey)!)).toEqual({});
  expect(appAtomRegistry.get(settingsAtoms.get(envBKey)!)).toEqual({
    modelSelection: onlyOnEnvA,
    runtimeMode: "approval-required",
  });
  expect(drafts.readComposerDraft(envBKey).newChatPicks?.pendingModelRevalidation).toBe(true);
  expect(isModelRevalidationPending(envBKey, onlyOnEnvA)).toBe(true);

  // Phase flipping to connected before initialConfig arrives does not cancel revalidation.
  setEnvPhase(envB, "connected");
  expect(isModelRevalidationPending(envBKey, onlyOnEnvA)).toBe(true);

  // Live session initialConfig arriving with codex disabled for projB drops the migrated pick from both composer and saved draft.
  setEnvInitialConfig(envB, liveWithoutCodex(projB));
  expect(isModelRevalidationPending(envBKey, onlyOnEnvA)).toBe(false);
  expect(appAtomRegistry.get(settingsAtoms.get(envBKey)!)).toEqual({
    runtimeMode: "approval-required",
  });
  expect(drafts.readComposerDraft(envBKey)).toMatchObject({
    text: "Keep settings",
    newChat: { ...draft, environmentId: envB, projectId: projB },
    newChatPicks: {
      runtimeMode: "approval-required",
      attachments: [],
    },
  });
  expect(drafts.readComposerDraft(envBKey).newChatPicks?.modelSelection).toBeUndefined();
  expect(drafts.readComposerDraft(envBKey).newChatPicks?.pendingModelRevalidation).toBeUndefined();

  // Moving with a stale cached config (and retained live projection across reconnect) keeps revalidation active
  // through reconnecting/app-return and phase=connected until the new session's initialConfig arrives.
  const staleAllowingCodex = {
    settings: DEFAULT_SERVER_SETTINGS,
    providers: liveWithoutCodex(projB).providers,
  };
  const thread2 = ThreadId.make("switch-stale-model");
  const envAKey2 = `${envA}:${thread2}`;
  const envBKey2 = `${envB}:${thread2}`;
  const draft2 = { ...draft, threadId: thread2 };
  setEnvConfig(envB, staleAllowingCodex);
  setEnvPhase(envB, "reconnecting");
  setEnvInitialConfig(envB, null);
  appAtomRegistry.set(newChatDraftAtom, draft2);
  drafts.setComposerDraftText(envAKey2, "Stale cache");
  settingsAtoms.set(
    envAKey2,
    Atom.make<object>({
      modelSelection: onlyOnEnvA,
      runtimeMode: "full-access",
    }).pipe(Atom.keepAlive),
  );
  drafts.setNewChatTarget(draft2, {
    modelSelection: onlyOnEnvA,
    runtimeMode: "full-access",
    attachments: [],
  });
  updateNewChat({ environmentId: envB, projectId: projB });
  expect(appAtomRegistry.get(settingsAtoms.get(envBKey2)!)).toEqual({
    modelSelection: onlyOnEnvA,
    runtimeMode: "full-access",
  });
  expect(drafts.readComposerDraft(envBKey2).newChatPicks?.pendingModelRevalidation).toBe(true);
  expect(isModelRevalidationPending(envBKey2, onlyOnEnvA)).toBe(true);

  // Even when supervisor flips phase to connected while configValueAtom still returns the stale pre-reconnect config,
  // revalidation waits for the new session's initialConfig.
  setEnvPhase(envB, "connected");
  expect(isModelRevalidationPending(envBKey2, onlyOnEnvA)).toBe(true);
  expect(appAtomRegistry.get(settingsAtoms.get(envBKey2)!)).toEqual({
    modelSelection: onlyOnEnvA,
    runtimeMode: "full-access",
  });

  // Fresh initialConfig disables codex even while configValueAtom still holds staleAllowingCodex.
  setEnvInitialConfig(envB, liveWithoutCodex(projB));
  expect(isModelRevalidationPending(envBKey2, onlyOnEnvA)).toBe(false);
  expect(appAtomRegistry.get(settingsAtoms.get(envBKey2)!)).toEqual({
    runtimeMode: "full-access",
  });
  expect(drafts.readComposerDraft(envBKey2).newChatPicks?.modelSelection).toBeUndefined();
  expect(drafts.readComposerDraft(envBKey2).newChatPicks?.pendingModelRevalidation).toBeUndefined();

  // Valid live config clears pendingModelRevalidation and cancels the subscription.
  const threadValid = ThreadId.make("switch-valid-model");
  const envAKeyValid = `${envA}:${threadValid}`;
  const envBKeyValid = `${envB}:${threadValid}`;
  const draftValid = { ...draft, threadId: threadValid };
  setEnvConfig(envB, staleAllowingCodex);
  setEnvPhase(envB, "reconnecting");
  setEnvInitialConfig(envB, null);
  appAtomRegistry.set(newChatDraftAtom, draftValid);
  drafts.setComposerDraftText(envAKeyValid, "Still valid");
  settingsAtoms.set(
    envAKeyValid,
    Atom.make<object>({
      modelSelection: onlyOnEnvA,
      runtimeMode: "full-access",
    }).pipe(Atom.keepAlive),
  );
  drafts.setNewChatTarget(draftValid, {
    modelSelection: onlyOnEnvA,
    runtimeMode: "full-access",
    attachments: [],
  });
  updateNewChat({ environmentId: envB, projectId: projB });
  expect(isModelRevalidationPending(envBKeyValid, onlyOnEnvA)).toBe(true);
  setEnvPhase(envB, "connected");
  setEnvInitialConfig(envB, staleAllowingCodex);
  expect(isModelRevalidationPending(envBKeyValid, onlyOnEnvA)).toBe(false);
  expect(appAtomRegistry.get(settingsAtoms.get(envBKeyValid)!)).toEqual({
    modelSelection: onlyOnEnvA,
    runtimeMode: "full-access",
  });
  expect(
    drafts.readComposerDraft(envBKeyValid).newChatPicks?.pendingModelRevalidation,
  ).toBeUndefined();

  // Changing the model manually on envB preserves the user's pick when envB reconnects.
  const thread3 = ThreadId.make("switch-manual-model");
  const envAKey3 = `${envA}:${thread3}`;
  const envBKey3 = `${envB}:${thread3}`;
  const manualPick = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };
  const draft3 = { ...draft, threadId: thread3 };
  setEnvConfig(envB, null);
  setEnvPhase(envB, "reconnecting");
  setEnvInitialConfig(envB, null);
  appAtomRegistry.set(newChatDraftAtom, draft3);
  drafts.setComposerDraftText(envAKey3, "Manual override");
  settingsAtoms.set(
    envAKey3,
    Atom.make<object>({
      modelSelection: onlyOnEnvA,
      runtimeMode: "full-access",
    }).pipe(Atom.keepAlive),
  );
  drafts.setNewChatTarget(draft3, {
    modelSelection: onlyOnEnvA,
    runtimeMode: "full-access",
    attachments: [],
  });
  updateNewChat({ environmentId: envB, projectId: projB });
  appAtomRegistry.set(settingsAtoms.get(envBKey3)!, {
    modelSelection: manualPick,
    runtimeMode: "full-access",
  });
  setEnvPhase(envB, "connected");
  setEnvInitialConfig(envB, liveWithoutCodex(projB));
  expect(isModelRevalidationPending(envBKey3, onlyOnEnvA)).toBe(false);
  expect(appAtomRegistry.get(settingsAtoms.get(envBKey3)!)).toEqual({
    modelSelection: manualPick,
    runtimeMode: "full-access",
  });

  // Switching to loaded envC without codex keeps runtimeMode and clears the saved pick.
  drafts.setComposerDraftText(envBKey, "Keep settings");
  appAtomRegistry.set(settingsAtoms.get(envBKey)!, {
    modelSelection: onlyOnEnvA,
    runtimeMode: "approval-required",
  });
  appAtomRegistry.set(newChatDraftAtom, { ...draft, environmentId: envB, projectId: projB });
  selectNewChatProject(envC, ProjectId.make("projC"));
  expect(appAtomRegistry.get(settingsAtoms.get(envBKey)!)).toEqual({});
  expect(appAtomRegistry.get(settingsAtoms.get(envCKey)!)).toEqual({
    runtimeMode: "approval-required",
  });
  expect(drafts.readComposerDraft(envCKey)).toMatchObject({
    text: "Keep settings",
    newChat: { ...draft, environmentId: envC, projectId: ProjectId.make("projC") },
    newChatPicks: {
      runtimeMode: "approval-required",
      attachments: [],
    },
  });
  drafts.forgetNewChatTarget(envBKey2);
  drafts.clearComposerDraft(envBKey2);
  drafts.forgetNewChatTarget(envBKeyValid);
  drafts.clearComposerDraft(envBKeyValid);
  drafts.forgetNewChatTarget(envBKey3);
  drafts.clearComposerDraft(envBKey3);
  drafts.forgetNewChatTarget(envCKey);
  drafts.clearComposerDraft(envCKey);
});

it("retains an initially empty new chat target when a locked draft switches to another machine", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projA = ProjectId.make("projA");
  const projB = ProjectId.make("projB");
  const voiceThread = ThreadId.make("switch-empty-voice");
  const voiceKey = `${envA}:${voiceThread}`;
  const voiceDraft = {
    threadId: voiceThread,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  const runtimeMode = "full-access" as const;
  settingsAtoms.set(voiceKey, Atom.make<object>({ runtimeMode }).pipe(Atom.keepAlive));
  appAtomRegistry.set(newChatDraftAtom, voiceDraft);
  appAtomRegistry.set(activeVoiceDraftKeyAtom, voiceKey);

  // Empty draft has no saved newChat target before switching away.
  expect(drafts.readComposerDraft(voiceKey).newChat).toBeUndefined();

  selectNewChatProject(envB, projB);
  expect(appAtomRegistry.get(newChatDraftAtom)?.threadId).not.toBe(voiceThread);
  expect(drafts.readComposerDraft(voiceKey)).toMatchObject({
    newChat: voiceDraft,
    newChatPicks: { runtimeMode, attachments: [] },
  });

  // Once dictation writes the transcript to envA's retained key, Unsent exposes it.
  drafts.setComposerDraftText(voiceKey, "Dictated after switching");
  expect(appAtomRegistry.get(pendingTasksAtom(undefined))).toContainEqual(
    expect.objectContaining({
      draftKey: voiceKey,
      environmentId: envA,
      projectId: projA,
      title: "Dictated after switching",
    }),
  );
  appAtomRegistry.set(activeVoiceDraftKeyAtom, null);
  drafts.forgetNewChatTarget(voiceKey);
  drafts.clearComposerDraft(voiceKey);

  // Same for an empty draft whose pasted secret is currently saving privately.
  const secretThread = ThreadId.make("switch-empty-secret");
  const secretKey = `${envA}:${secretThread}`;
  const secretDraft = { ...voiceDraft, threadId: secretThread };
  appAtomRegistry.set(newChatDraftAtom, secretDraft);
  const endSave = beginComposerSecretSave(secretKey);

  selectNewChatProject(envB, projB);
  expect(drafts.readComposerDraft(secretKey)).toMatchObject({
    newChat: secretDraft,
    newChatPicks: { attachments: [] },
  });
  drafts.setComposerDraftText(secretKey, `${pastedSecretReference("API_KEY", "secret.txt")} `);
  expect(appAtomRegistry.get(pendingTasksAtom(undefined))).toContainEqual(
    expect.objectContaining({
      draftKey: secretKey,
      environmentId: envA,
      projectId: projA,
    }),
  );
  endSave();
  drafts.forgetNewChatTarget(secretKey);
  drafts.clearComposerDraft(secretKey);
});

it("restores pending model revalidation across relaunch and validates on live config arrival", async () => {
  vi.resetModules();
  const envB = EnvironmentId.make("envRelaunchB");
  const projB = ProjectId.make("projRelaunchB");
  const threadId = ThreadId.make("switch-relaunch-model");
  const key = `${envB}:${threadId}`;
  const codexPick = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
  const liveWithoutCodex = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projB]: {
          providerInstances: {
            codex: { enabled: false },
          },
        },
      },
    },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [
          { slug: "gpt-5", name: "gpt-5", isCustom: false, isDefault: true, capabilities: null },
        ],
      },
    ],
  };
  const cachedAllowingCodex = {
    settings: DEFAULT_SERVER_SETTINGS,
    providers: liveWithoutCodex.providers,
  };
  saved.extraDrafts = {
    [key]: {
      text: "Pending relaunch check",
      newChat: {
        threadId,
        environmentId: envB,
        projectId: projB,
        workspaceMode: null,
        baseBranch: null,
        startFromOrigin: null,
        repositories: null,
      },
      newChatPicks: {
        modelSelection: codexPick,
        runtimeMode: "approval-required",
        attachments: [],
        pendingModelRevalidation: true,
      },
    },
  };
  setEnvConfig(envB, cachedAllowingCodex);
  setEnvPhase(envB, "reconnecting");
  setEnvInitialConfig(envB, null);

  const freshDrafts = await import("./composerDrafts.ts");
  const freshNewChat = await import("./newChat.ts");
  const freshRegistry = (await import("./registry.ts")).appAtomRegistry;
  await freshNewChat.restoreUnsentNewChats();

  expect(freshRegistry.get(settingsAtoms.get(key)!)).toEqual({
    modelSelection: codexPick,
    runtimeMode: "approval-required",
  });
  expect(freshNewChat.isModelRevalidationPending(key, codexPick)).toBe(true);

  freshRegistry.set(phaseAtoms.get(envB)!, "connected");
  expect(freshNewChat.isModelRevalidationPending(key, codexPick)).toBe(true);

  freshRegistry.set(initialConfigAtoms.get(envB)!, liveWithoutCodex);
  expect(freshNewChat.isModelRevalidationPending(key, codexPick)).toBe(false);
  expect(freshRegistry.get(settingsAtoms.get(key)!)).toEqual({
    runtimeMode: "approval-required",
  });
  expect(freshDrafts.readComposerDraft(key).newChatPicks?.modelSelection).toBeUndefined();
  expect(freshDrafts.readComposerDraft(key).newChatPicks?.pendingModelRevalidation).toBeUndefined();
});

it("moves pending picks across environments without creating an Unsent entry when empty", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const threadId = ThreadId.make("switch-picks-only");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: ProjectId.make("projA"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  const modelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" };
  saved.configs.set(envB, null);
  appAtomRegistry.set(newChatDraftAtom, draft);
  const settingsA = Atom.make<object>({ modelSelection, runtimeMode: "full-access" }).pipe(
    Atom.keepAlive,
  );
  settingsAtoms.set(fromKey, settingsA);

  updateNewChat({ environmentId: envB, projectId: ProjectId.make("projB") });

  expect(appAtomRegistry.get(settingsAtoms.get(fromKey)!)).toEqual({});
  expect(appAtomRegistry.get(settingsAtoms.get(toKey)!)).toEqual({
    modelSelection,
    runtimeMode: "full-access",
  });
  expect(drafts.readComposerDraft(toKey).newChat).toBeUndefined();
  expect(moveDraftAttachments).toHaveBeenCalledWith(fromKey, toKey, envB);
});

it("keeps a pending attachment import target when switching environments before the copy finishes", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const projB = ProjectId.make("projB");
  const threadId = ThreadId.make("switch-import");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: ProjectId.make("projA"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  draftImportsPending.mockImplementation((key) => key === fromKey);
  moveDraftAttachments.mockImplementationOnce(() => {
    draftImportsPending.mockImplementation((key) => key === toKey);
  });

  selectNewChatProject(envB, projB);

  expect(moveDraftAttachments).toHaveBeenCalledWith(fromKey, toKey, envB);
  expect(drafts.readComposerDraft(fromKey)).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft(toKey)).toMatchObject({
    newChat: { ...draft, environmentId: envB, projectId: projB },
    newChatPicks: { attachments: [] },
  });
});

it("carries a whitespace-only draft's settings without creating an Unsent target and clears the old target", () => {
  const envA = EnvironmentId.make("envA");
  const envB = EnvironmentId.make("envB");
  const threadId = ThreadId.make("switch-whitespace");
  const fromKey = `${envA}:${threadId}`;
  const toKey = `${envB}:${threadId}`;
  const draft = {
    threadId,
    environmentId: envA,
    projectId: ProjectId.make("projA"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(fromKey, "   ");
  drafts.setNewChatTarget(draft, { runtimeMode: "full-access", attachments: [] });

  updateNewChat({ environmentId: envB, projectId: ProjectId.make("projB") });

  expect(drafts.readComposerDraft(fromKey)).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft(toKey).newChat).toBeUndefined();
});

it("moves a removed checkout's unsent chat, files included, to one on another machine", async () => {
  const from = { environmentId: EnvironmentId.make("env"), projectId: ProjectId.make("removed") };
  const to = { environmentId: EnvironmentId.make("other"), projectId: ProjectId.make("kept") };
  const chat = {
    ...appAtomRegistry.get(newChatDraftAtom)!,
    ...from,
    threadId: ThreadId.make("unpicked"),
    baseBranch: "release",
  };
  appAtomRegistry.set(newChatDraftAtom, chat);
  drafts.setComposerDraftText("env:unpicked", "Fix the login");
  drafts.setNewChatTarget(chat, { runtimeMode: "approval-required", attachments: [photo] });

  await moveUnsentNewChats(from, to);

  const moved = { ...chat, ...to, baseBranch: null };
  expect(drafts.readComposerDraft("other:unpicked")).toEqual({
    text: "Fix the login",
    records: [],
    newChat: moved,
    newChatPicks: { runtimeMode: "approval-required", attachments: [photo] },
  });
  expect(moveDraftAttachments).toHaveBeenCalledWith("env:unpicked", "other:unpicked", "other");
  expect(drafts.readComposerDraft("env:unpicked")).toEqual({ text: "", records: [] });
  expect(appAtomRegistry.get(newChatDraftAtom)).toEqual(moved);
});

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request across workspace switches until a base branch is picked", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });

  updateNewChat({ baseBranch: "release", pullRequestReference: undefined });
  // An undefined key would fail the saved draft's schema.
  expect(appAtomRegistry.get(newChatDraftAtom)).not.toHaveProperty("pullRequestReference");
  await send();
  expect(enqueueNewChat.mock.calls[1]?.[0]).toMatchObject({ branch: "release" });
  expect(enqueueNewChat.mock.calls[1]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps worktree picks only when reselecting the same project on the same environment", async () => {
  const projectId = ProjectId.make("project");
  updateNewChat({ baseBranch: "release", repositories: ["api"], pullRequestReference: undefined });
  selectNewChatProject(EnvironmentId.make("env"), projectId);
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    branch: "release",
    repositories: ["api"],
  });

  selectNewChatProject(EnvironmentId.make("other"), projectId);
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    baseBranch: null,
    repositories: null,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("starts a new project's first thread in its folder and later ones in a worktree", async () => {
  setDefaultConfig({
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
    providers: [],
    newProjectsRoot: "/projects",
  });
  updateNewChat({ workspaceMode: null });
  await send();
  appAtomRegistry.set(projectHasThreads, true);
  await send();
  expect(enqueueNewChat.mock.calls.map(([chat]) => chat.workspaceMode)).toEqual([
    "local",
    "worktree",
  ]);
  setDefaultConfig(null);
});

it("keeps the pull request chip for retry when the outbox could not be read", async () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  const chip = pullRequestComposerContext(
    {
      number: 123,
      title: "Fix the build",
      url: pullRequestReference,
      headBranch: "fix-build",
      baseBranch: "main",
      state: "open",
      isDraft: false,
    },
    "pr-123",
  );
  addPullRequestContext(ref, chip);
  enqueueNewChat.mockResolvedValueOnce(null);

  expect((await send()).failure).toEqual(expect.any(String));
  expect((await send()).failure).toBeNull();
  expect(enqueueNewChat.mock.calls[1]?.[0].context?.records).toEqual([chip]);
});

it("holds an incoming share until the sent draft is reset, and releases it when the send throws", async () => {
  const sent = appAtomRegistry.get(newChatDraftAtom)!;
  const outbox = Promise.withResolvers<{ readonly queued: boolean }>();
  enqueueNewChat.mockReturnValueOnce(outbox.promise);
  const sending = sendNewChat(sent.threadId, async () => {
    await send();
    resetNewChat(sent);
  });
  const shareTarget = newChatSent(sent.threadId).then(() => appAtomRegistry.get(newChatDraftAtom));
  outbox.resolve({ queued: true });
  expect(await shareTarget).not.toBe(sent);
  await sending;

  const failing = sendNewChat(sent.threadId, () => Promise.reject(new Error("disk full")));
  await newChatSent(sent.threadId);
  await expect(failing).rejects.toThrow("disk full");
});

it("starts a new chat on the model and options the last one was sent with", async () => {
  const provider = (instanceId: string, model: string) => ({
    instanceId,
    driver: instanceId,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [{ slug: model, name: model, isCustom: false, isDefault: true, capabilities: null }],
  });
  setDefaultConfig({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [provider("codex", "gpt-5"), provider("claudeAgent", "fable")],
  });
  await send({ threadId: "picked" });
  await send({ threadId: "unpicked" });
  expect(enqueueNewChat.mock.calls[0]?.[0].modelSelection).toEqual(lastUsed);
  expect(enqueueNewChat.mock.calls[1]?.[0].modelSelection).toEqual(lastUsed);
});
