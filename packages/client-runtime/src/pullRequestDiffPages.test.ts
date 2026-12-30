import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  advancePullRequestDiffPagination,
  initialPullRequestDiffPaginationState,
  isPullRequestDiffContinuationStale,
  reconcilePullRequestDiffPagination,
  refreshStalePullRequestDiffContinuation,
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

  it("flags cached continuations as stale across remounts when page one refreshed, while keeping warm cache hits", () => {
    const key = "pr:4";
    const p1v1 = page("a.ts", "2", "v1");
    const p2v1 = page("b.ts", null, "v1");
    const p1v2 = page("a.ts", "2", "v2");

    // Visit 1 loads page 1 and page 2 within the same millisecond.
    const firstV1 = AsyncResult.success(p1v1, { timestamp: 1_000 });
    const secondV1 = AsyncResult.success(p2v1, { timestamp: 1_000 });
    let visit1 = initialPullRequestDiffPaginationState(key);
    visit1 = reconcilePullRequestDiffPagination(visit1, {
      key,
      firstPage: firstV1,
      currentPage: firstV1,
    }).state;
    visit1 = advancePullRequestDiffPagination(visit1, "2");
    visit1 = reconcilePullRequestDiffPagination(visit1, {
      key,
      firstPage: firstV1,
      currentPage: secondV1,
    }).state;

    // Remount without any refresh: cached page 2 is still paired with firstV1 -> cache hit.
    expect(isPullRequestDiffContinuationStale(firstV1, secondV1, false)).toBe(false);

    // Cross-screen refresh updates page 1 (same ms OR later ms) before visit 2 mounts.
    const firstV2SameMs = AsyncResult.success(p1v2, { timestamp: 1_000 });
    const firstV2Later = AsyncResult.success(p1v1, { timestamp: 65_000 });
    expect(isPullRequestDiffContinuationStale(firstV2SameMs, secondV1, false)).toBe(true);
    expect(isPullRequestDiffContinuationStale(firstV2Later, secondV1, false)).toBe(true);

    // Registry helper refreshes warm stale atoms and skips cold atoms.
    const registry = AtomRegistry.make();
    try {
      let page2Version = "v1";
      let reads = 0;
      const page2Atom = Atom.make(() => {
        reads += 1;
        return page2Version === "v1" ? secondV1 : AsyncResult.success(page("b.ts", null, "v2"));
      }).pipe(Atom.keepAlive);
      const coldAtom = Atom.make(() => AsyncResult.success(page("c.ts", null, "v1")));

      expect(refreshStalePullRequestDiffContinuation(registry, firstV2SameMs, coldAtom, true)).toBe(
        false,
      );
      expect(registry.get(page2Atom)).toBe(secondV1);
      expect(reads).toBe(1);
      expect(refreshStalePullRequestDiffContinuation(registry, firstV1, page2Atom, false)).toBe(
        false,
      );
      expect(reads).toBe(1);

      page2Version = "v2";
      expect(
        refreshStalePullRequestDiffContinuation(registry, firstV2SameMs, page2Atom, false),
      ).toBe(true);
      const refreshed = registry.get(page2Atom);
      expect(reads).toBe(2);
      expect(refreshed._tag === "Success" && refreshed.value.patch).toContain("+v2");
    } finally {
      registry.dispose();
    }
  });

  it("marks continuations stale when page one refreshes with identical content on the same mount", () => {
    const key = "pr:5";
    const p1 = page("a.ts", "2", "v1");
    const p2 = page("b.ts", null, "v1");
    const firstAt0 = AsyncResult.success(p1, { timestamp: 0 });
    const secondAt45s = AsyncResult.success(p2, { timestamp: 45_000 });
    const firstAt65s = AsyncResult.success(p1, { timestamp: 65_000 });

    let state = initialPullRequestDiffPaginationState(key);
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstAt0,
      currentPage: firstAt0,
    }).state;
    expect(state.staleContinuations).toBe(false);

    const afterEqualRefresh = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstAt65s,
      currentPage: firstAt65s,
    });
    expect(afterEqualRefresh.state.staleContinuations).toBe(true);
    expect(isPullRequestDiffContinuationStale(firstAt65s, secondAt45s, false)).toBe(true);
  });

  it("restarts on intermediate continuation changes or unobserved continuations during refresh", () => {
    const key = "pr:6";
    const p1 = page("a.ts", "2", "v1");
    const p2v1 = page("b.ts", "3", "v1");
    const p2v2 = page("b.ts", "3", "v2");
    const p3 = page("c.ts", null, "v1");
    const firstV1 = AsyncResult.success(p1, { timestamp: 1_000 });
    const secondV1 = AsyncResult.success(p2v1, { timestamp: 1_010 });
    const thirdV1 = AsyncResult.success(p3, { timestamp: 1_020 });

    let state = initialPullRequestDiffPaginationState(key);
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstV1,
      currentPage: firstV1,
    }).state;
    state = advancePullRequestDiffPagination(state, "2");
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstV1,
      currentPage: secondV1,
    }).state;
    state = advancePullRequestDiffPagination(state, "3");
    state = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstV1,
      currentPage: thirdV1,
      intermediatePages: [{ cursor: "2", result: secondV1 }],
    }).state;
    expect(state.pages).toHaveLength(3);

    // Unchanged 3-page background refresh keeps all 3 pages mounted.
    const firstV2 = AsyncResult.success(p1, { timestamp: 2_000 });
    const secondV2Same = AsyncResult.success(p2v1, { timestamp: 2_010 });
    const thirdV2Same = AsyncResult.success(p3, { timestamp: 2_020 });
    const kept = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstV2,
      currentPage: thirdV2Same,
      intermediatePages: [{ cursor: "2", result: secondV2Same }],
    });
    expect(kept.state.cursor).toBe("3");
    expect(kept.state.pages).toHaveLength(3);

    // Changing only intermediate page 2 restarts to page 1 so stale page 2 is never retained.
    const secondV2Changed = AsyncResult.success(p2v2, { timestamp: 2_010 });
    const changedMiddle = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstV2,
      currentPage: thirdV2Same,
      intermediatePages: [{ cursor: "2", result: secondV2Changed }],
    });
    expect(changedMiddle.state.cursor).toBeNull();
    expect(changedMiddle.state.pages.map((entry) => entry.result)).toEqual([p1]);
    expect(changedMiddle.state.staleContinuations).toBe(true);

    // If intermediate page 2 is NOT observed when page 1 refreshes, restart instead of keeping unverified page 2.
    const unobservedMiddle = reconcilePullRequestDiffPagination(state, {
      key,
      firstPage: firstV2,
      currentPage: thirdV2Same,
    });
    expect(unobservedMiddle.state.cursor).toBeNull();
    expect(unobservedMiddle.state.pages.map((entry) => entry.result)).toEqual([p1]);
    expect(unobservedMiddle.state.staleContinuations).toBe(true);
  });

  it("refreshes waiting or unpaired continuations and interrupts idle-TTL fibers without double-fetching", async () => {
    const firstV2 = AsyncResult.success(page("a.ts", "2", "v2"), { timestamp: 2_000 });
    const waitingInitial = AsyncResult.initial<PullRequestDiffResult, unknown>(true);
    const waitingSuccess = AsyncResult.success(page("b.ts", null, "v1"), {
      timestamp: 1_000,
      waiting: true,
    });
    const orphanedLater = AsyncResult.success(page("b.ts", null, "v1"), { timestamp: 2_500 });

    expect(isPullRequestDiffContinuationStale(firstV2, waitingInitial, true)).toBe(true);
    expect(isPullRequestDiffContinuationStale(firstV2, waitingInitial, false)).toBe(true);
    expect(isPullRequestDiffContinuationStale(firstV2, waitingSuccess, true)).toBe(true);
    expect(isPullRequestDiffContinuationStale(firstV2, waitingSuccess, false)).toBe(true);
    expect(isPullRequestDiffContinuationStale(firstV2, orphanedLater, false)).toBe(true);

    const registry = AtomRegistry.make();
    try {
      const requests: Array<{
        readonly id: number;
        readonly resolve: (value: PullRequestDiffResult) => void;
      }> = [];
      const interrupted: Array<number> = [];
      let nextId = 0;

      const cacheAtom = Atom.make(() => {
        const id = ++nextId;
        return Effect.callback<PullRequestDiffResult>((resume) => {
          requests.push({ id, resolve: (value) => resume(Effect.succeed(value)) });
          return Effect.sync(() => {
            interrupted.push(id);
          });
        });
      }).pipe(Atom.setIdleTTL(60_000));
      const wrappedAtom = Atom.transform(cacheAtom, (get) => get(cacheAtom), {
        initialValueTarget: cacheAtom,
      });

      // Start loading page 2 then unmount while the idle-TTL cache keeps request 1 in flight.
      const unsub1 = registry.subscribe(wrappedAtom, () => {}, { immediate: true });
      expect(requests).toHaveLength(1);
      unsub1();
      await Promise.resolve();

      // Refreshing must interrupt the in-flight old-head fiber without building a second request yet.
      expect(refreshStalePullRequestDiffContinuation(registry, firstV2, wrappedAtom, true)).toBe(
        true,
      );
      expect(interrupted).toEqual([1]);
      expect(requests).toHaveLength(1);

      // Calling again while already stale must not build or double-fetch.
      expect(refreshStalePullRequestDiffContinuation(registry, firstV2, wrappedAtom, true)).toBe(
        false,
      );
      expect(requests).toHaveLength(1);

      // Subscribing starts exactly one fresh request; resolving the old request is ignored.
      const unsub2 = registry.subscribe(wrappedAtom, () => {}, { immediate: true });
      expect(requests).toHaveLength(2);
      requests[0]!.resolve(page("b.ts", null, "v1"));
      await Promise.resolve();
      expect(registry.get(wrappedAtom).waiting).toBe(true);

      requests[1]!.resolve(page("b.ts", null, "v2"));
      await Promise.resolve();
      const settled = registry.get(wrappedAtom);
      expect(settled._tag === "Success" && settled.value.patch).toContain("+v2");
      unsub2();
    } finally {
      registry.dispose();
    }
  });
});
