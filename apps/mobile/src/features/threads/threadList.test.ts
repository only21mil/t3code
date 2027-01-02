import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import {
  areAllVisibleThreadsSelected,
  beginThreadSelectionDelete,
  enterThreadSelection,
  exitThreadSelection,
  finishThreadSelectionDelete,
  IDLE_THREAD_SELECTION,
  pruneThreadSelection,
  resolveBulkThreadActions,
  threadSelectionKey,
  toggleSelectAllThreads,
  toggleThreadSelection,
} from "@t3tools/client-runtime/state/thread-selection";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";
import { threadArrangementPreviewTops } from "@t3tools/client-runtime/state/thread-order";
import {
  computeThreadMoveAvailability,
  createPendingThreadOrder,
  createThreadMovePlanner,
  threadOrderAfterMove,
  threadDropLifecycle,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { MenuAction } from "@react-native-menu/menu";
import { mSource } from "gt-react-native";
import { describe, expect, it, vi } from "vite-plus/test";
import type { MessageResolver } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { makeRawThreadShell, makeThreadShellFixture } from "../../test-fixtures";
import { threadJumpTarget } from "../keyboard/threadKeyboardShortcuts";
import {
  buildThreadListItems,
  buildThreadListRowItems,
  getThreadListOrderedSection,
  layoutThreadListRowMenuActions,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  resolveThreadListWokeAt,
  threadListRowsAreEqual,
  threadHasUnseenCompletion,
} from "@t3tools/client-runtime/state/thread-list";

const environmentId = EnvironmentId.make("environment-1");
const decodeThreadShell = Schema.decodeUnknownSync(OrchestrationV2ThreadShell);

function makeThread(
  input: Partial<EnvironmentThreadShell> & Pick<EnvironmentThreadShell, "id" | "title">,
): EnvironmentThreadShell {
  return makeThreadShellFixture({
    environmentId,
    ...input,
  });
}

const NOW = "2026-06-02T00:00:00.000Z";

describe("layoutThreadListRowMenuActions", () => {
  const actions = (...ids: string[]): MenuAction[] => ids.map((id) => ({ id, title: id }));
  const leafIds = (items: readonly MenuAction[]): string[] =>
    items.flatMap((item) => (item.subactions ? leafIds(item.subactions) : [item.id!]));

  it("keeps primary actions and Delete at root while grouping secondary actions inside More", () => {
    const full = {
      direct: actions("settle", "snooze", "unpin", "select", "rename"),
      secondary: actions("mark-unread", "regenerate-title"),
      organize: actions(
        "move-workspace",
        "new-thread-on-branch",
        "arrange",
        "move-up",
        "move-down",
      ),
      handOff: actions("continue-elsewhere", "share-guest"),
      trailing: actions("copy-thread", "copy-thread-id", "auto-settle", "archive"),
      destructive: actions("delete"),
    };
    const laidOut = layoutThreadListRowMenuActions(full);

    expect(laidOut.map((action) => action.id)).toEqual([
      "settle",
      "snooze",
      "unpin",
      "select",
      "rename",
      "more",
      "delete",
    ]);
    const more = laidOut.find((action) => action.id === "more");
    expect(more?.subactions?.map((action) => action.id)).toEqual([
      "mark-unread",
      "regenerate-title",
      "organize-menu",
      "hand-off-menu",
      "copy-thread",
      "copy-thread-id",
      "auto-settle",
      "archive",
    ]);
    expect(leafIds(laidOut).toSorted()).toEqual(
      [
        ...full.direct,
        ...full.secondary,
        ...full.organize,
        ...full.handOff,
        ...full.trailing,
        ...full.destructive,
      ]
        .map((action) => action.id!)
        .toSorted(),
    );

    // A group with one entry shows that entry directly instead of a one-item submenu.
    const singleChild = layoutThreadListRowMenuActions({
      ...full,
      organize: actions("arrange"),
      handOff: actions("continue-elsewhere"),
    });
    expect(
      singleChild.find((action) => action.id === "more")?.subactions?.map((a) => a.id),
    ).toEqual([
      "mark-unread",
      "regenerate-title",
      "arrange",
      "continue-elsewhere",
      "copy-thread",
      "copy-thread-id",
      "auto-settle",
      "archive",
    ]);

    // More itself collapses when only one secondary entry exists, and omits when empty.
    const singleMore = layoutThreadListRowMenuActions({
      direct: actions("settle"),
      trailing: actions("copy-thread"),
      destructive: actions("delete"),
    });
    expect(singleMore.map((action) => action.id)).toEqual(["settle", "copy-thread", "delete"]);

    const minimal = layoutThreadListRowMenuActions({
      direct: actions("settle"),
      destructive: actions("delete"),
    });
    expect(minimal.map((action) => action.id)).toEqual(["settle", "delete"]);
  });
});

describe("resolveThreadListStatus", () => {
  it.each(["failed", "completed"] as const)(
    "preserves a cached %s outcome while disconnected",
    (status) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          status,
          latestRunId: RunId.make("run-ended"),
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        }),
      );
      const disconnected = { ...thread, connectionPhase: "reconnecting" as const };
      expect(resolveThreadListStatus(disconnected)).toBe(status === "failed" ? "failed" : "ready");
      expect(threadHasUnseenCompletion(disconnected)).toBe(threadHasUnseenCompletion(thread));
    },
  );

  it.each([
    ["connecting", "connecting"],
    ["reconnecting", "reconnecting"],
    ["offline", "offline"],
    ["connected", "working"],
  ] as const)(
    "presents cached running work with connection phase %s",
    (connectionPhase, expected) => {
      const thread = makeThread({
        id: ThreadId.make("disconnected"),
        title: "Disconnected",
        runtime: {
          status: "running",
          activeRunId: RunId.make("run-disconnected"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: NOW,
        },
        connectionPhase,
      });
      expect(resolveThreadListStatus(thread)).toBe(expected);
      expect(resolveThreadListStatus({ ...thread, hasPendingApprovals: true })).toBe("approval");
      expect(resolveThreadListStatus({ ...thread, hasPendingUserInput: true })).toBe("input");
    },
  );

  it("presents decoded thread waits as Waiting while preserving requests and older servers", () => {
    const raw = makeRawThreadShell({
      status: "running",
      activeRunId: RunId.make("run-wait"),
      latestRunId: RunId.make("run-wait"),
    });
    const present = (shell: unknown) => presentThreadShell(environmentId, decodeThreadShell(shell));

    expect(resolveThreadListStatus(present(raw))).toBe("working");
    const blocked = present({ ...raw, blockedOnThreadWait: true });
    expect(
      resolveThreadListStatus({
        ...blocked,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
      }),
    ).toBe("approval");
    expect(resolveThreadListStatus({ ...blocked, hasPendingUserInput: true })).toBe("input");
    expect(resolveThreadListStatus(blocked)).toBe("waiting");
    expect(resolveThreadListStatus(present({ ...raw, blockedOnThreadWait: false }))).toBe(
      "working",
    );
  });

  it("settles a failure the user opened to ready in the row, keeping the raw status", () => {
    const failed = presentThreadShell(
      environmentId,
      makeRawThreadShell({
        status: "failed",
        latestRunId: RunId.make("run-failed"),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        lastVisitedAt: DateTime.makeUnsafe(NOW),
      }),
    );

    expect(resolveThreadListStatus(failed)).toBe("failed");
    expect(resolveThreadListRowStatus(failed)).toBe("ready");
    expect(resolveThreadListRowStatus({ ...failed, lastVisitedAt: null })).toBe("failed");
  });

  it("shows a waiting guest message as Request, after the agent's own requests", () => {
    const thread = presentThreadShell(
      environmentId,
      decodeThreadShell(makeRawThreadShell({ status: "running" })),
    );
    const guest = { ...thread, pendingGuestMessageCount: 1 };

    expect(resolveThreadListStatus(guest)).toBe("request");
    expect(resolveThreadListStatus({ ...guest, hasPendingUserInput: true })).toBe("input");
    expect(resolveThreadListStatus({ ...guest, hasPendingApprovals: true })).toBe("approval");
  });

  it.each([
    { roster: "dev server", task: { kind: "command" }, status: "ready" },
    { roster: "awaited command", task: { kind: "command", awaited: true }, status: "waiting" },
  ] as const)(
    "presents an unseen completion with a $roster roster as $status",
    ({ task, status }) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          latestRunId: RunId.make("run-background-completion"),
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
          pendingBackgroundTasks: [{ taskId: "background-work", ...task }],
        }),
      );

      expect(resolveThreadListStatus(thread)).toBe(status);
      expect(threadHasUnseenCompletion(thread)).toBe(true);
    },
  );

  it.each(["interrupted", "cancelled"] as const)(
    "does not present a %s run as an unseen completion",
    (status) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          latestRunId: RunId.make("run-stopped"),
          status,
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        }),
      );

      expect(threadHasUnseenCompletion(thread)).toBe(false);
    },
  );
});

describe("search lists ranked matches", () => {
  const matchKey = (id: string) =>
    threadSearchMatchKey({ environmentId, threadId: ThreadId.make(id) });

  it("lists matches by rank across shelves, then threads listed for their messages", () => {
    const layout = buildThreadListItems({
      threads: [
        makeThread({ id: ThreadId.make("notes"), title: "Deploy notes" }),
        makeThread({ id: ThreadId.make("mentioned"), title: "Weekly notes" }),
        makeThread({ id: ThreadId.make("exact"), title: "Deploy", settledOverride: "settled" }),
      ],
      environmentId: null,
      searchQuery: "deploy",
      messageMatches: new Map([
        [matchKey("mentioned"), {}],
        [matchKey("notes"), {}],
      ]),
      settledShelfExpanded: false,
      now: NOW,
    });
    // The exact title leads even from a collapsed Settled shelf, and keeps its look.
    expect(layout.items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["exact", "slim"],
      ["notes", "card"],
      ["mentioned", "card"],
    ]);
    expect([...layout.contentOnlyThreadKeys]).toEqual([matchKey("mentioned")]);
  });
});

