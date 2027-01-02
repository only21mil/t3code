const IDENTITY = {
  PullRequest: ["environmentId", "projectId", "host", "repository", "number"],
  Issue: ["environmentId", "projectId", "tracker", "host", "scope", "issueKey"],
} as const;

type RouteParams = Readonly<Record<string, unknown>> | undefined;

function identityValue(
  name: keyof typeof IDENTITY,
  key: (typeof IDENTITY)[keyof typeof IDENTITY][number],
  params: RouteParams,
): unknown {
  const value = params?.[key] ?? "";
  return name === "PullRequest" &&
    (key === "host" || key === "repository") &&
    typeof value === "string"
    ? value.toLowerCase()
    : value;
}

/** Whether two routes' params name the same pull request or issue, so its open page can be reused. */
export function sameChangeRequestRoute(
  name: keyof typeof IDENTITY,
  left: RouteParams,
  right: RouteParams,
): boolean {
  return IDENTITY[name].every(
    (key) => identityValue(name, key, left) === identityValue(name, key, right),
  );
}
