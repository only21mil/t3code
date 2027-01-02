import type { NavigationState } from "@react-navigation/native";
import { pullRequestSelectionKey } from "./pullRequestList";

export function pullRequestSelectionKeyFromParams(params: unknown): string | null {
  if (typeof params !== "object" || params === null) return null;
  if (
    !("environmentId" in params) ||
    !("repository" in params) ||
    !("number" in params) ||
    typeof params.environmentId !== "string" ||
    typeof params.repository !== "string" ||
    typeof params.number !== "number"
  ) {
    return null;
  }
  const initialSummaryUrl =
    "initialSummary" in params &&
    typeof params.initialSummary === "object" &&
    params.initialSummary !== null &&
    "url" in params.initialSummary &&
    typeof params.initialSummary.url === "string"
      ? params.initialSummary.url
      : undefined;
  const navigationUrl =
    "navigationUrl" in params && typeof params.navigationUrl === "string"
      ? params.navigationUrl
      : undefined;
  return pullRequestSelectionKey({
    environmentId: params.environmentId,
    projectId:
      "projectId" in params && typeof params.projectId === "string" ? params.projectId : undefined,
    host: "host" in params && typeof params.host === "string" ? params.host : undefined,
    repository: params.repository,
    number: params.number,
    url: initialSummaryUrl ?? navigationUrl,
  });
}

export function selectedPullRequestKey(state: Pick<NavigationState, "routes" | "index">) {
  for (let index = state.index; index >= 0; index--) {
    const route = state.routes[index];
    if (!route) continue;
    if (route.name === "Home" || route.name.startsWith("Thread")) return null;
    if (!route.name.startsWith("PullRequest")) continue;
    const key = pullRequestSelectionKeyFromParams(route.params);
    if (key !== null) return key;
    if (route.name === "PullRequest") return null;
  }
  return null;
}
