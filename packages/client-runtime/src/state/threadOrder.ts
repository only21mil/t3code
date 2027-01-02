import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { adjacentGroupMembers, captainsFirst, placePinnedGroups } from "./threadGroups.ts";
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
  Partial<Pick<EnvironmentThreadShell, "group">> &
  Partial<Pick<EnvironmentThreadShell, "captain">> &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "settledOverride"
      | "snoozedAt"
      | "snoozedUntil"
      | "hasPendingApprovals"
      | "hasPendingUserInput"
      | "pendingUserInputAt"
      | "pendingSubagentRequest"
      | "pendingGuestMessageCount"
      | "source"
    >
  >;

/**
 * The list keeps a group's members together at its first member's place, so
 * Move up and Move down step over a whole group instead of one of its rows.
 */
function resolveStep(
  ordered: readonly OrderRow[],
  movedId: string,
  direction: ThreadMoveDestination,
  index = ordered.findIndex((row) => rowId(row) === movedId),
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
    const above = group !== undefined && groupAt(index - 1) === group ? index - 1 : lead(index - 1);
    const targetId = rowId(ordered[above]!);
    return above === index - 1
      ? { movedId, destination: "up" }
      : { movedId, destination: { targetId, placement: "before" } };
  }
  const next = ordered[index + 1];
  if (next === undefined) return null;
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

interface ActiveTiers {
  readonly ordered: readonly OrderRow[];
  readonly tiers: readonly [
    readonly OrderRow[], // captain groups
    readonly OrderRow[], // loose captains
    readonly OrderRow[], // ordinary groups
    readonly OrderRow[], // loose ordinary
  ];
  readonly rankOf: (row: OrderRow) => 0 | 1 | 2 | 3;
  readonly promotedGroupId: string | null;
}

function activeTierRank(isLead: boolean, isGrouped: boolean): 0 | 1 | 2 | 3 {
  return ((isLead ? 0 : 2) + (isGrouped ? 0 : 1)) as 0 | 1 | 2 | 3;
}

function isReturnedActiveCaptain(
  row: OrderRow,
  orderedIds: ReadonlySet<string>,
  now: string | undefined,
): boolean {
  if (!row.captain) return false;
  if (orderedIds.has(rowId(row))) return true;
  if (row.archivedAt != null || row.settledOverride === "settled") return false;
  if (now !== undefined && row.snoozedUntil != null) {
    return !effectiveSnoozed(
      {
        ...row,
        hasPendingApprovals: row.hasPendingApprovals ?? false,
        hasPendingUserInput: row.hasPendingUserInput ?? false,
      },
      { now },
    );
  }
  return true;
}

/**
 * Active lists captain groups, loose captains, ordinary groups, and loose ordinary rows in that
 * order regardless of order keys. Keeping moves within one tier preserves visible order and
 * avoids rewriting rows across tier boundaries.
 */
