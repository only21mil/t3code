import { describe, expect, it } from "vite-plus/test";
import {
  resolveThreadFeedOpenState,
  resolveThreadFeedReflowAnchor,
  resolveThreadFeedSubmissionAnchor,
} from "./thread-feed-scroll-position";

describe("resolveThreadFeedOpenState", () => {
  const userMessage = (id: string) => ({
    type: "message" as const,
    message: { id, role: "user" },
  });
  const assistantMessage = (id: string) => ({
    type: "message" as const,
    message: { id, role: "assistant" },
  });

  it("settles a confirmed empty thread so the first sent message never masks or jumps to openAnchor", () => {
    const emptyConfirmed = resolveThreadFeedOpenState<string>({
      canSettleEmpty: true,
      feedThreadKey: "env:thread-1",
      landedListKey: null,
      openAnchorMessageId: undefined,
      feed: [],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    expect(emptyConfirmed).toEqual({
      landedListKey: "env:thread-1",
      openAnchorMessageId: null,
      settling: false,
    });

    const afterFirstSend = resolveThreadFeedOpenState<string>({
      canSettleEmpty: true,
      feedThreadKey: "env:thread-1",
      landedListKey: emptyConfirmed.landedListKey,
      openAnchorMessageId: emptyConfirmed.openAnchorMessageId,
      feed: [userMessage("msg-1")],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    expect(afterFirstSend).toEqual({
      landedListKey: "env:thread-1",
      openAnchorMessageId: null,
      settling: false,
    });
  });

  it("keeps an unconfirmed cached empty thread unsettled so synced history still masks and anchors", () => {
    const cachedEmpty = resolveThreadFeedOpenState<string>({
      canSettleEmpty: false,
      feedThreadKey: "env:thread-2",
      landedListKey: null,
      openAnchorMessageId: undefined,
      feed: [],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    expect(cachedEmpty).toEqual({
      landedListKey: null,
      openAnchorMessageId: undefined,
      settling: false,
    });

    const syncedHistory = resolveThreadFeedOpenState<string>({
      canSettleEmpty: true,
      feedThreadKey: "env:thread-2",
      landedListKey: cachedEmpty.landedListKey,
      openAnchorMessageId: cachedEmpty.openAnchorMessageId,
      feed: [userMessage("u1"), assistantMessage("a1"), userMessage("u2"), assistantMessage("a2")],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    expect(syncedHistory).toEqual({
      landedListKey: null,
      openAnchorMessageId: "u2",
      settling: true,
    });
  });

  it("settles once a cached empty thread is confirmed live with no new history", () => {
    const cachedEmpty = resolveThreadFeedOpenState<string>({
      canSettleEmpty: false,
      feedThreadKey: "env:thread-3",
      landedListKey: null,
      openAnchorMessageId: undefined,
      feed: [],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    const confirmedEmpty = resolveThreadFeedOpenState<string>({
      canSettleEmpty: true,
      feedThreadKey: "env:thread-3",
      landedListKey: cachedEmpty.landedListKey,
      openAnchorMessageId: cachedEmpty.openAnchorMessageId,
      feed: [],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    expect(confirmedEmpty).toEqual({
      landedListKey: "env:thread-3",
      openAnchorMessageId: null,
      settling: false,
    });
  });
});

describe("resolveThreadFeedSubmissionAnchor", () => {
  it("anchors the first user message in a thread", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "first-message",
        hasStartedTurn: false,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBe("first-message");
  });

  // regression: #7897 stop pushing follow-up messages to the top
  it("does not anchor a thread that has already started a turn", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "second-message",
        hasStartedTurn: true,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 0,
      }),
    ).toBeNull();
  });
});

describe("resolveThreadFeedReflowAnchor", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const positions = [0, 100, 2100];
  const sizes = [100, 2000, 50];
  const state = {
    start: 0,
    end: 2,
    positionAtIndex: (index: number) => positions[index]!,
    sizeAtIndex: (index: number) => sizes[index]!,
  };

  // regression: #45206 width changes anchor the passage under the reading line, not a row's top
  it("anchors the reading line's place inside a long row whose top is off screen", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 1600)).toEqual({
      key: "b",
      ratio: 0.75,
      size: 2000,
    });
  });

  it("finds no anchor when the reading line is past the visible rows", () => {
    expect(resolveThreadFeedReflowAnchor(rows, state, 2150)).toBeUndefined();
  });
});
