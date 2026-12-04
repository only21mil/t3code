export interface ThreadWorkGroupScrollPosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
}

export function resolveThreadWorkGroupInitialScroll(
  rows: ReadonlyArray<{ readonly id: string }>,
  position: ThreadWorkGroupScrollPosition | undefined,
) {
  const index = position ? rows.findIndex((row) => row.id === position.rowId) : -1;
  return index >= 0 && position ? { index, viewOffset: -position.offsetWithinRow } : undefined;
}

export function resolveThreadFeedSubmissionAnchor<AnchorId>(input: {
  readonly currentAnchorMessageId: AnchorId | null;
  readonly submittedMessageId: AnchorId;
  readonly hasStartedTurn: boolean;
  readonly hasUserMessage: boolean;
  readonly queuedMessageCount: number;
  readonly deliveryDeferred: boolean;
}): AnchorId | null {
  // Keeping the first message's anchor holds a short thread in place; a follow-up never anchors.
  if (input.currentAnchorMessageId !== null) {
    return input.currentAnchorMessageId;
  }

  if (input.deliveryDeferred || input.hasStartedTurn || input.hasUserMessage) {
    return null;
  }

  return input.queuedMessageCount > 0 ? null : input.submittedMessageId;
}

export interface LatestReplyJumpTarget {
  readonly rowId: string;
  readonly viewOffset: number;
}

const LATEST_REPLY_ABOVE_VIEWPORT_THRESHOLD = 24;

function feedEntryMessageRole(entry: {
  readonly type: string;
  readonly message?: object;
}): string | undefined {
  if (entry.type !== "message" || !entry.message || !("role" in entry.message)) return undefined;
  return typeof entry.message.role === "string" ? entry.message.role : undefined;
}

export function resolveLatestReplyStartRowId(
  entries: ReadonlyArray<{
    readonly id: string;
    readonly type: string;
    readonly message?: object;
  }>,
): string | null {
  let lastUserIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry && feedEntryMessageRole(entry) === "user") {
      lastUserIndex = index;
      break;
    }
  }

  const assistantSearchFloor = lastUserIndex >= 0 ? lastUserIndex + 1 : 0;
  for (let index = entries.length - 1; index >= assistantSearchFloor; index -= 1) {
    const entry = entries[index];
    if (entry && feedEntryMessageRole(entry) === "assistant") {
      return entry.id;
    }
  }

  return null;
}

export function isFeedRowAboveViewport(input: {
  readonly anchorOffset: number | undefined;
  readonly topInset: number;
  readonly threshold?: number;
}): boolean {
  if (input.anchorOffset === undefined || !Number.isFinite(input.anchorOffset)) return false;
  if (!Number.isFinite(input.topInset)) return false;
  return (
    input.anchorOffset + input.topInset > (input.threshold ?? LATEST_REPLY_ABOVE_VIEWPORT_THRESHOLD)
  );
}
