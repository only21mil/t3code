import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  advancePullRequestDiffPagination,
  initialPullRequestDiffPaginationState,
  reconcilePullRequestDiffPagination,
  reloadPullRequestDiffPagination,
  retainPullRequestDiffPage,
} from "./pullRequestDiffPages.ts";

function page(path: string, nextCursor: string | null = null, added = "v1"): PullRequestDiffResult {
  return {
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${added}\n`,
    truncated: false,
    nextCursor,
  };
}

describe("pullRequestDiffPages", () => {
  it("ignores waiting continuation pages and marks continuations stale across reloads", () => {
    const key = "pr:1";
    const p1v1 = page("a.ts", "2", "v1");
    const p2v1 = page("b.ts", null, "v1");
    const p1v2 = page("a.ts", "2", "v2");
    const p2v2 = page("b.ts", null, "v2");

    let state = initialPullRequestDiffPaginationState(key);
    const firstSettled = AsyncResult.success(p1v1);
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstSettled,
      currentPage: firstSettled,
    }).state;
    expect(state.staleContinuations).toBe(false);

    state = advancePullRequestDiffPagination(state, "2");
    const secondSettled = AsyncResult.success(p2v1);
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstSettled,
      currentPage: secondSettled,
    }).state;
    expect(state.pages).toHaveLength(2);

    // Reload resets to page 1 and marks continuations stale while guarding against premature loadMore.
    state = reloadPullRequestDiffPagination(key, firstSettled);
    const beforeRefetchStarts = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstSettled,
      currentPage: firstSettled,
    });
    expect(beforeRefetchStarts.reloadStarting).toBe(true);
    expect(beforeRefetchStarts.state.staleContinuations).toBe(true);

    // New page 1 settles.
    const firstNew = AsyncResult.success(p1v2);
    const afterPage1 = reconcilePullRequestDiffPagination(beforeRefetchStarts.state, {
      key,
      firstPage: firstNew,
      currentPage: firstNew,
    });
    expect(afterPage1.reloadStarting).toBe(false);
    expect(afterPage1.nextCursor).toBe("2");
    expect(afterPage1.state.staleContinuations).toBe(true);

    // Advancing to cursor "2" while page 2 is still waiting must NOT retain stale cached p2v1.
    state = advancePullRequestDiffPagination(afterPage1.state, "2");
    const waitingStalePage2 = AsyncResult.success(p2v1, { waiting: true });
    const whileWaiting = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstNew,
      currentPage: waitingStalePage2,
    });
    expect(whileWaiting.state.pages).toHaveLength(1);
    expect(whileWaiting.state.pages[0]?.result).toBe(p1v2);

    // Once fresh page 2 settles, it appends cleanly alongside new page 1.
    const secondNew = AsyncResult.success(p2v2);
    const afterPage2 = reconcilePullRequestDiffPagination(whileWaiting.state, {
      key,
      firstPage: firstNew,
      currentPage: secondNew,
    });
    expect(afterPage2.state.pages.map((entry) => entry.result)).toEqual([p1v2, p2v2]);
  });

  it("restarts from page one when page one or a continuation changes on reconnect", () => {
    const key = "pr:2";
    const p1Old = page("a.ts", "2", "before");
    const p2Old = page("b.ts", null, "before");
    const p1New = page("a.ts", "2", "after");
    const p2New = page("b.ts", null, "after");

    let state = initialPullRequestDiffPaginationState(key);
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: AsyncResult.success(p1Old),
      currentPage: AsyncResult.success(p1Old),
    }).state;
    state = advancePullRequestDiffPagination(state, "2");
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: AsyncResult.success(p1Old),
      currentPage: AsyncResult.success(p2Old),
    }).state;

    // Case A: page 2 settles with a newer revision while page 1 is still waiting -> drops page 2 and restarts.
    const restartedByPage2 = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: AsyncResult.success(p1Old, { waiting: true }),
      currentPage: AsyncResult.success(p2New),
    });
    expect(restartedByPage2.state.cursor).toBeNull();
    expect(restartedByPage2.state.pages.map((entry) => entry.result)).toEqual([p1Old]);
    expect(restartedByPage2.state.staleContinuations).toBe(true);

    // Case B: page 1 settles with a newer revision while on page 2 -> swaps to new page 1 and restarts.
    const restartedByPage1 = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: AsyncResult.success(p1New),
      currentPage: AsyncResult.success(p2Old, { waiting: true }),
    });
    expect(restartedByPage1.state.cursor).toBeNull();
    expect(restartedByPage1.state.pages.map((entry) => entry.result)).toEqual([p1New]);
    expect(restartedByPage1.state.staleContinuations).toBe(true);
  });

  it("marks continuations stale if page one changes externally while cursor is null", () => {
    const key = "pr:3";
    const p1Old = page("a.ts", "2", "v1");
    const p1New = page("a.ts", "2", "v2");

    let state = initialPullRequestDiffPaginationState(key);
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: AsyncResult.success(p1Old),
      currentPage: AsyncResult.success(p1Old),
    }).state;
    expect(state.staleContinuations).toBe(false);

    const updated = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: AsyncResult.success(p1New),
      currentPage: AsyncResult.success(p1New),
    });
    expect(updated.state.staleContinuations).toBe(true);
    expect(updated.state.pages.map((entry) => entry.result)).toEqual([p1New]);
  });

  it("preserves page array identity when an identical page arrives and trims later pages on change", () => {
    const p1 = page("a.ts", "2", "v1");
    const p2 = page("b.ts", null, "v1");
    const loaded = retainPullRequestDiffPage(retainPullRequestDiffPage([], null, p1), "2", p2);
    expect(retainPullRequestDiffPage(loaded, null, { ...p1 })).toBe(loaded);
    const updated = retainPullRequestDiffPage(loaded, null, page("a.ts", "2", "v2"));
    expect(updated).toHaveLength(1);
    expect(updated[0]?.result.patch).toContain("+v2");
  });
});
