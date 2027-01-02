import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  nextPullRequestStatsRows,
} from "@t3tools/client-runtime/pull-request-list";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActivity,
  PullRequestComment,
  PullRequestListEntry,
  PullRequestListResult,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { mSource } from "gt-i18n";

import {
  appendPullRequestListPage,
  EMPTY_PULL_REQUEST_STATS_CACHE,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  pullRequestListHead,
  pullRequestListInput,
  pullRequestListNotices,
  pullRequestStatKey,
  readPullRequestStat,
  scopedPullRequestListKey,
  selectedPullRequestKey,
  withAnsweredPullRequestStats,
  withListedPullRequests,
  withShownPullRequestStats,
} from "./pullRequestList.ts";
import type { PullRequestActionSubject } from "@t3tools/client-runtime/pull-request-actions";
import { pullRequestReviewSummary, resolveMergeMethod } from "./pullRequestPresentation.ts";

const projectId = ProjectId.make("project");

function entry(number: number, updatedAt: string, repository = "t3/code"): PullRequestListEntry {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId,
    projectTitle: "code",
    repository,
    number,
    title: `PR ${number}`,
    url: `https://github.com/${repository}/pull/${number}`,
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt: updatedAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: [],
  };
}

function listResult(
  entries: ReadonlyArray<PullRequestListEntry>,
  more: Partial<PullRequestListResult> = {},
): PullRequestListResult {
  return {
    viewers: {},
    providers: [],
    entries,
    errors: [],
    truncated: false,
    nextCursors: {},
    ...more,
  };
}

describe("pullRequestListInput", () => {
  it("moves search qualifiers into filters and keeps a stable head limit", () => {
    expect(
      pullRequestListInput(
        { state: "open", involvement: "all", filters: {}, sort: "updated" },
        "author:octo flaky test",
      ),
    ).toEqual({
      state: "open",
      involvement: "all",
      filters: { author: "octo" },
      limit: 30,
      query: "flaky test",
    });
  });

  it("applies picked labels alongside typed labels while bounding request qualifiers", () => {
    expect(
      pullRequestListInput(
        {
          state: "open",
          involvement: "all",
          filters: { labels: [["docs"]], excludedLabels: ["wip"] },
          sort: "updated",
        },
        "label:bug -label:stale",
      ).filters,
    ).toEqual({
      labels: [["docs"], ["bug"]],
      excludedLabels: ["wip", "stale"],
    });
  });
});

