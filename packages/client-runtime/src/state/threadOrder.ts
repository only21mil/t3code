import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  adjacentGroupMembers,
  captainGroupIds,
  captainsFirst,
  isCaptainLead,
  placePinnedGroups,
} from "./threadGroups.ts";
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
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "activeOrderAt"
      | "group"
      | "captain"
      | "archivedAt"
      | "settledOverride"
      | "snoozedUntil"
      | "snoozedAt"
      | "hasPendingApprovals"
      | "hasPendingUserInput"
      | "pendingUserInputAt"
      | "pendingSubagentRequest"
      | "pendingGuestMessageCount"
      | "latestUserMessageAt"
      | "latestRun"
      | "runtime"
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

/** Active lists captains and their groups ahead of all other rows; reorder stays inside a tier. */
function splitCaptainTiers<T extends OrderRow>(
  ordered: readonly T[],
  extraGroupId?: string,
): { readonly leads: T[]; readonly rest: T[]; readonly groupIds: ReadonlySet<string> } | null {
  if (extraGroupId === undefined && !ordered.some((row) => row.captain)) return null;
  const groupIds = new Set(captainGroupIds(ordered));
  if (extraGroupId !== undefined) groupIds.add(extraGroupId);
  const leads: T[] = [];
  const rest: T[] = [];
  for (const row of ordered) {
    (isCaptainLead(row, groupIds) ? leads : rest).push(row);
  }
  return { leads, rest, groupIds };
}

function resolveTierDestination(input: {
  readonly ordered: readonly OrderRow[];
  readonly tiers: NonNullable<ReturnType<typeof splitCaptainTiers<OrderRow>>>;
  readonly existingSplit?: number;
  readonly movedLeads: boolean;
  readonly isCrossSection: boolean;
  readonly destination: ThreadMoveDestination;
}): { readonly tierRows: readonly OrderRow[]; readonly destination: ThreadMoveDestination } | null {
  const { ordered, tiers, movedLeads, isCrossSection, destination } = input;
  const tierRows = movedLeads ? tiers.leads : tiers.rest;
  const split = tiers.leads.length;
  const existingSplit = input.existingSplit ?? split;
  if (typeof destination === "string") return { tierRows, destination };
  if (destination.targetId === null) {
    if (isCrossSection) return { tierRows, destination };
    if (destination.placement === "before" && !movedLeads && split > 0) return null;
    if (destination.placement === "after" && movedLeads && split < ordered.length) return null;
    return { tierRows, destination };
  }
  const targetIndex = ordered.findIndex((row) => rowId(row) === destination.targetId);
  if (targetIndex < 0) return null;
  const tierRowSet = new Set(tierRows);
  if (tierRowSet.has(ordered[targetIndex]!)) return { tierRows, destination };
  const slot = targetIndex + (destination.placement === "after" ? 1 : 0);
  const sectionField = destination.section === undefined ? {} : { section: destination.section };
  if (movedLeads) {
    const afterTierRow =
      destination.placement === "before" &&
      targetIndex > 0 &&
      tierRowSet.has(ordered[targetIndex - 1]!);
    if (slot > existingSplit && !afterTierRow) return null;
  } else if (slot < split) {
    return null;
  }
  if (tierRows.length === 0) {
    return destination.section === undefined
      ? null
      : { tierRows, destination: { ...sectionField, targetId: null, placement: "before" } };
  }
  const tierSlot = movedLeads
    ? ordered.slice(0, slot).reduce((count, row) => count + (tierRowSet.has(row) ? 1 : 0), 0)
    : slot - split;
  if (tierSlot <= 0) {
    return {
      tierRows,
      destination: { ...sectionField, targetId: rowId(tierRows[0]!), placement: "before" },
    };
  }
  if (tierSlot >= tierRows.length) {
    return {
      tierRows,
      destination: { ...sectionField, targetId: rowId(tierRows.at(-1)!), placement: "after" },
    };
  }
  return {
    tierRows,
    destination: {
      ...sectionField,
      targetId: rowId(tierRows[tierSlot - 1]!),
      placement: "after",
    },
  };
}

function isAwakeForPinnedGroup(row: OrderRow, now: string | undefined): boolean {
  if (row.archivedAt != null || row.settledOverride === "settled") return false;
  if (row.snoozedUntil == null) return true;
  if (now === undefined) return false;
  return !effectiveSnoozed(
    {
      ...row,
      hasPendingApprovals: row.hasPendingApprovals ?? false,
      hasPendingUserInput: row.hasPendingUserInput ?? false,
    },
    { now },
  );
}

/** Releasing the last active pin in a group returns its awake unpinned captain to Active. */
function movedRowLeadsActive(input: {
  readonly movedId: string;
  readonly movedRow: OrderRow;
  readonly activeGroupIds: ReadonlySet<string>;
  readonly allRows: readonly OrderRow[];
  readonly now: string | undefined;
}): boolean {
  const { movedId, movedRow, activeGroupIds, allRows, now } = input;
  if (isCaptainLead(movedRow, activeGroupIds)) return true;
  const groupId = movedRow.group?.id;
  if (groupId === undefined || movedRow.pinnedAt == null) return false;
  if (!isAwakeForPinnedGroup(movedRow, now)) return false;
  let hasAwakeUnpinnedCaptain = false;
  for (const row of allRows) {
    if (rowId(row) === movedId || row.group?.id !== groupId) continue;
    if (!isAwakeForPinnedGroup(row, now)) continue;
    if (row.pinnedAt != null) return false;
    if (row.captain) hasAwakeUnpinnedCaptain = true;
  }
  return hasAwakeUnpinnedCaptain;
}

