import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  isSamePullRequestSelection,
  matchesPullRequestSelectionKey,
  pullRequestListEntryIdentityKey,
  pullRequestSelectionKey,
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

  it("keeps distinct GitLab nondefault ports separate even when URL.parse is missing and entry.host omits the port", () => {
    const port8443 = {
      ...entry(7, "2026-01-01T00:00:00Z", "2026-02-02T00:00:00Z"),
      provider: SourceControlProviderKind.make("gitlab"),
      host: "gitlab.example.test",
      repository: "acme/web",
      url: "https://gitlab.example.test:8443/acme/web/-/merge_requests/7",
      environmentId: "env-a",
    };
    const port9443 = {
      ...entry(7, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"),
      provider: SourceControlProviderKind.make("gitlab"),
      host: "gitlab.example.test",
      repository: "acme/web",
      url: "https://gitlab.example.test:9443/acme/web/-/merge_requests/7",
      environmentId: "env-b",
    };
    const defaultPort = {
      ...entry(7, "2026-01-01T00:00:00Z", "2026-02-03T00:00:00Z"),
      provider: SourceControlProviderKind.make("gitlab"),
      host: "gitlab.example.test",
      repository: "acme/web",
      url: "https://gitlab.example.test:443/acme/web/-/merge_requests/7",
      environmentId: "env-c",
    };
    const sameWithoutPort = {
      ...defaultPort,
      url: "https://gitlab.example.test/acme/web/-/merge_requests/7",
      environmentId: "env-d",
    };
    const originalParse = URL.parse;
    try {
      Object.defineProperty(URL, "parse", { value: undefined, configurable: true });
      expect(pullRequestListEntryIdentityKey(port8443)).toBe("gitlab.example.test:8443/acme/web#7");
      expect(pullRequestListEntryIdentityKey(port9443)).toBe("gitlab.example.test:9443/acme/web#7");
      expect(pullRequestListEntryIdentityKey(defaultPort)).toBe("gitlab.example.test/acme/web#7");
      expect(pullRequestListEntryIdentityKey(sameWithoutPort)).toBe(
        pullRequestListEntryIdentityKey(defaultPort),
      );
      expect(
        filterPullRequestList(
          [port8443, port9443, defaultPort, sameWithoutPort],
          DEFAULT_PR_LIST_CONTROLS,
          {},
          "",
          new Set(),
        ).map((row) => row.url),
      ).toEqual([
        "https://gitlab.example.test:443/acme/web/-/merge_requests/7",
        "https://gitlab.example.test:8443/acme/web/-/merge_requests/7",
        "https://gitlab.example.test:9443/acme/web/-/merge_requests/7",
      ]);
    } finally {
      Object.defineProperty(URL, "parse", { value: originalParse, configurable: true });
    }
  });

  it("distinguishes short Azure DevOps selectors by URL and by projectId when URL is absent", () => {
    const orgA = {
      ...entry(42, "2026-01-01T00:00:00Z", "2026-02-02T00:00:00Z"),
      provider: SourceControlProviderKind.make("azure-devops"),
      environmentId: "env-1",
      projectId: ProjectId.make("project-a"),
      host: "dev.azure.com",
      repository: "web",
      url: "https://dev.azure.com/org-a/platform/_git/web/pullrequest/42",
    };
    const orgB = {
      ...entry(42, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"),
      provider: SourceControlProviderKind.make("azure-devops"),
      environmentId: "env-1",
      projectId: ProjectId.make("project-b"),
      host: "dev.azure.com",
      repository: "web",
      url: "https://dev.azure.com/org-b/platform/_git/web/pullrequest/42",
    };

    expect(pullRequestSelectionKey(orgA)).not.toBe(pullRequestSelectionKey(orgB));
    expect(matchesPullRequestSelectionKey(pullRequestSelectionKey(orgA), orgA)).toBe(true);
    expect(matchesPullRequestSelectionKey(pullRequestSelectionKey(orgA), orgB)).toBe(false);

    const selectedWithoutUrl = {
      environmentId: "env-1",
      projectId: ProjectId.make("project-a"),
      host: "dev.azure.com",
      repository: "web",
      number: 42,
    };
    expect(matchesPullRequestSelectionKey(pullRequestSelectionKey(selectedWithoutUrl), orgA)).toBe(
      true,
    );
    expect(matchesPullRequestSelectionKey(pullRequestSelectionKey(selectedWithoutUrl), orgB)).toBe(
      false,
    );
    expect(isSamePullRequestSelection(orgA, selectedWithoutUrl)).toBe(true);
    expect(isSamePullRequestSelection(orgB, selectedWithoutUrl)).toBe(false);
    expect(isSamePullRequestSelection(orgA, { ...selectedWithoutUrl, projectId: undefined })).toBe(
      false,
    );
  });
});
