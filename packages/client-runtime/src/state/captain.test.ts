import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  captainLinkedPinnedKeys,
  captainLinkedPinStates,
  captainRemoteThreadRefs,
  captainRowLeadKind,
  createCaptainRemotePinnedKeysAtom,
  groupCaptainThreads,
  orderCaptainRows,
} from "./captain.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { ThreadSubagentOverviewRow } from "./threadSubagents.ts";

const environmentId = EnvironmentId.make("here");
const remoteEnvId = EnvironmentId.make("remote");
const PINNED_AT = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");

const row = (
  id: string,
  depth: number,
  status: ThreadSubagentOverviewRow["status"],
  extra?: Partial<
    Pick<ThreadSubagentOverviewRow, "childShell" | "childThreadId" | "subagent" | "rawSubagent">
  >,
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
    takenOverByCaptain: true;
    createdBy: "user" | "agent" | "system";
    creationSource: "web" | "mobile" | "mcp" | "provider" | "server";
    workflowStep: true;
    relationshipToParent: "subagent" | "fork" | null;
    forkedFrom: NonNullable<ThreadSubagentOverviewRow["childShell"]>["forkedFrom"];
  }>,
) =>
  ({
    pinnedAt: null,
    createdBy: "agent",
    creationSource: "mcp",
    lineage: {
      parentThreadId: ThreadId.make("parent"),
      rootThreadId: ThreadId.make("parent"),
      relationshipToParent: overrides.relationshipToParent ?? "subagent",
      ...(overrides.workflowStep ? { workflowStep: true as const } : {}),
    },
    forkedFrom: overrides.forkedFrom ?? null,
    ...(overrides.takenOverByCaptain ? { takenOverByCaptain: true as const } : {}),
    ...(overrides.pinnedAt !== undefined ? { pinnedAt: overrides.pinnedAt } : {}),
    ...(overrides.createdBy !== undefined ? { createdBy: overrides.createdBy } : {}),
    ...(overrides.creationSource !== undefined ? { creationSource: overrides.creationSource } : {}),
  }) as NonNullable<ThreadSubagentOverviewRow["childShell"]>;

const remoteSubagent = (id: string, claimId?: string) =>
  ({
    remoteChild: {
      environmentId: remoteEnvId,
      threadId: ThreadId.make(id),
      label: "Remote",
      title: id,
      ...(claimId === undefined ? {} : { claimId }),
    },
  }) as NonNullable<ThreadSubagentOverviewRow["subagent"]>;

