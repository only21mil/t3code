import { describe, expect, it } from "vite-plus/test";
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
) {
  const planner = createThreadMovePlanner({
    ordered,
    allThreads,
    section: "pinned",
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

function randomCase(rng: () => number) {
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
    const row = makeRow(id, environment, key, true);
    rows.push(group ? { ...row, group } : row);
  }
  const hidden: OrderRow[] = [];
  const hiddenCount = Math.floor(rng() * 4);
  for (let index = 0; index < hiddenCount; index += 1) {
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `h:${index}` : `h${index}`;
    hidden.push(makeRow(id, rng() < 0.75 ? "env-w" : "env-x", key, true));
  }
  return { ordered: rows, allThreads: [...rows, ...hidden] };
}

const WRITABLE = new Set<EnvironmentId>(["env-w" as EnvironmentId]);

describe("computeThreadMoveAvailability matches the reference planner", () => {
  it("agrees across randomized sections (keys, holes, non-writable rows, hidden keys, groups)", () => {
    for (let seed = 1; seed <= 4_000; seed += 1) {
      const rng = makeRng(seed);
      const { ordered, allThreads } = randomCase(rng);
      const batch = computeThreadMoveAvailability({
        ordered,
        allThreads,
        section: "pinned",
        reorderableEnvironmentIds: WRITABLE,
      });
      const reference = referenceAvailability(ordered, allThreads, WRITABLE);
      for (const [id, answer] of reference) {
        expect(
          batch.get(id) ?? { canMoveUp: false, canMoveDown: false },
          `seed ${seed} row ${id} ordered=${ordered
            .map((row) => `${row.id}:${row.pinOrderKey ?? "-"}:${row.environmentId}`)
            .join(",")}`,
        ).toEqual(answer);
      }
    }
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

  it("matches the planner across active captain and captain-group tiers", () => {
    const group = { id: "g-cap", name: "Captain group" };
    const rows: OrderRow[] = [
      {
        ...makeRow("cg1", "env-w", "a", false),
        group,
        captain: { promotedAt: "2026-01-01T00:00:00.000Z" },
      },
      { ...makeRow("cg2", "env-w", "b", false), group },
      {
        ...makeRow("c2", "env-x", "m", false),
        captain: { promotedAt: "2026-01-01T00:00:00.000Z" },
      },
      makeRow("b", "env-w", "f", false),
      makeRow("a", "env-w", "z", false),
    ];
    const batch = computeThreadMoveAvailability({
      ordered: rows,
      allThreads: rows,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    const planner = createThreadMovePlanner({
      ordered: rows,
      allThreads: rows,
      section: "active",
      reorderableEnvironmentIds: WRITABLE,
    });
    for (const row of rows) {
      const movedId = `${row.environmentId}:${row.id}`;
      expect(batch.get(movedId)).toEqual({
        canMoveUp: planner(movedId, "up") !== null,
        canMoveDown: planner(movedId, "down") !== null,
      });
    }
    expect(batch.get("env-w:cg2")?.canMoveDown).toBe(false);
    expect(batch.get("env-w:b")?.canMoveUp).toBe(false);
    expect(batch.get("env-w:a")).toEqual({ canMoveUp: true, canMoveDown: false });
  });

  it("matches the planner on reserved implied keys across active captain tiers", () => {
    for (const offlineKey of ["tn", "pq"] as const) {
      const rows: OrderRow[] = [
        {
          ...makeRow("c1", "env-w", null, false),
          captain: { promotedAt: "2026-01-01T00:00:00.000Z" },
        },
        makeRow("x", "env-w", "tn", false),
        makeRow("y", "env-x", offlineKey, false),
        makeRow("z", "env-w", "zz", false),
      ];
      const batch = computeThreadMoveAvailability({
        ordered: rows,
        allThreads: rows,
        section: "active",
        reorderableEnvironmentIds: WRITABLE,
      });
      const planner = createThreadMovePlanner({
        ordered: rows,
        allThreads: rows,
        section: "active",
        reorderableEnvironmentIds: WRITABLE,
      });
      for (const row of rows) {
        const movedId = `${row.environmentId}:${row.id}`;
        expect(batch.get(movedId), `offlineKey=${offlineKey} row=${movedId}`).toEqual({
          canMoveUp: planner(movedId, "up") !== null,
          canMoveDown: planner(movedId, "down") !== null,
        });
      }
    }
  });

  it("agrees across randomized active sections with captains, groups, null keys, and hidden rows", () => {
    const activeKeyPool = ["ff", "gn", "kk", "nb", "pq", "tn", "uv", "zz", "a", "m", null];
    for (let seed = 1; seed <= 2_000; seed += 1) {
      const rng = makeRng(seed + 10_000);
      const rowCount = 1 + Math.floor(rng() * 9);
      const rows: OrderRow[] = [];
      let group: OrderRow["group"];
      for (let index = 0; index < rowCount; index += 1) {
        const environment = rng() < 0.7 ? "env-w" : "env-x";
        const key = activeKeyPool[Math.floor(rng() * activeKeyPool.length)] ?? null;
        const roll = rng();
        if (roll < 0.25) group = { id: `g${index}`, name: `Group ${index}` };
        else if (roll < 0.55) group = undefined;
        const captain = rng() < 0.35 ? { promotedAt: "2026-01-01T00:00:00.000Z" } : null;
        const row = makeRow(`t${index}`, environment, key, false);
        rows.push({ ...row, ...(group ? { group } : {}), captain });
      }
      const hidden: OrderRow[] = [];
      const hiddenCount = Math.floor(rng() * 3);
      for (let index = 0; index < hiddenCount; index += 1) {
        const key = activeKeyPool[Math.floor(rng() * activeKeyPool.length)] ?? null;
        hidden.push(makeRow(`h${index}`, rng() < 0.7 ? "env-w" : "env-x", key, false));
      }
      const allThreads = [...rows, ...hidden];
      const batch = computeThreadMoveAvailability({
        ordered: rows,
        allThreads,
        section: "active",
        reorderableEnvironmentIds: WRITABLE,
      });
      const planner = createThreadMovePlanner({
        ordered: rows,
        allThreads,
        section: "active",
        reorderableEnvironmentIds: WRITABLE,
      });
      for (const row of rows) {
        const movedId = `${row.environmentId}:${row.id}`;
        expect(
          batch.get(movedId) ?? { canMoveUp: false, canMoveDown: false },
          `seed ${seed} row ${movedId} ordered=${rows
            .map(
              (r) =>
                `${r.id}:${r.activeOrderKey ?? "-"}:${r.captain ? "C" : "O"}:${r.group?.id ?? "-"}:${r.environmentId}`,
            )
            .join(",")}`,
        ).toEqual({
          canMoveUp: planner(movedId, "up") !== null,
          canMoveDown: planner(movedId, "down") !== null,
        });
      }
    }
  });
});
