import { describe, expect, it } from "vite-plus/test";

import { nextPullRequestDiffHead, pullRequestFilesCount } from "./pullRequestFilesCount.ts";

describe("pullRequestFilesCount", () => {
  it("reports total PR count while paging, '+' when total is unknown or hidden, and loaded count once complete", () => {
    expect(pullRequestFilesCount(30, 301, true, false)).toEqual({ count: 301, hasMore: false });
    expect(pullRequestFilesCount(30, 45, true, false)).toEqual({ count: 45, hasMore: false });
    expect(pullRequestFilesCount(30, undefined, true, false)).toEqual({ count: 30, hasMore: true });
    expect(pullRequestFilesCount(30, 0, true, false)).toEqual({ count: 30, hasMore: true });
    expect(pullRequestFilesCount(24, 45, true, true)).toEqual({ count: 24, hasMore: true });
    expect(pullRequestFilesCount(24, 45, false, true)).toEqual({ count: 24, hasMore: false });
    expect(pullRequestFilesCount(0, 45, true, true)).toEqual({ count: 0, hasMore: true });
    expect(pullRequestFilesCount(46, 45, true, false)).toEqual({ count: 46, hasMore: true });
    expect(pullRequestFilesCount(1, 1, false, false)).toEqual({ count: 1, hasMore: false });
    // A completed diff keeps its loaded count even when PR metadata refreshed to a higher total.
    expect(pullRequestFilesCount(2, 3, false, false)).toEqual({ count: 2, hasMore: false });
    expect(pullRequestFilesCount(30, 35, false, false)).toEqual({ count: 30, hasMore: false });
  });

  it("keeps the reported unfiltered total while nothing has loaded or a slice is truncated", () => {
    expect(pullRequestFilesCount(0, 45, false, false, false)).toEqual({
      count: 45,
      hasMore: false,
    });
    expect(pullRequestFilesCount(0, 350, false, false, false)).toEqual({
      count: 350,
      hasMore: false,
    });
    expect(pullRequestFilesCount(0, 45, false, true, false)).toEqual({
      count: 0,
      hasMore: false,
    });
    expect(pullRequestFilesCount(0, undefined, false, false, false)).toEqual({
      count: 0,
      hasMore: false,
    });
    expect(pullRequestFilesCount(12, 45, true, false, true)).toEqual({
      count: 45,
      hasMore: false,
    });
    expect(pullRequestFilesCount(12, undefined, true, false, true)).toEqual({
      count: 12,
      hasMore: true,
    });
  });
});

describe("nextPullRequestDiffHead", () => {
  const pageA = { patch: "a" };
  const pageB = { patch: "b" };

  it("marks a retained page stale when detail arrives first, then clears stale on replacement", () => {
    const initial = { scopeKey: "pr1", result: pageA, sha: "a" };

    const detailFirst = nextPullRequestDiffHead(initial, "pr1", pageA, "b", true);
    expect(detailFirst).toEqual({ scopeKey: "pr1", result: pageA, sha: "a" });
    expect(Boolean(detailFirst.sha && detailFirst.sha !== "b")).toBe(true);

    const diffSecond = nextPullRequestDiffHead(detailFirst, "pr1", pageB, "b", true);
    expect(diffSecond).toEqual({ scopeKey: "pr1", result: pageB, sha: "b" });
    expect(Boolean(diffSecond.sha && diffSecond.sha !== "b")).toBe(false);
  });

  it("waits for settled detail when a replacement page arrives first during refresh", () => {
    const initial = { scopeKey: "pr1", result: pageA, sha: "a" };

    const diffFirst = nextPullRequestDiffHead(initial, "pr1", pageB, "a", false);
    expect(diffFirst).toEqual({ scopeKey: "pr1", result: pageB, sha: null });

    const detailSecond = nextPullRequestDiffHead(diffFirst, "pr1", pageB, "b", true);
    expect(detailSecond).toEqual({ scopeKey: "pr1", result: pageB, sha: "b" });
    expect(Boolean(detailSecond.sha && detailSecond.sha !== "b")).toBe(false);
  });

  it("keeps the stale guard for retained pages and resets on scope change", () => {
    const initial = { scopeKey: "pr1", result: pageA, sha: "a" };

    const refreshingDetail = nextPullRequestDiffHead(initial, "pr1", pageA, "a", false);
    expect(refreshingDetail).toBe(initial);

    const failedDetail = nextPullRequestDiffHead(
      { scopeKey: "pr1", result: pageB, sha: null },
      "pr1",
      pageB,
      "a",
      false,
    );
    expect(failedDetail.sha).toBeNull();

    const switched = nextPullRequestDiffHead(initial, "pr2", pageB, "a", false);
    expect(switched).toEqual({ scopeKey: "pr2", result: pageB, sha: null });
  });
});
