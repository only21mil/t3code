import { describe, expect, it } from "vite-plus/test";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  computeThreadMoveAvailability,
  createThreadMovePlanner,
  type OrderRow,
} from "./threadOrder";

function makeRow(id: string, environmentId: string, key: string | null, pinned: boolean): OrderRow {
  return {
    id: id as OrderRow["id"],
    environmentId: environmentId as OrderRow["environmentId"],
    pinOrderKey: pinned ? key : null,
    activeOrderKey: pinned ? null : key,
    createdAt: "2026-01-01T00:00:00.000Z",
    unsettledAt: "2026-01-01T00:00:00.000Z",
    pinnedAt: pinned ? "2026-01-01T00:00:00.000Z" : null,
  };
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const KEY_POOL = [
  "a",
  "b",
  "ba",
  "bb",
  "c",
  "d",
  "ca",
  "cb",
  "da",
  "db",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
  "m",
  "n",
  "o",
  "p",
  "q",
  "r",
  "s",
  "t",
  "u",
  "v",
  "w",
  "x",
  "y",
  "z",
  null,
];

function referenceAvailability(
  ordered: readonly OrderRow[],
  allThreads: readonly OrderRow[],
  writable: ReadonlySet<EnvironmentId>,
  section: "pinned" | "active" = "pinned",
) {
  const planner = createThreadMovePlanner({
    ordered,
    allThreads,
    section,
    reorderableEnvironmentIds: writable,
  });
  const answers = new Map<string, { canMoveUp: boolean; canMoveDown: boolean }>();
  for (const row of ordered) {
    const movedId = `${row.environmentId}:${row.id}`;
    answers.set(movedId, {
      canMoveUp: planner(movedId, "up") !== null,
      canMoveDown: planner(movedId, "down") !== null,
    });
  }
  return answers;
}

function randomCase(rng: () => number, section: "pinned" | "active" = "pinned") {
  const rowCount = 1 + Math.floor(rng() * 9);
  const rows: OrderRow[] = [];
  let group: OrderRow["group"];
  for (let index = 0; index < rowCount; index += 1) {
    const environment = rng() < 0.75 ? "env-w" : "env-x";
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `t:${index}` : `t${index}`;
    // The list keeps a group's members together, so groups arrive as contiguous runs.
    const roll = rng();
    if (roll < 0.3) group = { id: `g${index}`, name: `Group ${index}` };
    else if (roll < 0.6) group = undefined;
    const row = makeRow(id, environment, key, section === "pinned");
    const createdAt = `2026-01-01T00:0${1 + Math.floor(rng() * 5)}:00.000Z`;
    const activeOrderAt =
      section === "active" && key !== null && rng() < 0.7
        ? `2026-01-01T00:0${1 + Math.floor(rng() * 5)}:00.000Z`
        : null;
    rows.push({
      ...row,
      createdAt,
      ...(section === "active" ? { activeOrderAt } : {}),
      ...(group ? { group } : {}),
    });
  }
  const hidden: OrderRow[] = [];
  const hiddenCount = Math.floor(rng() * 4);
  for (let index = 0; index < hiddenCount; index += 1) {
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `h:${index}` : `h${index}`;
    hidden.push(makeRow(id, rng() < 0.75 ? "env-w" : "env-x", key, section === "pinned"));
  }
  return { ordered: rows, allThreads: [...rows, ...hidden] };
}

const WRITABLE = new Set<EnvironmentId>(["env-w" as EnvironmentId]);

describe("computeThreadMoveAvailability matches the reference planner", () => {
  it.each(["pinned", "active"] as const)(
    "agrees across randomized %s sections (keys, holes, non-writable rows, hidden keys, groups)",
    (section) => {
      for (let seed = 1; seed <= 4_000; seed += 1) {
        const rng = makeRng(seed);
        const { ordered, allThreads } = randomCase(rng, section);
        const batch = computeThreadMoveAvailability({
          ordered,
          allThreads,
          section,
          reorderableEnvironmentIds: WRITABLE,
        });
        const reference = referenceAvailability(ordered, allThreads, WRITABLE, section);
        for (const [id, answer] of reference) {
          expect(
            batch.get(id) ?? { canMoveUp: false, canMoveDown: false },
            `${section} seed ${seed} row ${id} ordered=${ordered
              .map(
                (row) =>
                  `${row.id}:${(section === "pinned" ? row.pinOrderKey : row.activeOrderKey) ?? "-"}:${row.environmentId}`,
              )
              .join(",")}`,
          ).toEqual(answer);
        }
      }
    },
  );

  it.each(["pinned", "active"] as const)(
    "splits tied online %s keys without rewriting an unrelated offline environment",
    (section) => {
      const pinned = section === "pinned";
      const writable = new Set<EnvironmentId>(["env-a" as EnvironmentId, "env-b" as EnvironmentId]);
      const rows = [
        makeRow("s1", "env-offline", "b", pinned),
        makeRow("a1", "env-a", "n", pinned),
        makeRow("b1", "env-b", "n", pinned),
        makeRow("b2", "env-b", "t", pinned),
      ];
      const planner = createThreadMovePlanner({
        ordered: rows,
        allThreads: rows,
        section,
        reorderableEnvironmentIds: writable,
      });
      const availability = computeThreadMoveAvailability({
        ordered: rows,
        allThreads: rows,
        section,
        reorderableEnvironmentIds: writable,
      });

      const moveUp = planner("env-b:b2", "up");
      const dragBetween = planner("env-b:b2", {
        section,
        targetId: "env-b:b1",
        placement: "before",
      });
      expect(moveUp).not.toBeNull();
      expect(dragBetween).toEqual(moveUp);
      expect(moveUp!.every(({ id }) => !id.startsWith("env-offline:"))).toBe(true);
      expect(availability.get("env-b:b2")).toEqual({ canMoveUp: true, canMoveDown: false });
      expect(availability.get("env-offline:s1")).toEqual({
        canMoveUp: false,
        canMoveDown: false,
      });

      // When one side of the tie is offline and the other is online, split only the online side.
      const mixedTie = [
        makeRow("s1", "env-offline", "n", pinned),
        makeRow("a1", "env-a", "n", pinned),
        makeRow("b1", "env-b", "t", pinned),
      ];
      const mixedPlanner = createThreadMovePlanner({
        ordered: mixedTie,
        allThreads: mixedTie,
        section,
        reorderableEnvironmentIds: writable,
      });
      const mixedMove = mixedPlanner("env-b:b1", "up");
      expect(mixedMove?.map(({ id }) => id)).toEqual(["env-b:b1", "env-a:a1"]);
      expect(
        computeThreadMoveAvailability({
          ordered: mixedTie,
          allThreads: mixedTie,
          section,
          reorderableEnvironmentIds: writable,
        }).get("env-b:b1")?.canMoveUp,
      ).toBe(true);

      // When both sides of the tie are offline, the move stays rejected.
      const frozenTie = [
        makeRow("s1", "env-offline", "n", pinned),
        makeRow("s2", "env-offline", "n", pinned),
        makeRow("b1", "env-b", "t", pinned),
      ];
      expect(
        createThreadMovePlanner({
          ordered: frozenTie,
          allThreads: frozenTie,
          section,
          reorderableEnvironmentIds: writable,
        })("env-b:b1", "up"),
      ).toBeNull();
      expect(
        computeThreadMoveAvailability({
          ordered: frozenTie,
          allThreads: frozenTie,
          section,
          reorderableEnvironmentIds: writable,
        }).get("env-b:b1")?.canMoveUp,
      ).toBe(false);

      // Removing the moved row can merge two equal-key runs; an offline row in the merged left run
      // still lets the writable right side split.
      const mergedRun = [
        makeRow("s1", "env-offline", "n", pinned),
        makeRow("x1", "env-a", "b", pinned),
        makeRow("a1", "env-a", "n", pinned),
        makeRow("b1", "env-b", "n", pinned),
      ];
      const mergedPlanner = createThreadMovePlanner({
        ordered: mergedRun,
        allThreads: mergedRun,
        section,
        reorderableEnvironmentIds: writable,
      });
      const mergedMove = mergedPlanner("env-a:x1", "down");
      expect(mergedMove?.map(({ id }) => id)).toEqual(["env-a:x1", "env-b:b1"]);
      expect(
        computeThreadMoveAvailability({
          ordered: mergedRun,
          allThreads: mergedRun,
          section,
          reorderableEnvironmentIds: writable,
        }).get("env-a:x1")?.canMoveDown,
      ).toBe(true);
    },
  );

  it("keeps post-write pinned order intact when tie-splitting near grouped or keyless pins", () => {
    const makeGroupedPin = (
      id: string,
      environmentId: string,
      pinOrderKey: string | null,
      options?: { groupId?: string; createdAt?: string },
    ): OrderRow => ({
      ...makeRow(id, environmentId, pinOrderKey, true),
      createdAt: options?.createdAt ?? "2026-01-01T00:00:00.000Z",
      ...(options?.groupId
        ? { group: { id: options.groupId, name: `Group ${options.groupId}` } }
        : {}),
    });
    const listPinned = (rows: readonly OrderRow[]) =>
      adjacentGroupMembers(sortPinnedThreadsByOrderKey(rows));
    const applyPinKeys = (
      rows: readonly OrderRow[],
      assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>,
    ) => {
      const updates = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
      return rows.map((row) => {
        const orderKey = updates.get(`${row.environmentId}:${row.id}`);
        return orderKey === undefined ? row : { ...row, pinOrderKey: orderKey };
      });
    };

    // Stepping over a pinned group whose second member has a larger key than a later thread
    // must bound the tie-split by the later thread's key, both with an offline tie neighbor and
    // when every environment is online.
    for (const allOnline of [false, true]) {
      const rows = [
        makeGroupedPin("A", allOnline ? "env-a" : "env-offline", "b"),
        ...(allOnline ? [makeGroupedPin("B", "env-a", "b")] : []),
        makeGroupedPin("P1", "env-a", "b", {
          groupId: "g",
          createdAt: "2026-01-01T00:01:00.000Z",
        }),
        makeGroupedPin("P2", "env-a", "t", {
          groupId: "g",
          createdAt: "2026-01-01T00:02:00.000Z",
        }),
        makeGroupedPin("X", "env-a", "m"),
        makeGroupedPin("V", "env-a", "n"),
      ];
      const writable = new Set<EnvironmentId>(["env-a" as EnvironmentId]);
      const ordered = listPinned(rows);
      const assignments = createThreadMovePlanner({
        ordered,
        allThreads: rows,
        section: "pinned",
        reorderableEnvironmentIds: writable,
      })("env-a:X", "up");
      expect(assignments).not.toBeNull();
      expect(assignments!.every(({ id }) => !id.startsWith("env-offline:"))).toBe(true);
      expect(listPinned(applyPinKeys(rows, assignments!)).map((row) => row.id)).toEqual(
        allOnline ? ["A", "B", "X", "P1", "P2", "V"] : ["A", "X", "P1", "P2", "V"],
      );
      expect(
        computeThreadMoveAvailability({
          ordered,
          allThreads: rows,
          section: "pinned",
          reorderableEnvironmentIds: writable,
        }).get("env-a:X")?.canMoveUp,
      ).toBe(true);
    }

    // A mid-list keyless pinned group member is not an open left edge: moving b2 up splits the
    // right side instead of jumping a1 and b2 above the group.
    const keylessLeftRows = [
      makeGroupedPin("m1", "env-a", "m", {
        groupId: "g1",
        createdAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedPin("m2", "env-a", null, {
        groupId: "g1",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
      makeGroupedPin("a1", "env-a", "n"),
      makeGroupedPin("b1", "env-b", "n"),
      makeGroupedPin("b2", "env-b", "t"),
    ];
    const twoOnline = new Set<EnvironmentId>(["env-a" as EnvironmentId, "env-b" as EnvironmentId]);
    const keylessLeftOrdered = listPinned(keylessLeftRows);
    const keylessLeftMove = createThreadMovePlanner({
      ordered: keylessLeftOrdered,
      allThreads: keylessLeftRows,
      section: "pinned",
      reorderableEnvironmentIds: twoOnline,
    })("env-b:b2", "up");
    expect(keylessLeftMove).not.toBeNull();
    expect(
      listPinned(applyPinKeys(keylessLeftRows, keylessLeftMove!)).map((row) => row.id),
    ).toEqual(["m1", "m2", "a1", "b2", "b1"]);
    expect(
      computeThreadMoveAvailability({
        ordered: keylessLeftOrdered,
        allThreads: keylessLeftRows,
        section: "pinned",
        reorderableEnvironmentIds: twoOnline,
      }).get("env-b:b2")?.canMoveUp,
    ).toBe(true);

    // A mid-list keyless pinned group member is not an open right edge either: when the left side
    // is offline and the right neighbor is keyless with an offline row below, the move is rejected.
    const keylessRightRows = [
      makeGroupedPin("b2", "env-a", "b"),
      makeGroupedPin("a1", "env-offline", "n"),
      makeGroupedPin("m2", "env-a", "n", {
        groupId: "g1",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
      makeGroupedPin("m1", "env-offline", null, {
        groupId: "g1",
        createdAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedPin("c1", "env-offline", "o"),
    ];
    const oneOnline = new Set<EnvironmentId>(["env-a" as EnvironmentId]);
    const keylessRightOrdered = listPinned(keylessRightRows);
    expect(
      createThreadMovePlanner({
        ordered: keylessRightOrdered,
        allThreads: keylessRightRows,
        section: "pinned",
        reorderableEnvironmentIds: oneOnline,
      })("env-a:b2", "down"),
    ).toBeNull();
    expect(
      computeThreadMoveAvailability({
        ordered: keylessRightOrdered,
        allThreads: keylessRightRows,
        section: "pinned",
        reorderableEnvironmentIds: oneOnline,
      }).get("env-a:b2")?.canMoveDown,
    ).toBe(false);

    // An ordinary keyless tail leaves the right edge open for a tie split on pinned moves too.
    const keylessTailRows = [
      makeGroupedPin("X", "env-a", "b"),
      makeGroupedPin("A", "env-offline", "n"),
      makeGroupedPin("B", "env-a", "n"),
      makeGroupedPin("K", "env-a", null),
    ];
    const keylessTailOrdered = listPinned(keylessTailRows);
    const keylessTailMove = createThreadMovePlanner({
      ordered: keylessTailOrdered,
      allThreads: keylessTailRows,
      section: "pinned",
      reorderableEnvironmentIds: oneOnline,
    })("env-a:X", "down");
    expect(keylessTailMove?.map(({ id }) => id)).toEqual(["env-a:X", "env-a:B"]);
    expect(
      listPinned(applyPinKeys(keylessTailRows, keylessTailMove!)).map((row) => row.id),
    ).toEqual(["A", "X", "B", "K"]);
    expect(
      computeThreadMoveAvailability({
        ordered: keylessTailOrdered,
        allThreads: keylessTailRows,
        section: "pinned",
        reorderableEnvironmentIds: oneOnline,
      }).get("env-a:X")?.canMoveDown,
    ).toBe(true);
  });

  it("preserves Active group order when tie-splitting beside keyless derived siblings", () => {
    const makeGroupedActive = (
      id: string,
      environmentId: string,
      activeOrderKey: string | null,
      options: { createdAt: string; activeOrderAt?: string | null },
    ): OrderRow => ({
      ...makeRow(id, environmentId, activeOrderKey, false),
      createdAt: options.createdAt,
      unsettledAt: null,
      activeOrderAt: options.activeOrderAt ?? null,
      group: { id: "g", name: "Group g" },
    });
    const listActive = (rows: readonly OrderRow[]) =>
      adjacentGroupMembers(sortActiveThreadsByOrderKey(rows), true);
    const applyActiveKeys = (
      rows: readonly OrderRow[],
      assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>,
    ) => {
      const updates = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
      return rows.map((row) => {
        const orderKey = updates.get(`${row.environmentId}:${row.id}`);
        return orderKey === undefined
          ? row
          : { ...row, activeOrderKey: orderKey, activeOrderAt: "2026-12-29T12:00:00.000Z" };
      });
    };
    const online = new Set<EnvironmentId>(["env-a" as EnvironmentId]);

    // All online: rewriting c and f stamps activeOrderAt=now, so keyless d must also be
    // materialized (or full-rewritten) instead of jumping above c and f.
    const allOnlineRows = [
      makeGroupedActive("a", "env-a", "n", {
        createdAt: "2026-01-01T00:00:01.000Z",
        activeOrderAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedActive("e", "env-a", "n", {
        createdAt: "2026-01-01T00:00:02.000Z",
        activeOrderAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedActive("f", "env-a", "n", {
        createdAt: "2026-01-01T00:00:03.000Z",
        activeOrderAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedActive("c", "env-a", "t", {
        createdAt: "2026-01-01T00:00:04.000Z",
        activeOrderAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedActive("d", "env-a", null, { createdAt: "2026-01-01T00:02:00.000Z" }),
    ];
    const allOnlineOrdered = listActive(allOnlineRows);
    const allOnlineMove = createThreadMovePlanner({
      ordered: allOnlineOrdered,
      allThreads: allOnlineRows,
      section: "active",
      reorderableEnvironmentIds: online,
    })("env-a:c", "up");
    expect(allOnlineMove).not.toBeNull();
    expect(listActive(applyActiveKeys(allOnlineRows, allOnlineMove!)).map((row) => row.id)).toEqual(
      ["a", "e", "c", "f", "d"],
    );
    expect(
      computeThreadMoveAvailability({
        ordered: allOnlineOrdered,
        allThreads: allOnlineRows,
        section: "active",
        reorderableEnvironmentIds: online,
      }).get("env-a:c")?.canMoveUp,
    ).toBe(true);

    // Offline tied sibling `a` with online keyless `d`: split includes `d`, leaves `a` untouched,
    // and persists a, c, f, d.
    const offlineARows = [
      makeGroupedActive("a", "env-offline", "n", {
        createdAt: "2026-01-01T00:00:01.000Z",
        activeOrderAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedActive("f", "env-a", "n", {
        createdAt: "2026-01-01T00:00:02.000Z",
        activeOrderAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedActive("c", "env-a", "t", {
        createdAt: "2026-01-01T00:00:03.000Z",
        activeOrderAt: "2026-01-01T00:01:00.000Z",
      }),
      makeGroupedActive("d", "env-a", null, { createdAt: "2026-01-01T00:02:00.000Z" }),
    ];
    const offlineAOrdered = listActive(offlineARows);
    const offlineAMove = createThreadMovePlanner({
      ordered: offlineAOrdered,
      allThreads: offlineARows,
      section: "active",
      reorderableEnvironmentIds: online,
    })("env-a:c", "up");
    expect(offlineAMove?.map(({ id }) => id)).toEqual(["env-a:c", "env-a:f", "env-a:d"]);
    expect(listActive(applyActiveKeys(offlineARows, offlineAMove!)).map((row) => row.id)).toEqual([
      "a",
      "c",
      "f",
      "d",
    ]);
    expect(
      computeThreadMoveAvailability({
        ordered: offlineAOrdered,
        allThreads: offlineARows,
        section: "active",
        reorderableEnvironmentIds: online,
      }).get("env-a:c")?.canMoveUp,
    ).toBe(true);

    // When both `a` and keyless `d` are offline, the move cannot preserve order and is rejected.
    const offlineDRows = [
      ...offlineARows.slice(0, 3),
      makeGroupedActive("d", "env-offline", null, { createdAt: "2026-01-01T00:02:00.000Z" }),
    ];
    const offlineDOrdered = listActive(offlineDRows);
    expect(
      createThreadMovePlanner({
        ordered: offlineDOrdered,
        allThreads: offlineDRows,
        section: "active",
        reorderableEnvironmentIds: online,
      })("env-a:c", "up"),
    ).toBeNull();
    expect(
      computeThreadMoveAvailability({
        ordered: offlineDOrdered,
        allThreads: offlineDRows,
        section: "active",
        reorderableEnvironmentIds: online,
      }).get("env-a:c")?.canMoveUp,
    ).toBe(false);
  });

  it("locks every row while a pending reorder is in flight", () => {
    const rows = [makeRow("t0", "env-w", "a", true), makeRow("t1", "env-w", "c", true)];
    const pending = {
      section: "pinned" as const,
      orderedIds: ["env-w:t1", "env-w:t0"],
      before: new Map(),
      assignments: new Map(),
      confirmed: new Set<string>(),
      commandsComplete: false,
    };
    const batch = computeThreadMoveAvailability({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      pendingOrder: pending,
    });
    expect(batch.size).toBe(0);
  });
});
