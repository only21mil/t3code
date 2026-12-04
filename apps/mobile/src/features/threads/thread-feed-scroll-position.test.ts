import { describe, expect, it } from "vite-plus/test";
import {
  isFeedRowAboveViewport,
  resolveLatestReplyStartRowId,
  resolveThreadFeedSubmissionAnchor,
  resolveThreadWorkGroupInitialScroll,
} from "./thread-feed-scroll-position";

describe("tool-group scroll restoration", () => {
  const position = {
    rowId: "read-output",
    offsetWithinRow: 80,
    scrollOffset: 600,
  };

  it("restores the visible row and its detail offset rather than stale absolute pixels", () => {
    const before = [{ id: "first" }, { id: "read-output" }, { id: "last" }];
    const after = [{ id: "older" }, ...before];
    expect(resolveThreadWorkGroupInitialScroll(before, position)).toEqual({
      index: 1,
      viewOffset: -80,
    });
    expect(resolveThreadWorkGroupInitialScroll(after, position)).toEqual({
      index: 2,
      viewOffset: -80,
    });
  });
});

describe("resolveThreadFeedSubmissionAnchor", () => {
  it("keeps an offline first message at the end", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: null,
        submittedMessageId: "offline-first",
        hasStartedTurn: false,
        hasUserMessage: false,
        queuedMessageCount: 0,
        deliveryDeferred: true,
      }),
    ).toBeNull();
  });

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

  it("preserves the first-message anchor when another message is queued", () => {
    expect(
      resolveThreadFeedSubmissionAnchor({
        currentAnchorMessageId: "first-message",
        submittedMessageId: "second-message",
        hasStartedTurn: false,
        hasUserMessage: false,
        deliveryDeferred: false,
        queuedMessageCount: 1,
      }),
    ).toBe("first-message");
  });

  it("keeps the first message's anchor, not the follow-up's, after a user message appears", () => {
    const followUp = {
      submittedMessageId: "second-message",
      hasStartedTurn: true,
      hasUserMessage: true,
      deliveryDeferred: false,
      queuedMessageCount: 0,
    };
    expect(
      resolveThreadFeedSubmissionAnchor({ ...followUp, currentAnchorMessageId: "first-message" }),
    ).toBe("first-message");
    expect(
      resolveThreadFeedSubmissionAnchor({ ...followUp, currentAnchorMessageId: null }),
    ).toBeNull();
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

describe("resolveLatestReplyStartRowId", () => {
  const msg = (id: string, role: "user" | "assistant" | "system") => ({
    id,
    type: "message" as const,
    message: { role },
  });

  it("picks the last assistant message of the latest turn", () => {
    const entries = [
      msg("u1", "user"),
      msg("a1", "assistant"),
      msg("u2", "user"),
      { id: "fold-2", type: "run-fold" },
      msg("a2-progress", "assistant"),
      msg("a2-final", "assistant"),
    ];
    expect(resolveLatestReplyStartRowId(entries)).toBe("a2-final");
  });

  it("returns null when no assistant reply exists in the latest turn yet", () => {
    const entries = [
      msg("u1", "user"),
      msg("a1", "assistant"),
      msg("u2", "user"),
      { id: "fold-2", type: "run-fold" },
    ];
    expect(resolveLatestReplyStartRowId(entries)).toBeNull();
  });

  it("picks the latest assistant message when earlier user messages are unloaded", () => {
    const entries = [msg("a1", "assistant"), msg("a2", "assistant")];
    expect(resolveLatestReplyStartRowId(entries)).toBe("a2");
  });

  it("returns null when the feed has no assistant messages", () => {
    expect(resolveLatestReplyStartRowId([{ id: "fold-1", type: "run-fold" }])).toBeNull();
    expect(resolveLatestReplyStartRowId([])).toBeNull();
  });
});

describe("isFeedRowAboveViewport", () => {
  it("returns true only once the target row top is above the visible top past the threshold", () => {
    expect(isFeedRowAboveViewport({ anchorOffset: undefined, topInset: 96 })).toBe(false);
    expect(isFeedRowAboveViewport({ anchorOffset: -108, topInset: 96 })).toBe(false);
    expect(isFeedRowAboveViewport({ anchorOffset: -72, topInset: 96 })).toBe(false);
    expect(isFeedRowAboveViewport({ anchorOffset: -71, topInset: 96 })).toBe(true);
    expect(isFeedRowAboveViewport({ anchorOffset: 400, topInset: 100 })).toBe(true);
  });
});