describe("pull request list pagination and stats cache", () => {
  const first = EnvironmentId.make("env-a");
  const second = EnvironmentId.make("env-b");

  it("keeps each environment copy so filtering prefers connected rows", () => {
    const merged = mergeEnvironmentPullRequestPages([
      {
        environmentId: first,
        pages: pullRequestListHead(null, listResult([entry(1, "2026-11-01T00:00:00Z")])),
      },
      {
        environmentId: second,
        pages: pullRequestListHead(
          null,
          listResult([entry(1, "2026-11-01T00:00:00Z"), entry(2, "2026-11-02T00:00:00Z")]),
        ),
      },
    ]);
    const filtered = filterPullRequestList(
      merged.entries,
      DEFAULT_PR_LIST_CONTROLS,
      merged.viewers,
      "",
      merged.localSearchHosts,
      new Set([second]),
    );
    expect(filtered.map((row) => [row.number, row.environmentId])).toEqual([
      [2, second],
      [1, second],
    ]);
  });

  it("shows each notice once when environments report the same project error", () => {
    const error = { projectId, projectTitle: "code", message: "GitHub sign-in expired" };
    const merged = mergeEnvironmentPullRequestPages(
      [first, second].map((environmentId) => ({
        environmentId,
        pages: pullRequestListHead(null, listResult([], { errors: [error] })),
      })),
    );
    expect(pullRequestListNotices(["Laptop: timed out"], merged.errors)).toEqual([
      "Laptop: timed out",
      "code: GitHub sign-in expired",
    ]);
  });

  it("advances via cursors first, then truncated limit up to the cap", () => {
    const baseInput = pullRequestListInput(
      { state: "open", involvement: "all", filters: {}, sort: "updated" },
      "",
    );
    const cursored = pullRequestListHead(null, listResult([], { nextCursors: { a: "cursor-1" } }));
    expect(nextPullRequestListInput(cursored, baseInput)).toEqual({
      ...baseInput,
      limit: 30,
      cursors: { a: "cursor-1" },
    });

    const appended = appendPullRequestListPage(
      cursored,
      listResult([entry(2, "2026-11-02T00:00:00Z")], { truncated: true }),
      { ...baseInput, limit: 30, cursors: { a: "cursor-1" } },
    );
    expect(appended.continued).toBe(true);
    expect(nextPullRequestListInput(appended, baseInput)).toEqual({ ...baseInput, limit: 60 });
    expect(nextPullRequestListInput({ ...appended, limit: 500 }, baseInput)).toBeNull();
  });

  it("caches diff stats and invalidates only rows whose updatedAt moved", () => {
    const pr1 = entry(1, "2026-11-01T00:00:00Z");
    const pr2 = entry(2, "2026-11-01T00:00:00Z");
    const listed = withListedPullRequests(EMPTY_PULL_REQUEST_STATS_CACHE, [pr1, pr2]);
    const statsInput = {
      refs: [{ projectId, host: "github.com", repository: "t3/code", number: 1 }],
    };
    const cached = withAnsweredPullRequestStats(listed.cache, statsInput, [
      {
        projectId,
        host: "github.com",
        repository: "t3/code",
        number: 1,
        additions: 12,
        deletions: 4,
      },
    ]);
    expect(cached.stats.get(pullRequestStatKey(pr1))?.additions).toBe(12);

    const moved = withListedPullRequests(cached, [entry(1, "2026-11-02T00:00:00Z"), pr2]);
    expect(moved.cache.stats.has(pullRequestStatKey(pr1))).toBe(false);
    expect(moved.refresh).toEqual([statsInput]);
  });

  it("requests counts past rows whose host never supplies them", () => {
    const azure = [1, 2].map((number) => ({
      ...entry(number, "2026-11-02T00:00:00Z", "org/repo"),
      host: "dev.azure.com",
    }));
    const github = entry(3, "2026-11-01T00:00:00Z");
    const rows = [...azure, github];
    let cache = withListedPullRequests(EMPTY_PULL_REQUEST_STATS_CACHE, rows).cache;
    const nextRows = () =>
      nextPullRequestStatsRows(
        rows.filter((row) => readPullRequestStat(cache.stats, row) === undefined),
        (row) => readPullRequestStat(cache.answeredBy, row) !== undefined,
        2,
      );

    expect(nextRows()).toEqual(azure);
    const azureInput = { refs: azure };
    cache = withAnsweredPullRequestStats(cache, azureInput, []);
    expect(nextRows()).toEqual([github]);
    cache = withAnsweredPullRequestStats(cache, { refs: [github] }, [
      { ...github, additions: 5, deletions: 1 },
    ]);
    expect(nextRows()).toEqual(azure);
    expect(withAnsweredPullRequestStats(cache, azureInput, [])).toBe(cache);

    const moved = withListedPullRequests(cache, [
      { ...azure[0]!, updatedAt: "2026-11-03T00:00:00Z" },
    ]);
    expect(moved.refresh).toEqual([azureInput]);
  });

  it("keeps diff stats separate across hosts and falls back to hostless stats", () => {
    const githubEntry = { ...entry(7, "2026-11-01T00:00:00Z", "acme/web"), host: "github.com" };
    const gitlabEntry = { ...entry(7, "2026-11-01T00:00:00Z", "acme/web"), host: "gitlab.com" };
    const githubStat = {
      projectId,
      host: "github.com",
      repository: "acme/web",
      number: 7,
      additions: 5,
      deletions: 1,
    };
    const gitlabStat = {
      projectId,
      host: "gitlab.com",
      repository: "acme/web",
      number: 7,
      additions: 40,
      deletions: 9,
    };
    const legacyStat = {
      projectId,
      repository: "acme/web",
      number: 7,
      additions: 3,
      deletions: 2,
    };

    const filled = withShownPullRequestStats(
      [
        { ...githubEntry, environmentId: first },
        { ...gitlabEntry, environmentId: first },
      ],
      [{ environmentId: first, stats: [githubStat, gitlabStat] }],
    );
    expect(filled.map(({ host, additions, deletions }) => [host, additions, deletions])).toEqual([
      ["github.com", 5, 1],
      ["gitlab.com", 40, 9],
    ]);

    const withLegacy = withAnsweredPullRequestStats(
      EMPTY_PULL_REQUEST_STATS_CACHE,
      { refs: [{ projectId, host: "github.com", repository: "acme/web", number: 7 }] },
      [legacyStat],
    );
    expect(readPullRequestStat(withLegacy.stats, githubEntry)).toEqual(legacyStat);
  });
});

