import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { captainRowLeadKind, groupCaptainThreads, orderCaptainRows } from "./captain.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";

const environmentId = EnvironmentId.make("here");
const PINNED_AT = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");

const row = (
  id: string,
  depth: number,
  status: ThreadSubagentOverviewRow["status"],
  extra?: Partial<Pick<ThreadSubagentOverviewRow, "childShell" | "subagent" | "rawSubagent">>,
): ThreadSubagentOverviewRow => {
  const active = status === "running" || status === "pending" || status === "waiting";
  return {
    key: id,
    depth,
    parentThreadId: ThreadId.make("parent"),
    childThreadId: ThreadId.make(id),
    subagent: null,
    rawSubagent: null,
    childShell: null,
    workflowGroup: null,
    stopTarget: null,
    status,
    active,
    subtreeActive: active,
    childCount: 0,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    sortTimeMs: 0,
    ...extra,
  };
};

const shellMeta = (
  overrides: Partial<{
    pinnedAt: DateTime.Utc | null;
    createdBy: "user" | "agent" | "system";
    creationSource: "web" | "mobile" | "mcp" | "provider" | "server";
  }>,
) =>
  ({
    pinnedAt: null,
    createdBy: "agent",
    creationSource: "mcp",
    ...overrides,
  }) as NonNullable<ThreadSubagentOverviewRow["childShell"]>;

describe("captainRowLeadKind", () => {
  it("classifies pinned, claimed/taken-over, and ephemeral delegated rows", () => {
    expect(
      captainRowLeadKind(row("ephemeral", 0, "running", { childShell: shellMeta({}) })),
    ).toBeNull();
    expect(
      captainRowLeadKind(
        row("native", 0, "running", {
          childShell: shellMeta({ createdBy: "agent", creationSource: "provider" }),
        }),
      ),
    ).toBeNull();
    expect(
      captainRowLeadKind(
        row("pinned-helper", 0, "running", {
          childShell: shellMeta({ pinnedAt: PINNED_AT }),
        }),
      ),
    ).toBe("pinned");
    expect(
      captainRowLeadKind(
        row("moved-local", 0, "running", {
          childShell: shellMeta({ createdBy: "user", creationSource: "web" }),
        }),
      ),
    ).toBe("takenOver");
    expect(
      captainRowLeadKind(
        row("moved-pinned", 0, "running", {
          childShell: shellMeta({ pinnedAt: PINNED_AT, createdBy: "user", creationSource: "web" }),
        }),
      ),
    ).toBe("pinned");
    expect(
      captainRowLeadKind(
        row("remote-claimed", 0, "completed", {
          childShell: null,
          subagent: {
            remoteChild: {
              environmentId: EnvironmentId.make("remote"),
              threadId: ThreadId.make("r1"),
              label: "Remote",
              title: "Claimed",
              claimId: "claim-1",
            },
          } as NonNullable<ThreadSubagentOverviewRow["subagent"]>,
        }),
      ),
    ).toBe("takenOver");
    expect(
      captainRowLeadKind(
        row("remote-helper", 0, "completed", {
          childShell: null,
          subagent: {
            remoteChild: {
              environmentId: EnvironmentId.make("remote"),
              threadId: ThreadId.make("r2"),
              label: "Remote",
              title: "One-off",
            },
          } as NonNullable<ThreadSubagentOverviewRow["subagent"]>,
        }),
      ),
    ).toBeNull();
  });
});

describe("a captain's threads by group", () => {
  it("leaves out what its threads' subagents finished, and keeps those at work, failed or asking", () => {
    const groups = groupCaptainThreads(
      [
        row("own-done", 0, "completed"),
        row("old-done", 1, "completed"),
        row("old-idle", 1, "idle"),
        row("own-idle", 0, "idle"),
        row("nested-running", 1, "running"),
        row("nested-failed", 1, "failed"),
        row("nested-asking", 2, "idle"),
      ],
      [{ environmentId, id: ThreadId.make("nested-asking") }],
      environmentId,
    );
    expect(
      Object.fromEntries([...groups].map(([group, rows]) => [group, rows.map(({ key }) => key)])),
    ).toEqual({
      needsYou: ["nested-asking"],
      working: ["nested-running"],
      waiting: [],
      failed: ["nested-failed"],
      done: ["own-done"],
      stopped: ["own-idle"],
    });
  });

  it("puts pinned leads ahead of unpinned threads within non-needsYou groups without disturbing needsYou order", () => {
    const pinned = {
      childShell: shellMeta({ pinnedAt: PINNED_AT, createdBy: "user", creationSource: "web" }),
    };
    const unpinned = { childShell: shellMeta({}) };
    const groups = groupCaptainThreads(
      [
        row("ask-pinned", 0, "running", pinned),
        row("ask-first", 0, "running", unpinned),
        row("work-a", 0, "running", unpinned),
        row("work-pinned-1", 0, "running", pinned),
        row("work-b", 0, "running", unpinned),
        row("work-pinned-2", 0, "running", pinned),
        row("done-a", 0, "completed", unpinned),
        row("done-pinned", 0, "completed", pinned),
      ],
      [
        { environmentId, id: ThreadId.make("ask-first") },
        { environmentId, id: ThreadId.make("ask-pinned") },
      ],
      environmentId,
    );
    expect(groups.get("needsYou")!.map(({ key }) => key)).toEqual(["ask-first", "ask-pinned"]);
    expect(groups.get("working")!.map(({ key }) => key)).toEqual([
      "work-pinned-1",
      "work-pinned-2",
      "work-a",
      "work-b",
    ]);
    expect(groups.get("done")!.map(({ key }) => key)).toEqual(["done-pinned", "done-a"]);
  });
});

describe("orderCaptainRows", () => {
  it("drops finished and stopped nested grandchildren and puts pinned leads first in non-needsYou groups", () => {
    const pinned = {
      childShell: shellMeta({ pinnedAt: PINNED_AT, createdBy: "user", creationSource: "web" }),
    };
    const unpinned = { childShell: shellMeta({}) };
    const ordered = orderCaptainRows(
      [
        row("orphan-done", 1, "completed", unpinned),
        row("ask-unpinned", 0, "running", unpinned),
        row("ask-pinned", 0, "running", pinned),
        row("work-unpinned", 0, "running", unpinned),
        row("old-done", 1, "completed", unpinned),
        row("old-idle", 1, "idle", unpinned),
        row("work-pinned", 0, "running", pinned),
        row("done-unpinned", 0, "completed", unpinned),
        row("nested-running", 2, "running", unpinned),
        row("done-only-unpinned", 0, "completed", unpinned),
        row("done-only-pinned", 0, "completed", pinned),
      ],
      [
        { environmentId, id: ThreadId.make("ask-unpinned") },
        { environmentId, id: ThreadId.make("ask-pinned") },
      ],
      environmentId,
    );
    expect(ordered.map(({ key }) => key)).toEqual([
      "ask-unpinned",
      "ask-pinned",
      "work-pinned",
      "work-unpinned",
      "done-unpinned",
      "nested-running",
      "done-only-pinned",
      "done-only-unpinned",
    ]);
  });
});
