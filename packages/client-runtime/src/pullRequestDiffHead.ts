import { executeAtomQuery } from "./state/runtime.ts";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface PullRequestDiffHeadState {
  readonly scopeKey: string;
  readonly sha: string | null;
  /** True after a diff reload succeeded while detail failed, so rows may postdate `sha`. */
  readonly unsynced: boolean;
}

export interface PullRequestDiffReloadOutcome {
  readonly diffSucceeded: boolean;
  readonly detailSucceeded: boolean;
  readonly detailHeadSha: string | null | undefined;
}

export function createPullRequestDiffHead(
  scopeKey: string,
  detailHeadSha: string | null | undefined,
): PullRequestDiffHeadState {
  return { scopeKey, sha: detailHeadSha ?? null, unsynced: false };
}

/**
 * Adopts the initial head SHA or resets on scope change. Once pinned, background detail updates
 * leave `sha` alone so the screen flags the diff stale instead of anchoring old rows to a new head.
 */
export function syncPullRequestDiffHead(
  current: PullRequestDiffHeadState,
  scopeKey: string,
  detailHeadSha: string | null | undefined,
): PullRequestDiffHeadState {
  if (current.scopeKey !== scopeKey) return createPullRequestDiffHead(scopeKey, detailHeadSha);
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

export function applyPullRequestDiffReload(
  current: PullRequestDiffHeadState,
  scopeKey: string,
  outcome: PullRequestDiffReloadOutcome,
): PullRequestDiffHeadState {
  if (current.scopeKey !== scopeKey || !outcome.diffSucceeded) return current;
  if (outcome.detailSucceeded) {
    return { scopeKey, sha: outcome.detailHeadSha ?? null, unsynced: false };
  }
  return current.unsynced ? current : { ...current, unsynced: true };
}

/**
 * Restarts an atom (superseding any pre-invalidate read) and resolves when settled.
 * With `readVersionAtom`, `live` is true only when a server answer advanced that counter.
 */
export async function refreshAtomQuery<A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  options?: { readonly readVersionAtom?: Atom.Atom<number> },
) {
  const versionAtom = options?.readVersionAtom;
  const release = registry.mount(atom);
  const releaseVersion = versionAtom ? registry.mount(versionAtom) : undefined;
  try {
    const versionBefore = versionAtom ? registry.get(versionAtom) : undefined;
    registry.refresh(atom);
    const result = await executeAtomQuery(registry, atom, {
      reportFailure: false,
      reportDefect: false,
    });
    const live =
      result._tag === "Success" &&
      !result.waiting &&
      (versionAtom === undefined || registry.get(versionAtom) > versionBefore!);
    return { result, live } as const;
  } finally {
    releaseVersion?.();
    release();
  }
}

/** Invalidates the host PR cache before refreshing detail, diff, and companion queries. */
export async function reloadPullRequestDiffQueries<
  Detail extends { readonly headSha?: string | undefined },
>(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly invalidate: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly detailAtom: Atom.Atom<AsyncResult.AsyncResult<Detail, unknown>>;
  readonly detailReadVersionAtom?: Atom.Atom<number>;
  readonly refreshDiff: () => Promise<boolean>;
  readonly refreshExtra?: () => void;
}) {
  const invalidated = await options.invalidate().catch(() => null);
  if (invalidated === null || invalidated._tag !== "Success" || invalidated.waiting) {
    return { diffSucceeded: false, detailSucceeded: false, detailHeadSha: null };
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
