import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  applyPullRequestDiffReload,
  createPullRequestDiffHead,
  isPullRequestDiffStale,
  reloadPullRequestDiffQueries,
  syncPullRequestDiffHead,
} from "./pullRequestDiffHead.ts";

describe("pullRequestDiffHead state transitions", () => {
  it("pins initial head SHA, detects stale background updates, and resets on scope change", () => {
    const initial = createPullRequestDiffHead("pr-1", undefined);
    expect(initial).toEqual({ scopeKey: "pr-1", sha: null, unsynced: false });

    const adopted = syncPullRequestDiffHead(initial, "pr-1", "shaA");
    expect(adopted).toEqual({ scopeKey: "pr-1", sha: "shaA", unsynced: false });
    expect(isPullRequestDiffStale(adopted, "shaA")).toBe(false);

    // Background detail update to shaB does not move diffHead; it marks the diff stale.
    expect(syncPullRequestDiffHead(adopted, "pr-1", "shaB")).toBe(adopted);
    expect(isPullRequestDiffStale(adopted, "shaB")).toBe(true);

    // Switching PR scopes resets to the new scope's head SHA.
    const switched = syncPullRequestDiffHead(adopted, "pr-2", "shaX");
    expect(switched).toEqual({ scopeKey: "pr-2", sha: "shaX", unsynced: false });
  });

  it("advances head SHA only when both diff and detail reload succeed for the same scope", () => {
    const pinned = createPullRequestDiffHead("pr-1", "shaA");

    // Normal reload after push shaA -> shaB.
    const reloaded = applyPullRequestDiffReload(pinned, "pr-1", {
      diffSucceeded: true,
      detailSucceeded: true,
      detailHeadSha: "shaB",
    });
    expect(reloaded).toEqual({ scopeKey: "pr-1", sha: "shaB", unsynced: false });
    expect(isPullRequestDiffStale(reloaded, "shaB")).toBe(false);

    // Reload when diff fails leaves diffHead pinned to shaA so stale detection remains active.
    const diffFailed = applyPullRequestDiffReload(pinned, "pr-1", {
      diffSucceeded: false,
      detailSucceeded: true,
      detailHeadSha: "shaB",
    });
    expect(diffFailed).toBe(pinned);
    expect(isPullRequestDiffStale(diffFailed, "shaB")).toBe(true);

    // Reload when diff succeeds but detail fails marks the head unsynced without adopting a stale SHA.
    const detailFailed = applyPullRequestDiffReload(pinned, "pr-1", {
      diffSucceeded: true,
      detailSucceeded: false,
      detailHeadSha: null,
    });
    expect(detailFailed).toEqual({ scopeKey: "pr-1", sha: "shaA", unsynced: true });

    // An unsynced null head must not silently adopt a later background detail SHA without reloading.
    const unsyncedNull = applyPullRequestDiffReload(
      createPullRequestDiffHead("pr-1", null),
      "pr-1",
      {
        diffSucceeded: true,
        detailSucceeded: false,
        detailHeadSha: null,
      },
    );
    expect(unsyncedNull).toEqual({ scopeKey: "pr-1", sha: null, unsynced: true });
    expect(syncPullRequestDiffHead(unsyncedNull, "pr-1", "shaC")).toBe(unsyncedNull);

    // A later clean reload clears unsynced and pins the new head.
    const recovered = applyPullRequestDiffReload(detailFailed, "pr-1", {
      diffSucceeded: true,
      detailSucceeded: true,
      detailHeadSha: "shaB",
    });
    expect(recovered).toEqual({ scopeKey: "pr-1", sha: "shaB", unsynced: false });

    // Settlement from an older PR scope is ignored.
    expect(
      applyPullRequestDiffReload(reloaded, "pr-other", {
        diffSucceeded: true,
        detailSucceeded: true,
        detailHeadSha: "shaZ",
      }),
    ).toBe(reloaded);
  });
});

class TestDetailError extends Schema.TaggedError<TestDetailError>()("TestDetailError", {}) {}

describe("reloadPullRequestDiffQueries", () => {
  it("invalidates before refreshing detail and supersedes a pre-invalidate in-flight detail read", async () => {
    const registry = AtomRegistry.make();
    const events: string[] = [];
    let invalidated = false;
    const detailRequests: Array<{
      readonly postInvalidate: boolean;
      resolve: (detail: { readonly headSha: string }) => void;
    }> = [];

    const detailAtom = Atom.make(() =>
      Effect.promise(
        () =>
          new Promise<{ readonly headSha: string }>((resolve) => {
            events.push(invalidated ? "detail:post-invalidate" : "detail:pre-invalidate");
            detailRequests.push({ postInvalidate: invalidated, resolve });
          }),
      ),
    ).pipe(Atom.keepAlive);

    const release = registry.mount(detailAtom);
    // Start a pre-invalidate detail read (e.g., background poll) that is still in flight.
    expect(detailRequests).toHaveLength(1);
    expect(detailRequests[0]?.postInvalidate).toBe(false);

    const reloadPromise = reloadPullRequestDiffQueries({
      registry,
      invalidate: async () => {
        events.push("invalidate");
        invalidated = true;
      },
      detailAtom,
      refreshDiff: async () => {
        events.push("diff");
        return true;
      },
      refreshExtra: () => {
        events.push("extra");
      },
    });

    // Wait for invalidate to finish and the post-invalidate detail request to start.
    await Promise.resolve();
    await Promise.resolve();
    expect(detailRequests).toHaveLength(2);
    expect(detailRequests[1]?.postInvalidate).toBe(true);

    // Even if the older pre-invalidate read resolves with shaA first, reload awaits the fresh shaB read.
    detailRequests[0]!.resolve({ headSha: "shaA" });
    detailRequests[1]!.resolve({ headSha: "shaB" });

    const outcome = await reloadPromise;
    expect(outcome).toEqual({
      diffSucceeded: true,
      detailSucceeded: true,
      detailHeadSha: "shaB",
    });
    expect(events).toEqual([
      "detail:pre-invalidate",
      "invalidate",
      "extra",
      "diff",
      "detail:post-invalidate",
    ]);

    release();
    registry.dispose();
  });

  it("still refreshes detail and diff when invalidate fails and reports partial failures accurately", async () => {
    const registry = AtomRegistry.make();
    let failDetail = true;
    const detailAtom = Atom.make(() =>
      failDetail ? Effect.fail(new TestDetailError()) : Effect.succeed({ headSha: "shaB" }),
    ).pipe(Atom.keepAlive);

    const detailFailed = await reloadPullRequestDiffQueries({
      registry,
      invalidate: async () => {
        throw new Error("offline");
      },
      detailAtom,
      refreshDiff: async () => true,
    });
    expect(detailFailed).toEqual({
      diffSucceeded: true,
      detailSucceeded: false,
      detailHeadSha: null,
    });

    failDetail = false;
    const diffFailed = await reloadPullRequestDiffQueries({
      registry,
      invalidate: async () => undefined,
      detailAtom,
      refreshDiff: async () => false,
    });
    expect(diffFailed).toEqual({
      diffSucceeded: false,
      detailSucceeded: true,
      detailHeadSha: "shaB",
    });

    registry.dispose();
  });
});
