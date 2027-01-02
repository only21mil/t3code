import { describe, expect, it } from "vite-plus/test";

import { sameChangeRequestRoute } from "./changeRequestRoutes.ts";

describe("sameChangeRequestRoute", () => {
  const pullRequest = {
    environmentId: "env-1",
    projectId: "project-a",
    repository: "acme/app",
    number: 42,
  };
  const issue = {
    environmentId: "env-1",
    projectId: "project-a",
    tracker: "github",
    scope: "acme/app",
    issueKey: "17",
  };

  it("reuses a page only for the same project, host and tracker", () => {
    expect(
      sameChangeRequestRoute(
        "PullRequest",
        { ...pullRequest, title: "Fix it" },
        { ...pullRequest, title: "#42" },
      ),
    ).toBe(true);
    expect(
      sameChangeRequestRoute("PullRequest", pullRequest, {
        ...pullRequest,
        projectId: "project-b",
      }),
    ).toBe(false);
    expect(
      sameChangeRequestRoute("PullRequest", pullRequest, {
        ...pullRequest,
        host: "ghe.example.com",
      }),
    ).toBe(false);
    expect(sameChangeRequestRoute("Issue", issue, { ...issue, tracker: "gitlab" })).toBe(false);
  });

  it("ignores repository and host casing for pull requests while keeping other boundaries", () => {
    const mixed = {
      ...pullRequest,
      host: "GitHub.com",
      repository: "Acme/App",
    };
    const lower = {
      ...pullRequest,
      host: "github.com",
      repository: "acme/app",
    };
    expect(sameChangeRequestRoute("PullRequest", mixed, lower)).toBe(true);
    expect(sameChangeRequestRoute("PullRequest", mixed, { ...lower, environmentId: "env-2" })).toBe(
      false,
    );
    expect(sameChangeRequestRoute("PullRequest", mixed, { ...lower, projectId: "project-b" })).toBe(
      false,
    );
    expect(
      sameChangeRequestRoute("PullRequest", mixed, { ...lower, host: "ghe.example.com" }),
    ).toBe(false);
    expect(
      sameChangeRequestRoute("PullRequest", mixed, { ...lower, repository: "acme/other" }),
    ).toBe(false);
    expect(sameChangeRequestRoute("PullRequest", mixed, { ...lower, number: 43 })).toBe(false);
  });
});
