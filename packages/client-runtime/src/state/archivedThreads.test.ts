import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ArchivedShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
  selectListedArchivedThreads,
} from "./archivedThreads.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

describe("archived delegated tasks follow their parent on another machine", () => {
  const parentEnvironmentId = EnvironmentId.make("env-parent");
  const taskEnvironmentId = EnvironmentId.make("env-task");
  const parentId = ThreadId.make("thread-parent");
  const page = (
    threads: OrchestrationV2ArchivedShellSnapshot["threads"],
  ): OrchestrationV2ArchivedShellSnapshot => ({
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [v2Project],
    threads,
  });
  const taskPage = page([
    {
      ...v2ThreadShell,
      id: ThreadId.make("thread-task"),
      delegatedFrom: { environmentId: parentEnvironmentId, threadId: parentId, title: "p" },
    },
  ]);
  const archivedTaggedParent = page([{ ...v2ThreadShell, id: parentId, tags: ["private"] }]);

  it.each([
    { name: "archived tagged parent", parentPage: archivedTaggedParent, live: false, tasks: 0 },
    { name: "live visible parent", parentPage: page([]), live: true, tasks: 1 },
    { name: "parent page not loaded yet", parentPage: null, live: false, tasks: 0 },
    { name: "archive scoped to the task's machine", parentPage: undefined, live: false, tasks: 0 },
    {
      name: "only a third machine hides tags",
      parentPage: page([]),
      live: false,
      tasks: 0,
      parentTags: null,
    },
  ])("$name", ({ parentPage, live, tasks, parentTags = ["private"] }) => {
    const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: (environmentId) =>
        Atom.make(
          environmentId === taskEnvironmentId
            ? AsyncResult.success(taskPage)
            : parentPage === null || parentPage === undefined
              ? AsyncResult.initial<OrchestrationV2ArchivedShellSnapshot, Error>(true)
              : AsyncResult.success(parentPage),
        ),
      hiddenThreadTagsAtom: (environmentId) =>
        Atom.make(environmentId === parentEnvironmentId ? parentTags : null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> =>
        live ? [{ environmentId: parentEnvironmentId, threadId: parentId }] : [],
      ),
      // The parent's machine hides tags; a scoped archive learns that only from this flag.
      anyEnvironmentHidingAtom: Atom.make(true),
      labelPrefix: "test:archived-thread-snapshots",
    });
    const registry = AtomRegistry.make();
    const { snapshots } = registry.get(
      snapshotsAtom(
        makeArchivedThreadsEnvironmentKey(
          parentPage === undefined ? [taskEnvironmentId] : [parentEnvironmentId, taskEnvironmentId],
        ),
      ),
    );
    const taskSnapshot = snapshots.find((entry) => entry.environmentId === taskEnvironmentId);
    expect(taskSnapshot?.snapshot.threads.length).toBe(tasks);
    registry.dispose();
  });
});

it("drops a thread another client unarchived, keeping one with the same id on another machine", () => {
  const environmentId = EnvironmentId.make("env-a");
  const unarchivedId = ThreadId.make("thread-unarchived");
  const archivedId = ThreadId.make("thread-archived");
  const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
    getSnapshotAtom: () =>
      Atom.make(
        AsyncResult.success<OrchestrationV2ArchivedShellSnapshot>({
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [v2Project],
          threads: [
            { ...v2ThreadShell, id: unarchivedId },
            { ...v2ThreadShell, id: archivedId },
          ],
        }),
      ),
    hiddenThreadTagsAtom: () => Atom.make(null),
    hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
    liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => [
      { environmentId, threadId: unarchivedId },
      { environmentId: EnvironmentId.make("env-b"), threadId: archivedId },
    ]),
    anyEnvironmentHidingAtom: Atom.make(false),
    labelPrefix: "test:archived-thread-snapshots",
  });
  const registry = AtomRegistry.make();
  const { snapshots } = registry.get(
    snapshotsAtom(makeArchivedThreadsEnvironmentKey([environmentId])),
  );
  expect(snapshots[0]?.snapshot.threads.map((thread) => thread.id)).toEqual([archivedId]);
  registry.dispose();
});

