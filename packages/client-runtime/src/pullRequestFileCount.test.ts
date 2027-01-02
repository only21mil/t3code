import { describe, expect, it } from "vite-plus/test";
import { pullRequestChangedFilesCount } from "./pullRequestFileCount.ts";

describe("pullRequestChangedFilesCount", () => {
  it("distinguishes loaded files from the reported total while paging", () => {
    expect(pullRequestChangedFilesCount(30, 310, true)).toEqual({
      kind: "total",
      loaded: 30,
      total: 310,
    });
    expect(pullRequestChangedFilesCount(60, 310, true)).toEqual({
      kind: "total",
      loaded: 60,
      total: 310,
    });
    expect(pullRequestChangedFilesCount(300, 310, false)).toEqual({
      kind: "total",
      loaded: 300,
      total: 310,
    });
    expect(pullRequestChangedFilesCount(5, 5, false)).toEqual({
      kind: "total",
      loaded: 5,
      total: 5,
    });
  });

  it("handles missing totals, stale totals, and full final pages with empty continuations", () => {
    expect(pullRequestChangedFilesCount(30, undefined, true)).toEqual({
      kind: "at-least",
      loaded: 30,
    });
    expect(pullRequestChangedFilesCount(30, undefined, false)).toEqual({
      kind: "total",
      loaded: 30,
      total: 30,
    });
    expect(pullRequestChangedFilesCount(30, 25, true)).toEqual({
      kind: "at-least",
      loaded: 30,
    });
    expect(pullRequestChangedFilesCount(30, 25, false)).toEqual({
      kind: "total",
      loaded: 30,
      total: 30,
    });
    expect(pullRequestChangedFilesCount(30, 30, true)).toEqual({
      kind: "total",
      loaded: 30,
      total: 30,
    });
    expect(pullRequestChangedFilesCount(30, 30, false)).toEqual({
      kind: "total",
      loaded: 30,
      total: 30,
    });
  });
});
