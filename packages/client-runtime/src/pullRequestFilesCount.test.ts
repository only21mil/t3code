import { describe, expect, it } from "vite-plus/test";

import { pullRequestFilesCount } from "./pullRequestFilesCount.ts";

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
});