it("keeps unlisted threads in the shared archived snapshot atom for relationship and cleanup lookups", () => {
  const environmentId = EnvironmentId.make("env-a");
  const rootId = ThreadId.make("thread-root");
  const forkId = ThreadId.make("thread-fork");
  const subagentId = ThreadId.make("thread-subagent");
  const sideChatId = ThreadId.make("thread-side-chat");
  const workflowStepId = ThreadId.make("thread-workflow-step");
  const archivedAt = v2ThreadShell.updatedAt;
  const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
    getSnapshotAtom: () =>
      Atom.make(
        AsyncResult.success<OrchestrationV2ArchivedShellSnapshot>({
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [v2Project],
          threads: [
            { ...v2ThreadShell, id: rootId, archivedAt },
            {
              ...v2ThreadShell,
              id: forkId,
              archivedAt,
              lineage: {
                rootThreadId: rootId,
                parentThreadId: rootId,
                relationshipToParent: "fork",
              },
            },
            {
              ...v2ThreadShell,
              id: subagentId,
              archivedAt,
              lineage: {
                rootThreadId: rootId,
                parentThreadId: rootId,
                relationshipToParent: "subagent",
              },
            },
            {
              ...v2ThreadShell,
              id: sideChatId,
              archivedAt,
              lineage: {
                rootThreadId: rootId,
                parentThreadId: rootId,
                relationshipToParent: "fork",
                sideChat: true,
              },
            },
            {
              ...v2ThreadShell,
              id: workflowStepId,
              archivedAt,
              lineage: {
                rootThreadId: rootId,
                parentThreadId: rootId,
                relationshipToParent: "fork",
                workflowStep: true,
              },
            },
          ],
        }),
      ),
    hiddenThreadTagsAtom: () => Atom.make(null),
    hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
    liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => []),
    anyEnvironmentHidingAtom: Atom.make(false),
    labelPrefix: "test:archived-thread-snapshots",
  });
  const registry = AtomRegistry.make();
  const { snapshots } = registry.get(
    snapshotsAtom(makeArchivedThreadsEnvironmentKey([environmentId])),
  );
  expect(snapshots[0]?.snapshot.threads.map((thread) => thread.id)).toEqual([
    rootId,
    forkId,
    subagentId,
    sideChatId,
    workflowStepId,
  ]);
  registry.dispose();
});

it("hides subagents, workflow steps, and cascaded side chats by default, keeping subagents and workflow steps searchable", () => {
  const rootId = ThreadId.make("thread-root");
  const forkId = ThreadId.make("thread-fork");
  const subagentId = ThreadId.make("thread-subagent");
  const workflowStepId = ThreadId.make("thread-workflow-step");
  const cascadedSideChatId = ThreadId.make("thread-side-chat-cascaded");
  const laterSideChatId = ThreadId.make("thread-side-chat-later");
  const earlierSideChatId = ThreadId.make("thread-side-chat-earlier");
  const activeParentId = ThreadId.make("thread-active-parent");
  const orphanSideChatId = ThreadId.make("thread-side-chat-active-parent");
  const parentArchivedAt = DateTime.makeUnsafe("2027-01-02T12:00:00.000Z");
  const earlierArchivedAt = DateTime.makeUnsafe("2027-01-02T11:59:59.000Z");
  const laterArchivedAt = DateTime.makeUnsafe("2027-01-02T12:00:05.000Z");

  const threads = [
    { ...v2ThreadShell, id: rootId, archivedAt: parentArchivedAt },
    {
      ...v2ThreadShell,
      id: forkId,
      archivedAt: parentArchivedAt,
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "fork" as const,
      },
    },
    {
      ...v2ThreadShell,
      id: subagentId,
      archivedAt: earlierArchivedAt,
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "subagent" as const,
      },
    },
    {
      ...v2ThreadShell,
      id: workflowStepId,
      archivedAt: earlierArchivedAt,
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "fork" as const,
        workflowStep: true,
      },
    },
    {
      ...v2ThreadShell,
      id: cascadedSideChatId,
      archivedAt: parentArchivedAt,
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    },
    {
      ...v2ThreadShell,
      id: laterSideChatId,
      archivedAt: laterArchivedAt,
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    },
    {
      ...v2ThreadShell,
      id: earlierSideChatId,
      archivedAt: earlierArchivedAt,
      lineage: {
        rootThreadId: rootId,
        parentThreadId: rootId,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    },
    {
      ...v2ThreadShell,
      id: orphanSideChatId,
      archivedAt: parentArchivedAt,
      lineage: {
        rootThreadId: activeParentId,
        parentThreadId: activeParentId,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    },
  ];

  expect(selectListedArchivedThreads(threads).map((thread) => thread.id)).toEqual([
    rootId,
    forkId,
    earlierSideChatId,
    orphanSideChatId,
  ]);

  expect(
    selectListedArchivedThreads(threads, { includeSearchOnly: true }).map((thread) => thread.id),
  ).toEqual([rootId, forkId, subagentId, workflowStepId, earlierSideChatId, orphanSideChatId]);
});
