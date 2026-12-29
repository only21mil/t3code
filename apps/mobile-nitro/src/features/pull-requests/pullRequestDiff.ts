import { useAtomValue } from "@effect/atom-react";
import {
  advancePullRequestDiffPagination,
  initialPullRequestDiffPaginationState,
  reconcilePullRequestDiffPagination,
  reloadPullRequestDiffPagination,
} from "@t3tools/client-runtime/pull-request-diff-pages";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useCallback, useMemo, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  filesViewedReadsFamily,
  filesViewedReadsKey,
  formatQueryError,
  pullRequests,
} from "../../state/forge.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  getCachedPullRequestDiffPages,
  withWithheldFiles,
} from "../review/pullRequestDiffPages.ts";
import type { ReviewParsedDiff } from "../review/reviewModel.ts";

export type PullRequestParams = DetailRoutes["PullRequest"];

export function pullRequestTarget(params: PullRequestParams) {
  return {
    environmentId: params.environmentId,
    input: {
      projectId: params.projectId,
      repository: params.repository,
      number: params.number,
      ...(params.host ? { host: params.host } : {}),
    },
  };
}

const NO_LOADS = new Map();

const EMPTY_FILES_VIEWED_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("nitro:pull-requests:files-viewed:none"),
);

function hasLoadedViewedFilesCapability(
  registry: AtomRegistry.AtomRegistry,
  target: ReturnType<typeof pullRequestTarget>,
): boolean {
  const node = registry.getNodes().get(pullRequests.detail(target));
  if (node === undefined) return false;
  const detail = Option.getOrNull(
    Option.flatMap(node.valueOption(), (value) =>
      AsyncResult.value(value as AsyncResult.AsyncResult<PullRequestDetail, unknown>),
    ),
  );
  return Boolean(detail?.capabilities.viewedFiles);
}

/**
 * The pull request's diff, page by page as `loadMore` asks, parsed into review files. Like
 * apps/mobile's usePullRequestDiff without commit diffs or loading withheld files one by one.
 */
export function usePullRequestDiff(params: PullRequestParams) {
  const m = useMessages();
  const locale = useLocale();
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const key = JSON.stringify(target);
  const firstPageAtom = pullRequests.diff(target);
  const firstPage = useAtomValue(firstPageAtom);
  const [state, setState] = useState(() => initialPullRequestDiffPaginationState(key));
  const cursor = state.key === key ? state.cursor : null;
  const pageAtom =
    cursor === null
      ? firstPageAtom
      : pullRequests.diff({ ...target, input: { ...target.input, cursor } });
  const result = useAtomValue(pageAtom);
  const reconciled = reconcilePullRequestDiffPagination(state, {
    key,
    firstPage,
    currentPage: result,
  });
  if (reconciled.changed) setState(reconciled.state);
  const { pages, staleContinuations } = reconciled.state;
  const activeCursor = reconciled.state.cursor;
  const ignoreWhitespace = useAtomValue(preferencesAtom, (p) => p.diffIgnoreWhitespace);
  const parsed = useMemo(() => {
    const diff = getCachedPullRequestDiffPages(pages, key, m, locale, ignoreWhitespace);
    return withWithheldFiles(diff, NO_LOADS, false, key, m, locale, ignoreWhitespace);
  }, [key, pages, m, locale, ignoreWhitespace]);
  const nextCursor = reconciled.nextCursor;
  const pending = result.waiting || result._tag === "Initial" || reconciled.reloadStarting;
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const loadMore = useCallback(() => {
    if (
      nextCursor === null ||
      nextCursor === activeCursor ||
      pending ||
      error !== null ||
      reconciled.reloadStarting
    ) {
      return;
    }
    // Cursors are page numbers, so a page cached before a reload or reconnect may hold an older head.
    if (staleContinuations) {
      appAtomRegistry.refresh(
        pullRequests.diff({ ...target, input: { ...target.input, cursor: nextCursor } }),
      );
    }
    setState(advancePullRequestDiffPagination(reconciled.state, nextCursor));
  }, [
    activeCursor,
    error,
    nextCursor,
    pending,
    reconciled.reloadStarting,
    reconciled.state,
    staleContinuations,
    target,
  ]);
  /** Resolves once the first page was read again, also when that failed. */
  const refresh = useCallback(async () => {
    setState(reloadPullRequestDiffPagination(key, appAtomRegistry.get(firstPageAtom)));
    appAtomRegistry.refresh(firstPageAtom);
    if (hasLoadedViewedFilesCapability(appAtomRegistry, target)) {
      // The viewed marks shown beside these files may predate the change being reloaded.
      appAtomRegistry.refresh(pullRequests.filesViewed(target));
    }
    await executeAtomQuery(appAtomRegistry, firstPageAtom, {
      reportFailure: false,
      reportDefect: false,
    });
  }, [firstPageAtom, key, target]);
  return useMemo(
    () => ({
      parsed,
      /** Each loaded page's raw patch, for code excerpts. */
      pages,
      pending,
      error,
      nextCursor,
      loadMore,
      refresh,
    }),
    [error, loadMore, nextCursor, pages, parsed, pending, refresh],
  );
}

