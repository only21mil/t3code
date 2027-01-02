import { scheduledTaskThreadInput } from "@t3tools/client-runtime/scheduled-task-draft-rebase";
import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { changeDraftProject, createDraft, editDraft } from "./scheduledTaskDraft";
import {
  readScheduledTaskEditor,
  rebaseScheduledTaskEditor,
  scheduledTaskEditorSessionAtom,
  selectScheduledTaskEditorThread,
  startScheduledTaskEditor,
  takeScheduledTaskNewLink,
  updateScheduledTaskEditor,
  updateScheduledTaskEditorProject,
} from "./scheduled-task-editor-state";

afterEach(() => appAtomRegistry.set(scheduledTaskEditorSessionAtom, null));

describe("scheduled task voice draft", () => {
  const editor = {
    environmentId: EnvironmentId.make("environment"),
    environmentLabel: "Environment",
    draft: createDraft(null, null),
  };

  it("keeps the prompt outside the screen and retains its original change baseline", () => {
    startScheduledTaskEditor(editor);
    const original = appAtomRegistry.get(scheduledTaskEditorSessionAtom)!;
    const ownerKey = `scheduled-task:${original.id}`;
    updateScheduledTaskEditor(
      (current) =>
        current && {
          ...current,
          draft: { ...current.draft, prompt: "spoken prompt" },
        },
      null,
    );

    expect(readScheduledTaskEditor(ownerKey, null)?.draft.prompt).toBe("spoken prompt");
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.initial).toBe(editor);
  });
});

describe("live update of the edited task", () => {
  const environmentId = EnvironmentId.make("environment");
  const task: ScheduledTask = {
    id: ScheduledTaskId.make("task"),
    title: "Daily summary",
    prompt: "Summarize",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: ProjectId.make("project"),
    threadId: null,
    sendMode: "queue",
    workspaceStrategy: { type: "worktree", baseRef: "main" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
  const edit = (values: { title: string; baseRef: string }) =>
    updateScheduledTaskEditor(
      (current) => current && { ...current, draft: { ...current.draft, ...values } },
      null,
    );

  it("keeps a value put back to what the form opened with once it was changed elsewhere", () => {
    startScheduledTaskEditor({
      environmentId,
      environmentLabel: "Environment",
      draft: editDraft(task),
    });
    edit({ title: "Team summary", baseRef: "develop" });
    const elsewhere: ScheduledTask = {
      ...task,
      title: "Morning report",
      workspaceStrategy: { type: "worktree", baseRef: "release" },
    };
    rebaseScheduledTaskEditor(environmentId, elsewhere);
    edit({ title: "Daily summary", baseRef: "main" });
    // Any task's run sends the list again.
    rebaseScheduledTaskEditor(environmentId, { ...elsewhere });
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft).toMatchObject({
      title: "Daily summary",
      baseRef: "main",
    });
  });

  it("keeps an explicitly reselected thread after a live switch to new_thread", () => {
    const threadA = ThreadId.make("thread-a");
    const threadB = ThreadId.make("thread-b");
    const bound: ScheduledTask = { ...task, threadId: threadA, threadMode: "continue" };
    startScheduledTaskEditor({
      environmentId,
      environmentLabel: "Environment",
      draft: editDraft(bound),
    });
    updateScheduledTaskEditor(
      (current) =>
        current && { ...current, draft: { ...current.draft, threadMode: "fresh_session" } },
      null,
    );
    rebaseScheduledTaskEditor(environmentId, {
      ...bound,
      threadId: null,
      threadMode: "new_thread",
    });

    const untouched = appAtomRegistry.get(scheduledTaskEditorSessionAtom)!;
    expect(
      scheduledTaskThreadInput(untouched.current!.draft, untouched.initial!.draft, untouched.kept),
    ).toEqual({});

    selectScheduledTaskEditorThread(threadB, null);
    selectScheduledTaskEditorThread(threadA, null);
    const reselected = appAtomRegistry.get(scheduledTaskEditorSessionAtom)!;
    expect(
      scheduledTaskThreadInput(
        reselected.current!.draft,
        reselected.initial!.draft,
        reselected.kept,
      ),
    ).toEqual({ threadId: threadA });
  });

  it("follows the first run's thread after returning from another project where a thread was picked", () => {
    const otherProject = ProjectId.make("project-other");
    const otherThread = ThreadId.make("other-thread");
    const firstRun = ThreadId.make("first-run");
    const unbound: ScheduledTask = { ...task, threadId: null, threadMode: "continue" };
    startScheduledTaskEditor({
      environmentId,
      environmentLabel: "Environment",
      draft: editDraft(unbound),
    });

    updateScheduledTaskEditorProject(
      environmentId,
      (current) => changeDraftProject(current, otherProject),
      null,
    );
    selectScheduledTaskEditorThread(otherThread, null);
    updateScheduledTaskEditorProject(
      environmentId,
      (current) => changeDraftProject(current, unbound.projectId),
      null,
    );
    rebaseScheduledTaskEditor(environmentId, { ...unbound, threadId: firstRun });

    const session = appAtomRegistry.get(scheduledTaskEditorSessionAtom)!;
    expect(session.current!.draft.threadId).toBe(firstRun);
    expect(session.kept).toBeUndefined();
    expect(
      scheduledTaskThreadInput(session.current!.draft, session.initial!.draft, session.kept),
    ).toEqual({});
  });
});

describe("new scheduled task link", () => {
  const editing = {
    environmentId: EnvironmentId.make("environment"),
    environmentLabel: "Environment",
    draft: createDraft(null, null),
  };
  const newTaskLink = {
    routes: [
      { name: "Home" },
      {
        name: "SettingsSheet",
        state: {
          routes: [{ name: "SettingsScheduledTasks" }, { name: "SettingsScheduledTaskNew" }],
        },
      },
    ],
  };

  it("drops the last edited task so the new-task screen starts from the default", () => {
    startScheduledTaskEditor(editing);
    expect(takeScheduledTaskNewLink(newTaskLink)).toBe(newTaskLink);
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)).toBeNull();
  });
});