/**
 * Check whether single-key active writes keep the requested visible order once
 * group anchors derive keys for unkeyed siblings and members are grouped.
 */
function assignmentsMatchActiveOrder(input: {
  readonly nextIds: readonly string[];
  readonly rowsById: ReadonlyMap<string, OrderRow>;
  readonly allRows: readonly OrderRow[];
  readonly assignments: ReadonlyArray<{ readonly id: string; readonly orderKey: string }>;
  readonly activeOrderAt: string;
}): boolean {
  const byId = new Map(input.assignments.map((entry) => [entry.id, entry.orderKey]));
  const expected: OrderRow[] = [];
  const simulated: OrderRow[] = [];
  for (const id of input.nextIds) {
    const row = input.rowsById.get(id);
    if (row === undefined) return false;
    expected.push(row);
    const activeOrderKey = byId.get(id);
    simulated.push(
      activeOrderKey === undefined
        ? row
        : { ...row, activeOrderKey, activeOrderAt: input.activeOrderAt },
    );
  }
  const expectedIds = adjacentGroupMembers(expected, true).map(rowId);
  const actualIds = adjacentGroupMembers(
    sortActiveThreadsByOrderKey(simulated, undefined, input.allRows),
    true,
  ).map(rowId);
  return (
    actualIds.length === expectedIds.length &&
    actualIds.every((id, index) => id === expectedIds[index])
  );
}

function spreadActiveAssignments(input: {
  readonly nextIds: readonly string[];
  readonly keysById: ReadonlyMap<string, string | null>;
  readonly rowsById: ReadonlyMap<string, OrderRow>;
}): ReadonlyArray<{ readonly id: string; readonly orderKey: string }> {
  const visibleIds = new Set(input.nextIds);
  const reservedKeys = new Set(
    [...input.keysById].flatMap(([id, key]) => (!visibleIds.has(id) && key != null ? [key] : [])),
  );
  const keys = generateSpreadPinOrderKeys(input.nextIds.length + reservedKeys.size)
    .filter((key) => !reservedKeys.has(key))
    .slice(0, input.nextIds.length);
  return input.nextIds.flatMap((id, index) => {
    const orderKey = keys[index]!;
    const row = input.rowsById.get(id);
    return row !== undefined && storedKey(row, "active") === orderKey ? [] : [{ id, orderKey }];
  });
}