function comment(
  id: string,
  createdAt: string,
  overrides: Partial<PullRequestComment> = {},
): PullRequestComment {
  return {
    id,
    kind: "issue-comment",
    author: { login: id, name: null, avatarUrl: null },
    body: `body ${id}`,
    createdAt,
    url: null,
    path: null,
    reviewState: null,
    ...overrides,
  };
}

function activity(overrides: Partial<PullRequestActivity> = {}): PullRequestActivity {
  return {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [],
    commits: [],
    ...overrides,
  };
}

const commit = (oid: string, committedDate: string) => ({
  oid,
  messageHeadline: oid,
  committedDate,
});

describe("pullRequestReviewSummary", () => {
  it("treats an approval older than the newest commit as outdated", () => {
    const approval = comment("reviewer", "2026-11-01T01:00:00Z", {
      kind: "review",
      reviewState: "approved",
    });
    const reviewers = [{ login: "reviewer", name: null, avatarUrl: null }];
    expect(
      pullRequestReviewSummary({ reviewers }, activity({ comments: [approval] }), mSource).title,
    ).toBe("Approved by reviewer");
    expect(
      pullRequestReviewSummary(
        { reviewers },
        activity({ comments: [approval], commits: [commit("late", "2026-11-01T02:00:00Z")] }),
        mSource,
      ).title,
    ).toBe("Awaiting review");
  });
});

type ActionDetail = PullRequestActionSubject;

function actionDetail(overrides: Partial<ActionDetail> = {}): ActionDetail {
  return {
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    autoMergeEnabled: false,
    capabilities: {
      actions: ["merge", "close", "ready", "draft", "enable-auto-merge"],
      mergeMethods: ["merge", "squash", "rebase"],
    },
    viewerPermissions: { actions: ["merge", "close", "ready", "draft", "enable-auto-merge"] },
    mergeCapabilities: { merge: true, squash: false, rebase: true },
    ...overrides,
  };
}

describe("pull request merge method", () => {
  it("resolves merge method from selection, project default, saved preference, then allowed fallback", () => {
    const detail = actionDetail();
    expect(resolveMergeMethod(detail, "rebase", "merge", "merge")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, "rebase", "merge")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, "squash", "rebase")).toBe("rebase");
    expect(resolveMergeMethod(detail, null, null, null)).toBe("merge");
  });
});