function activeTiers(
  rows: readonly OrderRow[],
  options?: {
    readonly movedRow?: OrderRow | undefined;
    readonly allRows?: readonly OrderRow[] | undefined;
    readonly now?: string | undefined;
  },
): ActiveTiers | null {
  const captainGroupIds = new Set<string>();
  let anyCaptain = false;
  let anyGroup = false;
  for (const row of rows) {
    if (row.group) anyGroup = true;
    if (!row.captain) continue;
    anyCaptain = true;
    if (row.group) captainGroupIds.add(row.group.id);
  }
  let promotedGroupId: string | null = null;
  const movedRow = options?.movedRow;
  if (movedRow) {
    if (movedRow.captain) {
      anyCaptain = true;
      // Moving a captain into Active promotes its group before existing members are ranked.
      if (movedRow.group && !captainGroupIds.has(movedRow.group.id)) {
        captainGroupIds.add(movedRow.group.id);
        promotedGroupId = movedRow.group.id;
      }
    }
    if (movedRow.group) anyGroup = true;
    // A cross-section group move can bring unpinned captain followers back to Active.
    if (movedRow.group && options?.allRows && !captainGroupIds.has(movedRow.group.id)) {
      const orderedIds = new Set(rows.map(rowId));
      if (!orderedIds.has(rowId(movedRow))) {
        const movedGroupId = movedRow.group.id;
        if (
          options.allRows.some(
            (row) =>
              row.group?.id === movedGroupId &&
              isReturnedActiveCaptain(row, orderedIds, options.now),
          )
        ) {
          anyCaptain = true;
          captainGroupIds.add(movedGroupId);
          promotedGroupId = movedGroupId;
        }
      }
    }
  }
  if (!anyCaptain && !anyGroup) return null;
  const rankOf = (row: OrderRow): 0 | 1 | 2 | 3 =>
    activeTierRank(
      Boolean(row.captain) || (row.group != null && captainGroupIds.has(row.group.id)),
      row.group != null,
    );
  const ordered = captainsFirst(adjacentGroupMembers(rows, true), true);
  const tiers: [OrderRow[], OrderRow[], OrderRow[], OrderRow[]] = [[], [], [], []];
  for (const row of ordered) tiers[rankOf(row)].push(row);
  return { ordered, tiers, rankOf, promotedGroupId };
}

function resolveActiveMoveInTier(
  tier: ActiveTiers,
  movedRow: OrderRow,
  direction: ThreadMoveDestination,
) {
  const movedRank = tier.rankOf(movedRow);
  const peers = tier.tiers[movedRank];
  const movedId = rowId(movedRow);
  if (typeof direction === "string") {
    const step = resolveStep(peers, movedId, direction);
    return step === null ? null : { movedRank, peers, step };
  }
  let destination: ThreadMoveDestination = direction;
  if (direction.targetId !== null) {
    const targetIndex = tier.ordered.findIndex((row) => rowId(row) === direction.targetId);
    if (targetIndex < 0) return null;
    const targetRank = tier.rankOf(tier.ordered[targetIndex]!);
    if (targetRank !== movedRank) {
      destination = {
        targetId: null,
        section: direction.section ?? "active",
        placement: targetRank < movedRank ? "before" : "after",
      };
    }
  }
  return { movedRank, peers, step: { movedId, destination } };
}

