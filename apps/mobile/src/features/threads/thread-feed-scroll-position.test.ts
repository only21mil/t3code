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

  it("settles a ready empty thread so the first sent message never masks or jumps to openAnchor", () => {
    const emptyReady = resolveThreadFeedOpenState<string>({
      contentPresentationKind: "ready",
      feedThreadKey: "env:thread-1",
      landedListKey: null,
      openAnchorMessageId: undefined,
      feed: [],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    expect(emptyReady).toEqual({
      landedListKey: "env:thread-1",
      openAnchorMessageId: null,
      settling: false,
    });

    const afterFirstSend = resolveThreadFeedOpenState<string>({
      contentPresentationKind: "ready",
      feedThreadKey: "env:thread-1",
      landedListKey: emptyReady.landedListKey,
      openAnchorMessageId: emptyReady.openAnchorMessageId,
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

  it("keeps settling and openAtLastUserMessage intact when a non-empty thread transitions loading -> ready", () => {
    const loading = resolveThreadFeedOpenState<string>({
      contentPresentationKind: "loading",
      feedThreadKey: "env:thread-2",
      landedListKey: null,
      openAnchorMessageId: undefined,
      feed: [],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    expect(loading).toEqual({
      landedListKey: null,
      openAnchorMessageId: undefined,
      settling: false,
    });

    const readyWithHistory = resolveThreadFeedOpenState<string>({
      contentPresentationKind: "ready",
      feedThreadKey: "env:thread-2",
      landedListKey: loading.landedListKey,
      openAnchorMessageId: loading.openAnchorMessageId,
      feed: [userMessage("u1"), assistantMessage("a1"), userMessage("u2"), assistantMessage("a2")],
      openAtLastUserMessage: true,
      hasJumpToMessage: false,
    });
    expect(readyWithHistory).toEqual({
      landedListKey: null,
      openAnchorMessageId: "u2",
      settling: true,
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