describe("pull request row selection", () => {
  const env = EnvironmentId.make("env-1");
  const otherEnv = EnvironmentId.make("env-2");
  const githubProjectId = ProjectId.make("p1");
  const gheProjectId = ProjectId.make("p2");
  const noIdentityProjectId = ProjectId.make("p3");
  const githubRow = {
    ...entry(42, "2026-11-01T00:00:00Z", "Acme/App"),
    environmentId: env,
    projectId: githubProjectId,
    host: "github.com",
  };
  const gheRow = {
    ...entry(42, "2026-11-01T00:00:00Z", "Acme/App"),
    environmentId: env,
    projectId: gheProjectId,
    host: "ghe.example.com",
  };
  const projects = [
    {
      id: githubProjectId,
      environmentId: env,
      repositoryIdentity: { canonicalKey: "github.com/acme/app" },
    },
    {
      id: gheProjectId,
      environmentId: env,
      repositoryIdentity: { canonicalKey: "ghe.example.com/acme/app" },
    },
    {
      id: noIdentityProjectId,
      environmentId: env,
      repositoryIdentity: null,
    },
    {
      id: githubProjectId,
      environmentId: otherEnv,
      repositoryIdentity: { canonicalKey: "ghe.example.com/acme/app" },
    },
  ];

  it("matches explicit host and repository case-insensitively", () => {
    expect(
      selectedPullRequestKey(
        {
          environmentId: env,
          projectId: gheProjectId,
          host: "GitHub.com",
          repository: "acme/app",
          number: 42,
        },
        projects,
      ),
    ).toBe(scopedPullRequestListKey(githubRow));
  });

  it("resolves a missing host from the route's environment and project without selecting another host", () => {
    const key = selectedPullRequestKey(
      {
        environmentId: env,
        projectId: githubProjectId,
        repository: "acme/app",
        number: 42,
      },
      projects,
    );
    expect(key).toBe(scopedPullRequestListKey(githubRow));
    expect(key).not.toBe(scopedPullRequestListKey(gheRow));
  });

  it("matches a tracked folder repository without borrowing the root project's host", () => {
    const trackedProjects = [
      {
        id: githubProjectId,
        environmentId: env,
        repositoryIdentity: {
          provider: SourceControlProviderKind.make("github"),
          canonicalKey: "github.com/acme/tools",
          displayName: "acme/tools",
        },
      },
      {
        id: gheProjectId,
        environmentId: env,
        repositoryIdentity: {
          provider: SourceControlProviderKind.make("github"),
          canonicalKey: "github.com/acme/app",
          displayName: "acme/app",
        },
      },
    ];
    const trackedGheRow = {
      ...entry(42, "2026-11-01T00:00:00Z", "acme/app"),
      environmentId: env,
      projectId: githubProjectId,
      host: "ghe.example.com",
    };
    const otherGithubRow = {
      ...entry(42, "2026-11-01T00:00:00Z", "acme/app"),
      environmentId: env,
      projectId: gheProjectId,
      host: "github.com",
    };
    const route = {
      environmentId: env,
      projectId: githubProjectId,
      repository: "Acme/App",
      number: 42,
    };

    const key = selectedPullRequestKey(route, trackedProjects, [trackedGheRow, otherGithubRow]);
    expect(key).toBe(scopedPullRequestListKey(trackedGheRow));
    expect(key).not.toBe(scopedPullRequestListKey(otherGithubRow));

    expect(selectedPullRequestKey(route, trackedProjects, [otherGithubRow])).toBeNull();
    expect(
      selectedPullRequestKey(route, trackedProjects, [
        trackedGheRow,
        { ...trackedGheRow, host: "gitlab.example.com" },
        otherGithubRow,
      ]),
    ).toBeNull();
  });

  it("preserves nondefault provider ports when resolving a missing route host", () => {
    const forgejoRow = {
      ...entry(42, "2026-11-01T00:00:00Z", "acme/app"),
      provider: SourceControlProviderKind.make("forgejo"),
      environmentId: env,
      projectId: githubProjectId,
      host: "forgejo.example.test:3000",
    };
    const key = selectedPullRequestKey(
      {
        environmentId: env,
        projectId: githubProjectId,
        repository: "acme/app",
        number: 42,
      },
      [
        {
          id: githubProjectId,
          environmentId: env,
          repositoryIdentity: {
            provider: SourceControlProviderKind.make("forgejo"),
            canonicalKey: "forgejo.example.test/acme/app",
            displayName: "acme/app",
            locator: { remoteUrl: "https://forgejo.example.test:3000/acme/app.git" },
          },
        },
      ],
    );
    expect(key).toBe(scopedPullRequestListKey(forgejoRow));
  });

  it("leaves rows unselected when a missing host cannot be resolved unambiguously", () => {
    expect(
      selectedPullRequestKey(
        {
          environmentId: env,
          repository: "acme/app",
          number: 42,
        },
        projects,
      ),
    ).toBeNull();
    expect(
      selectedPullRequestKey(
        {
          environmentId: env,
          projectId: noIdentityProjectId,
          repository: "acme/app",
          number: 42,
        },
        projects,
      ),
    ).toBeNull();
    expect(
      selectedPullRequestKey(
        {
          environmentId: env,
          projectId: ProjectId.make("unknown"),
          repository: "acme/app",
          number: 42,
        },
        projects,
      ),
    ).toBeNull();
    expect(
      selectedPullRequestKey(
        {
          environmentId: env,
          projectId: githubProjectId,
          repository: "acme/app",
          number: 42,
        },
        [
          {
            id: githubProjectId,
            environmentId: otherEnv,
            repositoryIdentity: { canonicalKey: "github.com/acme/app" },
          },
          {
            id: githubProjectId,
            environmentId: env,
            repositoryIdentity: { canonicalKey: "" },
          },
        ],
      ),
    ).toBeNull();
  });

  it("rejects mismatched environment, host, repository, number, or incomplete params", () => {
    expect(selectedPullRequestKey(undefined, projects)).toBeNull();
    expect(
      selectedPullRequestKey({
        environmentId: otherEnv,
        host: "github.com",
        repository: "Acme/App",
        number: 42,
      }),
    ).not.toBe(scopedPullRequestListKey(githubRow));
    expect(
      selectedPullRequestKey({
        environmentId: env,
        host: "ghe.example.com",
        repository: "Acme/App",
        number: 42,
      }),
    ).not.toBe(scopedPullRequestListKey(githubRow));
    expect(
      selectedPullRequestKey({
        environmentId: env,
        host: "github.com",
        repository: "other/repo",
        number: 42,
      }),
    ).not.toBe(scopedPullRequestListKey(githubRow));
    expect(
      selectedPullRequestKey({
        environmentId: env,
        host: "github.com",
        repository: "Acme/App",
        number: 43,
      }),
    ).not.toBe(scopedPullRequestListKey(githubRow));
  });
});
