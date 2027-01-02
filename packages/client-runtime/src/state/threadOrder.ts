import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { adjacentGroupMembers, placePinnedGroups } from "./threadGroups.ts";
import { sortInboxThreadsByReturn, sortWorkingThreadsBySend } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import {
  activeOrderKeyAt,
  activeSortKeys,
  generateSpreadPinOrderKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "./threadSort.ts";

export type ThreadMoveDestination =
  | "up"
  | "down"
  | {
      readonly targetId: string | null;
      readonly section?: "pinned" | "active" | "settled";
      readonly placement: "before" | "after";
    };

export function threadOrderAfterMove(
  orderedIds: readonly string[],
  movedId: string,
  destination: ThreadMoveDestination,
): string[] | null {
  if (typeof destination === "object" && destination.section === "settled") return null;
  const from = orderedIds.indexOf(movedId);
  if (from < 0 && (typeof destination === "string" || destination.section === undefined))
    return null;
  const result = orderedIds.filter((id) => id !== movedId);
  let to: number;
  if (typeof destination === "string") {
    to = from + (destination === "up" ? -1 : 1);
    if (to < 0 || to >= orderedIds.length) return null;
  } else {
    if (destination.targetId === null) {
      if (destination.section === undefined) return null;
      to = destination.placement === "before" ? 0 : result.length;
    } else {
      const target = result.indexOf(destination.targetId);
      if (target < 0) return null;
      to = target + (destination.placement === "after" ? 1 : 0);
    }
  }
  if (to === from) return null;
  result.splice(to, 0, movedId);
  return result;
}

export type OrderRow = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "pinOrderKey"
  | "activeOrderKey"
  | "createdAt"
  | "unsettledAt"
  | "pinnedAt"
> &
  // A group member's move is dated, so it does not drag members created before it.
  Partial<Pick<EnvironmentThreadShell, "activeOrderAt">> &
  Partial<Pick<EnvironmentThreadShell, "group">>;

/**
 * The list keeps a group's members together at its first member's place, so
 * Move up and Move down step over a whole group instead of one of its rows.
 * In Active, groups always list ahead of ungrouped threads (`groupsFirst`),
 * so steps do not cross that boundary.
 */
function isGrouped(row: OrderRow): boolean {
  return row.group != null;
}

function groupedRowMap(rows: readonly OrderRow[]): Map<string, boolean> {
  return new Map(rows.map((row) => [rowId(row), isGrouped(row)]));
}

function crossesGroupsFirst(
  orderedIds: readonly string[],
  groupedById: ReadonlyMap<string, boolean>,
): boolean {
  let sawUngrouped = false;
  for (const id of orderedIds) {
    if (groupedById.get(id) === true) {
      if (sawUngrouped) return true;
    } else {
      sawUngrouped = true;
    }
  }
  return false;
}

function resolveStep(
  ordered: readonly OrderRow[],
  movedId: string,
  direction: ThreadMoveDestination,
  index = ordered.findIndex((row) => rowId(row) === movedId),
  section?: PendingThreadOrder["section"],
): { readonly movedId: string; readonly destination: ThreadMoveDestination } | null {
  if (typeof direction !== "string") return { movedId, destination: direction };
  if (index < 0) return null;
  const groupAt = (at: number) => ordered[at]?.group?.id;
  const lead = (at: number) => {
    let start = at;
    while (groupAt(start) !== undefined && groupAt(start - 1) === groupAt(start)) start -= 1;
    return start;
  };
  const group = groupAt(index);
  if (direction === "up") {
    if (index === 0) return null;
    if (section === "active" && isGrouped(ordered[index]!) !== isGrouped(ordered[index - 1]!))
      return null;
    const above = group !== undefined && groupAt(index - 1) === group ? index - 1 : lead(index - 1);
    const targetId = rowId(ordered[above]!);
    return above === index - 1
      ? { movedId, destination: "up" }
      : { movedId, destination: { targetId, placement: "before" } };
  }
  const next = ordered[index + 1];
  if (next === undefined) return null;
  if (section === "active" && isGrouped(ordered[index]!) !== isGrouped(next)) return null;
  if (group !== undefined) {
    // The group stays at its first member's place: a row moving into the lead takes it.
    if (groupAt(index + 1) === group)
      return lead(index) === index
        ? { movedId: rowId(next), destination: "up" }
        : { movedId, destination: "down" };
    return {
      movedId: rowId(next),
      destination: { targetId: rowId(ordered[lead(index)]!), placement: "before" },
    };
  }
  let last = index + 1;
  while (groupAt(last) !== undefined && groupAt(last + 1) === groupAt(last)) last += 1;
  return last === index + 1
    ? { movedId, destination: "down" }
    : { movedId, destination: { targetId: rowId(ordered[last]!), placement: "after" } };
}

export interface PendingThreadOrder {
  readonly section: "pinned" | "active";
  readonly orderedIds: readonly string[];
  readonly before: ReadonlyMap<string, ReturnType<typeof savedOrder>>;
  readonly assignments: ReadonlyMap<string, string>;
  readonly confirmed: ReadonlySet<string>;
  readonly commandsComplete: boolean;
}

function rowId(row: OrderRow): string {
  return `${row.environmentId}:${row.id}`;
}

function storedKey(row: OrderRow, section: PendingThreadOrder["section"]) {
  return (section === "pinned" ? row.pinOrderKey : row.activeOrderKey) ?? null;
}

/** What a row saves: our own writes change only `key`, so any other difference is external. */
function savedOrder(row: OrderRow, section: PendingThreadOrder["section"]) {
  return {
    key: storedKey(row, section),
    anchor: section === "pinned" ? (row.pinnedAt ?? "") : (row.unsettledAt ?? row.createdAt),
    group: row.group?.id ?? null,
  };
}

/** Each row's sort key. Active keys depend on the row's group, hence the whole list. */
function sortKeys(
  rows: readonly OrderRow[],
  section: PendingThreadOrder["section"],
  context: readonly OrderRow[] = rows,
): ReadonlyMap<OrderRow, string | null> {
  return section === "active"
    ? activeSortKeys(rows, undefined, context)
    : new Map(rows.map((row) => [row, storedKey(row, section)]));
}

type KeyAssignment = { readonly id: string; readonly orderKey: string };

function compareActiveOrder(
  left: OrderRow,
  right: OrderRow,
  leftKey: string,
  rightKey: string,
): number {
  return (
    (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0) ||
    left.id.localeCompare(right.id) ||
    left.environmentId.localeCompare(right.environmentId)
  );
}

function allocateKeysBetween(
  ids: readonly string[],
  lower: string | null,
  upper: string | null,
  reservedKeys: ReadonlySet<string>,
): KeyAssignment[] | null {
  let cursor = lower;
  const assignments: KeyAssignment[] = [];
  for (const id of ids) {
    let key = pinOrderKeyBetween(cursor, upper);
    while (key !== null && reservedKeys.has(key)) key = pinOrderKeyBetween(key, upper);
    if (key === null) return null;
    assignments.push({ id, orderKey: key });
    cursor = key;
  }
  return assignments;
}

function activeDropClock() {
  const now = DateTime.nowUnsafe();
  return {
    topKey: activeOrderKeyAt(DateTime.toEpochMillis(now)),
    nowIso: DateTime.formatIso(now),
  };
}

function groupLeadingKeyAt(
  ids: readonly string[],
  endIndex: number,
  rowById: ReadonlyMap<string, OrderRow>,
  keysById: ReadonlyMap<string, string | null>,
): string | null {
  let leading = keysById.get(ids[endIndex]!) ?? null;
  const group = rowById.get(ids[endIndex]!)?.group?.id;
  if (group === undefined) return leading;
  for (let i = endIndex - 1; i >= 0 && rowById.get(ids[i]!)?.group?.id === group; i -= 1) {
    const key = keysById.get(ids[i]!) ?? null;
    if (key !== null && (leading === null || key < leading)) leading = key;
  }
  return leading;
}

function groupByGroupId(rows: readonly OrderRow[]): Map<string, OrderRow[]> {
  const map = new Map<string, OrderRow[]>();
  for (const row of rows) {
    const group = row.group?.id;
    if (group === undefined) continue;
    const list = map.get(group);
    if (list) list.push(row);
    else map.set(group, [row]);
  }
  return map;
}

function activeOrderPreserved(input: {
  readonly tierByGroup: ReadonlyMap<string, readonly OrderRow[]>;
  readonly allByGroup: ReadonlyMap<string, readonly OrderRow[]>;
  readonly orderedById: ReadonlyMap<string, OrderRow>;
  readonly planIds: readonly string[] | (() => readonly string[]);
  readonly keysById: ReadonlyMap<string, string | null>;
  readonly assignments: readonly KeyAssignment[];
  readonly nowIso: string;
}): boolean {
  const { tierByGroup, allByGroup, orderedById, keysById, assignments, nowIso } = input;
  const assigned = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
  const touchedGroups = new Set<string>();
  for (const id of assigned.keys()) {
    const group = orderedById.get(id)?.group?.id;
    if (group !== undefined) touchedGroups.add(group);
  }
  if (touchedGroups.size === 0) return true;
  const apply = (row: OrderRow) => {
    const key = assigned.get(rowId(row));
    return key === undefined ? row : { ...row, activeOrderKey: key, activeOrderAt: nowIso };
  };
  const expectedKey = (id: string) => assigned.get(id) ?? keysById.get(id) ?? null;
  let planIndex: Map<string, number> | undefined;
  for (const group of touchedGroups) {
    const members = tierByGroup.get(group);
    if (!members || members.length < 2) continue;
    const updated = members.map(apply);
    const context = (allByGroup.get(group) ?? []).map(apply);
    const reloadKeys = new Map<string, string>();
    for (const [row, key] of activeSortKeys(updated, undefined, context)) {
      reloadKeys.set(rowId(row), key);
    }
    const shifted = updated.filter((row) => reloadKeys.get(rowId(row)) !== expectedKey(rowId(row)));
    if (shifted.length === 0) continue;
    if (!planIndex) {
      const planIds = typeof input.planIds === "function" ? input.planIds() : input.planIds;
      planIndex = new Map(planIds.map((id, index) => [id, index]));
    }
    for (const shiftedRow of shifted) {
      const shiftedId = rowId(shiftedRow);
      const shiftedIdx = planIndex.get(shiftedId);
      const shiftedExpected = expectedKey(shiftedId);
      const shiftedReload = reloadKeys.get(shiftedId);
      if (shiftedIdx === undefined || shiftedExpected === null || shiftedReload === undefined)
        continue;
      for (const otherRow of updated) {
        const otherId = rowId(otherRow);
        if (otherId === shiftedId) continue;
        const otherIdx = planIndex.get(otherId);
        const otherExpected = expectedKey(otherId);
        const otherReload = reloadKeys.get(otherId);
        if (otherIdx === undefined || otherExpected === null || otherReload === undefined) continue;
        const beforeInPlan = shiftedIdx < otherIdx;
        const expectedCmp = compareActiveOrder(
          shiftedRow,
          otherRow,
          shiftedExpected,
          otherExpected,
        );
        const reloadCmp = compareActiveOrder(shiftedRow, otherRow, shiftedReload, otherReload);
        if (
          (beforeInPlan && expectedCmp < 0 && reloadCmp >= 0) ||
          (!beforeInPlan && expectedCmp > 0 && reloadCmp <= 0)
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

export function createThreadMovePlanner(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const allRows = input.allThreads ?? input.ordered;
  const orderedIds = input.ordered.map(rowId);
  const orderedIdSet = new Set(orderedIds);
  const rowsById = new Map(allRows.map((row) => [rowId(row), row]));
  for (const row of input.ordered) rowsById.set(rowId(row), row);
  const groupedById = new Map<string, boolean>();
  let groupedTierRows: readonly OrderRow[] = [];
  let groupedTierByGroup = new Map<string, OrderRow[]>();
  let allByGroup = new Map<string, OrderRow[]>();
  if (input.section === "active") {
    for (const row of allRows) groupedById.set(rowId(row), isGrouped(row));
    for (const row of input.ordered) groupedById.set(rowId(row), isGrouped(row));
    groupedTierRows = input.ordered.filter(isGrouped);
    groupedTierByGroup = groupByGroupId(groupedTierRows);
    allByGroup = groupByGroupId(allRows);
  }
  const storedKeysById = new Map(
    allRows.map((row) => [rowId(row), storedKey(row, input.section)] as const),
  );
  // Hidden rows keep their stored key: only stored keys can collide with a write.
  const keysById = new Map([
    ...storedKeysById,
    ...[...sortKeys(input.ordered, input.section, input.allThreads)].map(
      ([row, key]) => [rowId(row), key] as const,
    ),
  ]);
  const writableIds = new Set(
    allRows.filter((row) => input.reorderableEnvironmentIds.has(row.environmentId)).map(rowId),
  );
  return (movedId: string, direction: ThreadMoveDestination) => {
    if (!writableIds.has(movedId)) return null;
    const step = resolveStep(input.ordered, movedId, direction, undefined, input.section);
    if (step === null) return null;
    let planIds: string[] | null;
    let tierRows: readonly OrderRow[] = input.ordered;
    if (input.section === "active") {
      const movedGrouped = groupedById.get(movedId) === true;
      tierRows = movedGrouped ? groupedTierRows : input.ordered.filter((row) => !isGrouped(row));
      if (
        !orderedIdSet.has(movedId) &&
        typeof step.destination === "object" &&
        step.destination.targetId === null
      ) {
        // Cross-section drops onto the Active header land inside the thread's own tier.
        planIds = threadOrderAfterMove(tierRows.map(rowId), step.movedId, step.destination);
      } else {
        const nextIds = threadOrderAfterMove(orderedIds, step.movedId, step.destination);
        if (nextIds === null || crossesGroupsFirst(nextIds, groupedById)) return null;
        // Bound Active keys to the moved row's own tier, matching the web sidebar.
        planIds = nextIds.filter((id) => (groupedById.get(id) === true) === movedGrouped);
      }
    } else {
      planIds = threadOrderAfterMove(orderedIds, step.movedId, step.destination);
    }
    if (planIds === null) return null;
    const { topKey, nowIso } =
      input.section === "active" ? activeDropClock() : { topKey: null, nowIso: "" };
    const isWritable = (assignments: readonly KeyAssignment[] | null) =>
      assignments !== null &&
      assignments.length > 0 &&
      assignments.every((assignment) => writableIds.has(assignment.id));
    const assignments = planPinnedReorder({
      orderedIds: planIds,
      keysById,
      movedId: step.movedId,
      topKey,
    });
    if (!isWritable(assignments)) return null;
    if (input.section !== "active") return assignments;
    const movedRow = rowsById.get(movedId);
    const movedGroup = movedRow?.group?.id;
    if (movedRow === undefined || movedGroup === undefined) return assignments;
    const isReturning = !orderedIdSet.has(movedId);
    let checkTierByGroup: ReadonlyMap<string, readonly OrderRow[]> = groupedTierByGroup;
    let checkKeysById: ReadonlyMap<string, string | null> = keysById;
    if (isReturning) {
      const existingMembers = groupedTierByGroup.get(movedGroup);
      if (!existingMembers || existingMembers.length === 0) return assignments;
      const returningMembers = [...existingMembers, movedRow];
      checkTierByGroup = new Map([...groupedTierByGroup, [movedGroup, returningMembers]]);
      const nextKeys = new Map(keysById);
      for (const [row, key] of activeSortKeys(
        returningMembers,
        undefined,
        allByGroup.get(movedGroup) ?? returningMembers,
      )) {
        nextKeys.set(rowId(row), key);
      }
      checkKeysById = nextKeys;
    }
    const preserves = (candidate: readonly KeyAssignment[]) =>
      activeOrderPreserved({
        tierByGroup: checkTierByGroup,
        allByGroup,
        orderedById: rowsById,
        planIds,
        keysById: checkKeysById,
        assignments: candidate,
        nowIso,
      });
    if (preserves(assignments)) return assignments;
    // When a group lead already has its own key, swapping its successor above it can lower
    // the group's derived floor and pull a later unarranged member ahead of the lead.
    if (step.movedId !== movedId) {
      const directMove = planPinnedReorder({ orderedIds: planIds, keysById, movedId, topKey });
      if (isWritable(directMove) && preserves(directMove)) return directMove;
    }
    // Moving a group's creation-first member forward by writing only it lets unarranged
    // members re-derive keys below it; move the passed members into the slot before it instead.
    const planIdSet = new Set(planIds);
    const reservedKeys = new Set<string>();
    keysById.forEach((key, id) => {
      if (key != null && !planIdSet.has(id)) reservedKeys.add(key);
    });
    const naturalTier = isReturning
      ? adjacentGroupMembers(
          sortActiveThreadsByOrderKey([...tierRows, movedRow], undefined, allRows),
          true,
        )
      : tierRows;
    const from = naturalTier.findIndex((row) => rowId(row) === movedId);
    const to = planIds.indexOf(movedId);
    if (from >= 0 && to > from && topKey !== null) {
      const passed = planIds.slice(from, to);
      if (passed.every((id) => rowsById.get(id)?.group?.id === movedGroup)) {
        const beforeKey =
          from > 0 ? groupLeadingKeyAt(planIds, from - 1, rowsById, checkKeysById) : null;
        const upper = checkKeysById.get(movedId) ?? null;
        const lower = beforeKey === null && (upper === null || topKey < upper) ? topKey : beforeKey;
        const passedAssignments = allocateKeysBetween(passed, lower, upper, reservedKeys);
        if (isWritable(passedAssignments) && preserves(passedAssignments!))
          return passedAssignments;
      }
    }
    const spreadKeys = generateSpreadPinOrderKeys(planIds.length + reservedKeys.size)
      .filter((key) => !reservedKeys.has(key))
      .slice(0, planIds.length);
    const rewrite = planIds.flatMap((id, index) => {
      const orderKey = spreadKeys[index]!;
      return storedKeysById.get(id) === orderKey ? [] : [{ id, orderKey }];
    });
    return isWritable(rewrite) && preserves(rewrite) ? rewrite : null;
  };
}

export interface ThreadMoveAvailability {
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

/** Compute per section; per-card planner probes make minute ticks quadratic. */
export function computeThreadMoveAvailability(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pendingOrder?: PendingThreadOrder | null;
}): Map<string, ThreadMoveAvailability> {
  const result = new Map<string, ThreadMoveAvailability>();
  if (input.pendingOrder != null) return result;
  const rows = input.ordered;
  if (rows.length < 2) {
    for (const row of rows) result.set(rowId(row), { canMoveUp: false, canMoveDown: false });
    return result;
  }
  const keysById = new Map<string, string | null>();
  const orderedById = new Map<string, OrderRow>();
  const writableIds = new Set<string>();
  const groupsWithKeyless = new Set<string>();
  const allByGroup =
    input.section === "active"
      ? groupByGroupId(input.allThreads ?? input.ordered)
      : new Map<string, OrderRow[]>();
  for (const row of input.allThreads ?? input.ordered) {
    const id = rowId(row);
    const key = storedKey(row, input.section);
    keysById.set(id, key);
    if (input.reorderableEnvironmentIds.has(row.environmentId)) writableIds.add(id);
    if (input.section === "active" && row.group != null && key === null)
      groupsWithKeyless.add(row.group.id);
  }
  for (const row of rows) orderedById.set(rowId(row), row);
  for (const [row, key] of sortKeys(rows, input.section, input.allThreads)) {
    keysById.set(rowId(row), key);
  }
  let activePlanner: ReturnType<typeof createThreadMovePlanner> | undefined;
  let nowCache: { topKey: string; nowIso: string } | undefined;
  const activeNow = () => (nowCache ??= activeDropClock());
  const tiers =
    input.section === "active"
      ? [rows.filter(isGrouped), rows.filter((row) => !isGrouped(row))].filter(
          (tier) => tier.length > 0,
        )
      : [rows];
  for (const tierRows of tiers) {
    if (tierRows.length < 2) {
      for (const row of tierRows) result.set(rowId(row), { canMoveUp: false, canMoveDown: false });
      continue;
    }
    const orderedIds: string[] = [];
    const indexById = new Map<string, number>();
    for (const row of tierRows) {
      const id = rowId(row);
      indexById.set(id, orderedIds.length);
      orderedIds.push(id);
    }
    const reservedKeys = new Set<string>();
    keysById.forEach((key, id) => {
      if (key != null && !indexById.has(id)) reservedKeys.add(key);
    });
    const midpoints = new Map<string, string | null>();
    const fastPathKey = (beforeKey: string | null, afterKey: string | null): string | null => {
      const memoKey = `${beforeKey ?? ""}\u0000${afterKey ?? ""}`;
      const cached = midpoints.get(memoKey);
      if (cached !== undefined) return cached;
      let key = pinOrderKeyBetween(beforeKey, afterKey);
      while (key !== null && reservedKeys.has(key)) key = pinOrderKeyBetween(key, afterKey);
      midpoints.set(memoKey, key);
      return key;
    };
    const tierByGroup =
      input.section === "active" ? groupByGroupId(tierRows) : new Map<string, OrderRow[]>();
    const spreadKeys = generateSpreadPinOrderKeys(orderedIds.length + reservedKeys.size)
      .filter((key) => !reservedKeys.has(key))
      .slice(0, orderedIds.length);
    const currentKeys = orderedIds.map((id) => keysById.get(id) ?? null);
    const writableRow = orderedIds.map((id) => writableIds.has(id));
    let baselineWrites = 0;
    let baselineUnwritableWrites = 0;
    for (let position = 0; position < orderedIds.length; position += 1) {
      if (currentKeys[position] === spreadKeys[position]) continue;
      baselineWrites += 1;
      if (!writableRow[position]) baselineUnwritableWrites += 1;
    }
    const rewriteViable = (from: number, to: number): boolean => {
      let writes = baselineWrites;
      let unwritableWrites = baselineUnwritableWrites;
      for (let position = Math.min(from, to); position <= Math.max(from, to); position += 1) {
        const source = position === to ? from : position + (from < to ? 1 : -1);
        if (currentKeys[position] !== spreadKeys[position]) {
          writes -= 1;
          if (!writableRow[position]) unwritableWrites -= 1;
        }
        if (currentKeys[source] !== spreadKeys[position]) {
          writes += 1;
          if (!writableRow[source]) unwritableWrites += 1;
        }
      }
      return writes > 0 && unwritableWrites === 0;
    };
    for (const row of tierRows) {
      const movedId = rowId(row);
      const denied = { canMoveUp: false, canMoveDown: false };
      if (!writableIds.has(movedId)) {
        result.set(movedId, denied);
        continue;
      }
      const index = indexById.get(movedId);
      if (index === undefined) {
        result.set(movedId, denied);
        continue;
      }
      const available = (direction: "up" | "down"): boolean => {
        const step = resolveStep(tierRows, movedId, direction, index, input.section);
        if (!step) return false;
        const from = indexById.get(step.movedId)!;
        const to =
          typeof step.destination === "string"
            ? from + (step.destination === "up" ? -1 : 1)
            : indexById.get(step.destination.targetId!)!;
        const before = to < from ? to - 1 : to;
        const after = to < from ? to : to + 1;
        const beforeKey = currentKeys[before] ?? null;
        const afterKey = currentKeys[after] ?? null;
        const fastPath =
          (before < 0 || beforeKey !== null) &&
          (after >= tierRows.length || afterKey !== null) &&
          fastPathKey(beforeKey, afterKey) !== null;
        if (!(fastPath ? writableRow[from]! : rewriteViable(from, to))) return false;
        const stepGroup = tierRows[from]?.group?.id;
        if (
          input.section === "active" &&
          groupsWithKeyless.size > 0 &&
          (!fastPath ||
            (row.group != null && groupsWithKeyless.has(row.group.id)) ||
            (stepGroup !== undefined && groupsWithKeyless.has(stepGroup)))
        ) {
          if (fastPath) {
            const { topKey, nowIso } = activeNow();
            const lower =
              before < 0 && (afterKey === null || topKey < afterKey) ? topKey : beforeKey;
            const key = fastPathKey(lower, afterKey);
            if (
              key !== null &&
              activeOrderPreserved({
                tierByGroup,
                allByGroup,
                orderedById,
                planIds: () =>
                  threadOrderAfterMove(orderedIds, step.movedId, step.destination) ?? orderedIds,
                keysById,
                assignments: [{ id: step.movedId, orderKey: key }],
                nowIso,
              })
            ) {
              return true;
            }
          }
          activePlanner ??= createThreadMovePlanner(input);
          return activePlanner(movedId, direction) !== null;
        }
        return true;
      };
      result.set(movedId, {
        canMoveUp: available("up"),
        canMoveDown: available("down"),
      });
    }
  }
  return result;
}

// Adjacent pins on screen can have another group's stored key between them.
function orderPinsAfterMove<T extends OrderRow>(
  pins: readonly T[],
  keys: ReadonlyMap<string, string>,
) {
  return sortPinnedThreadsByOrderKey(
    pins.map((thread) => {
      const pinOrderKey = keys.get(rowId(thread));
      return pinOrderKey === undefined ? thread : { ...thread, pinOrderKey };
    }),
  );
}

export function threadArrangementPreviewTops(input: {
  readonly sections: {
    readonly arrangeablePinned: readonly EnvironmentThreadShell[];
    readonly followers: readonly EnvironmentThreadShell[];
    readonly active: readonly EnvironmentThreadShell[];
  };
  readonly threads: readonly EnvironmentThreadShell[];
  readonly source: EnvironmentThreadShell;
  readonly section: "pinned" | "active" | "settled";
  readonly keys: ReadonlyMap<string, string>;
  readonly now: string;
  readonly boringSidebarEnabled: boolean;
  readonly workingShelfEnabled: boolean;
  readonly returnedAt: (thread: EnvironmentThreadShell) => number | undefined;
  readonly headerHeight: number;
  readonly rowHeight: number;
}) {
  const { sections, source, section, keys, headerHeight, rowHeight } = input;
  const groupId = source.group?.id;
  if (
    section !== "pinned" &&
    !sections.arrangeablePinned.some(
      (pin) =>
        pin === source ||
        (section === "active" && groupId !== undefined && pin.group?.id === groupId),
    )
  )
    return undefined;

  const pins = sections.arrangeablePinned.filter((thread) => thread !== source);
  const reorderingPins = section === "pinned" && pins.length !== sections.arrangeablePinned.length;
  const active = reorderingPins ? [] : sections.active.filter((thread) => thread !== source);
  active.push(...sections.followers);
  if (section === "pinned") pins.push({ ...source, pinnedAt: source.pinnedAt ?? input.now });
  else if (section === "active") active.push({ ...source, pinnedAt: null, pinOrderKey: null });

  const ordered =
    section === "pinned" ? orderPinsAfterMove(pins, keys) : sortPinnedThreadsByOrderKey(pins);
  const placed = [...ordered];
  placePinnedGroups(placed, active);
  const followers = sortPinnedThreadsByOrderKey(placed).filter((thread) => thread.pinnedAt == null);
  const pinned = adjacentGroupMembers([...ordered, ...followers]);
  const tops = new Map(pinned.map((thread, i) => [rowId(thread), headerHeight + i * rowHeight]));
  if (reorderingPins) return tops;

  const activeTop = headerHeight + pinned.length * rowHeight;
  tops.set("active", activeTop);
  let sorted: readonly EnvironmentThreadShell[] = active;
  if (section !== "pinned") {
    const remaining = active.map((thread) => {
      const activeOrderKey = keys.get(rowId(thread));
      return activeOrderKey === undefined
        ? thread
        : { ...thread, activeOrderKey, activeOrderAt: input.now };
    });
    // A settled origin still anchors its group, but settling clears its saved move and reopen time.
    const context =
      section === "settled" && source.activeOrderKey != null
        ? input.threads.map((thread) =>
            thread === source
              ? { ...thread, activeOrderKey: null, activeOrderAt: null, unsettledAt: null }
              : thread,
          )
        : input.threads;
    sorted = input.boringSidebarEnabled
      ? sortWorkingThreadsBySend(remaining)
      : input.workingShelfEnabled
        ? sortInboxThreadsByReturn(remaining, input.returnedAt, context)
        : adjacentGroupMembers(sortActiveThreadsByOrderKey(remaining, undefined, context), true);
  }
  sorted.forEach((thread, i) => tops.set(rowId(thread), activeTop + headerHeight + i * rowHeight));
  return tops;
}

export function createPendingThreadOrder(input: {
  readonly section: PendingThreadOrder["section"];
  readonly ordered: readonly OrderRow[];
  readonly movedId: string;
  readonly direction: ThreadMoveDestination;
  readonly assignments: readonly { readonly id: string; readonly orderKey: string }[];
}): PendingThreadOrder {
  const step = resolveStep(input.ordered, input.movedId, input.direction, undefined, input.section);
  const orderedIds =
    step && threadOrderAfterMove(input.ordered.map(rowId), step.movedId, step.destination);
  if (
    !orderedIds ||
    (input.section === "active" && crossesGroupsFirst(orderedIds, groupedRowMap(input.ordered)))
  )
    throw new Error("Cannot begin an invalid thread move");
  const assignments = new Map(input.assignments.map(({ id, orderKey }) => [id, orderKey]));
  return {
    section: input.section,
    orderedIds:
      input.section === "pinned"
        ? orderPinsAfterMove(input.ordered, assignments).map(rowId)
        : orderedIds,
    // Grouped rows' sort keys move when another member saves, so the hold tracks saved keys.
    before: new Map(input.ordered.map((row) => [rowId(row), savedOrder(row, input.section)])),
    assignments,
    confirmed: new Set(),
    commandsComplete: false,
  };
}

/** Receipts and shell updates arrive independently. Only our own key writes
 * may pass through the hold; membership and other arrangement changes win. */
export function reconcilePendingThreadOrder(
  pending: PendingThreadOrder,
  ordered: readonly OrderRow[],
): PendingThreadOrder | null {
  if (ordered.length !== pending.before.size) return null;
  const confirmed = new Set(pending.confirmed);
  for (const row of ordered) {
    const id = rowId(row);
    const before = pending.before.get(id);
    const current = savedOrder(row, pending.section);
    if (before === undefined || current.anchor !== before.anchor || current.group !== before.group)
      return null;
    const assigned = pending.assignments.get(id);
    if (assigned !== undefined && current.key === assigned) confirmed.add(id);
    else if (current.key !== before.key || confirmed.has(id)) return null;
  }
  if (pending.commandsComplete && confirmed.size === pending.assignments.size) return null;
  return confirmed.size === pending.confirmed.size ? pending : { ...pending, confirmed };
}

export function applyPendingThreadOrder<T extends OrderRow>(
  rows: readonly T[],
  section: PendingThreadOrder["section"],
  pending: PendingThreadOrder | null | undefined,
): T[] {
  if (pending == null || pending.section !== section) return [...rows];
  const rank = new Map(pending.orderedIds.map((id, index) => [id, index]));
  return [...rows].sort(
    (left, right) => (rank.get(rowId(left)) ?? Infinity) - (rank.get(rowId(right)) ?? Infinity),
  );
}

export function threadDropLifecycle(
  thread: EnvironmentThreadShell,
  section: "pinned" | "active",
  now: string,
) {
  if (section === "pinned") return { pin: true, unpin: false, unsettle: false, unsnooze: false };
  return {
    pin: false,
    unpin: thread.pinnedAt != null,
    unsettle: thread.settledOverride === "settled",
    unsnooze: effectiveSnoozed(thread, { now }),
  };
}

export type ThreadDragSection = "pinned" | "active" | "snoozed" | "settled";

export function threadDragAction(
  source: ThreadDragSection,
  destination: ThreadDragSection,
  resolve: M = mSource,
) {
  if (destination === "snoozed") return null;
  if (destination === "settled")
    return source === "settled" ? null : resolve(msg({ context: "verb, thread action" })`Settle`);
  if (source === destination) return resolve(msg({ context: "verb, thread action" })`Reorder`);
  if (destination === "pinned") return resolve(msg({ context: "verb, thread action" })`Pin`);
  if (source === "pinned") return resolve(msg({ context: "verb, thread action" })`Unpin`);
  if (source === "settled") return resolve(msg({ context: "verb, thread action" })`Unsettle`);
  return resolve(msg({ context: "verb, thread action" })`Unsnooze`);
}