/** What a row saves: our own writes change only `key`, so any other difference is external. */
function savedOrder(row: OrderRow, section: PendingThreadOrder["section"]) {
  return {
    key: storedKey(row, section),
    anchor: section === "pinned" ? (row.pinnedAt ?? "") : (row.unsettledAt ?? row.createdAt),
    group: row.group?.id ?? null,
    captain: section === "active" && Boolean(row.captain),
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

function buildKeysById(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[] | undefined;
  readonly section: PendingThreadOrder["section"];
}): Map<string, string | null> {
  const allRows = input.allThreads ?? input.ordered;
  // Hidden rows keep their stored key: only stored keys can collide with a write.
  const keysById = new Map<string, string | null>();
  for (const row of allRows) keysById.set(rowId(row), storedKey(row, input.section));
  for (const [row, key] of sortKeys(input.ordered, input.section, input.allThreads)) {
    keysById.set(rowId(row), key);
  }
  return keysById;
}

function promotedGroupSlice(
  orderedIds: readonly string[],
  rowById: ReadonlyMap<string, OrderRow>,
  groupId: string,
): readonly [number, number] | null {
  let start = -1;
  let end = -1;
  for (let i = 0; i < orderedIds.length; i += 1) {
    if (rowById.get(orderedIds[i]!)?.group?.id !== groupId) continue;
    if (start === -1) start = i;
    else if (i !== end + 1) return null;
    end = i;
  }
  return start === -1 ? null : [start, end];
}

function isSliceOrdered(
  orderedIds: readonly string[],
  keysById: ReadonlyMap<string, string | null>,
  assigned: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>,
  start: number,
  end: number,
): boolean {
  const assignedKeys = new Map(assigned.map(({ id, orderKey }) => [id, orderKey]));
  const keyAt = (index: number) => {
    const id = orderedIds[index]!;
    return assignedKeys.get(id) ?? keysById.get(id) ?? null;
  };
  for (let i = Math.max(1, start); i <= Math.min(orderedIds.length - 1, end + 1); i += 1) {
    const prev = keyAt(i - 1);
    const curr = keyAt(i);
    if (prev === null || curr === null || prev >= curr) return false;
  }
  return true;
}

function rekeyPromotedGroup(input: {
  readonly orderedIds: readonly string[];
  readonly keysById: ReadonlyMap<string, string | null>;
  readonly writableIds: ReadonlySet<string>;
  readonly start: number;
  readonly end: number;
  readonly topKey: string | null;
}): ReadonlyArray<{ readonly id: string; readonly orderKey: string }> | null {
  const { orderedIds, keysById, writableIds, start, end, topKey } = input;
  for (let i = start; i <= end; i += 1) {
    if (!writableIds.has(orderedIds[i]!)) return null;
  }
  const lower = start > 0 ? (keysById.get(orderedIds[start - 1]!) ?? null) : null;
  const upper = end + 1 < orderedIds.length ? (keysById.get(orderedIds[end + 1]!) ?? null) : null;
  if (start > 0 && lower === null) return null;
  if (end + 1 < orderedIds.length && upper === null) return null;
  if (lower !== null && upper !== null && lower >= upper) return null;
  const visibleIds = new Set(orderedIds);
  const reservedKeys = new Set<string>();
  keysById.forEach((key, id) => {
    if (key != null && !visibleIds.has(id)) reservedKeys.add(key);
  });
  const assignments: Array<{ readonly id: string; readonly orderKey: string }> = [];
  let cursor = lower;
  for (let i = start; i <= end; i += 1) {
    const floor =
      cursor === null && topKey !== null && (upper === null || topKey < upper) ? topKey : cursor;
    let orderKey = pinOrderKeyBetween(floor, upper);
    while (orderKey !== null && reservedKeys.has(orderKey)) {
      orderKey = pinOrderKeyBetween(orderKey, upper);
    }
    if (orderKey === null) return null;
    assignments.push({ id: orderedIds[i]!, orderKey });
    cursor = orderKey;
  }
  return assignments;
}

export function createThreadMovePlanner(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly now?: string;
}) {
  const orderedIds = input.ordered.map(rowId);
  const keysById = buildKeysById(input);
  const allRows = input.allThreads ?? input.ordered;
  const rowById = new Map<string, OrderRow>();
  for (const row of allRows) rowById.set(rowId(row), row);
  for (const row of input.ordered) rowById.set(rowId(row), row);
  const writableIds = new Set(
    allRows.filter((row) => input.reorderableEnvironmentIds.has(row.environmentId)).map(rowId),
  );
  const isWritablePlan = (
    plan: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>,
  ) => plan.length > 0 && plan.every((assignment) => writableIds.has(assignment.id));
  return (movedId: string, direction: ThreadMoveDestination) => {
    if (!writableIds.has(movedId)) return null;
    const movedRow = rowById.get(movedId);
    const tier =
      input.section === "active"
        ? activeTiers(input.ordered, { movedRow, allRows, now: input.now })
        : null;
    const tierMove = tier && movedRow ? resolveActiveMoveInTier(tier, movedRow, direction) : null;
    if (tier !== null && tierMove === null) return null;
    const planIds = tierMove ? tierMove.peers.map(rowId) : orderedIds;
    const step = tierMove ? tierMove.step : resolveStep(input.ordered, movedId, direction);
    if (step === null) return null;
    const nextIds = threadOrderAfterMove(planIds, step.movedId, step.destination);
    if (nextIds === null) return null;
    // oxlint-disable-next-line effecttsgo/global-date -- Use the wall clock at drop time, as the web sidebar does.
    const topKey = input.section === "active" ? activeOrderKeyAt(Date.now()) : null;
    const assignments = planPinnedReorder({
      orderedIds: nextIds,
      keysById,
      movedId: step.movedId,
      topKey,
    });
    const promotedGroupId = tier?.promotedGroupId ?? null;
    if (promotedGroupId !== null) {
      const slice = promotedGroupSlice(nextIds, rowById, promotedGroupId);
      if (
        slice !== null &&
        (!isWritablePlan(assignments) ||
          assignments.length > 1 ||
          !isSliceOrdered(nextIds, keysById, assignments, slice[0], slice[1]))
      ) {
        // Promoting an ordinary group into tier 0 can place its old key after a higher captain
        // group's keys; rekey just the writable promoted group instead of offline anchors.
        const groupPlan = rekeyPromotedGroup({
          orderedIds: nextIds,
          keysById,
          writableIds,
          start: slice[0],
          end: slice[1],
          topKey,
        });
        if (groupPlan !== null && isWritablePlan(groupPlan)) return groupPlan;
      }
    }
    return isWritablePlan(assignments) ? assignments : null;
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
  const tier = input.section === "active" ? activeTiers(input.ordered) : null;
  const tiers = tier ? tier.tiers : [input.ordered];
  const keysById = buildKeysById(input);
  const writableIds = new Set<string>();
  for (const row of input.allThreads ?? input.ordered) {
    if (input.reorderableEnvironmentIds.has(row.environmentId)) writableIds.add(rowId(row));
  }
  for (const rows of tiers) {
    if (rows.length < 2) {
      for (const row of rows) result.set(rowId(row), { canMoveUp: false, canMoveDown: false });
      continue;
    }
    computeTierMoveAvailability(result, rows, keysById, writableIds);
  }
  return result;
}

function computeTierMoveAvailability(
  result: Map<string, ThreadMoveAvailability>,
  rows: readonly OrderRow[],
  keysById: ReadonlyMap<string, string | null>,
  writableIds: ReadonlySet<string>,
): void {
  const orderedIds: string[] = [];
  const indexById = new Map<string, number>();
  for (const row of rows) {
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
  for (const row of rows) {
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
      const step = resolveStep(rows, movedId, direction, index);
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
      if (
        (before < 0 || beforeKey !== null) &&
        (after >= rows.length || afterKey !== null) &&
        fastPathKey(beforeKey, afterKey) !== null
      ) {
        return writableRow[from]!;
      }
      return rewriteViable(from, to);
    };
    result.set(movedId, {
      canMoveUp: available("up"),
      canMoveDown: available("down"),
    });
  }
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
  if (section === "settled" && !sections.arrangeablePinned.includes(source)) return undefined;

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
        : captainsFirst(
            adjacentGroupMembers(sortActiveThreadsByOrderKey(remaining, undefined, context), true),
            true,
          );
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
  const movedRow = input.ordered.find((row) => rowId(row) === input.movedId);
  const tier = input.section === "active" && movedRow ? activeTiers(input.ordered) : null;
  let orderedIds: string[] | null;
  if (tier !== null && movedRow !== undefined) {
    const tierMove = resolveActiveMoveInTier(tier, movedRow, input.direction);
    const nextPeerIds =
      tierMove &&
      threadOrderAfterMove(
        tierMove.peers.map(rowId),
        tierMove.step.movedId,
        tierMove.step.destination,
      );
    orderedIds = nextPeerIds
      ? tier.tiers.flatMap((rows, rank) =>
          rank === tierMove.movedRank ? nextPeerIds : rows.map(rowId),
        )
      : null;
  } else {
    const step = resolveStep(input.ordered, input.movedId, input.direction);
    orderedIds =
      step && threadOrderAfterMove(input.ordered.map(rowId), step.movedId, step.destination);
  }
  if (!orderedIds) throw new Error("Cannot begin an invalid thread move");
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
    if (
      before === undefined ||
      current.anchor !== before.anchor ||
      current.group !== before.group ||
      current.captain !== before.captain
    )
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
