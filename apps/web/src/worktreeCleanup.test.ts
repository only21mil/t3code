import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type Thread } from "./types";
import { makeThreadFixture } from "./test-fixtures";
import { getOrphanedWorktreePathForThread } from "./worktreeCleanup";

const localEnvironmentId = EnvironmentId.make("environment-local");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-02-13T00:00:00.000Z",
    updatedAt: "2026-02-13T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("getOrphanedWorktreePathForThread", () => {
  it("returns null when another thread links to the same worktree", () => {
    const threads = [
      makeThread({
        id: ThreadId.make("thread-1"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
    ];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBeNull();
  });

  it("returns null when another thread works in a checkout inside the worktree", () => {
    const threads = [
      makeThread({
        id: ThreadId.make("thread-1"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        worktreePath: "/tmp/repo/worktrees/feature-a/nested",
      }),
    ];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBeNull();
  });

  it("returns null when a project's root is the worktree or inside it", () => {
    const threads = [makeThread({ worktreePath: "/tmp/repo/worktrees/feature-a" })];
    for (const workspaceRoot of [
      "/tmp/repo/worktrees/feature-a/",
      "/tmp/repo/worktrees/feature-a/packages/app",
    ]) {
      expect(
        getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"), [{ workspaceRoot }]),
      ).toBeNull();
    }
    expect(
      getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"), [
        { workspaceRoot: "/tmp/repo" },
        { workspaceRoot: "/tmp/repo/worktrees/feature-a-2" },
      ]),
    ).toBe("/tmp/repo/worktrees/feature-a");
  });

  it.each([
    ["/tmp/repo/worktrees/feature-a", "/tmp/repo/worktrees/feature-a/"],
    ["C:\\repo\\worktrees\\feature-a", "c:/repo/worktrees/feature-a/"],
  ])("treats %s and %s as the same worktree", (targetPath, otherPath) => {
    const threads = [
      makeThread({ id: ThreadId.make("thread-1"), worktreePath: targetPath }),
      makeThread({ id: ThreadId.make("thread-2"), worktreePath: otherPath }),
    ];
    expect(getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"))).toBeNull();
    expect(getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-2"))).toBeNull();
  });

  it("ignores threads linked to different worktrees", () => {
    const threads = [
      makeThread({
        id: ThreadId.make("thread-1"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        worktreePath: "/tmp/repo/worktrees/feature-b",
      }),
    ];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBe("/tmp/repo/worktrees/feature-a");
  });

  it("preserves edge whitespace in orphaned worktree paths and ignores blank paths", () => {
    const spacedPath = "/tmp/repo/worktrees/feature-a ";
    const threads = [
      makeThread({
        id: ThreadId.make("thread-1"),
        worktreePath: spacedPath,
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        worktreePath: "   ",
      }),
    ];
    expect(getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"))).toBe(spacedPath);
    expect(getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-2"))).toBeNull();
  });

  it("protects nested checkouts inside a trailing-space worktree without colliding with untrimmed siblings", () => {
    const spacedPath = "/tmp/repo/worktrees/feature-a ";
    const siblingPath = "/tmp/repo/worktrees/feature-a";
    const threadsWithNested = [
      makeThread({ id: ThreadId.make("thread-1"), worktreePath: spacedPath }),
      makeThread({ id: ThreadId.make("thread-2"), worktreePath: `${spacedPath}/sub` }),
    ];
    expect(
      getOrphanedWorktreePathForThread(threadsWithNested, ThreadId.make("thread-1")),
    ).toBeNull();

    const singleThread = [makeThread({ id: ThreadId.make("thread-1"), worktreePath: spacedPath })];
    expect(
      getOrphanedWorktreePathForThread(singleThread, ThreadId.make("thread-1"), [
        { workspaceRoot: `${spacedPath}/packages/app` },
      ]),
    ).toBeNull();

    const threadsWithSibling = [
      makeThread({ id: ThreadId.make("thread-1"), worktreePath: spacedPath }),
      makeThread({ id: ThreadId.make("thread-2"), worktreePath: siblingPath }),
    ];
    expect(
      getOrphanedWorktreePathForThread(threadsWithSibling, ThreadId.make("thread-1"), [
        { workspaceRoot: siblingPath },
      ]),
    ).toBe(spacedPath);
  });
});
