import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { Route as PullRequestsRoute } from "../../routes/_chat.pull-requests";
import { resolvePullRequestLinkedSelection } from "./usePullRequestListView";

function matchedSearch(url: string) {
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const pullRequests = createRoute({
    getParentRoute: () => chat,
    path: "pull-requests",
    validateSearch: PullRequestsRoute.options.validateSearch,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([pullRequests])]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  // useSearch reads matched-route search, which can differ from URL search.
  return router.matchRoutes(router.latestLocation).at(-1)?.search as
    | Record<string, unknown>
    | undefined;
}

describe("pull requests route search", () => {
  it("keeps a q that is text, including quoted digits", () => {
    expect(matchedSearch("/pull-requests?q=fix")?.q).toBe("fix");
    expect(matchedSearch("/pull-requests?q=%224089%22")?.q).toBe("4089");
  });

  it("keeps valid filters, sort, number, and ids", () => {
    expect(
      matchedSearch(
        "/pull-requests?draft=only&review=approved&checks=passing&sort=newest&number=42&selectedUrl=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F42&projectId=proj-1&environmentId=env-1&selectedProjectId=proj-2&selectedEnvironmentId=env-2",
      ),
    ).toMatchObject({
      draft: "only",
      review: "approved",
      checks: "passing",
      sort: "newest",
      number: 42,
      selectedUrl: "https://github.com/o/r/pull/42",
      projectId: "proj-1",
      environmentId: "env-1",
      selectedProjectId: "proj-2",
      selectedEnvironmentId: "env-2",
    });
  });

  it("resolves host from selectedUrl when selectedHost is absent and drops mismatched URLs", () => {
    const project = {
      id: ProjectId.make("proj-1"),
      environmentId: EnvironmentId.make("env-1"),
    };
    const gitlabUrl = "https://gitlab.com/org/repo/-/merge_requests/42";
    expect(
      resolvePullRequestLinkedSelection(
        {
          repository: "org/repo",
          number: 42,
          selectedUrl: gitlabUrl,
        },
        project,
      ),
    ).toEqual({
      environmentId: "env-1",
      projectId: "proj-1",
      repository: "org/repo",
      number: 42,
      host: "gitlab.com",
      url: gitlabUrl,
      revealUrl: gitlabUrl,
    });
    expect(
      resolvePullRequestLinkedSelection(
        {
          repository: "org/repo",
          number: 42,
          selectedHost: "github.com",
          selectedUrl: gitlabUrl,
        },
        project,
      ),
    ).toEqual({
      environmentId: "env-1",
      projectId: "proj-1",
      repository: "org/repo",
      number: 42,
      host: "github.com",
    });
  });
});
