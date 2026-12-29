import type { LegendListRef } from "@legendapp/list/react-native";
import type { ThreadContentPresentation } from "./threadContentPresentation";

export interface ThreadWorkGroupScrollPosition {
  readonly rowId: string;
  readonly offsetWithinRow: number;
  readonly scrollOffset: number;
}

type ThreadFeedOpenStateEntry<AnchorId> =
  | {
      readonly type: "message";
      readonly message: { readonly id: AnchorId; readonly role: string };
    }
  | { readonly type: string };

function isUserMessageEntry<AnchorId>(entry: ThreadFeedOpenStateEntry<AnchorId>): entry is {
  readonly type: "message";
  readonly message: { readonly id: AnchorId; readonly role: string };
} {
  return entry.type === "message" && "message" in entry && entry.message.role === "user";
}

export function resolveThreadFeedOpenState<AnchorId>(input: {
  readonly contentPresentationKind: ThreadContentPresentation["kind"];
  readonly feedThreadKey: string;
  readonly landedListKey: string | null;
  readonly openAnchorMessageId: AnchorId | null | undefined;
  readonly feed: ReadonlyArray<ThreadFeedOpenStateEntry<AnchorId>>;
  readonly openAtLastUserMessage: boolean;
  readonly hasJumpToMessage: boolean;
}): {
  readonly landedListKey: string | null;
  readonly openAnchorMessageId: AnchorId | null | undefined;
  readonly settling: boolean;
} {
  // An already-ready empty thread has no history to position; settle it before the first message arrives.
  const isReadyEmpty = input.contentPresentationKind === "ready" && input.feed.length === 0;
  const landedListKey = isReadyEmpty ? input.feedThreadKey : input.landedListKey;
  let openAnchorMessageId = input.openAnchorMessageId;
  if (openAnchorMessageId === undefined) {
    if (isReadyEmpty) {
      openAnchorMessageId = null;
    } else if (input.feed.length > 0) {
      const lastUserMessage =
        input.openAtLastUserMessage && !input.hasJumpToMessage
          ? input.feed.findLast(isUserMessageEntry)
          : undefined;
      openAnchorMessageId = lastUserMessage ? lastUserMessage.message.id : null;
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
