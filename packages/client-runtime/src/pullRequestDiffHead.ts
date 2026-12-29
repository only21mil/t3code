import { executeAtomQuery } from "./state/runtime.ts";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface PullRequestDiffHeadState {
  readonly scopeKey: string;
  readonly sha: string | null;
  /**
   * True after a diff reload loaded new rows while PR detail failed to refresh, so the displayed
   * diff may belong to a newer head than `sha` and must not anchor line comments until synced.
   */
  readonly unsynced: boolean;
}

export interface PullRequestDiffReloadOutcome {
  readonly diffSucceeded: boolean;
  readonly detailSucceeded: boolean;
  readonly detailHeadSha: string | null | undefined;
}

export interface PullRequestDiffReloadResult {
  readonly diffSucceeded: boolean;
  readonly detailSucceeded: boolean;
  readonly detailHeadSha: string | null;
}

export function createPullRequestDiffHead(
  scopeKey: string,
  detailHeadSha: string | null | undefined,
): PullRequestDiffHeadState {
  return { scopeKey, sha: detailHeadSha ?? null, unsynced: false };
}

/**
 * Reconciles the pinned diff head during render when the PR scope changes or the initial head SHA
 * first arrives. Once a head SHA is pinned for a scope, later background detail updates do not
 * advance `sha` so the screen flags the diff as stale instead of silently anchoring old rows to a
 * newer commit.
 */
export function syncPullRequestDiffHead(
  current: PullRequestDiffHeadState,
  scopeKey: string,
  detailHeadSha: string | null | undefined,
): PullRequestDiffHeadState {
  if (current.scopeKey !== scopeKey) {
    return createPullRequestDiffHead(scopeKey, detailHeadSha);
  }
  if (current.sha === null && !current.unsynced && detailHeadSha) {
    return { scopeKey, sha: detailHeadSha, unsynced: false };
  }
  return current;
}

export function isPullRequestDiffStale(
  diffHead: PullRequestDiffHeadState,
  detailHeadSha: string | null | undefined,
): boolean {
  return Boolean(diffHead.sha && detailHeadSha && diffHead.sha !== detailHeadSha);
}

/**
 * Applies the settled outcome of an explicit PR diff reload: advances `sha` only when both diff
 * and detail succeed, marks `unsynced` if diff changed without detail, and keeps `sha` on diff failure.
 */
export function applyPullRequestDiffReload(
  current: PullRequestDiffHeadState,
  scopeKey: string,
  outcome: PullRequestDiffReloadOutcome,
): PullRequestDiffHeadState {
  if (current.scopeKey !== scopeKey) return current;
  if (!outcome.diffSucceeded) return current;
  if (outcome.detailSucceeded) {
    return { scopeKey, sha: outcome.detailHeadSha ?? null, unsynced: false };
  }
  return current.unsynced ? current : { ...current, unsynced: true };
}

/**
 * Mounts an atom, unconditionally restarts it (superseding any pre-invalidate in-flight read),
 * and resolves once the new read settles. When `readVersionAtom` is supplied, `live` is true only
 * if a server answer advanced that version (filtering out offline persistence readbacks).
 */
export async function refreshAtomQuery<A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  options?: {
    readonly readVersionAtom?: Atom.Atom<number>;
  },
) {
  const release = registry.mount(atom);
  const releaseVersion = options?.readVersionAtom
    ? registry.mount(options.readVersionAtom)
    : undefined;
  try {
    const versionBefore = options?.readVersionAtom
      ? registry.get(options.readVersionAtom)
      : undefined;
    registry.refresh(atom);
    const result = await executeAtomQuery(registry, atom, {
      reportFailure: false,
      reportDefect: false,
    });
    const live =
      result._tag === "Success" &&
      !result.waiting &&
      (options?.readVersionAtom === undefined ||
        registry.get(options.readVersionAtom) > versionBefore!);
    return { result, live } as const;
  } finally {
    releaseVersion?.();
    release();
  }
}

/**
 * Invalidates the host cache for a pull request, then refreshes detail, diff, and any companion
 * queries (activity, viewed files), settling once both detail and diff have answered live.
 * Stops without advancing state when invalidation fails so offline persistence caches or
 * uninvalidated server stale-diff snapshots cannot be mistaken for a fresh reload.
 */
export async function reloadPullRequestDiffQueries<
  Detail extends { readonly headSha?: string | undefined },
>(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly invalidate: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly detailAtom: Atom.Atom<AsyncResult.AsyncResult<Detail, unknown>>;
  readonly detailReadVersionAtom?: Atom.Atom<number>;
  readonly refreshDiff: () => Promise<boolean>;
  readonly refreshExtra?: () => void;
}): Promise<PullRequestDiffReloadResult> {
  const invalidated = await options.invalidate().catch(() => null);
  if (invalidated === null || invalidated._tag !== "Success" || invalidated.waiting) {
    return {
      diffSucceeded: false,
      detailSucceeded: false,
      detailHeadSha: null,
    };
  }
  options.refreshExtra?.();
  const [diffSucceeded, detail] = await Promise.all([
    options.refreshDiff().catch(() => false),
    refreshAtomQuery(
      options.registry,
      options.detailAtom,
      options.detailReadVersionAtom === undefined
        ? undefined
        : { readVersionAtom: options.detailReadVersionAtom },
    ),
  ]);
  return {
    diffSucceeded,
    detailSucceeded: detail.live,
    detailHeadSha:
      detail.live && detail.result._tag === "Success"
        ? (detail.result.value.headSha ?? null)
        : null,
  };
}