interface ViewedPress {
  readonly viewed: boolean;
  /** Completed reads when the write landed; unset while the write is in flight. */
  readonly readsAtWrite: number | undefined;
}

interface ViewedState {
  readonly key: string;
  readonly presses: ReadonlyMap<string, ViewedPress>;
  readonly error: string | null;
}

/** The host's viewed marks, with this screen's presses shown until the next read has them. */
export function usePullRequestFilesViewed(params: PullRequestParams, pr: PullRequestDetail | null) {
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const supported = Boolean(pr?.capabilities.viewedFiles);
  const allowed = useAtomValue(pullRequests.setFilesViewed.permissionAtom(target.environmentId));
  const result = useAtomValue(
    supported ? pullRequests.filesViewed(target) : EMPTY_FILES_VIEWED_ATOM,
  );
  const server = supported ? AsyncResult.getOrElse(result, () => null) : null;
  const key = filesViewedReadsKey(target);
  const reads = useAtomValue(filesViewedReadsFamily(key));
  const [state, setState] = useState<ViewedState>({ key, presses: new Map(), error: null });
  const presses = state.key === key ? state.presses : null;
  const error = state.key === key ? state.error : null;
  const isViewed = useCallback(
    (path: string) => {
      const press = presses?.get(path);
      // A read completed by the time the write lands may predate it; the next one is the host's word.
      if (press && (press.readsAtWrite === undefined || press.readsAtWrite === reads))
        return press.viewed;
      return server?.files.some((file) => file.path === path && file.state === "viewed") ?? false;
    },
    [presses, reads, server],
  );
  const canToggle = supported && allowed && server !== null;
  const toggle = useCallback(
    async (path: string) => {
      if (!canToggle) return;
      const press: ViewedPress = { viewed: !isViewed(path), readsAtWrite: undefined };
      setState((current) => ({
        key,
        presses: new Map(current.key === key ? current.presses : []).set(path, press),
        error: null,
      }));
      const response = await runAtomCommand(
        appAtomRegistry,
        pullRequests.setFilesViewed,
        { ...target, input: { ...target.input, files: [{ path, viewed: press.viewed }] } },
        { reportFailure: false },
      );
      const failure = commandError(response);
      const readsAtWrite = appAtomRegistry.get(filesViewedReadsFamily(key));
      setState((current) => {
        // A newer press on this file owns its state; this reply is for an older one.
        if (current.key !== key || current.presses.get(path) !== press) return current;
        const next = new Map(current.presses);
        if (failure === null) next.set(path, { ...press, readsAtWrite });
        else next.delete(path);
        return { ...current, presses: next, error: failure ?? current.error };
      });
      appAtomRegistry.refresh(pullRequests.filesViewed(target));
    },
    [canToggle, isViewed, key, target],
  );
  return useMemo(
    () => ({ supported: supported && allowed, canToggle, isViewed, toggle, error }),
    [allowed, canToggle, error, isViewed, supported, toggle],
  );
}

export function withoutTestFiles(parsed: ReviewParsedDiff, hide: boolean): ReviewParsedDiff {
  if (!hide || parsed.kind !== "files") return parsed;
  const files = parsed.files.filter((file) => !isTestChangedFile(file.path));
  if (files.length === parsed.files.length) return parsed;
  return {
    ...parsed,
    files,
    fileCount: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}