describe("captainRowLeadKind", () => {
  it("classifies pinned, claimed/taken-over, and ephemeral delegated rows", () => {
    expect(
      captainRowLeadKind(
        row("ephemeral", 0, "running", {
          childShell: shellMeta({
            forkedFrom: { type: "node", nodeId: NodeId.make("task:1") },
          }),
        }),
      ),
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
        row("workflow-step", 0, "running", {
          childShell: shellMeta({ workflowStep: true }),
        }),
      ),
    ).toBeNull();
    expect(
      captainRowLeadKind(
        row("pinned-helper", 0, "running", {
          childShell: shellMeta({
            pinnedAt: PINNED_AT,
            forkedFrom: { type: "node", nodeId: NodeId.make("task:2") },
          }),
        }),
      ),
    ).toBe("pinned");
    expect(
      captainRowLeadKind(
        row("moved-agent-launched", 0, "running", {
          childShell: shellMeta({
            createdBy: "agent",
            creationSource: "mcp",
            forkedFrom: null,
            takenOverByCaptain: true,
          }),
        }),
      ),
    ).toBe("takenOver");
    expect(
      captainRowLeadKind(
        row("moved-agent-older-server", 0, "running", {
          childShell: shellMeta({
            createdBy: "agent",
            creationSource: "mcp",
            forkedFrom: null,
          }),
        }),
      ),
    ).toBe("takenOver");
    expect(
      captainRowLeadKind(
        row("moved-imported", 0, "running", {
          childShell: shellMeta({
            createdBy: "system",
            creationSource: "server",
            forkedFrom: null,
          }),
        }),
      ),
    ).toBe("takenOver");
    expect(
      captainRowLeadKind(
        row("moved-local", 0, "running", {
          childShell: shellMeta({
            createdBy: "user",
            creationSource: "web",
            takenOverByCaptain: true,
          }),
        }),
      ),
    ).toBe("takenOver");
    expect(
      captainRowLeadKind(
        row("moved-pinned", 0, "running", {
          childShell: shellMeta({
            pinnedAt: PINNED_AT,
            createdBy: "user",
            creationSource: "web",
            takenOverByCaptain: true,
          }),
        }),
      ),
    ).toBe("pinned");
    const remotePinnedKeys = new Set([
      threadKey({ environmentId: remoteEnvId, threadId: ThreadId.make("r-pinned") }),
    ]);
    expect(
      captainRowLeadKind(
        row("remote-claimed", 0, "completed", {
          childShell: null,
          subagent: remoteSubagent("r1", "claim-1"),
        }),
        remotePinnedKeys,
      ),
    ).toBe("takenOver");
    expect(
      captainRowLeadKind(
        row("remote-pinned", 0, "completed", {
          childShell: null,
          subagent: remoteSubagent("r-pinned", "claim-2"),
        }),
        remotePinnedKeys,
      ),
    ).toBe("pinned");
    expect(
      captainRowLeadKind(
        row("remote-helper", 0, "completed", {
          childShell: null,
          subagent: remoteSubagent("r2"),
        }),
        remotePinnedKeys,
      ),
    ).toBeNull();
  });

  it("resolves live remote pinned keys from thread shells", () => {
    const pinnedRef = { environmentId: remoteEnvId, threadId: ThreadId.make("r-live") };
    const otherRef = { environmentId: remoteEnvId, threadId: ThreadId.make("r-other") };
    const pinnedShell = Atom.make<EnvironmentThreadShell | null>({
      pinnedAt: "2026-06-01T12:00:00.000Z",
    } as EnvironmentThreadShell);
    const otherShell = Atom.make<EnvironmentThreadShell | null>(null);
    const remotePinnedKeysAtom = createCaptainRemotePinnedKeysAtom((ref) =>
      ref.threadId === pinnedRef.threadId ? pinnedShell : otherShell,
    );
    const refs = captainRemoteThreadRefs([
      row("local", 0, "running", { childShell: shellMeta({}) }),
      row("r-live", 0, "completed", {
        childShell: null,
        subagent: remoteSubagent("r-live", "claim-1"),
      }),
      row("r-other", 0, "completed", {
        childShell: null,
        subagent: remoteSubagent("r-other", "claim-2"),
      }),
    ]);
    expect(refs).toEqual([pinnedRef, otherRef]);
    const registry = AtomRegistry.make();
    const atom = remotePinnedKeysAtom(refs);
    const first = registry.get(atom);
    expect([...first]).toEqual([threadKey(pinnedRef)]);
    expect(registry.get(atom)).toBe(first);
    registry.set(pinnedShell, { pinnedAt: null } as EnvironmentThreadShell);
    expect(registry.get(atom).size).toBe(0);
    registry.dispose();
  });

  it("falls back to captain link claim pin state when a remote shell is absent, while live shells win", () => {
    const claimedPinnedRef = { environmentId: remoteEnvId, threadId: ThreadId.make("r-claim-pin") };
    const claimedUnpinnedRef = {
      environmentId: remoteEnvId,
      threadId: ThreadId.make("r-claim-unpin"),
    };
    const claimedPinnedShell = Atom.make<EnvironmentThreadShell | null>(null);
    const claimedUnpinnedShell = Atom.make<EnvironmentThreadShell | null>(null);
    const remotePinnedKeysAtom = createCaptainRemotePinnedKeysAtom((ref) =>
      ref.threadId === claimedPinnedRef.threadId ? claimedPinnedShell : claimedUnpinnedShell,
    );
    const claimedPinnedRow = row("r-claim-pin", 0, "completed", {
      childShell: null,
      childThreadId: null,
      subagent: remoteSubagent("r-claim-pin", "claim-pinned"),
    });
    const claimedUnpinnedRow = row("r-claim-unpin", 0, "completed", {
      childShell: null,
      childThreadId: null,
      subagent: remoteSubagent("r-claim-unpin", "claim-unpinned"),
    });
    const fallback = captainLinkedPinnedKeys([
      { ...claimedPinnedRef, pinned: true },
      { ...claimedUnpinnedRef, pinned: false },
    ]);
    expect([...fallback]).toEqual([threadKey(claimedPinnedRef)]);

    const registry = AtomRegistry.make();
    const atom = remotePinnedKeysAtom(
      captainRemoteThreadRefs([claimedPinnedRow, claimedUnpinnedRow]),
      fallback,
    );
    const absentKeys = registry.get(atom);
    expect([...absentKeys]).toEqual([threadKey(claimedPinnedRef)]);
    expect(captainRowLeadKind(claimedPinnedRow, absentKeys)).toBe("pinned");
    expect(captainRowLeadKind(claimedUnpinnedRow, absentKeys)).toBe("takenOver");

    // Eight newer unpinned threads in Done must not push the pinned linked thread out of preview.
    const newerDone = Array.from({ length: 8 }, (_, index) =>
      row(`done-${index}`, 0, "completed", { childShell: shellMeta({}) }),
    );
    const grouped = groupCaptainThreads(
      [...newerDone, claimedPinnedRow],
      [],
      environmentId,
      absentKeys,
    );
    expect(grouped.get("done")!.slice(0, 8)[0]?.key).toBe("r-claim-pin");
    expect(
      orderCaptainRows([...newerDone, claimedPinnedRow], [], environmentId, absentKeys)[0]?.key,
    ).toBe("r-claim-pin");

    // Updating the claim fallback without a direct shell flips both display and preview ordering.
    const toggledRef = { environmentId: remoteEnvId, threadId: ThreadId.make("r-claim-toggle") };
    const toggledRow = row("r-claim-toggle", 0, "completed", {
      childShell: null,
      childThreadId: null,
      subagent: remoteSubagent("r-claim-toggle", "claim-toggle"),
    });
    const toggledRefs = captainRemoteThreadRefs([toggledRow]);
    const unpinnedKeys = registry.get(
      remotePinnedKeysAtom(
        toggledRefs,
        captainLinkedPinnedKeys([{ ...toggledRef, pinned: false }]),
      ),
    );
    expect(captainRowLeadKind(toggledRow, unpinnedKeys)).toBe("takenOver");
    expect(
      groupCaptainThreads([...newerDone, toggledRow], [], environmentId, unpinnedKeys)
        .get("done")!
        .slice(0, 8)
        .some((item) => item.key === "r-claim-toggle"),
    ).toBe(false);

    const pinnedKeys = registry.get(
      remotePinnedKeysAtom(toggledRefs, captainLinkedPinnedKeys([{ ...toggledRef, pinned: true }])),
    );
    expect(captainRowLeadKind(toggledRow, pinnedKeys)).toBe("pinned");
    expect(
      groupCaptainThreads([...newerDone, toggledRow], [], environmentId, pinnedKeys)
        .get("done")!
        .slice(0, 8)[0]?.key,
    ).toBe("r-claim-toggle");

    const unpinnedAgainKeys = registry.get(
      remotePinnedKeysAtom(
        toggledRefs,
        captainLinkedPinnedKeys([{ ...toggledRef, pinned: false }]),
      ),
    );
    expect(captainRowLeadKind(toggledRow, unpinnedAgainKeys)).toBe("takenOver");
    expect(
      groupCaptainThreads([...newerDone, toggledRow], [], environmentId, unpinnedAgainKeys)
        .get("done")!
        .slice(0, 8)
        .some((item) => item.key === "r-claim-toggle"),
    ).toBe(false);

    // A live direct shell always overrides the claim snapshot.
    registry.set(claimedPinnedShell, { pinnedAt: null } as EnvironmentThreadShell);
    registry.set(claimedUnpinnedShell, {
      pinnedAt: "2026-06-01T12:00:00.000Z",
    } as EnvironmentThreadShell);
    const liveKeys = registry.get(atom);
    expect([...liveKeys]).toEqual([threadKey(claimedUnpinnedRef)]);
    expect(captainRowLeadKind(claimedPinnedRow, liveKeys)).toBe("takenOver");
    expect(captainRowLeadKind(claimedUnpinnedRow, liveKeys)).toBe("pinned");
    registry.dispose();
  });

  it("lets known claim pin states override a disconnected cached shell while connected shells win", () => {
    const refA = { environmentId: remoteEnvId, threadId: ThreadId.make("r-disc-unpinned") };
    const refB = { environmentId: remoteEnvId, threadId: ThreadId.make("r-disc-pinned") };
    const refC = { environmentId: remoteEnvId, threadId: ThreadId.make("r-disc-unknown") };
    const shells = new Map<ThreadId, ReturnType<typeof Atom.make<EnvironmentThreadShell | null>>>([
      [
        refA.threadId,
        Atom.make<EnvironmentThreadShell | null>({
          pinnedAt: "2026-06-01T12:00:00.000Z",
        } as EnvironmentThreadShell),
      ],
      [
        refB.threadId,
        Atom.make<EnvironmentThreadShell | null>({ pinnedAt: null } as EnvironmentThreadShell),
      ],
      [
        refC.threadId,
        Atom.make<EnvironmentThreadShell | null>({
          pinnedAt: "2026-06-01T12:00:00.000Z",
        } as EnvironmentThreadShell),
      ],
    ]);
    const phaseAtom = Atom.make<EnvironmentConnectionPhase | undefined>("connected");
    const remotePinnedKeysAtom = createCaptainRemotePinnedKeysAtom(
      (ref) => shells.get(ref.threadId)!,
      () => phaseAtom,
    );
    const rowA = row("r-disc-unpinned", 0, "completed", {
      childShell: null,
      childThreadId: null,
      subagent: remoteSubagent("r-disc-unpinned", "claim-a"),
    });
    const rowB = row("r-disc-pinned", 0, "completed", {
      childShell: null,
      childThreadId: null,
      subagent: remoteSubagent("r-disc-pinned", "claim-b"),
    });
    const rowC = row("r-disc-unknown", 0, "completed", {
      childShell: null,
      childThreadId: null,
      subagent: remoteSubagent("r-disc-unknown", "claim-c"),
    });
    const refs = captainRemoteThreadRefs([rowA, rowB, rowC]);
    const claimStates = captainLinkedPinStates([
      { ...refA, pinned: false },
      { ...refB, pinned: true },
      { ...refC },
    ]);
    const atom = remotePinnedKeysAtom(refs, claimStates);
    const registry = AtomRegistry.make();

    // While connected, direct shells win over claims.
    const connectedKeys = registry.get(atom);
    expect([...connectedKeys].toSorted()).toEqual([threadKey(refA), threadKey(refC)].toSorted());
    expect(captainRowLeadKind(rowA, connectedKeys)).toBe("pinned");
    expect(captainRowLeadKind(rowB, connectedKeys)).toBe("takenOver");

    // Once disconnected, known claims override cached shells; unknown claims keep the cached shell.
    registry.set(phaseAtom, "offline");
    const offlineKeys = registry.get(atom);
    expect([...offlineKeys].toSorted()).toEqual([threadKey(refB), threadKey(refC)].toSorted());
    expect(captainRowLeadKind(rowA, offlineKeys)).toBe("takenOver");
    expect(captainRowLeadKind(rowB, offlineKeys)).toBe("pinned");
    expect(captainRowLeadKind(rowC, offlineKeys)).toBe("pinned");

    // Reconnecting restores priority to the live direct shells.
    registry.set(phaseAtom, "connected");
    expect([...registry.get(atom)].toSorted()).toEqual(
      [threadKey(refA), threadKey(refC)].toSorted(),
    );
    registry.dispose();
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

  it("puts pinned local and remote leads ahead of unpinned threads within non-needsYou groups without disturbing needsYou order", () => {
    const pinned = {
      childShell: shellMeta({ pinnedAt: PINNED_AT, createdBy: "user", creationSource: "web" }),
    };
    const unpinned = { childShell: shellMeta({}) };
    const remotePinnedKeys = new Set([
      threadKey({ environmentId: remoteEnvId, threadId: ThreadId.make("r-done-pinned") }),
    ]);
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
        row("done-remote-pinned", 0, "completed", {
          childShell: null,
          childThreadId: null,
          subagent: remoteSubagent("r-done-pinned", "claim-1"),
        }),
      ],
      [
        { environmentId, id: ThreadId.make("ask-first") },
        { environmentId, id: ThreadId.make("ask-pinned") },
      ],
      environmentId,
      remotePinnedKeys,
    );
    expect(groups.get("needsYou")!.map(({ key }) => key)).toEqual(["ask-first", "ask-pinned"]);
    expect(groups.get("working")!.map(({ key }) => key)).toEqual([
      "work-pinned-1",
      "work-pinned-2",
      "work-a",
      "work-b",
    ]);
    expect(groups.get("done")!.map(({ key }) => key)).toEqual([
      "done-pinned",
      "done-remote-pinned",
      "done-a",
    ]);
  });
});

