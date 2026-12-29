import type { LegendListRef } from "@legendapp/list/react-native";

export interface ThreadWorkGroupScrollPosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
}

export function resolveThreadFeedOpenState<AnchorId>(input: {
  readonly canSettleEmpty: boolean;
  readonly feedThreadKey: string;
  readonly landedListKey: string | null;
  readonly openAnchorMessageId: AnchorId | null | undefined;
  readonly feed: ReadonlyArray<{
    readonly type: string;
    readonly message?: { readonly id: AnchorId; readonly role: string };
  }>;
  readonly openAtLastUserMessage: boolean;
  readonly hasJumpToMessage: boolean;
}): {
  readonly landedListKey: string | null;
  readonly openAnchorMessageId: AnchorId | null | undefined;
  readonly settling: boolean;
} {
  // Only a confirmed empty feed has no history to position; settle it before the first message arrives.
  const isConfirmedEmpty = input.canSettleEmpty && input.feed.length === 0;
  const landedListKey = isConfirmedEmpty ? input.feedThreadKey : input.landedListKey;
  let openAnchorMessageId = input.openAnchorMessageId;
  if (openAnchorMessageId === undefined) {
    if (isConfirmedEmpty) {
      openAnchorMessageId = null;
    } else if (input.feed.length > 0) {
      const lastUserMessage =
        input.openAtLastUserMessage && !input.hasJumpToMessage
          ? input.feed.findLast(
              (entry) => entry.type === "message" && entry.message?.role === "user",
            )
          : undefined;
      openAnchorMessageId = lastUserMessage?.message?.id ?? null;
    }
  }
  if (input.hasJumpToMessage && openAnchorMessageId) {
    openAnchorMessageId = null;
  }
  return {
    landedListKey,
    openAnchorMessageId,
    settling: input.feed.length > 0 && landedListKey !== input.feedThreadKey,
  };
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

export interface ThreadFeedReflowAnchor {
  readonly key: string;
  /** How far into the row the reading line falls, as a fraction of its height. */
  readonly ratio: number;
  readonly size: number;
}

/** The visible row under the reading line (in item positions) and the line's place in it. */
export function resolveThreadFeedReflowAnchor(
  rows: ReadonlyArray<{ readonly id: string }>,
  state: Pick<
    ReturnType<LegendListRef["getState"]>,
    "start" | "end" | "positionAtIndex" | "sizeAtIndex"
  >,
  readingLine: number,
): ThreadFeedReflowAnchor | undefined {
  for (let index = state.start; index <= state.end; index++) {
    const row = rows[index];
    const position = state.positionAtIndex(index);
    const size = state.sizeAtIndex(index);
    if (!row || position === undefined || !size) continue;
    if (readingLine >= position && readingLine < position + size) {
      return { key: row.id, ratio: (readingLine - position) / size, size };
    }
  }
  return undefined;
}
