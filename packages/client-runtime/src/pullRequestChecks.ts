import type {
  PullRequestCheck,
  PullRequestChecks,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";

export function resolvePullRequestDetailChecks(
  detail: PullRequestDetail | null,
  checks: PullRequestChecks | null,
  checksAreNewer: boolean,
): PullRequestDetail | null {
  if (detail === null || checks === null) return detail;
  const newer =
    detail.observedAt !== undefined && checks.observedAt !== undefined
      ? checks.observedAt >= detail.observedAt
      : checksAreNewer;
  if (!newer) return detail;
  // Older servers omit the count. Their check rows can still confirm that nothing needs approval.
  const workflowApprovalsRequired =
    checks.workflowApprovalsRequired ??
    (detail.workflowApprovalsRequired !== undefined &&
    !checks.checks.some((check) => check.status === "action-required")
      ? 0
      : detail.workflowApprovalsRequired);
  return {
    ...detail,
    state: detail.state === "merged" ? "merged" : checks.state,
    checks: checks.checks,
    ...(workflowApprovalsRequired === undefined ? {} : { workflowApprovalsRequired }),
  };
}

export interface PullRequestCheckCounts {
  readonly checks: ReadonlyArray<PullRequestCheck>;
  readonly total: number;
  readonly failed: number;
  readonly pending: number;
  readonly actionRequired: number;
  readonly passed: number;
  readonly incomplete: boolean;
}

/** Splits placeholder entries out so incomplete host reads never inflate real check counts. */
export function partitionPullRequestChecks(
  checks: ReadonlyArray<PullRequestCheck>,
): PullRequestCheckCounts {
  const realChecks: PullRequestCheck[] = [];
  let failed = 0;
  let pending = 0;
  let actionRequired = 0;
  let passed = 0;
  let incomplete = false;
  for (const check of checks) {
    if (check.placeholder === true) {
      incomplete = true;
      continue;
    }
    realChecks.push(check);
    if (check.status === "failure" || check.status === "cancelled") failed += 1;
    else if (check.status === "pending") pending += 1;
    else if (check.status === "action-required") actionRequired += 1;
    else if (check.status === "success") passed += 1;
  }
  return {
    checks: realChecks,
    total: realChecks.length,
    failed,
    pending,
    actionRequired,
    passed,
    incomplete,
  };
}

/** Checks still running are worth a tighter poll than a settled head. */
export function pullRequestChecksRefreshIntervalMs(
  checks: ReadonlyArray<PullRequestCheck>,
): number {
  return checks.length === 0 ||
    checks.some(
      (check) =>
        check.placeholder !== true &&
        (check.status === "pending" || check.status === "action-required"),
    )
    ? 45_000
    : 60_000;
}
