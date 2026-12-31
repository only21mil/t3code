import { resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

type ThreadIssueLinkProject = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "repositoryIdentity"
>;

export function resolveThreadIssueLinkTarget(input: {
  readonly url: string;
  readonly projects: ReadonlyArray<ThreadIssueLinkProject>;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly issuesEnabled: boolean;
}) {
  if (!input.issuesEnabled) return null;
  const issue = resolveIssueLinkTarget({
    url: input.url,
    projects: input.projects.filter((project) => project.environmentId === input.environmentId),
    preferredProjectId: input.projectId,
  });
  if (issue === null) return null;
  return {
    environmentId: input.environmentId,
    projectId: issue.ref.projectId,
    tracker: issue.ref.tracker,
    ...(issue.ref.host === undefined ? {} : { host: issue.ref.host }),
    scope: issue.ref.scope,
    issueKey: issue.ref.key,
    title: `#${issue.ref.key}`,
    url: input.url,
  };
}
