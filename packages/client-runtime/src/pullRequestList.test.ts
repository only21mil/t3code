import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  resolveSelectedPullRequestHost,
  resolveSelectedPullRequestListKey,
  selectedPullRequestListKey,
  type PullRequestListControls,
} from "./pullRequestList.ts";

function entry(
  number: number,
  createdAt: string,
  updatedAt: string,
  labels: ReadonlyArray<string> = [],
): PullRequestListEntry {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("project"),
    projectTitle: "code",
    repository: "t3/code",
    number,
    title: `PR ${number}`,
    url: `https://github.com/t3/code/pull/${number}`,
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: labels.map((name) => ({ name, color: null })),
  };
}

const entries = [
  entry(1, "2026-01-03T00:00:00Z", "2026-02-01T00:00:00Z", ["Bug"]),
  entry(2, "2026-01-01T00:00:00Z", "2026-02-03T00:00:00Z"),
  entry(3, "2026-01-02T00:00:00Z", "not a date", ["docs"]),
];

const numbers = (controls: Partial<PullRequestListControls>, query = "") =>
  filterPullRequestList(
    entries,
    { ...DEFAULT_PR_LIST_CONTROLS, ...controls },
    {},
    query,
    new Set(),
  ).map((pullRequest) => pullRequest.number);

describe("filterPullRequestList", () => {
  it("orders by each sort mode, treating unparsable dates as oldest", () => {
    expect(numbers({ sort: "updated" })).toEqual([2, 1, 3]);
    expect(numbers({ sort: "oldest" })).toEqual([3, 1, 2]);
    expect(numbers({ sort: "created" })).toEqual([1, 3, 2]);
  });

  it("matches included and excluded labels case-insensitively", () => {
    expect(numbers({ filters: { labels: [["bug", "DOCS"]] } })).toEqual([1, 3]);
    expect(numbers({}, "-label:BUG")).toEqual([2, 3]);
  });

  it("matches pull requests without a review decision only for no reviews", () => {
    const unreviewed = entry(1, "2026-01-01T00:00:00Z", "2026-02-02T00:00:00Z");
    const approved: PullRequestListEntry = {
      ...entry(2, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"),
      reviewDecision: "approved",
    };
    const filtered = (query: string) =>
      filterPullRequestList(
        [unreviewed, approved],
        DEFAULT_PR_LIST_CONTROLS,
        {},
        query,
        new Set(),
      ).map((pullRequest) => pullRequest.number);

    expect(filtered("review:approved")).toEqual([2]);
    expect(filtered("review:changes-requested")).toEqual([]);
    expect(filtered("review:none")).toEqual([1]);
  });
});

describe("pull request list selection identity", () => {
  const scoped = (
    number: number,
    overrides: Partial<PullRequestListEntry> & { environmentId?: string } = {},
  ) => ({
    ...entry(number, "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"),
    environmentId: "env-1",
    ...overrides,
  });

  it("includes and normalizes host so GitHub and GitLab rows stay distinct", () => {
    const github = scoped(42, { host: "GitHub.com", repository: "Org/Repo" });
    const gitlab = scoped(42, { host: "gitlab.com", repository: "org/repo" });
    const selectedKey = selectedPullRequestListKey({
      environmentId: "env-1",
      host: "github.com",
      repository: "org/repo",
      number: 42,
    });
    expect(selectedKey).toBe("env-1:github.com:org/repo:42");
    expect(selectedPullRequestListKey(github)).toBe(selectedKey);
    expect(selectedPullRequestListKey(gitlab)).not.toBe(selectedKey);
    expect(
      selectedPullRequestListKey({
        environmentId: "env-1",
        host: undefined,
        repository: "org/repo",
        number: 42,
      }),
    ).toBeNull();
    expect(
      selectedPullRequestListKey({
        environmentId: "env-1",
        host: "   ",
        repository: "org/repo",
        number: 42,
      }),
    ).toBeNull();
  });

  it("resolves a missing host only from matching environment and project ownership", () => {
    const projectA = ProjectId.make("project-a");
    const projectB = ProjectId.make("project-b");
    const github = scoped(42, { projectId: projectA, host: "github.com", repository: "Org/Repo" });
    const gitlab = scoped(42, { projectId: projectB, host: "gitlab.com", repository: "org/repo" });

    // Only another project's GitLab row remains (e.g. after search): leave selection unset.
    expect(
      resolveSelectedPullRequestListKey([gitlab], {
        environmentId: "env-1",
        projectId: projectA,
        host: undefined,
        repository: "org/repo",
        number: 42,
      }),
    ).toBeNull();

    // Unknown project ownership never guesses from the lone remaining row.
    expect(
      resolveSelectedPullRequestHost([github], {
        environmentId: "env-1",
        host: undefined,
        repository: "org/repo",
        number: 42,
      }),
    ).toBeNull();

    // Authoritative row for the selected project resolves its host even with another project's row present.
    expect(
      resolveSelectedPullRequestListKey([github, gitlab], {
        environmentId: "env-1",
        projectId: projectA,
        host: undefined,
        repository: "org/repo",
        number: 42,
      }),
    ).toBe("env-1:github.com:org/repo:42");

    // Multiple hosts owned by the same project remain ambiguous.
    expect(
      resolveSelectedPullRequestHost(
        [github, scoped(42, { projectId: projectA, host: "gitlab.com", repository: "org/repo" })],
        {
          environmentId: "env-1",
          projectId: projectA,
          host: undefined,
          repository: "org/repo",
          number: 42,
        },
      ),
    ).toBeNull();
  });

  it("preserves explicit host case-insensitively and returns null for null selection", () => {
    const entries = [
      scoped(42, { host: "github.com", repository: "org/repo" }),
      scoped(42, { host: "gitlab.com", repository: "org/repo" }),
    ];
    expect(
      resolveSelectedPullRequestHost(entries, {
        environmentId: "env-1",
        host: "GitHub.com",
        repository: "org/repo",
        number: 42,
      }),
    ).toBe("github.com");
    expect(resolveSelectedPullRequestHost(entries, null)).toBeNull();
  });
});