describe("orderCaptainRows", () => {
  it("puts pinned local and remote leads first in non-needsYou groups while preserving nested rows and parentage", () => {
    const pinned = {
      childShell: shellMeta({ pinnedAt: PINNED_AT, createdBy: "user", creationSource: "web" }),
    };
    const unpinned = { childShell: shellMeta({}) };
    const remotePinnedKeys = new Set([
      threadKey({ environmentId: remoteEnvId, threadId: ThreadId.make("r-done-pinned") }),
    ]);
    const ordered = orderCaptainRows(
      [
        row("ask-unpinned", 0, "running", unpinned),
        row("ask-pinned", 0, "running", pinned),
        row("work-unpinned", 0, "running", unpinned),
        row("child-running", 1, "running", unpinned),
        row("child-idle", 1, "idle", unpinned),
        row("grandchild-running", 2, "running", unpinned),
        row("work-pinned", 0, "running", pinned),
        row("done-only-unpinned", 0, "completed", unpinned),
        row("done-only-pinned", 0, "completed", pinned),
        row("done-remote-pinned", 0, "completed", {
          childShell: null,
          childThreadId: null,
          subagent: remoteSubagent("r-done-pinned", "claim-1"),
        }),
      ],
      [
        { environmentId, id: ThreadId.make("ask-unpinned") },
        { environmentId, id: ThreadId.make("ask-pinned") },
      ],
      environmentId,
      remotePinnedKeys,
    );
    expect(ordered.map(({ key }) => key)).toEqual([
      "ask-unpinned",
      "ask-pinned",
      "work-pinned",
      "work-unpinned",
      "child-running",
      "child-idle",
      "grandchild-running",
      "done-only-pinned",
      "done-remote-pinned",
      "done-only-unpinned",
    ]);
  });
});