export function createThreadMovePlanner(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly now?: string;
}) {
  const allRows = input.allThreads ?? input.ordered;
  const rowsById = new Map(allRows.map((row) => [rowId(row), row]));
  const orderedIds = input.ordered.map(rowId);
  // Hidden rows keep their stored key: only stored keys can collide with a write.
  const storedKeysById = allRows.map((row) => [rowId(row), storedKey(row, input.section)] as const);
  const buildKeysById = (rows: readonly OrderRow[]) =>
    new Map([
      ...storedKeysById,
      ...[...sortKeys(rows, input.section, input.allThreads)].map(
        ([row, key]) => [rowId(row), key] as const,
      ),
    ]);
  const tiers = input.section === "active" ? splitCaptainTiers(input.ordered) : null;
  const defaultKeysById = tiers ? null : buildKeysById(input.ordered);
  const tierKeysById = tiers
    ? { leads: buildKeysById(tiers.leads), rest: buildKeysById(tiers.rest) }
    : null;
  const emptyLeadKeysById =
    input.section === "active" && tiers === null && input.ordered.length > 0
      ? new Map(storedKeysById)
      : null;
  const emptyLeadTiers: NonNullable<ReturnType<typeof splitCaptainTiers<OrderRow>>> | null =
    emptyLeadKeysById !== null
      ? { leads: [], rest: [...input.ordered], groupIds: new Set() }
      : null;
  const writableIds = new Set(
    allRows.filter((row) => input.reorderableEnvironmentIds.has(row.environmentId)).map(rowId),
  );
  return (movedId: string, direction: ThreadMoveDestination) => {
    if (!writableIds.has(movedId)) return null;
    let planRows = input.ordered;
    let planIds = orderedIds;
    let planDirection = direction;
    let keysById = defaultKeysById!;
    if (input.section === "active") {
      const isCrossSection = !orderedIds.includes(movedId);
      const movedRow = rowsById.get(movedId);
      const baseTiers = tiers ?? emptyLeadTiers;
      const movedLeads =
        movedRow !== undefined &&
        baseTiers !== null &&
        (isCrossSection
          ? movedRowLeadsActive({
              movedId,
              movedRow,
              activeGroupIds: baseTiers.groupIds,
              allRows,
              now: input.now,
            })
          : isCaptainLead(movedRow, baseTiers.groupIds));
      if (baseTiers !== null && (tiers !== null || movedLeads)) {
        const enteringGroupId = isCrossSection && movedLeads ? movedRow.group?.id : undefined;
        const liftsActiveMembers =
          enteringGroupId !== undefined &&
          !baseTiers.groupIds.has(enteringGroupId) &&
          input.ordered.some((row) => row.group?.id === enteringGroupId);
        const activeTiers = liftsActiveMembers
          ? (splitCaptainTiers(input.ordered, enteringGroupId) ?? baseTiers)
          : baseTiers;
        const resolved = resolveTierDestination({
          ordered: input.ordered,
          tiers: activeTiers,
          existingSplit: baseTiers.leads.length,
          movedLeads,
          isCrossSection,
          destination: direction,
        });
        if (resolved === null) return null;
        planRows = resolved.tierRows;
        planIds = planRows.map(rowId);
        planDirection = resolved.destination;
        keysById = liftsActiveMembers
          ? buildKeysById(planRows)
          : tiers !== null && tierKeysById !== null
            ? movedLeads
              ? tierKeysById.leads
              : tierKeysById.rest
            : emptyLeadKeysById!;
      }
    }
    const step = resolveStep(planRows, movedId, planDirection);
    if (step === null) return null;
    const nextIds = threadOrderAfterMove(planIds, step.movedId, step.destination);
    if (nextIds === null) return null;
    let assignments = planPinnedReorder({
      orderedIds: nextIds,
      keysById,
      movedId: step.movedId,
      // oxlint-disable-next-line effecttsgo/global-date -- Use the wall clock at drop time, as the web sidebar does.
      topKey: input.section === "active" ? activeOrderKeyAt(Date.now()) : null,
    });
    // Giving a group's oldest member a key shifts unkeyed siblings below it; spread when needed.
    if (
      input.section === "active" &&
      assignments.length === 1 &&
      !assignmentsMatchActiveOrder({
        nextIds,
        rowsById,
        allRows,
        assignments,
        activeOrderAt: input.now ?? "9999-12-31T23:59:59.999Z",
      })
    ) {
      assignments = spreadActiveAssignments({ nextIds, keysById, rowsById });
    }
    return assignments === null ||
      assignments.length === 0 ||
      assignments.some((assignment) => !writableIds.has(assignment.id))
      ? null
      : assignments;
  };
}

export interface ThreadMoveAvailability {
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

function computeTierMoveAvailability(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
}): Map<string, ThreadMoveAvailability> {
  const result = new Map<string, ThreadMoveAvailability>();
  const rows = input.ordered;
  if (rows.length < 2) {
    for (const row of rows) result.set(rowId(row), { canMoveUp: false, canMoveDown: false });
    return result;
  }
  const orderedIds: string[] = [];
  const indexById = new Map<string, number>();
  for (const row of rows) {
    const id = rowId(row);
    indexById.set(id, orderedIds.length);
    orderedIds.push(id);
  }
  const keysById = new Map<string, string | null>();
  const writableIds = new Set<string>();
  for (const row of input.allThreads) {
    const id = rowId(row);
    keysById.set(id, storedKey(row, input.section));
    if (input.reorderableEnvironmentIds.has(row.environmentId)) writableIds.add(id);
  }
  for (const [row, key] of sortKeys(rows, input.section, input.allThreads)) {
    keysById.set(rowId(row), key);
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
  return result;
}

/** Compute per section; per-card planner probes make minute ticks quadratic. */
export function computeThreadMoveAvailability(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pendingOrder?: PendingThreadOrder | null;
}): Map<string, ThreadMoveAvailability> {
  if (input.pendingOrder != null) return new Map();
  const allThreads = input.allThreads ?? input.ordered;
  const tiers = input.section === "active" ? splitCaptainTiers(input.ordered) : null;
  if (tiers === null) {
    return computeTierMoveAvailability({
      ordered: input.ordered,
      allThreads,
      section: input.section,
      reorderableEnvironmentIds: input.reorderableEnvironmentIds,
    });
  }
  return new Map([
    ...computeTierMoveAvailability({
      ordered: tiers.leads,
      allThreads,
      section: input.section,
      reorderableEnvironmentIds: input.reorderableEnvironmentIds,
    }),
    ...computeTierMoveAvailability({
      ordered: tiers.rest,
      allThreads,
      section: input.section,
      reorderableEnvironmentIds: input.reorderableEnvironmentIds,
    }),
  ]);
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
    sorted = captainsFirst(
      input.boringSidebarEnabled
        ? sortWorkingThreadsBySend(remaining)
        : input.workingShelfEnabled
          ? sortInboxThreadsByReturn(remaining, input.returnedAt, context)
          : adjacentGroupMembers(sortActiveThreadsByOrderKey(remaining, undefined, context), true),
      !input.boringSidebarEnabled,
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
  const step = resolveStep(input.ordered, input.movedId, input.direction);
  const orderedIds =
    step && threadOrderAfterMove(input.ordered.map(rowId), step.movedId, step.destination);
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
