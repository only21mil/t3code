import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadIssueLinkTarget } from "./threadLinkNavigation.ts";

const project = {
  id: ProjectId.make("project-1"),
  environmentId: EnvironmentId.make("environment-1"),
  repositoryIdentity: {
    canonicalKey: "github.com/acme/api",
    provider: SourceControlProviderKind.make("github"),
    displayName: "acme/api",
    owner: "acme",
    name: "api",
  },
};

describe("resolveThreadIssueLinkTarget", () => {
  it("routes a GitHub issue link to the native issue screen when issues are enabled", () => {
    expect(
      resolveThreadIssueLinkTarget({
        url: "https://github.com/acme/api/issues/123",
        projects: [project as never],
        environmentId: project.environmentId,
        projectId: project.id,
        issuesEnabled: true,
      }),
    ).toEqual({
      environmentId: project.environmentId,
      projectId: project.id,
      tracker: "github",
      host: "github.com",
      scope: "acme/api",
      issueKey: "123",
      title: "#123",
      url: "https://github.com/acme/api/issues/123",
    });
  });

  it("leaves issue links unresolved when the environment does not support issues", () => {
    expect(
      resolveThreadIssueLinkTarget({
        url: "https://github.com/acme/api/issues/123",
        projects: [project as never],
        environmentId: project.environmentId,
        projectId: project.id,
        issuesEnabled: false,
      }),
    ).toBeNull();
  });
});
