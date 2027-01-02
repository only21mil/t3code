import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry, PullRequestListResult } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  appendPullRequestListPage,
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  matchesPullRequestSelectionKey,
  mergePullRequestListEntries,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  patchPullRequestListEntry,
  PR_LIST_PAGE_SIZE,
  pullRequestListCoveredRepositories,
  pullRequestListHead,
  pullRequestListInput,
  pullRequestSelectionKey,
  pullRequestTargetRepository,
  scopedPullRequestListKey,
} from "./pullRequestList";
import { pullRequestSelectionKeyFromParams, selectedPullRequestKey } from "./pullRequestSelection";

function entry(number: number, patch: Partial<PullRequestListEntry> = {}): PullRequestListEntry {
  const host = patch.host ?? "github.com";
  const repository = patch.repository ?? "org/repo";
  return {
    number,
    provider: SourceControlProviderKind.make("github"),
    host,
    repository,
    projectId: "project" as PullRequestListEntry["projectId"],
    projectTitle: "Project",
    title: `Change ${number}`,
    url: `https://${host}/${repository}/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: `2026-10-${String(number).padStart(2, "0")}T00:00:00Z`,
    observedAt: 1,
    viewerReviewRequested: false,
    labels: [],
    ...patch,
  };
}
function page(
  entries: readonly PullRequestListEntry[],
  nextCursors: PullRequestListResult["nextCursors"] = {},
): PullRequestListResult {
  return {
    entries,
    nextCursors,
    truncated: Object.keys(nextCursors).length > 0,
    viewers: { "github.com": "octocat" },
    providers: [],
    errors: [],
  };
}

describe("mobile PR list pagination", () => {
  it("continues only the repositories that have more, preserving the query and filters", () => {
    const first = pullRequestListHead(
      null,
      page([entry(3)], { "github.com org/repo": "opaque-boundary" }),
    );
    expect(
      nextPullRequestListInput(first, {
        state: "open",
        query: "fix",
        filters: { draft: "hide" },
        limit: 30,
      }),
    ).toEqual({
      state: "open",
      query: "fix",
      filters: { draft: "hide" },
      limit: 30,
      cursors: { "github.com org/repo": "opaque-boundary" },
    });
    const next = appendPullRequestListPage(first, page([entry(2), entry(1)]), {
      state: "open",
      cursors: first.nextCursors,
    });
    expect(next.entries.map((row) => row.number)).toEqual([3, 2, 1]);
    expect(nextPullRequestListInput(next, { state: "open" })).toBeNull();
  });
  it("deduplicates page boundaries and never overwrites a fresh row with an older slice", () => {
    const current = entry(2, { title: "Retitled", observedAt: 20 });
    expect(
      mergePullRequestListEntries([current], [entry(2, { observedAt: 10 }), entry(1)]),
    ).toEqual([current, entry(1)]);
    expect(
      mergePullRequestListEntries([entry(1)], [entry(2, { host: "enterprise.test" }), entry(2)]),
    ).toHaveLength(3);
  });
  it("refreshes the head without dropping older loaded pages or rewinding their cursor", () => {
    const first = pullRequestListHead(null, page([entry(3)], { repo: "first" }));
    const continued = appendPullRequestListPage(first, page([entry(2)], { repo: "second" }), {
      state: "open",
      cursors: first.nextCursors,
    });
    const updated = pullRequestListHead(
      continued,
      page([entry(4), entry(3, { title: "New title", observedAt: 2 })], { repo: "first-new" }),
    );
    expect(updated.entries.map((row) => row.number)).toEqual([4, 3, 2]);
    expect(updated.entries[1]?.title).toBe("New title");
    expect(updated.nextCursors).toEqual({ repo: "second" });
    expect(pullRequestListHead(updated, updated.head)).toBe(updated);
  });
});

describe("all-environment PR list", () => {
  const cups = EnvironmentId.make("cups");
  const mbp = EnvironmentId.make("mbp");
  it("combines independent pages, collapses duplicate PRs, and keeps their source for navigation", () => {
    const first = pullRequestListHead(null, page([entry(3), entry(1)], { repo: "cups-next" }));
    const second = pullRequestListHead(null, page([entry(2), entry(1)], { repo: "mbp-next" }));
    const merged = mergeEnvironmentPullRequestPages([
      { environmentId: cups, pages: first },
      { environmentId: mbp, pages: second },
    ]);
    const rows = filterPullRequestList(
      merged.entries,
      DEFAULT_PR_LIST_CONTROLS,
      merged.viewers,
      "",
      merged.localSearchHosts,
    );
    expect(rows.map((row) => [row.number, row.environmentId])).toEqual([
      [3, cups],
      [2, mbp],
      [1, cups],
    ]);
    expect(scopedPullRequestListKey(rows[1]!)).toBe("mbp:github.com:org/repo:2");
    expect(nextPullRequestListInput(first, { state: "open" })?.cursors).toEqual({
      repo: "cups-next",
    });
    expect(nextPullRequestListInput(second, { state: "open" })?.cursors).toEqual({
      repo: "mbp-next",
    });
    const continued = appendPullRequestListPage(first, page([entry(4)]), {
      state: "open",
      cursors: first.nextCursors,
    });
    expect(nextPullRequestListInput(continued, { state: "open" })).toBeNull();
    expect(nextPullRequestListInput(second, { state: "open" })?.cursors).toEqual({
      repo: "mbp-next",
    });
  });
});

describe("mobile PR scan and filters", () => {
  it("matches local-search rows typed without their accents", () => {
    const rows = [entry(1, { title: "Fix Ren\u00e9e" }), entry(2)];
    const filtered = filterPullRequestList(
      rows,
      DEFAULT_PR_LIST_CONTROLS,
      {},
      "Renee",
      new Set(["github.com"]),
    );
    expect(filtered.map((row) => row.number)).toEqual([1]);
  });
  it("resolves authored and author:me per host rather than mixing account identities", () => {
    const rows = [entry(1), entry(2, { host: "enterprise.test" })];
    const viewers = { "github.com": "Octocat", "enterprise.test": "someone-else" };
    expect(
      filterPullRequestList(
        rows,
        { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
        viewers,
        "",
        new Set(),
      ).map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestList(
        rows,
        { ...DEFAULT_PR_LIST_CONTROLS, filters: { author: "me" } },
        viewers,
        "",
        new Set(),
      ).map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestList(rows, DEFAULT_PR_LIST_CONTROLS, viewers, "author:@me", new Set()).map(
        (row) => row.number,
      ),
    ).toEqual([1]);
  });
  it("reads a typed draft qualifier as a filter and searches only the text left over", () => {
    expect(pullRequestListInput(DEFAULT_PR_LIST_CONTROLS, "draft:false fix")).toEqual({
      state: "open",
      involvement: "all",
      filters: { draft: "hide" },
      limit: PR_LIST_PAGE_SIZE,
      query: "fix",
    });
    const rows = [
      entry(1, { title: "Fix parser" }),
      entry(2, { title: "Fix drafts", isDraft: true }),
      entry(3),
    ];
    expect(
      filterPullRequestList(
        rows,
        DEFAULT_PR_LIST_CONTROLS,
        {},
        "draft:false fix",
        new Set(["github.com"]),
      ).map((row) => row.number),
    ).toEqual([1]);
  });
  it("lists a shared repository's row from a connected environment over an offline one", () => {
    const rows = [
      { ...entry(1), environmentId: "laptop" },
      { ...entry(1), environmentId: "server" },
    ];
    const pick = (connected: ReadonlySet<string>) =>
      filterPullRequestList(rows, DEFAULT_PR_LIST_CONTROLS, {}, "", new Set(), connected).map(
        (row) => row.environmentId,
      );
    expect(pick(new Set(["server"]))).toEqual(["server"]);
    expect(pick(new Set(["laptop", "server"]))).toEqual(["laptop"]);
    expect(pick(new Set())).toEqual(["laptop"]);

    // An offline environment's cached rows for a repository a connected environment listed are
    // stale (merged or closed PRs linger). Repositories that failed, live only offline, or sit in
    // another Azure DevOps organization under the same short name keep their offline rows.
    const connected = new Set(["desktop"]);
    const covered = pullRequestListCoveredRepositories(
      [
        {
          environmentId: "desktop",
          head: {
            viewers: { "github.com": "alice" },
            providers: [
              {
                host: "github.com",
                kind: SourceControlProviderKind.make("github"),
                searchesOnHost: true,
                projectCount: 2,
                configured: true,
                detail: null,
              },
              {
                host: "dev.azure.com",
                kind: SourceControlProviderKind.make("azure-devops"),
                searchesOnHost: false,
                projectCount: 1,
                configured: true,
                detail: null,
              },
            ],
            errors: [
              {
                projectId: "desktop-errored" as PullRequestListEntry["projectId"],
                projectTitle: "Errored",
                message: "Rate limited",
              },
            ],
          },
        },
      ],
      [
        {
          id: "desktop-shared",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "github.com/org/shared" },
        },
        {
          id: "desktop-errored",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "github.com/org/errored" },
        },
        {
          id: "desktop-azure",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "dev.azure.com/org-a/project/_git/web" },
        },
      ],
      connected,
    );
    const azure = (number: number, organization: string) => ({
      ...entry(number, {
        provider: SourceControlProviderKind.make("azure-devops"),
        host: "dev.azure.com",
        repository: "web",
        url: `https://dev.azure.com/${organization}/project/_git/web/pullrequest/${number}`,
      }),
      environmentId: "laptop",
    });
    const mixedRows = [
      { ...entry(1, { repository: "org/shared" }), environmentId: "desktop" },
      { ...entry(2, { repository: "org/shared" }), environmentId: "laptop" },
      { ...entry(3, { repository: "org/errored" }), environmentId: "laptop" },
      { ...entry(4, { repository: "org/only-laptop" }), environmentId: "laptop" },
      azure(5, "org-a"),
      azure(6, "org-b"),
    ];
    expect(
      filterPullRequestList(
        mixedRows,
        DEFAULT_PR_LIST_CONTROLS,
        {},
        "",
        new Set(),
        connected,
        covered,
      ).map((row) => row.number),
    ).toEqual([6, 4, 3, 1]);

    // "Authored by me" depends on who the offline environment is signed in as: only rows for the
    // same viewer are covered by the connected environment's answer.
    const authored = (number: number, login: string, environmentId: string) => ({
      ...entry(number, {
        repository: "org/shared",
        author: { login, name: null, avatarUrl: null },
      }),
      environmentId,
    });
    expect(
      filterPullRequestList(
        [authored(10, "alice", "laptop"), authored(11, "bob", "other-laptop")],
        { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
        { "laptop github.com": "alice", "other-laptop github.com": "bob" },
        "",
        new Set(),
        connected,
        covered,
      ).map((row) => row.number),
    ).toEqual([11]);
  });

  it("keeps distinct Azure DevOps orgs separate across selection keys, merges, and patches", () => {
    const orgA = {
      ...entry(42, {
        provider: SourceControlProviderKind.make("azure-devops"),
        host: "dev.azure.com",
        repository: "web",
        projectId: "project-a" as PullRequestListEntry["projectId"],
        url: "https://dev.azure.com/org-a/platform/_git/web/pullrequest/42",
      }),
      environmentId: EnvironmentId.make("env-1"),
    };
    const orgB = {
      ...entry(42, {
        provider: SourceControlProviderKind.make("azure-devops"),
        host: "dev.azure.com",
        repository: "web",
        projectId: "project-b" as PullRequestListEntry["projectId"],
        url: "https://dev.azure.com/org-b/platform/_git/web/pullrequest/42",
      }),
      environmentId: EnvironmentId.make("env-1"),
    };

    expect(mergePullRequestListEntries([orgA], [orgB])).toHaveLength(2);
    const mergedKey = pullRequestSelectionKey(orgA);
    expect(mergedKey).not.toBe(pullRequestSelectionKey(orgB));

    const routeSelected = selectedPullRequestKey({
      index: 0,
      routes: [
        {
          key: "pr-a",
          name: "PullRequest",
          params: {
            environmentId: "env-1",
            projectId: "project-a",
            host: "dev.azure.com",
            repository: "web",
            number: 42,
            initialSummary: orgA,
          },
        },
      ],
    });
    expect(matchesPullRequestSelectionKey(routeSelected, orgA)).toBe(true);
    expect(matchesPullRequestSelectionKey(routeSelected, orgB)).toBe(false);

    const noUrlRouteKey = pullRequestSelectionKeyFromParams({
      environmentId: "env-1",
      projectId: "project-a",
      host: "dev.azure.com",
      repository: "web",
      number: 42,
    });
    expect(matchesPullRequestSelectionKey(noUrlRouteKey, orgA)).toBe(true);
    expect(matchesPullRequestSelectionKey(noUrlRouteKey, orgB)).toBe(false);

    const patched = patchPullRequestListEntry(
      pullRequestListHead(null, page([orgA, orgB])),
      null,
      orgA,
      { state: "closed" },
      99,
    );
    expect(patched?.entries.map((row) => [row.url, row.state])).toEqual([
      [orgA.url, "closed"],
      [orgB.url, "open"],
    ]);
    expect(pullRequestTargetRepository(orgB)).toBe("org-b/platform/_git/web");
  });

  it("clears stale offline GitLab MRs when the connected checkout shares the :8443 authority", () => {
    const connected = new Set(["desktop"]);
    const covered = pullRequestListCoveredRepositories(
      [
        {
          environmentId: "desktop",
          head: {
            viewers: { "gitlab.example.test": "alice" },
            providers: [
              {
                host: "gitlab.example.test",
                kind: SourceControlProviderKind.make("gitlab"),
                searchesOnHost: true,
                projectCount: 1,
                configured: true,
                detail: null,
                projectIds: ["p-desktop" as PullRequestListEntry["projectId"]],
              },
            ],
            errors: [],
          },
        },
      ],
      [
        {
          id: "p-desktop",
          environmentId: "desktop",
          repositoryIdentity: {
            canonicalKey: "gitlab.example.test/acme/web",
            locator: { remoteUrl: "https://gitlab.example.test:8443/acme/web.git" },
          },
        },
      ],
      connected,
    );
    const staleClosed = {
      ...entry(7, {
        provider: SourceControlProviderKind.make("gitlab"),
        host: "gitlab.example.test",
        repository: "acme/web",
        url: "https://gitlab.example.test:8443/acme/web/-/merge_requests/7",
      }),
      environmentId: "laptop",
    };
    const otherPort = {
      ...staleClosed,
      url: "https://gitlab.example.test:9443/acme/web/-/merge_requests/7",
    };
    expect(
      filterPullRequestList(
        [staleClosed, otherPort],
        DEFAULT_PR_LIST_CONTROLS,
        {},
        "",
        new Set(),
        connected,
        covered,
      ).map((row) => row.url),
    ).toEqual([otherPort.url]);
  });
});
