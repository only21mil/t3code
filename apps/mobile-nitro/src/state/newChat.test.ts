import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat, restoreDraftAttachments, preferences } = vi.hoisted(() => ({
  preferences: {
    useLastProjectForNewThreads: false,
    lastThreadProject: null,
    lastModelSelection: null,
    modelOptionMemory: {},
  } as Pick<
    import("./preferences.logic.ts").Preferences,
    "useLastProjectForNewThreads" | "lastThreadProject" | "lastModelSelection" | "modelOptionMemory"
  >,
  enqueueNewChat: vi.fn<typeof import("./threadOutbox.ts").enqueueNewChat>(async () => ({
    queued: true,
  })),
  restoreDraftAttachments: vi.fn(),
}));

const photo = {
  id: "photo",
  path: "composer-attachments/photo.png",
  name: "photo.png",
  mimeType: "image/png",
  sizeBytes: 10,
  kind: "image",
  width: 1,
  height: 1,
  thumbnailPath: "",
};

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "thread",
  t3Platform: () => ({
    readCacheFile: async () => {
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
        },
      });
    },
    writeCacheFile: async () => {},
  }),
}));
vi.mock("./composerAttachments.ts", () => ({
  draftAttachmentsAtom: () => Atom.make([]),
  readDraftAttachments: () => [],
  restoreDraftAttachments,
}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./newThreadProject.ts", () => ({ readNewChatSeed: (seed: object) => seed }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => preferences,
  savePreferences: async (patch: object) => void Object.assign(preferences, patch),
}));
vi.mock("./server.ts", () => ({ serverEnvironment: { configValueAtom: () => Atom.make(null) } }));
vi.mock("./threadOutbox.ts", () => ({
  enqueueNewChat,
  pendingTasksAtom: Atom.make([]),
  startThreadOutbox: vi.fn(async () => true).mockImplementationOnce(() => outboxReady.promise),
  threadPendingMessageAtom: (key: string) => (key === "env:queued" ? queued : Atom.make(null)),
}));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: {
    threadShellAtom: ({ threadId }: { threadId: string }) =>
      Atom.make(threadId === "sent" ? {} : null),
  },
  composerSettingsAtom: ({ threadId }: { readonly threadId: string }) =>
    threadId === "unsent"
      ? unsentSettings
      : Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }),
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
  },
}));

import * as drafts from "./composerDrafts.ts";
import {
  beginNewChatFromPullRequest,
  defaultNewThreadModel,
  newChatDraftAtom,
  newChatSent,
  pendingTasksAtom,
  rememberModelPick,
  resetNewChat,
  selectNewChatProject,
  restoreUnsentNewChats,
  sendNewChat,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { addPullRequestContext } from "./reviewComments.ts";

const unsentSettings = Atom.make<object>({}).pipe(Atom.keepAlive);
const queued = Atom.make<object | null>({}).pipe(Atom.keepAlive);
const outboxReady = Promise.withResolvers<boolean>();

const pullRequestReference = "https://github.com/acme/repo/pull/123";

beforeEach(() => {
  enqueueNewChat.mockClear();
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
});

const send = (overrides: { readonly isGitRepo?: boolean } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft: { ...draft, threadId: ThreadId.make("thread") },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("reopens only the unsent draft and leaves its content on its environment when switching", async () => {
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
  updateNewChat({ environmentId: other, projectId: null });
  expect(drafts.readComposerDraft("env:unsent").text).toBe("Check the build");
  selectNewChatProject(other, ProjectId.make("next"));
  expect(drafts.readComposerDraft("other:unsent")).toEqual({ text: "", records: [] });
  expect(pending()).toMatchObject([
    { title: "Check the build", draftKey: "env:unsent", draft: saved },
  ]);
  drafts.setComposerDraftText("env:unsent", " ");
  expect(pending()).toEqual([]);
});

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request when the draft switches back to a new worktree", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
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

it("starts new threads on the model picked last, where it still exists", () => {
  const effort = {
    id: "effort",
    label: "Effort",
    type: "select",
    options: ["medium", "high"].map((id) => ({ id, label: id })),
  };
  const machine = (
    providers: Readonly<Record<string, ReadonlyArray<string>>>,
    settings: object = {},
  ) =>
    ({
      settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
      providers: Object.entries(providers).map(([instanceId, models]) => ({
        instanceId,
        driver: instanceId,
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: models.map((slug, index) => ({
          slug,
          name: slug,
          isDefault: index === 0,
          capabilities: { optionDescriptors: [effort] },
        })),
      })),
    }) as unknown as ServerConfig;
  const pick = (instanceId: string, model: string, value?: string | boolean, id = "effort") => ({
    instanceId: ProviderInstanceId.make(instanceId),
    model,
    ...(value === undefined ? {} : { options: [{ id, value }] }),
  });
  const next = (config: ServerConfig) =>
    defaultNewThreadModel(config, null, preferences.lastModelSelection);
  const both = { codex: ["gpt-a", "gpt-b"], claudeAgent: ["opus"] };
  expect(next(machine(both))).toEqual(pick("codex", "gpt-a"));

  const opus = pick("claudeAgent", "opus", "high");
  Object.assign(preferences, { lastModelSelection: opus });
  expect(next(machine(both))).toEqual(opus);
  expect(next(machine(both, { defaultModelSelection: pick("codex", "gpt-b") }))).toEqual(
    pick("codex", "gpt-b"),
  );
  // Another machine without the provider or the model, or with either turned off.
  for (const other of [
    machine({ codex: ["gpt-a"] }),
    machine({ ...both, claudeAgent: ["sonnet"] }),
    machine(both, {
      providerInstances: { claudeAgent: { driver: "claudeAgent", enabled: false } },
    }),
    machine(both, { providerModelPreferences: { claudeAgent: { hiddenModels: ["opus"] } } }),
  ]) {
    expect(next(other)).toEqual(pick("codex", "gpt-a"));
  }

  rememberModelPick(opus, pick("codex", "gpt-a"));
  expect(next(machine(both))).toEqual(opus);
  // The effort left behind returns with its model, also when this phone never set it.
  expect(rememberModelPick(pick("codex", "gpt-b"), pick("codex", "gpt-a", "medium"))).toEqual(
    pick("codex", "gpt-b"),
  );
  expect(rememberModelPick(pick("codex", "gpt-a"), pick("codex", "gpt-b"))).toEqual(
    pick("codex", "gpt-a", "medium"),
  );
  expect(rememberModelPick(pick("claudeAgent", "opus"), null)).toEqual(opus);

  const ultracode = pick("claudeAgent", "opus", true, "ultracode");
  expect(rememberModelPick(ultracode, opus)).toEqual(ultracode);
  expect(preferences.lastModelSelection).toEqual(pick("claudeAgent", "opus"));
});