describe("getThreadListOrderedSection", () => {
  it("uses each saved order and excludes settled, snoozed, and archived rows", () => {
    const threads = [
      makeThread({ id: ThreadId.make("active-later"), title: "Later", activeOrderKey: "t" }),
      makeThread({ id: ThreadId.make("active-first"), title: "First", activeOrderKey: "f" }),
      makeThread({ id: ThreadId.make("active-new"), title: "New" }),
      makeThread({
        id: ThreadId.make("pinned-later"),
        title: "Pinned later",
        pinnedAt: NOW,
        pinOrderKey: "t",
        activeOrderKey: "f",
      }),
      makeThread({
        id: ThreadId.make("pinned-first"),
        title: "Pinned first",
        pinnedAt: NOW,
        pinOrderKey: "f",
        activeOrderKey: "t",
        group: { id: "g", name: "Group" },
      }),
      // Listed under Pinned with its group, so neither section can move it.
      makeThread({
        id: ThreadId.make("pinned-group-member"),
        title: "Pinned group member",
        group: { id: "g", name: "Group" },
      }),
      makeThread({ id: ThreadId.make("settled"), title: "Settled", settledOverride: "settled" }),
      makeThread({ id: ThreadId.make("archived"), title: "Archived", archivedAt: NOW }),
      makeThread({
        id: ThreadId.make("snoozed"),
        title: "Snoozed",
        snoozedUntil: "2026-06-03T10:00:00.000Z",
        snoozedAt: NOW,
      }),
      makeThread({
        id: ThreadId.make("pinned-snoozed"),
        title: "Pinned snoozed",
        pinnedAt: NOW,
        snoozedUntil: "2026-06-03T10:00:00.000Z",
        snoozedAt: NOW,
      }),
    ];
    expect(
      getThreadListOrderedSection({ threads, section: "active", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["active-new", "active-first", "active-later"]);
    expect(
      getThreadListOrderedSection({ threads, section: "pinned", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["pinned-first", "pinned-later"]);
  });

  it("keeps captains and captain groups first in Active and matches buildThreadListItems", () => {
    const normalGroup = { id: "g-normal", name: "Normal" };
    const captainGroup = { id: "g-cap", name: "Captain group" };
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const threads = [
      makeThread({
        id: ThreadId.make("normal-1"),
        title: "Normal 1",
        group: normalGroup,
        modelSelection,
        createdAt: "2026-06-01T12:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("normal-2"),
        title: "Normal 2",
        group: normalGroup,
        modelSelection,
        createdAt: "2026-06-01T11:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("cap-group-member"),
        title: "Cap member",
        group: captainGroup,
        modelSelection,
        createdAt: "2026-06-01T09:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("cap-group-lead"),
        title: "Cap lead",
        group: captainGroup,
        captain: { promotedAt: NOW },
        modelSelection,
        createdAt: "2026-06-01T08:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("captain"),
        title: "Captain",
        captain: { promotedAt: NOW },
        modelSelection,
        createdAt: "2026-06-01T07:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("plain"),
        title: "Plain",
        modelSelection,
        createdAt: "2026-06-01T10:00:00.000Z",
      }),
    ];
    const expected = [
      "cap-group-lead",
      "cap-group-member",
      "captain",
      "normal-2",
      "normal-1",
      "plain",
    ];
    expect(
      getThreadListOrderedSection({ threads, section: "active", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(expected);
    expect(
      buildThreadListItems({ threads, environmentId: null, searchQuery: "", now: NOW }).items.map(
        (item) => item.thread.id,
      ),
    ).toEqual(expected);
  });

  it("does not lift a group whose captain is snoozed or settled", () => {
    const group = { id: "g-parked", name: "Parked captain" };
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const threads = [
      makeThread({
        id: ThreadId.make("parked-captain"),
        title: "Parked captain",
        group,
        captain: { promotedAt: NOW },
        settledOverride: "settled",
        modelSelection,
        createdAt: "2026-06-01T09:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("group-member"),
        title: "Group member",
        group,
        modelSelection,
        createdAt: "2026-06-01T08:00:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("active-captain"),
        title: "Active captain",
        captain: { promotedAt: NOW },
        modelSelection,
        createdAt: "2026-06-01T07:00:00.000Z",
      }),
    ];
    expect(
      getThreadListOrderedSection({ threads, section: "active", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["active-captain", "group-member"]);
  });
});

describe("buildThreadListItems", () => {
  it("hides snoozed threads and counts them — visibility parity with web", () => {
    const layout = buildThreadListItems({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "Snoozed",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("woken"),
          title: "Woken",
          snoozedUntil: "2026-06-01T18:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["active", "woken"]);
    expect(layout.snoozedCount).toBe(1);
  });

  it("builds snoozed rows between active and settled when the shelf is expanded", () => {
    const layout = buildThreadListItems({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
        makeThread({
          id: ThreadId.make("later"),
          title: "Wakes later",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("sooner"),
          title: "Wakes sooner",
          snoozedUntil: "2026-06-02T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "active",
      "sooner",
      "later",
      "settled",
    ]);
    expect(layout.items.map((item) => item.snoozed)).toEqual([false, true, true, false]);
    expect(layout.snoozedShelfHeaderIndex).toBe(1);
    expect(layout.snoozedCount).toBe(2);
  });

  it("partitions settled threads into a slim shelf", () => {
    const layout = buildThreadListItems({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
        makeThread({
          id: ThreadId.make("settled-2"),
          title: "Settled 2",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["active", "card"],
      ["settled", "slim"],
      ["settled-2", "slim"],
    ]);
    expect(layout.items.map((item) => item.isLast)).toEqual([false, false, true]);
    expect(layout.settledCount).toBe(2);
    expect(layout.settledShelfHeaderIndex).toBe(1);
  });

  it("keeps settled threads in the tail and filters by search query", () => {
    const { items } = buildThreadListItems({
      threads: [
        makeThread({ id: ThreadId.make("match"), title: "Fix login bug" }),
        makeThread({ id: ThreadId.make("miss"), title: "Greeting" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Fix login again",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "login",
      now: NOW,
    });

    expect(items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["match", "card"],
      ["settled", "slim"],
    ]);
  });

  it("scopes the flat list to every environment member of a logical project", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const projectId = ProjectId.make("project-1");
    const { items } = buildThreadListItems({
      threads: [
        makeThread({ id: ThreadId.make("local"), projectId, title: "Local" }),
        makeThread({
          environmentId: remoteEnvironmentId,
          id: ThreadId.make("remote"),
          projectId,
          title: "Remote",
        }),
      ],
      environmentId: null,
      projectRefs: [
        { environmentId, projectId },
        { environmentId: remoteEnvironmentId, projectId },
      ],
      searchQuery: "",
      now: NOW,
    });

    expect(items.map((item) => item.thread.id)).toEqual(["local", "remote"]);
  });
});

describe("buildThreadListItems settled paging", () => {
  it("caps the settled tail at settledLimit and reports the hidden count", () => {
    const threads = [
      makeThread({ id: ThreadId.make("active"), title: "Active" }),
      ...Array.from({ length: 4 }, (_, index) =>
        makeThread({
          id: ThreadId.make(`settled-${index}`),
          title: `Settled ${index}`,
          settledOverride: "settled",
          settledAt: `2026-06-01T0${index}:10:00.000Z`,
          latestUserMessageAt: `2026-06-01T0${index}:00:00.000Z`,
          latestRun: {
            runId: RunId.make(`run-${index}`),
            status: "completed",
            requestedAt: `2026-06-01T0${index}:00:00.000Z`,
            startedAt: `2026-06-01T0${index}:00:00.000Z`,
            completedAt: `2026-06-01T0${index}:10:00.000Z`,
            assistantMessageId: null,
          },
        }),
      ),
    ];

    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      settledLimit: 2,
      now: NOW,
    });

    expect(layout.hiddenSettledCount).toBe(2);
    expect(layout.items.filter((item) => item.variant === "slim")).toHaveLength(2);
    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "active",
      "settled-3",
      "settled-2",
    ]);
  });

  it("pages a large group by thread and keeps the rows it showed when older members load", () => {
    const group = { id: "g", name: "Group" };
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const settled = (id: string, minute: number, grouped = false) =>
      makeThread({
        id: ThreadId.make(id),
        title: id,
        modelSelection,
        settledOverride: "settled",
        settledAt: new Date(Date.UTC(2026, 4, 1, 0, minute)).toISOString(),
        ...(grouped ? { group } : {}),
      });
    const shown = [settled("g-new", 99, true), settled("a", 98), settled("b", 97)];
    const older = Array.from({ length: 40 }, (_, index) => settled(`g-${index}`, index, true));
    const page = (settledLimit: number, selected?: string) => {
      const layout = buildThreadListItems({
        threads: [...shown, ...older],
        environmentId: null,
        searchQuery: "",
        settledLimit,
        now: NOW,
        ...(selected ? { selectedThreadKey: `${environmentId}:${selected}` } : {}),
        toggledGroupKeys: new Set(["settled:g"]),
      });
      return { layout, ids: layout.items.map((item) => item.thread.id) };
    };

    // The group's 40 older members do not join the page or push "a" and "b" off it.
    const first = page(3);
    expect(first.ids).toEqual(["g-new", "a", "b"]);
    expect(first.layout.hiddenSettledCount).toBe(40);
    expect(first.layout.groupHeadings?.[0]?.heading).toMatchObject({ count: 1, partial: true });
    // Show more adds threads in settled order; members gather under the one heading.
    expect(page(5).ids).toEqual(["g-new", "g-39", "g-38", "a", "b"]);
    // The open thread stays listed with its group when it is below the page.
    expect(page(3, "g-0").ids).toEqual(["g-new", "g-0", "a", "b"]);
  });

  it("lists only loaded settled rows and counts the threads the shell left out", () => {
    const settled = (index: number) =>
      makeThread({
        id: ThreadId.make(`settled-${index}`),
        title: `Settled ${index}`,
        settledOverride: "settled",
        settledAt: `2026-06-0${index}T00:00:00.000Z`,
      });
    const threads = [settled(1), settled(2), settled(3)];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      settledLimit: 10,
      now: NOW,
      // settled-1 came back mid-session, below the loaded range; the route keeps it visible.
      isListedSettled: (thread) => thread.id !== "settled-1",
      unloadedSettledCount: 40,
      selectedThreadKey: `${threads[0]!.environmentId}:settled-1`,
    });
    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "settled-3",
      "settled-2",
      "settled-1",
    ]);
    expect(layout.settledCount).toBe(43);
    expect(layout.hiddenSettledCount).toBe(40);

    // A scope whose settled threads are all older still shows its Settled header.
    const unloadedOnly = buildThreadListItems({
      threads: [],
      environmentId: null,
      searchQuery: "",
      settledLimit: 10,
      now: NOW,
      unloadedSettledCount: 5,
    });
    expect(unloadedOnly.settledCount).toBe(5);
    expect(unloadedOnly.settledShelfHeaderIndex).toBe(0);
  });
});

describe("buildThreadListItems settled sort reuse", () => {
  function makeSettled(
    id: string,
    settledAt: string,
    overrides: Partial<EnvironmentThreadShell> = {},
  ): EnvironmentThreadShell {
    return makeThread({
      id: ThreadId.make(id),
      title: id,
      settledOverride: "settled",
      settledAt,
      ...overrides,
    });
  }

  function settledOrder(
    threads: ReadonlyArray<EnvironmentThreadShell>,
    scope: EnvironmentId | null = null,
  ) {
    return buildThreadListItems({
      threads,
      environmentId: scope,
      searchQuery: "",
      now: NOW,
    })
      .items.filter((item) => item.variant === "slim")
      .map((item) => `${item.thread.environmentId}:${item.thread.id}`);
  }

  const older = makeSettled("older", "2026-06-01T01:00:00.000Z");
  const newer = makeSettled("newer", "2026-06-01T03:00:00.000Z");
  const middle = makeSettled("middle", "2026-06-01T02:00:00.000Z");

  it("re-sorts when a settled row is replaced, added, or removed", () => {
    expect(settledOrder([older, newer])).toEqual([
      `${environmentId}:newer`,
      `${environmentId}:older`,
    ]);
    const resettledOlder = makeSettled("older", "2026-06-01T04:00:00.000Z");
    expect(settledOrder([resettledOlder, newer])).toEqual([
      `${environmentId}:older`,
      `${environmentId}:newer`,
    ]);
    expect(settledOrder([resettledOlder, newer, middle])).toEqual([
      `${environmentId}:older`,
      `${environmentId}:newer`,
      `${environmentId}:middle`,
    ]);
    expect(settledOrder([newer, middle])).toEqual([
      `${environmentId}:newer`,
      `${environmentId}:middle`,
    ]);
  });
});

function makePendingTask(id: string): PendingNewTask {
  const creation = {
    projectId: ProjectId.make("project-1"),
    workspaceMode: "worktree" as const,
    branch: null,
    worktreePath: null,
  };
  return {
    kind: "pending",
    key: `pending-task:${id}`,
    environmentId,
    projectId: creation.projectId,
    projectTitle: undefined,
    projectCwd: undefined,
    branch: null,
    title: id,
    createdAt: NOW,
    message: {
      environmentId,
      threadId: ThreadId.make(`thread-${id}`),
      messageId: MessageId.make(id),
      commandId: CommandId.make(`command-${id}`),
      text: id,
      attachments: [],
      createdAt: NOW,
      creation,
    },
    creation,
  };
}

describe("buildThreadListRowItems", () => {
  const layout = buildThreadListItems({
    threads: [
      makeThread({ id: ThreadId.make("active"), title: "active" }),
      makeThread({
        id: ThreadId.make("settled"),
        title: "settled",
        settledOverride: "settled",
        settledAt: NOW,
      }),
    ],
    environmentId: null,
    searchQuery: "",
    now: NOW,
  });

  it("leads the list with unsent drafts and queued tasks, preserving section dividers", () => {
    const items = buildThreadListRowItems<PendingNewTask>({
      items: layout.items,
      pendingTasks: [
        {
          kind: "draft",
          key: "draft-task:new-task:unsent",
          environmentId,
          projectId: ProjectId.make("project-1"),
          projectTitle: undefined,
          projectCwd: undefined,
          title: "unsent",
          createdAt: NOW,
          draftKey: "new-task:unsent",
          draft: {
            text: "unsent",
            attachments: [],
            project: { environmentId, projectId: ProjectId.make("project-1"), createdAt: NOW },
          },
        },
        makePendingTask("queued-1"),
        makePendingTask("queued-2"),
      ],
      settledCount: layout.settledCount,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    });

    expect(
      items.map((item) =>
        item.type === "list-pending"
          ? item.pendingTask.title
          : item.type === "list-thread"
            ? item.item.thread.id
            : item.type === "list-snoozed-shelf"
              ? "snoozed-shelf"
              : "settled-shelf",
      ),
    ).toEqual(["unsent", "queued-1", "queued-2", "active", "settled-shelf", "settled"]);
    expect(threadJumpTarget(items, "thread.jump.1")).toMatchObject({
      pendingTask: { draftKey: "new-task:unsent" },
    });
    expect(
      items.flatMap((item) => (item.type === "list-pending" ? [item.showPendingDivider] : [])),
    ).toEqual([true, false, false]);
    expect(
      items.map((item) =>
        item.type === "list-thread" || item.type === "list-pending"
          ? item.showTrailingDivider
          : null,
      ),
    ).toEqual([true, true, true, false, null, false]);
  });

  it("translates each elapsed time once per build and parses unchanged rows once", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    try {
      const items = Array.from({ length: 30 }, (_, index) => ({
        thread: makeThread({
          id: ThreadId.make(`settled-${index}`),
          title: `settled ${index}`,
          settledOverride: "settled",
          settledAt: "2026-06-01T21:00:00.000Z",
          updatedAt: "2026-06-01T21:00:00.000Z",
        }),
        variant: "slim" as const,
        snoozed: false,
        pinned: false,
        wokeAt: null,
        isLast: false,
      }));
      let resolutions = 0;
      const resolve: MessageResolver = (message) => {
        resolutions += 1;
        return mSource(message);
      };
      const build = () =>
        buildThreadListRowItems({ items, pendingTasks: [], resolve }).flatMap((row) =>
          row.type === "list-thread" ? [row.timeLabel] : [],
        );

      expect(build()).toEqual(Array(30).fill("3h"));
      const anHourLater = Date.parse(NOW) + 3_600_000;
      const parse = vi.spyOn(Date, "parse");
      vi.setSystemTime(anHourLater);
      expect(build()).toEqual(Array(30).fill("4h"));
      expect(
        resolutions,
        "redundant elapsed time translations: one per distinct label per build",
      ).toBe(2);
      expect(parse, "unchanged rows reparsed their timestamps").not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

describe("pending mobile thread moves", () => {
  function fixture(section: "active" | "pinned" = "active") {
    const rows = ["a", "b", "c"].map((id, index) =>
      makeThread({
        id: ThreadId.make(id),
        title: id === "a" ? "hidden" : "match",
        createdAt: `2026-06-01T0${3 - index}:00:00.000Z`,
        pinnedAt: section === "pinned" ? `2026-06-01T0${3 - index}:00:00.000Z` : null,
      }),
    );
    const ordered = getThreadListOrderedSection({ threads: rows, section, now: NOW });
    const orderedIds = ordered.map((row) => `${row.environmentId}:${row.id}`);
    const movedId = orderedIds[2]!;
    const assignments = planPinnedReorder({
      orderedIds: orderedIds.toSpliced(2, 1).toSpliced(1, 0, movedId),
      keysById: new Map(orderedIds.map((id) => [id, null])),
      movedId,
    })!;
    const pending = createPendingThreadOrder({
      section,
      ordered,
      movedId,
      direction: "up",
      assignments,
    });
    const update = (current: EnvironmentThreadShell[], assignment: (typeof assignments)[number]) =>
      current.map((row) =>
        `${row.environmentId}:${row.id}` === assignment.id
          ? {
              ...row,
              [section === "pinned" ? "pinOrderKey" : "activeOrderKey"]: assignment.orderKey,
            }
          : row,
      );
    return { rows, assignments, pending, update };
  }

  function layout(
    rows: EnvironmentThreadShell[],
    pendingOrder: PendingThreadOrder | null,
    searchQuery = "",
  ) {
    return buildThreadListItems({
      threads: rows,
      pendingOrder,
      environmentId: null,
      searchQuery,
      now: NOW,
    }).items.map((item) => item.thread.id);
  }

  it.each(["active"] as const)(
    "holds %s order through every intermediate key upsert",
    (section) => {
      const { rows, assignments, pending, update } = fixture(section);
      let current = rows;
      let hold: PendingThreadOrder | null = pending;
      const desired = pending.orderedIds.map((id) => id.split(":")[1]);
      expect(layout(current, hold)).toEqual(desired);
      for (const assignment of assignments) {
        current = update(current, assignment);
        hold = reconcilePendingThreadOrder(
          hold!,
          getThreadListOrderedSection({ threads: current, section, now: NOW }),
        );
        expect(hold).not.toBeNull();
        expect(layout(current, hold)).toEqual(desired);
      }
      expect(reconcilePendingThreadOrder({ ...hold!, commandsComplete: true }, current)).toBeNull();
      expect(layout(current, null)).toEqual(desired);
    },
  );

  it("releases for real section membership and foreign key changes", () => {
    const { rows, pending } = fixture();
    expect(reconcilePendingThreadOrder(pending, rows.slice(1))).toBeNull();
    const newRow = makeThread({ id: ThreadId.make("new"), title: "new" });
    expect(reconcilePendingThreadOrder(pending, [...rows, newRow])).toBeNull();
    expect(
      reconcilePendingThreadOrder(
        pending,
        rows.map((row, index) => (index === 0 ? { ...row, activeOrderKey: "zz" } : row)),
      ),
    ).toBeNull();
    const settled = rows.map((row, index) =>
      index === 0 ? { ...row, settledOverride: "settled" as const } : row,
    );
    expect(layout(settled, pending)).toEqual(layout(settled, null));
  });

  it("moves a pinned group member up past the visible row above it", () => {
    const group = { id: "g", name: "Group" };
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const pinned = { modelSelection, pinnedAt: NOW };
    const rows = [
      makeThread({ ...pinned, id: ThreadId.make("A"), title: "A", group, pinOrderKey: "a" }),
      makeThread({ ...pinned, id: ThreadId.make("C"), title: "C", pinOrderKey: "b" }),
      makeThread({ ...pinned, id: ThreadId.make("B"), title: "B", group, pinOrderKey: "c" }),
    ];
    const ordered = getThreadListOrderedSection({ threads: rows, section: "pinned", now: NOW });
    const movedId = `${environmentId}:B`;
    const assignments = createThreadMovePlanner({
      ordered,
      allThreads: rows,
      section: "pinned",
      reorderableEnvironmentIds: new Set([environmentId]),
    })(movedId, "up")!;
    const pending = createPendingThreadOrder({
      section: "pinned",
      ordered,
      movedId,
      direction: "up",
      assignments,
    });
    const saved = rows.map((row) => ({
      ...row,
      pinOrderKey:
        assignments.find((a) => a.id === `${row.environmentId}:${row.id}`)?.orderKey ??
        row.pinOrderKey,
    }));
    expect(layout(rows, pending)).toEqual(["B", "A", "C"]);
    expect(layout(saved, null)).toEqual(["B", "A", "C"]);
  });

  it("moves an active group member down past a later member, then lists new members below", () => {
    const group = { id: "g", name: "Group" };
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const member = (id: string, minute: number) =>
      makeThread({
        id: ThreadId.make(id),
        title: id,
        group,
        modelSelection,
        createdAt: `2026-06-01T09:0${minute}:00.000Z`,
      });
    const rows = [member("A", 1), member("B", 2), member("C", 3)];
    const ordered = getThreadListOrderedSection({ threads: rows, section: "active", now: NOW });
    const assignments = createThreadMovePlanner({
      ordered,
      allThreads: rows,
      section: "active",
      reorderableEnvironmentIds: new Set([environmentId]),
    })(`${environmentId}:B`, "down")!;
    // The server dates each move, so the move does not drag members created before it.
    const saved = rows.map((row) => {
      const moved = assignments.find((a) => a.id === `${row.environmentId}:${row.id}`);
      return moved ? { ...row, activeOrderKey: moved.orderKey, activeOrderAt: NOW } : row;
    });
    expect(layout(saved, null)).toEqual(["A", "C", "B"]);
    const later = { ...member("D", 4), createdAt: "2026-06-02T01:00:00.000Z" };
    expect(layout([...saved, later], null)).toEqual(["A", "C", "B", "D"]);
  });

  it("lists a thread created after a move to the top of Active above the moved thread", () => {
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const thread = (id: string, createdAt: string) =>
      makeThread({ id: ThreadId.make(id), title: id, modelSelection, createdAt });
    const rows = [thread("A", "2026-06-01T09:00:00.000Z"), thread("B", "2026-06-01T10:00:00.000Z")];
    const ordered = getThreadListOrderedSection({ threads: rows, section: "active", now: NOW });
    const movedAt = "2026-06-01T11:00:00.000Z";
    vi.useFakeTimers();
    vi.setSystemTime(movedAt);
    try {
      const assignments = createThreadMovePlanner({
        ordered,
        allThreads: rows,
        section: "active",
        reorderableEnvironmentIds: new Set([environmentId]),
      })(`${environmentId}:A`, "up")!;
      const saved = rows.map((row) => {
        const moved = assignments.find((a) => a.id === `${row.environmentId}:${row.id}`);
        return moved ? { ...row, activeOrderKey: moved.orderKey, activeOrderAt: movedAt } : row;
      });
      expect(layout(saved, null)).toEqual(["A", "B"]);
      const later = thread("C", "2026-06-01T11:05:00.000Z");
      expect(layout([...saved, later], null)).toEqual(["C", "A", "B"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks Active moves and drags across the captain boundary while allowing within-tier moves", () => {
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const row = (id: string, activeOrderKey: string, extra?: Partial<EnvironmentThreadShell>) =>
      makeThread({ id: ThreadId.make(id), title: id, modelSelection, activeOrderKey, ...extra });
    const rows = [
      row("C1", "a", { captain: { promotedAt: NOW } }),
      row("C2", "b", { captain: { promotedAt: NOW } }),
      row("T1", "c"),
      row("T2", "d"),
    ];
    const ordered = getThreadListOrderedSection({ threads: rows, section: "active", now: NOW });
    expect(ordered.map((r) => r.id)).toEqual(["C1", "C2", "T1", "T2"]);
    const writable = new Set([environmentId]);
    const availability = computeThreadMoveAvailability({
      ordered,
      allThreads: rows,
      section: "active",
      reorderableEnvironmentIds: writable,
    });
    expect(availability.get(`${environmentId}:C1`)).toEqual({
      canMoveUp: false,
      canMoveDown: true,
    });
    expect(availability.get(`${environmentId}:C2`)).toEqual({
      canMoveUp: true,
      canMoveDown: false,
    });
    expect(availability.get(`${environmentId}:T1`)).toEqual({
      canMoveUp: false,
      canMoveDown: true,
    });
    expect(availability.get(`${environmentId}:T2`)).toEqual({
      canMoveUp: true,
      canMoveDown: false,
    });

    const plan = createThreadMovePlanner({
      ordered,
      allThreads: rows,
      section: "active",
      reorderableEnvironmentIds: writable,
    });
    expect(plan(`${environmentId}:C2`, "down")).toBeNull();
    expect(plan(`${environmentId}:T1`, "up")).toBeNull();
    expect(
      plan(`${environmentId}:T1`, {
        section: "active",
        targetId: `${environmentId}:C1`,
        placement: "before",
      }),
    ).toBeNull();
    expect(
      plan(`${environmentId}:T1`, { section: "active", targetId: null, placement: "before" }),
    ).toBeNull();
    expect(
      plan(`${environmentId}:C1`, {
        section: "active",
        targetId: `${environmentId}:T1`,
        placement: "after",
      }),
    ).toBeNull();
    expect(
      plan(`${environmentId}:T2`, {
        section: "active",
        targetId: `${environmentId}:C2`,
        placement: "after",
      }),
    ).toHaveLength(1);
    expect(
      plan(`${environmentId}:C1`, {
        section: "active",
        targetId: `${environmentId}:T1`,
        placement: "before",
      }),
    ).toHaveLength(1);

    // Cross-section unpin onto Active header or after C2 succeeds; before C1 is blocked.
    const pinned = row("P1", "e", { pinnedAt: NOW, pinOrderKey: "a" });
    const withPinned = [pinned, ...rows];
    const crossPlan = createThreadMovePlanner({
      ordered,
      allThreads: withPinned,
      section: "active",
      reorderableEnvironmentIds: writable,
    });
    expect(
      crossPlan(`${environmentId}:P1`, { section: "active", targetId: null, placement: "before" }),
    ).toHaveLength(1);
    expect(
      crossPlan(`${environmentId}:P1`, {
        section: "active",
        targetId: `${environmentId}:C1`,
        placement: "before",
      }),
    ).toBeNull();
    expect(
      crossPlan(`${environmentId}:P1`, {
        section: "active",
        targetId: `${environmentId}:C2`,
        placement: "after",
      }),
    ).toHaveLength(1);

    // Captains-only Active (or one captain group) still accepts a non-captain below the last row.
    const capGroup = { id: "g-cap", name: "Captain group" };
    const captainsOnlyRows = [
      row("C1", "a", { captain: { promotedAt: NOW }, group: capGroup }),
      row("M1", "b", { group: capGroup }),
    ];
    const captainsOnlyOrdered = getThreadListOrderedSection({
      threads: captainsOnlyRows,
      section: "active",
      now: NOW,
    });
    const settled = row("S1", "e", { settledOverride: "settled", settledAt: NOW });
    const captainsOnlyPlan = createThreadMovePlanner({
      ordered: captainsOnlyOrdered,
      allThreads: [pinned, settled, ...captainsOnlyRows],
      section: "active",
      reorderableEnvironmentIds: writable,
    });
    expect(
      captainsOnlyPlan(`${environmentId}:P1`, {
        section: "active",
        targetId: `${environmentId}:M1`,
        placement: "after",
      }),
    ).toEqual([expect.objectContaining({ id: `${environmentId}:P1` })]);
    expect(
      captainsOnlyPlan(`${environmentId}:S1`, {
        section: "active",
        targetId: `${environmentId}:M1`,
        placement: "after",
      }),
    ).toEqual([expect.objectContaining({ id: `${environmentId}:S1` })]);
    expect(
      captainsOnlyPlan(`${environmentId}:P1`, {
        section: "active",
        targetId: `${environmentId}:C1`,
        placement: "after",
      }),
    ).toBeNull();
    expect(
      captainsOnlyPlan(`${environmentId}:P1`, {
        targetId: `${environmentId}:M1`,
        placement: "after",
      }),
    ).toBeNull();

    // Ordinary-only Active enforces an empty leading captain tier for entering captains.
    const plainOnlyRows = [row("T1", "a"), row("T2", "b")];
    const plainOnlyOrdered = getThreadListOrderedSection({
      threads: plainOnlyRows,
      section: "active",
      now: NOW,
    });
    const pinnedCaptain = row("PC", "e", {
      pinnedAt: NOW,
      pinOrderKey: "a",
      captain: { promotedAt: NOW },
    });
    const plainOnlyPlan = createThreadMovePlanner({
      ordered: plainOnlyOrdered,
      allThreads: [pinnedCaptain, ...plainOnlyRows],
      section: "active",
      reorderableEnvironmentIds: writable,
      now: NOW,
    });
    expect(
      plainOnlyPlan(`${environmentId}:PC`, {
        section: "active",
        targetId: null,
        placement: "before",
      }),
    ).toEqual([expect.objectContaining({ id: `${environmentId}:PC` })]);
    expect(
      plainOnlyPlan(`${environmentId}:PC`, {
        section: "active",
        targetId: `${environmentId}:T1`,
        placement: "before",
      }),
    ).toEqual([expect.objectContaining({ id: `${environmentId}:PC` })]);
    expect(
      plainOnlyPlan(`${environmentId}:PC`, {
        section: "active",
        targetId: `${environmentId}:T1`,
        placement: "after",
      }),
    ).toBeNull();
    expect(
      plainOnlyPlan(`${environmentId}:PC`, {
        section: "active",
        targetId: `${environmentId}:T2`,
        placement: "after",
      }),
    ).toBeNull();

    // Releasing the last pin of a group with an awake unpinned captain enters the captain tier.
    const leadGroup = { id: "g-lead", name: "Lead group" };
    const pinnedMember = row("P", "e", { pinnedAt: NOW, pinOrderKey: "a", group: leadGroup });
    const followerCaptain = row("F", "f", { group: leadGroup, captain: { promotedAt: NOW } });
    const activeLead = row("C", "b", { captain: { promotedAt: NOW } });
    const activePlain = row("N", "c");
    const releaseRows = [pinnedMember, followerCaptain, activeLead, activePlain];
    const releaseOrdered = getThreadListOrderedSection({
      threads: releaseRows,
      section: "active",
      now: NOW,
    });
    expect(releaseOrdered.map((r) => r.id)).toEqual(["C", "N"]);
    const releasePlan = createThreadMovePlanner({
      ordered: releaseOrdered,
      allThreads: releaseRows,
      section: "active",
      reorderableEnvironmentIds: writable,
      now: NOW,
    });
    const released = releasePlan(`${environmentId}:P`, {
      section: "active",
      targetId: `${environmentId}:C`,
      placement: "before",
    });
    expect(released).toEqual([expect.objectContaining({ id: `${environmentId}:P` })]);
    expect(
      releasePlan(`${environmentId}:P`, {
        section: "active",
        targetId: `${environmentId}:N`,
        placement: "after",
      }),
    ).toBeNull();
    const afterRelease = releaseRows.map((entry) =>
      entry.id === "P"
        ? { ...entry, pinnedAt: null, pinOrderKey: null, activeOrderKey: released![0]!.orderKey }
        : entry,
    );
    expect(
      getThreadListOrderedSection({ threads: afterRelease, section: "active", now: NOW }).map(
        (r) => r.id,
      ),
    ).toEqual(["P", "F", "C", "N"]);

    // Another active pin in the group keeps the captain in Pinned, so the drop stays rejected.
    const extraPin = row("P2", "g", { pinnedAt: NOW, pinOrderKey: "b", group: leadGroup });
    const stillPinnedPlan = createThreadMovePlanner({
      ordered: releaseOrdered,
      allThreads: [extraPin, ...releaseRows],
      section: "active",
      reorderableEnvironmentIds: writable,
      now: NOW,
    });
    expect(
      stillPinnedPlan(`${environmentId}:P`, {
        section: "active",
        targetId: `${environmentId}:C`,
        placement: "before",
      }),
    ).toBeNull();

    // A snoozed captain follower stays parked on release; an expired snooze wakes into the lead tier.
    const snoozedCaptain = row("F", "f", {
      group: leadGroup,
      captain: { promotedAt: NOW },
      snoozedUntil: "2026-06-03T09:00:00.000Z",
      snoozedAt: NOW,
    });
    expect(
      createThreadMovePlanner({
        ordered: releaseOrdered,
        allThreads: [pinnedMember, snoozedCaptain, activeLead, activePlain],
        section: "active",
        reorderableEnvironmentIds: writable,
        now: NOW,
      })(`${environmentId}:P`, {
        section: "active",
        targetId: `${environmentId}:C`,
        placement: "before",
      }),
    ).toBeNull();
    const wokenCaptain = row("F", "f", {
      group: leadGroup,
      captain: { promotedAt: NOW },
      snoozedUntil: "2026-06-01T18:00:00.000Z",
      snoozedAt: "2026-06-01T12:00:00.000Z",
    });
    expect(
      createThreadMovePlanner({
        ordered: releaseOrdered,
        allThreads: [pinnedMember, wokenCaptain, activeLead, activePlain],
        section: "active",
        reorderableEnvironmentIds: writable,
        now: NOW,
      })(`${environmentId}:P`, {
        section: "active",
        targetId: `${environmentId}:C`,
        placement: "before",
      }),
    ).toEqual([expect.objectContaining({ id: `${environmentId}:P` })]);
    // Also works against ordinary-only Active: before T1 succeeds, after T1/T2 is rejected.
    const releaseIntoPlainPlan = createThreadMovePlanner({
      ordered: plainOnlyOrdered,
      allThreads: [pinnedMember, followerCaptain, ...plainOnlyRows],
      section: "active",
      reorderableEnvironmentIds: writable,
      now: NOW,
    });
    expect(
      releaseIntoPlainPlan(`${environmentId}:P`, {
        section: "active",
        targetId: `${environmentId}:T1`,
        placement: "before",
      }),
    ).toEqual([expect.objectContaining({ id: `${environmentId}:P` })]);
    expect(
      releaseIntoPlainPlan(`${environmentId}:P`, {
        section: "active",
        targetId: `${environmentId}:T2`,
        placement: "after",
      }),
    ).toBeNull();
  });

  it("lets non-captains reorder without rewriting an offline captain with a later order key", () => {
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const offlineEnv = EnvironmentId.make("environment-offline");
    const offlineCaptain = makeThreadShellFixture({
      environmentId: offlineEnv,
      id: ThreadId.make("C1"),
      title: "C1",
      modelSelection,
      activeOrderKey: "z",
      captain: { promotedAt: NOW },
    });
    const t1 = makeThread({
      id: ThreadId.make("T1"),
      title: "T1",
      modelSelection,
      activeOrderKey: "a",
    });
    const t2 = makeThread({
      id: ThreadId.make("T2"),
      title: "T2",
      modelSelection,
      activeOrderKey: "b",
    });
    const rows = [offlineCaptain, t1, t2];
    const ordered = getThreadListOrderedSection({ threads: rows, section: "active", now: NOW });
    expect(ordered.map((r) => r.id)).toEqual(["C1", "T1", "T2"]);
    const writable = new Set([environmentId]);
    const availability = computeThreadMoveAvailability({
      ordered,
      allThreads: rows,
      section: "active",
      reorderableEnvironmentIds: writable,
    });
    expect(availability.get(`${environmentId}:T2`)?.canMoveUp).toBe(true);
    const assignments = createThreadMovePlanner({
      ordered,
      allThreads: rows,
      section: "active",
      reorderableEnvironmentIds: writable,
    })(`${environmentId}:T2`, "up");
    expect(assignments).not.toBeNull();
    expect(assignments!.some((a) => a.id.startsWith(`${offlineEnv}:`))).toBe(false);
    const saved = rows.map((row) => {
      const hit = assignments!.find((a) => a.id === `${row.environmentId}:${row.id}`);
      return hit ? { ...row, activeOrderKey: hit.orderKey, activeOrderAt: NOW } : row;
    });
    expect(layout(saved, null)).toEqual(["C1", "T2", "T1"]);
  });

  it("keeps captains above non-captains in Active arrangement previews", () => {
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const pinnedCaptain = makeThread({
      id: ThreadId.make("PC"),
      title: "PC",
      modelSelection,
      pinnedAt: NOW,
      pinOrderKey: "a",
      captain: { promotedAt: NOW },
    });
    const activePlain = makeThread({
      id: ThreadId.make("T1"),
      title: "T1",
      modelSelection,
      activeOrderKey: "a",
    });
    const threads = [pinnedCaptain, activePlain];
    const tops = threadArrangementPreviewTops({
      sections: {
        arrangeablePinned: [pinnedCaptain],
        followers: [],
        active: [activePlain],
      },
      threads,
      source: pinnedCaptain,
      section: "active",
      keys: new Map([[`${environmentId}:PC`, "z"]]),
      now: NOW,
      boringSidebarEnabled: false,
      workingShelfEnabled: false,
      returnedAt: () => undefined,
      headerHeight: 32,
      rowHeight: 56,
    })!;
    expect(tops.get(`${environmentId}:PC`)!).toBeLessThan(tops.get(`${environmentId}:T1`)!);
  });

  it("includes existing Active group members when returning a parked captain to Active", () => {
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const writable = new Set([environmentId]);
    const g = { id: "g-return", name: "Return group" };
    const applyDrop = (
      rows: EnvironmentThreadShell[],
      movedId: string,
      destination: Parameters<ReturnType<typeof createThreadMovePlanner>>[1],
    ) => {
      const ordered = getThreadListOrderedSection({ threads: rows, section: "active", now: NOW });
      const assignments = createThreadMovePlanner({
        ordered,
        allThreads: rows,
        section: "active",
        reorderableEnvironmentIds: writable,
        now: NOW,
      })(`${environmentId}:${movedId}`, destination);
      if (assignments === null) return null;
      const byId = new Map(assignments.map((entry) => [entry.id, entry.orderKey]));
      const updated = rows.map((entry) => {
        const key = `${entry.environmentId}:${entry.id}`;
        const assigned = byId.get(key);
        const isMoved = entry.id === movedId;
        return {
          ...entry,
          ...(assigned !== undefined ? { activeOrderKey: assigned, activeOrderAt: NOW } : {}),
          ...(isMoved ? { settledOverride: null, snoozedUntil: null, snoozedAt: null } : {}),
        };
      });
      return getThreadListOrderedSection({ threads: updated, section: "active", now: NOW }).map(
        (entry) => entry.id,
      );
    };

    // Unkeyed group members [N, M] in Active with ordinary T, captain F settled and created later.
    const n = makeThread({
      id: ThreadId.make("N"),
      title: "N",
      modelSelection,
      group: g,
      createdAt: "2026-06-01T08:00:00.000Z",
    });
    const m = makeThread({
      id: ThreadId.make("M"),
      title: "M",
      modelSelection,
      group: g,
      createdAt: "2026-06-01T09:00:00.000Z",
    });
    const t = makeThread({
      id: ThreadId.make("T"),
      title: "T",
      modelSelection,
      createdAt: "2026-06-01T11:00:00.000Z",
    });
    const f = makeThread({
      id: ThreadId.make("F"),
      title: "F",
      modelSelection,
      group: g,
      captain: { promotedAt: NOW },
      settledOverride: "settled",
      settledAt: NOW,
      createdAt: "2026-06-01T10:00:00.000Z",
    });
    const noCaptainRows = [n, m, t, f];
    expect(
      getThreadListOrderedSection({ threads: noCaptainRows, section: "active", now: NOW }).map(
        (entry) => entry.id,
      ),
    ).toEqual(["N", "M", "T"]);
    expect(
      applyDrop(noCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      }),
    ).toEqual(["N", "M", "F", "T"]);
    expect(
      applyDrop(noCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:N`,
        placement: "after",
      }),
    ).toEqual(["N", "F", "M", "T"]);
    expect(
      applyDrop(noCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "before",
      }),
    ).toEqual(["N", "F", "M", "T"]);
    expect(
      applyDrop(noCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:N`,
        placement: "before",
      }),
    ).toEqual(["F", "N", "M", "T"]);
    expect(
      applyDrop(noCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:T`,
        placement: "before",
      }),
    ).toEqual(["N", "M", "F", "T"]);
    expect(
      applyDrop(noCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:T`,
        placement: "after",
      }),
    ).toBeNull();

    // Snoozed captain behaves the same as settled.
    const snoozedF = {
      ...f,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: "2026-06-03T09:00:00.000Z",
      snoozedAt: NOW,
    };
    expect(
      applyDrop([n, m, t, snoozedF], "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      }),
    ).toEqual(["N", "M", "F", "T"]);

    // Saved keys: M (group G, key "b"), unrelated N (key "d"), captain C of G in Settled.
    const keyedM = makeThread({
      id: ThreadId.make("M"),
      title: "M",
      modelSelection,
      group: g,
      activeOrderKey: "b",
      createdAt: "2026-06-01T08:00:00.000Z",
    });
    const keyedN = makeThread({
      id: ThreadId.make("N"),
      title: "N",
      modelSelection,
      activeOrderKey: "d",
      createdAt: "2026-06-02T08:00:00.000Z",
    });
    const keyedC = makeThread({
      id: ThreadId.make("C"),
      title: "C",
      modelSelection,
      group: g,
      captain: { promotedAt: NOW },
      settledOverride: "settled",
      settledAt: NOW,
      createdAt: "2026-06-03T08:00:00.000Z",
    });
    expect(
      applyDrop([keyedM, keyedN, keyedC], "C", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      }),
    ).toEqual(["M", "C", "N"]);

    // Opposite placement with no saved keys (M June 1, C June 2, N June 3).
    const plainM = { ...keyedM, activeOrderKey: null };
    const plainN = { ...keyedN, activeOrderKey: null };
    expect(
      applyDrop([plainM, plainN, keyedC], "C", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "before",
      }),
    ).toEqual(["C", "M", "N"]);

    // Another active captain C alongside M and T: M lifts into the captain tier with F.
    const activeCaptain = makeThread({
      id: ThreadId.make("C"),
      title: "C",
      modelSelection,
      captain: { promotedAt: NOW },
      createdAt: "2026-06-01T07:00:00.000Z",
    });
    const withCaptainRows = [activeCaptain, m, t, f];
    expect(
      getThreadListOrderedSection({ threads: withCaptainRows, section: "active", now: NOW }).map(
        (entry) => entry.id,
      ),
    ).toEqual(["C", "M", "T"]);
    expect(
      applyDrop(withCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      }),
    ).toEqual(["M", "F", "C", "T"]);
    expect(
      applyDrop(withCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "before",
      }),
    ).toEqual(["F", "M", "C", "T"]);
    expect(
      applyDrop(withCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:C`,
        placement: "before",
      }),
    ).toEqual(["F", "M", "C", "T"]);
    expect(
      applyDrop(withCaptainRows, "F", {
        section: "active",
        targetId: `${environmentId}:T`,
        placement: "after",
      }),
    ).toBeNull();

    // Another ordinary group sorting ahead of g still lets F drop on its own group members,
    // while rejecting drops inside or below the ordinary group.
    const g2 = { id: "g-other", name: "Other group" };
    const g2a = makeThread({
      id: ThreadId.make("G2A"),
      title: "G2A",
      modelSelection,
      group: g2,
      activeOrderKey: "a",
      createdAt: "2026-06-01T06:00:00.000Z",
    });
    const g2b = makeThread({
      id: ThreadId.make("G2B"),
      title: "G2B",
      modelSelection,
      group: g2,
      activeOrderKey: "b",
      createdAt: "2026-06-01T07:00:00.000Z",
    });
    const keyedGroupN = { ...n, activeOrderKey: "c" };
    const keyedGroupM = { ...m, activeOrderKey: "d" };
    const interleavedRows = [g2a, g2b, keyedGroupN, keyedGroupM, f];
    expect(
      getThreadListOrderedSection({ threads: interleavedRows, section: "active", now: NOW }).map(
        (entry) => entry.id,
      ),
    ).toEqual(["G2A", "G2B", "N", "M"]);
    expect(
      applyDrop(interleavedRows, "F", {
        section: "active",
        targetId: `${environmentId}:N`,
        placement: "before",
      }),
    ).toEqual(["F", "N", "M", "G2A", "G2B"]);
    expect(
      applyDrop(interleavedRows, "F", {
        section: "active",
        targetId: `${environmentId}:N`,
        placement: "after",
      }),
    ).toEqual(["N", "F", "M", "G2A", "G2B"]);
    expect(
      applyDrop(interleavedRows, "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      }),
    ).toEqual(["N", "M", "F", "G2A", "G2B"]);
    expect(
      applyDrop(interleavedRows, "F", {
        section: "active",
        targetId: `${environmentId}:G2A`,
        placement: "before",
      }),
    ).toEqual(["F", "N", "M", "G2A", "G2B"]);
    expect(
      applyDrop(interleavedRows, "F", {
        section: "active",
        targetId: `${environmentId}:G2A`,
        placement: "after",
      }),
    ).toBeNull();
    expect(
      applyDrop(interleavedRows, "F", {
        section: "active",
        targetId: `${environmentId}:G2B`,
        placement: "after",
      }),
    ).toBeNull();
  });

  it("preserves order when moving a group's oldest member later in its group", () => {
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const writable = new Set([environmentId]);
    const g = { id: "g-oldest", name: "Oldest anchor group" };
    const applyDrop = (
      rows: EnvironmentThreadShell[],
      movedId: string,
      destination: Parameters<ReturnType<typeof createThreadMovePlanner>>[1],
      stampUnsettledAt = false,
      reorderableEnvironmentIds = writable,
    ) => {
      const ordered = getThreadListOrderedSection({ threads: rows, section: "active", now: NOW });
      const assignments = createThreadMovePlanner({
        ordered,
        allThreads: rows,
        section: "active",
        reorderableEnvironmentIds,
        now: NOW,
      })(`${environmentId}:${movedId}`, destination);
      if (assignments === null) return null;
      const byId = new Map(assignments.map((entry) => [entry.id, entry.orderKey]));
      const updated = rows.map((entry) => {
        const key = `${entry.environmentId}:${entry.id}`;
        const assigned = byId.get(key);
        const isMoved = entry.id === movedId;
        return {
          ...entry,
          ...(assigned !== undefined ? { activeOrderKey: assigned, activeOrderAt: NOW } : {}),
          ...(isMoved
            ? {
                settledOverride: null,
                snoozedUntil: null,
                snoozedAt: null,
                ...(stampUnsettledAt ? { unsettledAt: NOW } : {}),
              }
            : {}),
        };
      });
      return {
        assignments,
        order: getThreadListOrderedSection({ threads: updated, section: "active", now: NOW }).map(
          (entry) => entry.id,
        ),
      };
    };

    // Cross-section: F created BEFORE unkeyed group members N and M, ordinary T last.
    const n = makeThread({
      id: ThreadId.make("N"),
      title: "N",
      modelSelection,
      group: g,
      createdAt: "2026-06-01T08:00:00.000Z",
    });
    const m = makeThread({
      id: ThreadId.make("M"),
      title: "M",
      modelSelection,
      group: g,
      createdAt: "2026-06-01T09:00:00.000Z",
    });
    const t = makeThread({
      id: ThreadId.make("T"),
      title: "T",
      modelSelection,
      createdAt: "2026-06-01T12:00:00.000Z",
    });
    const f = makeThread({
      id: ThreadId.make("F"),
      title: "F",
      modelSelection,
      group: g,
      captain: { promotedAt: NOW },
      settledOverride: "settled",
      settledAt: NOW,
      createdAt: "2026-06-01T07:00:00.000Z",
    });
    const crossRows = [n, m, t, f];
    expect(
      applyDrop(crossRows, "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      })?.order,
    ).toEqual(["N", "M", "F", "T"]);
    expect(
      applyDrop(crossRows, "F", {
        section: "active",
        targetId: `${environmentId}:T`,
        placement: "before",
      })?.order,
    ).toEqual(["N", "M", "F", "T"]);
    expect(
      applyDrop(crossRows, "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "before",
      })?.order,
    ).toEqual(["N", "F", "M", "T"]);
    expect(
      applyDrop(
        crossRows,
        "F",
        {
          section: "active",
          targetId: `${environmentId}:M`,
          placement: "after",
        },
        true,
      )?.order,
    ).toEqual(["N", "M", "F", "T"]);
    expect(
      applyDrop(crossRows, "F", {
        section: "active",
        targetId: `${environmentId}:N`,
        placement: "before",
      })?.order,
    ).toEqual(["F", "N", "M", "T"]);

    // Snoozed older captain behaves the same as settled.
    const snoozedF = {
      ...f,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: "2026-06-03T09:00:00.000Z",
      snoozedAt: NOW,
    };
    expect(
      applyDrop([n, m, t, snoozedF], "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      })?.order,
    ).toEqual(["N", "M", "F", "T"]);

    // With another Active captain C (older and newer than F).
    const olderCaptain = makeThread({
      id: ThreadId.make("C"),
      title: "C",
      modelSelection,
      captain: { promotedAt: NOW },
      createdAt: "2026-06-01T06:00:00.000Z",
    });
    expect(
      applyDrop([n, m, olderCaptain, t, f], "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      })?.order,
    ).toEqual(["N", "M", "F", "C", "T"]);
    const newerCaptain = { ...olderCaptain, createdAt: "2026-06-01T11:00:00.000Z" };
    // Groups list ahead of ungrouped rows inside Active's captain tier once F returns.
    expect(
      applyDrop([newerCaptain, n, m, t, f], "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      })?.order,
    ).toEqual(["N", "M", "F", "C", "T"]);
    const groupedNewerCaptain = {
      ...newerCaptain,
      group: { id: "g-captain", name: "Captain group" },
    };
    expect(
      applyDrop([groupedNewerCaptain, n, m, t, f], "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      })?.order,
    ).toEqual(["C", "N", "M", "F", "T"]);

    // Dropping F before an offline ungrouped captain keeps the single-key fast path.
    const offlineEnv = EnvironmentId.make("environment-offline");
    const offlineCaptain = makeThreadShellFixture({
      environmentId: offlineEnv,
      id: ThreadId.make("B"),
      title: "B",
      modelSelection,
      captain: { promotedAt: NOW },
      createdAt: "2026-06-01T11:00:00.000Z",
    });
    const offlineDrop = applyDrop([offlineCaptain, n, m, f], "F", {
      section: "active",
      targetId: `${offlineEnv}:B`,
      placement: "before",
    });
    expect(offlineDrop?.order).toEqual(["F", "N", "M", "B"]);
    expect(offlineDrop?.assignments).toEqual([
      expect.objectContaining({ id: `${environmentId}:F` }),
    ]);

    // In-section: Active captain F created before N (and with M), dragged after N or M.
    const activeF = { ...f, settledOverride: null, settledAt: null };
    expect(
      applyDrop([activeF, n, t], "F", {
        section: "active",
        targetId: `${environmentId}:N`,
        placement: "after",
      })?.order,
    ).toEqual(["N", "F", "T"]);
    expect(
      applyDrop([activeF, n, m, t], "F", {
        section: "active",
        targetId: `${environmentId}:N`,
        placement: "after",
      })?.order,
    ).toEqual(["N", "F", "M", "T"]);
    expect(
      applyDrop([activeF, n, m, t], "F", {
        section: "active",
        targetId: `${environmentId}:M`,
        placement: "after",
      })?.order,
    ).toEqual(["N", "M", "F", "T"]);

    // In-section: non-captain oldest member of a captain group dragged after the captain.
    const oldestMember = makeThread({
      id: ThreadId.make("N"),
      title: "N",
      modelSelection,
      group: g,
      createdAt: "2026-06-01T07:00:00.000Z",
    });
    const laterCaptain = makeThread({
      id: ThreadId.make("F"),
      title: "F",
      modelSelection,
      group: g,
      captain: { promotedAt: NOW },
      createdAt: "2026-06-01T08:00:00.000Z",
    });
    expect(
      applyDrop([oldestMember, laterCaptain, t], "N", {
        section: "active",
        targetId: `${environmentId}:F`,
        placement: "after",
      })?.order,
    ).toEqual(["F", "N", "T"]);
  });
});

describe("thread drag destinations", () => {
  it("moves across multiple rows while keeping hidden anchors in place", () => {
    expect(
      threadOrderAfterMove(["a", "hidden", "b", "c"], "c", {
        targetId: "a",
        placement: "before",
      }),
    ).toEqual(["c", "a", "hidden", "b"]);
    expect(
      threadOrderAfterMove(["a", "hidden", "b", "c"], "a", {
        targetId: "b",
        placement: "after",
      }),
    ).toEqual(["hidden", "b", "a", "c"]);
  });

  it.each(["pinned"] as const)(
    "persists a dropped %s row and holds its order until confirmed",
    (section) => {
      const ordered = ["a", "b", "c", "d"].map((id) =>
        makeThread({
          id: ThreadId.make(id),
          title: id,
          pinnedAt: section === "pinned" ? NOW : null,
        }),
      );
      const ids = ordered.map((row) => `${row.environmentId}:${row.id}`);
      const direction = { targetId: ids[0]!, placement: "before" as const };
      const assignments = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId]),
      })(ids[3]!, direction)!;
      const pending = createPendingThreadOrder({
        section,
        ordered,
        movedId: ids[3]!,
        direction,
        assignments,
      });
      expect(pending.orderedIds).toEqual([ids[3], ids[0], ids[1], ids[2]]);
      const field = section === "pinned" ? "pinOrderKey" : "activeOrderKey";
      const confirmed = ordered.map((row) => ({
        ...row,
        [field]:
          assignments.find((a) => a.id === `${row.environmentId}:${row.id}`)?.orderKey ??
          row[field],
      }));
      expect(
        getThreadListOrderedSection({ threads: confirmed, section, now: NOW }).map(
          (row) => `${row.environmentId}:${row.id}`,
        ),
      ).toEqual(pending.orderedIds);
      expect(
        reconcilePendingThreadOrder({ ...pending, commandsComplete: true }, confirmed),
      ).toBeNull();
    },
  );
});

describe("cross-section thread drops", () => {
  it.each(["pinned"] as const)("inserts into an empty %s section", (section) => {
    const thread = makeThread({ id: ThreadId.make("source"), title: "source" });
    const id = `${thread.environmentId}:${thread.id}`;
    const destination = { section, targetId: null, placement: "before" as const };
    expect(threadOrderAfterMove([], id, destination)).toEqual([id]);
    const plan = createThreadMovePlanner({
      ordered: [],
      allThreads: [thread],
      section,
      reorderableEnvironmentIds: new Set([environmentId]),
    })(id, destination);
    expect(plan).toHaveLength(1);
    expect(plan![0]!.id).toBe(id);
  });
  it("places an incoming row between existing anchors without rewriting them", () => {
    const a = makeThread({ id: ThreadId.make("a"), title: "a", pinOrderKey: "h" });
    const b = makeThread({ id: ThreadId.make("b"), title: "b", pinOrderKey: "z" });
    const source = makeThread({ id: ThreadId.make("source"), title: "source" });
    const id = `${environmentId}:source`;
    const destination = {
      section: "pinned" as const,
      targetId: `${environmentId}:b`,
      placement: "before" as const,
    };
    const plan = createThreadMovePlanner({
      ordered: [a, b],
      allThreads: [a, b, source],
      section: "pinned",
      reorderableEnvironmentIds: new Set([environmentId]),
    })(id, destination);
    expect(plan).toHaveLength(1);
    expect(plan![0]!.orderKey > "h" && plan![0]!.orderKey < "z").toBe(true);
    expect(
      threadOrderAfterMove([`${environmentId}:a`, `${environmentId}:b`], id, destination),
    ).toEqual([`${environmentId}:a`, id, `${environmentId}:b`]);
  });
  it("clears pinning, settlement and snooze when returning a parked thread to Active", () => {
    const thread = makeThread({
      id: ThreadId.make("parked"),
      title: "parked",
      pinnedAt: NOW,
      settledOverride: "settled",
      snoozedAt: NOW,
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    });
    expect(threadDropLifecycle(thread, "active", NOW)).toEqual({
      pin: false,
      unpin: true,
      unsettle: true,
      unsnooze: true,
    });
    expect(threadDropLifecycle(thread, "pinned", NOW)).toEqual({
      pin: true,
      unpin: false,
      unsettle: false,
      unsnooze: false,
    });
  });
});

it("excludes subagents from navigation, search and ordering while retaining user forks", () => {
  const root = makeThread({ id: ThreadId.make("root"), title: "Root" });
  const child = makeThread({
    id: ThreadId.make("child"),
    title: "Child",
    lineage: { parentThreadId: root.id, rootThreadId: root.id, relationshipToParent: "subagent" },
  });
  const fork = makeThread({
    id: ThreadId.make("fork"),
    title: "Fork",
    lineage: { parentThreadId: root.id, rootThreadId: root.id, relationshipToParent: "fork" },
  });
  const threads = [root, child, fork];
  expect(
    buildThreadListItems({ threads, environmentId: null, searchQuery: "", now: NOW }).items.map(
      (item) => item.thread.id,
    ),
  ).toEqual([fork.id, root.id]);
  expect(
    buildThreadListItems({ threads, environmentId: null, searchQuery: "Child", now: NOW }).items,
  ).toEqual([]);
  expect(
    getThreadListOrderedSection({ threads, section: "active", now: NOW }).map(
      (thread) => thread.id,
    ),
  ).toEqual([fork.id, root.id]);
});

const BASE_MS = Date.parse(NOW);
const isoAt = (ms: number) => new Date(ms).toISOString();
const MINUTE_MS = 60_000;

describe("threadListRowsAreEqual", () => {
  const thread = makeThread({
    id: ThreadId.make("eq"),
    title: "eq",
    latestUserMessageAt: isoAt(BASE_MS - 5 * MINUTE_MS),
  });
  const layout = buildThreadListItems({
    threads: [thread],
    environmentId: null,
    searchQuery: "",
    now: NOW,
  });
  const queued = makePendingTask("eq-queued");
  const build = () =>
    buildThreadListRowItems({
      items: layout.items,
      pendingTasks: [queued],
      snoozeLabelNow: NOW,
    });

  it("treats rebuilt wrappers over identical rows as equal and detects reorderSupported changes", () => {
    const first = build();
    const second = build();
    expect(first.length).toBe(second.length);
    for (let index = 0; index < first.length; index += 1) {
      expect(first[index]).not.toBe(second[index]);
      expect(threadListRowsAreEqual(first[index]!, second[index]!)).toBe(true);
    }
    const reorderable = buildThreadListRowItems({
      items: layout.items,
      pendingTasks: [queued],
      snoozeLabelNow: NOW,
      activeReorderEnvironmentIds: new Set([thread.environmentId]),
      workingShelfEnabled: false,
    });
    expect(threadListRowsAreEqual(first[0]!, reorderable[0]!)).toBe(true);
    expect(threadListRowsAreEqual(first[1]!, reorderable[1]!)).toBe(false);
    expect(first[1]).toMatchObject({ type: "list-thread", reorderSupported: false });
    expect(reorderable[1]).toMatchObject({ type: "list-thread", reorderSupported: true });
  });
});

describe("thread list Woke marker", () => {
  const wokeAt = isoAt(BASE_MS - MINUTE_MS);
  const thread = makeThread({
    id: ThreadId.make("woke"),
    title: "Woke",
    latestUserMessageAt: isoAt(BASE_MS - 90 * MINUTE_MS),
    snoozedAt: isoAt(BASE_MS - 60 * MINUTE_MS),
    snoozedUntil: wokeAt,
    lastVisitedAt: null,
  });

  it("keeps a timer wake through a plain visit until acknowledgement reaches its timestamp", () => {
    expect(resolveThreadListWokeAt(thread, { now: NOW })).toBe(wokeAt);
    expect(
      resolveThreadListWokeAt(
        { ...thread, lastVisitedAt: isoAt(BASE_MS - 30 * MINUTE_MS) },
        { now: NOW },
      ),
    ).toBe(wokeAt);
    expect(resolveThreadListWokeAt({ ...thread, lastVisitedAt: wokeAt }, { now: NOW })).toBeNull();
    expect(resolveThreadListWokeAt({ ...thread, lastVisitedAt: "invalid" }, { now: NOW })).toBe(
      wokeAt,
    );
  });
});

describe("Working section beta", () => {
  const running = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: NOW,
  };
  const finishedAt = (id: string, completedAt: string) =>
    makeThread({
      id: ThreadId.make(id),
      title: id,
      createdAt: "2026-06-01T00:00:00.000Z",
      latestRun: {
        runId: RunId.make(`run-${id}`),
        status: "completed",
        requestedAt: "2026-06-01T00:00:00.000Z",
        startedAt: "2026-06-01T00:00:00.000Z",
        completedAt,
        assistantMessageId: null,
      },
    });
  const threads = [
    finishedAt("finished-early", "2026-06-01T01:00:00.000Z"),
    finishedAt("finished-late", "2026-06-01T03:00:00.000Z"),
    makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
    makeThread({
      id: ThreadId.make("asks-approval"),
      title: "asks-approval",
      createdAt: "2026-06-01T02:00:00.000Z",
      runtime: running,
      hasPendingApprovals: true,
    }),
    makeThread({
      id: ThreadId.make("pinned-working"),
      title: "pinned-working",
      runtime: running,
      pinnedAt: "2026-06-01T00:00:00.000Z",
    }),
  ];
  const build = (input: Partial<Parameters<typeof buildThreadListItems>[0]> = {}) =>
    buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      ...input,
    });
  const ids = (layout: ReturnType<typeof buildThreadListItems>) =>
    layout.items.map((item) => item.thread.id);

  it("keeps a group and its rows in place while a member works and new members join", () => {
    const group = { id: "g", name: "Group" };
    const modelSelection = makeRawThreadShell({}).modelSelection;
    const member = (id: string, createdAt: string, input: Partial<EnvironmentThreadShell> = {}) =>
      makeThread({ id: ThreadId.make(id), title: id, group, modelSelection, createdAt, ...input });
    const origin = member("origin", "2026-06-01T09:00:00.000Z");
    const child = member("child", "2026-06-01T10:00:00.000Z");
    const remote = member("remote", "2026-06-01T11:00:00.000Z", {
      environmentId: EnvironmentId.make("remote"),
    });
    const newer = makeThread({
      id: ThreadId.make("newer"),
      title: "newer",
      // Created between the origin and its first child: the child must not lift the group past it.
      createdAt: "2026-06-01T09:30:00.000Z",
    });
    const older = makeThread({
      id: ThreadId.make("older"),
      title: "older",
      createdAt: "2026-06-01T08:00:00.000Z",
    });
    const run = (status: "running" | "completed") => ({
      runId: RunId.make("run-child"),
      status,
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: status === "completed" ? NOW : null,
      assistantMessageId: null,
    });
    const phases = [
      { runtime: running, latestRun: run("running") },
      { runtime: running, latestRun: run("running"), hasPendingApprovals: true },
      { runtime: running, latestRun: run("running") },
      { runtime: null, latestRun: run("completed") },
    ];
    for (const phase of phases) {
      const layout = build({ threads: [older, { ...child, ...phase }, newer, remote, origin] });
      expect(layout.workingCount).toBe(0);
      expect(ids(layout)).toEqual(["origin", "child", "remote", "newer", "older"]);
    }
    const listed = build({
      threads: [older, child, newer, remote, origin, member("latest", NOW)],
    });
    expect(ids(listed)).toEqual(["origin", "child", "remote", "latest", "newer", "older"]);
    expect(listed.items[0]?.outline?.differences).toMatchObject({ environment: true });
    // A settled origin still holds the group's place.
    const settled = build({
      threads: [older, child, newer, remote, { ...origin, settledOverride: "settled" }],
    });
    expect(ids(settled).slice(0, 4)).toEqual(["child", "remote", "newer", "older"]);
    // A pin keeps the whole group in Pinned.
    const pinnedGroup = build({ threads: [older, child, newer, { ...origin, pinnedAt: NOW }] });
    expect(pinnedGroup.items.map((item) => [item.thread.id, item.pinned])).toEqual([
      ["origin", true],
      ["child", false],
      ["newer", false],
      ["older", false],
    ]);
  });

  it("folds unpinned working threads into a collapsed shelf", () => {
    const layout = build();
    expect(ids(layout)).toEqual([
      "pinned-working",
      "finished-late",
      "asks-approval",
      "finished-early",
    ]);
    expect(layout.workingCount).toBe(1);
    expect(layout.workingShelfHeaderIndex).toBe(4);

    const off = build({ workingShelfEnabled: false });
    expect(ids(off)).toContain("working");
    expect(off.workingCount).toBe(0);
  });
});

describe("thread list search filtering and multi-environment metadata", () => {
  it("excludes remote delegates and departed copies when searching and matches project/environment labels", () => {
    const envBee = EnvironmentId.make("env-bee");
    const listed = makeThread({
      environmentId: envBee,
      id: ThreadId.make("listed"),
      title: "Fix compaction",
    });
    const remoteDelegate = makeThread({
      environmentId: envBee,
      id: ThreadId.make("delegate"),
      title: "Fix compaction",
      delegatedFrom: {
        environmentId,
        threadId: ThreadId.make("parent"),
        title: "Fix compaction",
      },
    });
    const departed = makeThread({
      environmentId: envBee,
      id: ThreadId.make("departed"),
      title: "Fix compaction",
      handoff: {
        handoffId: "h-1",
        state: "departed",
        environmentId,
        label: "Local",
        threadId: ThreadId.make("moved"),
      },
    });

    const layout = buildThreadListItems({
      threads: [listed, remoteDelegate, departed],
      environmentId: null,
      searchQuery: "beebox compaction",
      now: NOW,
      projectTitleByKey: new Map([[`${envBee}:${listed.projectId}`, "t3code"]]),
      environmentLabelById: new Map([
        [environmentId, "MacBook"],
        [envBee, "BeeBox"],
      ]),
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["listed"]);
  });
});

describe("thread multi-select state and bulk action planning", () => {
  it("tracks enter, toggle, select-all, prune, remove, and exit transitions", () => {
    expect(IDLE_THREAD_SELECTION).toEqual({ active: false });
    expect(toggleThreadSelection(IDLE_THREAD_SELECTION, "env:a")).toBe(IDLE_THREAD_SELECTION);
    expect(toggleSelectAllThreads(IDLE_THREAD_SELECTION, ["env:a"])).toBe(IDLE_THREAD_SELECTION);

    const entered = enterThreadSelection("env:a");
    expect(entered.active).toBe(true);
    expect(entered.active ? [...entered.selectedKeys] : []).toEqual(["env:a"]);

    const added = toggleThreadSelection(entered, "env:b");
    expect(added.active ? [...added.selectedKeys].toSorted() : []).toEqual(["env:a", "env:b"]);
    expect(areAllVisibleThreadsSelected(added, ["env:a", "env:b"])).toBe(true);

    const deselected = toggleSelectAllThreads(added, ["env:a", "env:b"]);
    expect(deselected.active).toBe(true);
    expect(deselected.active ? deselected.selectedKeys.size : -1).toBe(0);

    const selectedAll = toggleSelectAllThreads(deselected, ["env:a", "env:b", "env:c"]);
    expect(selectedAll.active ? [...selectedAll.selectedKeys].toSorted() : []).toEqual([
      "env:a",
      "env:b",
      "env:c",
    ]);

    const pruned = pruneThreadSelection(selectedAll, new Set(["env:a", "env:c"]));
    expect(pruned.active ? [...pruned.selectedKeys].toSorted() : []).toEqual(["env:a", "env:c"]);

    const deleting = beginThreadSelectionDelete(pruned);
    expect(deleting).toMatchObject({ active: true, phase: "deleting" });
    expect(toggleThreadSelection(deleting, "env:a")).toBe(deleting);
    expect(toggleSelectAllThreads(deleting, ["env:a", "env:c"])).toBe(deleting);

    const cancelled = finishThreadSelectionDelete(deleting, new Set(), new Set(["env:a", "env:c"]));
    expect(cancelled).toMatchObject({ active: true, phase: "selecting" });

    const partial = finishThreadSelectionDelete(
      beginThreadSelectionDelete(pruned),
      new Set(["env:a"]),
      new Set(["env:a", "env:c"]),
    );
    expect(
      partial.active && partial.phase === "selecting" ? [...partial.selectedKeys] : [],
    ).toEqual(["env:c"]);

    const finished = finishThreadSelectionDelete(
      beginThreadSelectionDelete(selectedAll),
      new Set(["env:a", "env:c"]),
      new Set(["env:a", "env:c"]),
    );
    expect(finished).toEqual({ active: false });

    expect(exitThreadSelection()).toEqual({ active: false });
  });

  it("resolves eligible bulk targets and primary/secondary actions across mixed thread states", () => {
    const legacyEnv = EnvironmentId.make("legacy");
    const triageOnlyEnv = EnvironmentId.make("triage-only");
    const readOnlyEnv = EnvironmentId.make("read-only");
    const completedRun = {
      runId: RunId.make("run-done"),
      status: "completed" as const,
      requestedAt: "2026-06-01T23:50:00.000Z",
      startedAt: "2026-06-01T23:50:00.000Z",
      completedAt: "2026-06-01T23:55:00.000Z",
      assistantMessageId: null,
    };

    const active = makeThread({
      id: ThreadId.make("active"),
      title: "Active",
      latestRun: completedRun,
    });
    const settled = makeThread({
      id: ThreadId.make("settled"),
      title: "Settled",
      settledOverride: "settled",
      settledAt: "2026-06-01T23:59:00.000Z",
      latestRun: completedRun,
    });
    const snoozed = makeThread({
      id: ThreadId.make("snoozed"),
      title: "Snoozed",
      snoozedUntil: "2026-06-03T00:00:00.000Z",
    });
    const pinnedWorking = makeThread({
      id: ThreadId.make("pinned-working"),
      title: "Pinned working",
      pinnedAt: "2026-06-01T20:00:00.000Z",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: NOW,
      },
    });
    const queued = makeThread({
      id: ThreadId.make("queued"),
      title: "Queued",
      settledOverride: "settled",
      settledAt: "2026-06-01T23:59:00.000Z",
    });
    const triageOnly = makeThread({
      id: ThreadId.make("triage-only"),
      environmentId: triageOnlyEnv,
      title: "Triage only",
      latestRun: completedRun,
    });
    const readOnly = makeThread({
      id: ThreadId.make("read-only"),
      environmentId: readOnlyEnv,
      title: "Read only",
    });
    const legacy = makeThread({
      id: ThreadId.make("legacy"),
      environmentId: legacyEnv,
      title: "Legacy",
    });

    const supported = new Set([environmentId, triageOnlyEnv, readOnlyEnv]);
    const plan = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
      resolveBulkThreadActions({
        threads,
        now: NOW,
        settlementEnvironmentIds: supported,
        snoozeEnvironmentIds: supported,
        pinningEnvironmentIds: supported,
        titleRegenerationEnvironmentIds: supported,
        canOperateEnvironment: (id) => id === environmentId || id === legacyEnv,
        isTriageAllowed: (id) => id !== readOnlyEnv,
        queuedThreadKeys: new Set([threadSelectionKey(queued)]),
      });

    const allSettled = plan([settled]);
    expect(allSettled.primaryAction).toBe("unsettle");
    expect(allSettled.secondaryAction).toBe("snooze");

    const allSnoozed = plan([snoozed]);
    expect(allSnoozed.primaryAction).toBe("settle");
    expect(allSnoozed.secondaryAction).toBe("unsnooze");

    const allLegacy = plan([legacy]);
    expect(allLegacy.primaryAction).toBe("archive");
    expect(allLegacy.settle).toEqual([]);
    expect(allLegacy.archive.map((thread) => thread.id)).toEqual(["legacy"]);

    const queuedOnly = plan([queued]);
    expect(queuedOnly.settle).toEqual([]);
    expect(queuedOnly.unsettle).toEqual([]);
    expect(queuedOnly.primaryAction).toBeNull();

    const mixed = plan([
      active,
      settled,
      snoozed,
      pinnedWorking,
      queued,
      triageOnly,
      readOnly,
      legacy,
    ]);
    expect(mixed.primaryAction).toBe("settle");
    expect(mixed.secondaryAction).toBe("snooze");
    expect(mixed.settle.map((thread) => thread.id)).toEqual([
      "active",
      "snoozed",
      "pinned-working",
      "triage-only",
    ]);
    expect(mixed.unsettle.map((thread) => thread.id)).toEqual(["settled"]);
    expect(mixed.snooze.map((thread) => thread.id)).toEqual([
      "active",
      "settled",
      "snoozed",
      "pinned-working",
      "queued",
      "triage-only",
    ]);
    expect(mixed.unsnooze.map((thread) => thread.id)).toEqual(["snoozed"]);
    expect(mixed.pin.map((thread) => thread.id)).toEqual([
      "active",
      "settled",
      "snoozed",
      "queued",
    ]);
    expect(mixed.unpin.map((thread) => thread.id)).toEqual(["pinned-working"]);
    expect(mixed.archive.map((thread) => thread.id)).toEqual([
      "active",
      "settled",
      "snoozed",
      "queued",
      "legacy",
    ]);
    expect(mixed.markUnread.map((thread) => thread.id)).toEqual(["active", "settled"]);
    expect(mixed.delete.map((thread) => thread.id)).toEqual([
      "active",
      "settled",
      "snoozed",
      "pinned-working",
      "queued",
      "legacy",
    ]);
  });
});
