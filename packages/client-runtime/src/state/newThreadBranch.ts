import type {
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRef,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
} from "@t3tools/contracts/git";
import { deriveLocalBranchNameFromRemoteRef } from "@t3tools/shared/git";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg } from "gt-i18n";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { type AtomCommandResult, mapAtomCommandResult, runAtomCommand } from "./runtime.ts";
import type { createVcsEnvironmentAtoms } from "./vcs.ts";

type VcsEnvironment = ReturnType<typeof createVcsEnvironmentAtoms>;

const VCS_REF_QUERY_MAX_LENGTH = 256;

export async function checkoutNewTaskBranch<E>(input: {
  readonly m: M;
  readonly branch: VcsRef;
  readonly project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot"> | null;
  readonly workspaceMode: "local" | "worktree";
  readonly readRefs: (request: {
    readonly environmentId: EnvironmentProject["environmentId"];
    readonly input: VcsListRefsInput;
  }) => Promise<AtomCommandResult<VcsListRefsResult, E>>;
  readonly switchRef: (request: {
    readonly environmentId: EnvironmentProject["environmentId"];
    readonly input: VcsSwitchRefInput;
  }) => Promise<AtomCommandResult<VcsSwitchRefResult, E>>;
}): Promise<AtomCommandResult<VcsRef, E | Error>> {
  const { m } = input;
  if (!input.project) {
    return AsyncResult.failure(
      Cause.fail(
        new Error(m(msg("The selected project is unavailable. Reconnect and try again."))),
      ),
    );
  }
  if (input.workspaceMode === "worktree") return AsyncResult.success(input.branch);

  // The picked ref's current flag, remote refs' missing worktrees and historical
  // thread metadata can all be stale, so Git is asked again before choosing.
  const localName = localBranchName(input.branch);
  let cursor: number | undefined;
  for (;;) {
    const refs = await input.readRefs({
      environmentId: input.project.environmentId,
      input: {
        cwd: input.project.workspaceRoot,
        // Bound the substring query; compare the full name across every page.
        query: localName.slice(0, VCS_REF_QUERY_MAX_LENGTH),
        refKind: "local",
        ...(cursor === undefined ? { refresh: true } : { cursor }),
      },
    });
    if (refs._tag === "Failure") return AsyncResult.failure(refs.cause);
    const local = refs.value.refs.find((ref) => ref.name === localName);
    if (
      local &&
      (!input.branch.isRemote || local.upstreamRef === `refs/remotes/${input.branch.name}`) &&
      (local.current || local.worktreePath)
    ) {
      if (local.current) return AsyncResult.success({ ...local, worktreePath: null });
      if (refs.value.isAtRepositoryRoot === undefined) {
        return AsyncResult.failure(
          Cause.fail(
            new Error(
              m(
                msg(
                  "The server did not report whether this project is at the repository root, so this worktree cannot be reused safely. Update the server or choose another branch.",
                ),
              ),
            ),
          ),
        );
      }
      if (!refs.value.isAtRepositoryRoot) {
        return AsyncResult.failure(
          Cause.fail(
            new Error(
              m(
                msg(
                  "This project is a repository subdirectory. Choose another branch or add the repository root as a project to reuse this worktree.",
                ),
              ),
            ),
          ),
        );
      }
      return AsyncResult.success(local);
    }
    if (local || refs.value.nextCursor === null) break;
    cursor = refs.value.nextCursor;
  }

  const result = await input.switchRef({
    environmentId: input.project.environmentId,
    input: { cwd: input.project.workspaceRoot, refName: input.branch.name },
  });
  return mapAtomCommandResult(result, (value) => ({
    ...input.branch,
    current: true,
    isRemote: false,
    name: value.refName ?? input.branch.name,
    worktreePath: null,
  }));
}

let latestRequest = 0;
const folderCheckouts = new Map<string, Promise<unknown>>();

/**
 * Where "New thread on <branch>" runs: the thread's own worktree, else the project folder once it
 * is on the branch, else the worktree that has it. A checkout cannot be undone, so each folder
 * takes one at a time. Null once a newer request replaced this one.
 */
export async function prepareNewThreadOnBranch(input: {
  readonly m: M;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly vcs: {
    readonly [K in "readRefs" | "switchRef"]: Pick<VcsEnvironment[K], "label" | "run">;
  };
  readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "branch" | "worktreePath">;
  readonly workspaceRoot: string | null;
  /** Called only when the branch takes a moment; returns what hides it. */
  readonly showProgress: () => () => void;
}) {
  const { m, registry, vcs, thread, workspaceRoot } = input;
  const { environmentId, branch, worktreePath } = thread;
  const request = ++latestRequest;
  if (worktreePath || branch === null) return AsyncResult.success({ branch, worktreePath });
  const folder = JSON.stringify([environmentId, workspaceRoot]);
  const checkout = (folderCheckouts.get(folder) ?? Promise.resolve()).then(() =>
    request !== latestRequest
      ? null
      : checkoutNewTaskBranch({
          m,
          branch: { name: branch, current: false, isDefault: false, worktreePath: null },
          project: workspaceRoot === null ? null : { environmentId, workspaceRoot },
          workspaceMode: "local",
          readRefs: (target) =>
            runAtomCommand(registry, vcs.readRefs, target, { reportFailure: false }),
          switchRef: (target) =>
            runAtomCommand(registry, vcs.switchRef, target, { reportFailure: false }),
        }),
  );
  folderCheckouts.set(folder, checkout);
  let hideProgress: (() => void) | undefined;
  // oxlint-disable-next-line effecttsgo/global-timers -- Menus call this outside an Effect runtime.
  const timer = setTimeout(() => (hideProgress = input.showProgress()), 300);
  const result = await checkout;
  clearTimeout(timer);
  hideProgress?.();
  if (result === null || request !== latestRequest) return null;
  return mapAtomCommandResult(result, (ref) => ({
    branch: ref.name,
    // A rebase holds the branch in the project folder without having it checked out.
    worktreePath: ref.worktreePath === workspaceRoot ? null : (ref.worktreePath ?? null),
  }));
}

function localBranchName(branch: VcsRef): string {
  return branch.isRemote
    ? deriveLocalBranchNameFromRemoteRef(branch.name, branch.remoteName)
    : branch.name;
}
