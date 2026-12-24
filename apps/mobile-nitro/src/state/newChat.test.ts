import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat, restoreDraftAttachments } = vi.hoisted(() => ({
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
vi.mock("../ui/uikit.ts", () => ({ alert: () => {} }));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./newThreadProject.ts", () => ({ readNewChatSeed: (seed: object) => seed }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ useLastProjectForNewThreads: false, lastThreadProject: null }),
  savePreferences: async () => {},
}));
vi.mock("./server.ts", () => ({ serverEnvironment: { configValueAtom: () => Atom.make(null) } }));
vi.mock("./threadOutbox.ts", () => ({
  enqueueNewChat,
  threadOutboxAtom: Atom.make([]),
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
  newChatDraftAtom,
  newChatSent,
  pendingTasksAtom,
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

const refused = {
  environmentId: "env",
  threadId: "refused",
  messageId: "refused",
  commandId: "refused",
  text: "Show the discount",
  attachments: [photo],
  title: "Show the discount",
  modelSelection: { instanceId: "claude", model: "haiku" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  projectId: "project",
  projectTitle: "Project",
  projectCwd: "/repo",
  workspaceMode: "worktree",
  branch: "gone",
  startFromOrigin: true,
  createdAt: "2026-12-24T06:00:00.000Z",
  failure: "The base branch is gone.",
};

const refusedDisk = () =>
  new Map([
    ["thread-outbox.json", JSON.stringify({ chats: [refused] })],
    [photo.path, "photo"],
  ]);

let ids = 0;

/** Starts the app with the real drafts, attachments and outbox on `disk`; `write` can fail or hang. */
async function launch(disk: Map<string, string>, write = async (_file: string) => {}) {
  vi.resetModules();
  vi.doUnmock("./threadOutbox.ts");
  vi.doUnmock("./composerAttachments.ts");
  vi.doMock("../platform/native.ts", () => ({
    randomUUID: () => `edited-${++ids}`,
    t3Platform: () => ({
      readCacheFile: async (file: string) => disk.get(file),
      writeCacheFile: (file: string, contents: string) =>
        write(file).then(() => void disk.set(file, contents)),
      removeCacheFiles: async (file: string) => void disk.delete(file),
    }),
  }));
  const none = () => Atom.make(null);
  vi.doMock("app-t3uikit", () => ({}));
  vi.doMock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
  vi.doMock("../connection/runtime.ts", () => ({
    connectionAtomRuntime: Atom.runtime(Layer.empty),
  }));
  vi.doMock("../connection/storage.ts", () => ({
    OutboxPairings: Effect.succeed(Effect.succeed(new Map([["env", null]]))),
  }));
  vi.doMock("./assets.ts", () => ({}));
  vi.doMock("./vcs.ts", () => ({}));
  vi.doMock("./environments.ts", () => ({
    environmentPresentations: { connectionPhaseAtom: none },
    environmentShell: { statusAtom: none },
  }));
  vi.doMock("./server.ts", () => ({
    environmentSession: { sessionStateAtom: none, preparedConnectionValueAtom: none },
    serverEnvironment: { configValueAtom: none },
    sessionHasScope: () => false,
  }));
  vi.doMock("./threadList.ts", () => ({
    workspaceConnections: { environmentsAtom: Atom.make([]) },
  }));
  vi.doMock("./threads.ts", () => ({
    environmentThreadShells: { threadShellAtom: none, threadShellsAtom: Atom.make([]) },
    composerSettingsAtom: Atom.family(() => Atom.make({}).pipe(Atom.keepAlive)),
    undeliveredThreadKeysAtom: Atom.make(new Set()),
  }));
  const chats = await import("./newChat.ts");
  const outbox = await import("./threadOutbox.ts");
  const { appAtomRegistry: atoms } = await import("./registry.ts");
  await chats.restoreUnsentNewChats();
  const chat = atoms.get(outbox.threadOutboxAtom)[0]!;
  return {
    edit: () => chats.editRefusedChat(chat),
    remove: () => outbox.removeQueuedChat(chat.messageId),
    rows: () =>
      atoms
        .get(chats.pendingTasksAtom(undefined))
        .map((task) => ("draft" in task ? { draft: task.draft } : { refused: task.failure })),
  };
}

it("keeps a refused chat and its files in one place when an edit is cut short", async () => {
  const asRefused = [{ refused: refused.failure }];
  const disk = refusedDisk();
  const cut = Promise.withResolvers<void>();
  const killed = await launch(disk, (file) => {
    if (file !== "thread-outbox.json") return Promise.resolve();
    cut.resolve();
    return new Promise(() => {});
  });
  void killed.edit();
  await cut.promise;
  expect(disk.get("composer-drafts.json")).toContain(refused.text);

  const failing = await launch(disk, () => Promise.reject(new Error("disk full")));
  expect(failing.rows()).toEqual(asRefused);
  // Its copy would come back without files, so the chat stays until the copy can go.
  await expect(failing.remove()).rejects.toThrow();
  expect(await failing.edit()).toBe(false);
  expect(failing.rows()).toEqual(asRefused);
  expect(disk.has(photo.path)).toBe(true);

  const relaunched = await launch(disk);
  expect(relaunched.rows()).toEqual(asRefused);
  expect(await Promise.all([relaunched.edit(), relaunched.edit()])).toEqual([true, false]);
  const { modelSelection, runtimeMode } = refused;
  const edited = { workspaceMode: "worktree", baseBranch: "gone", startFromOrigin: true };
  expect(relaunched.rows()).toMatchObject([{ draft: edited }]);
  expect((await launch(disk)).rows()).toMatchObject([{ draft: edited }]);
  const { drafts: left } = JSON.parse(disk.get("composer-drafts.json")!);
  expect(Object.values(left)).toMatchObject([
    { text: refused.text, newChatPicks: { modelSelection, runtimeMode, attachments: [photo] } },
  ]);
  expect(disk.has(photo.path)).toBe(true);
});

it("lets a Delete pressed while an edit is saving win", async () => {
  const disk = refusedDisk();
  let deleted: Promise<boolean> | undefined;
  const app: Awaited<ReturnType<typeof launch>> = await launch(disk, async (file) => {
    if (file === "composer-drafts.json") deleted ??= app.remove();
  });
  expect(await app.edit()).toBe(false);
  expect(await deleted).toBe(true);
  expect(app.rows()).toEqual([]);
  expect((await launch(disk)).rows()).toEqual([]);
  expect(disk.has(photo.path)).toBe(false);
});
