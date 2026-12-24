import { describe, expect, it } from "vite-plus/test";

import {
  fillNewTaskWorkspaceBranch,
  filterNewTaskBranches,
  resolveNewTaskBranchWorktreePath,
  resolveNewTaskDraftWorkspace,
  resolveNewTaskWorkspaceSelection,
} from "./new-task-context-presentation";

describe("resolveNewTaskWorkspaceSelection", () => {
  const fallback = { mode: "worktree", branch: null, worktreePath: null } as const;

  it("falls back to the current checkout when a non-git project defaults to worktree", () => {
    expect(
      resolveNewTaskWorkspaceSelection({ selection: undefined, fallback, isGitRepo: false }),
    ).toEqual({ mode: "local", branch: null, worktreePath: null });
  });
});

describe("resolveNewTaskBranchWorktreePath", () => {
  it("does not reuse an existing worktree while creating a new one", () => {
    expect(
      resolveNewTaskBranchWorktreePath({
        workspaceMode: "worktree",
        projectCwd: "/repo",
        branchWorktreePath: "/repo/.t3/worktrees/feature",
      }),
    ).toBeNull();
  });

  it("treats the repository root as the current checkout for a subfolder project", () => {
    expect(
      resolveNewTaskBranchWorktreePath({
        workspaceMode: "local",
        projectCwd: "/repo/packages/app",
        projectCheckoutRoot: "/repo",
        branchWorktreePath: "/repo",
      }),
    ).toBeNull();

    expect(
      resolveNewTaskDraftWorkspace({
        selection: {
          mode: "local",
          branch: null,
          worktreePath: null,
          followsCurrentCheckout: true,
        },
        canChooseWorkspace: true,
        defaultMode: "local",
        defaultModeSettled: true,
        isGitRepo: true,
        branches: [{ name: "feature", current: true, isDefault: false, worktreePath: "/repo" }],
        projectCwd: "/repo/packages/app",
        projectCheckoutRoot: "/repo",
      }),
    ).toEqual({
      mode: "local",
      branch: "feature",
      worktreePath: null,
      followsCurrentCheckout: true,
    });
  });
});

describe("fillNewTaskWorkspaceBranch", () => {
  const branches = [
    { name: "origin/main", current: false, isDefault: true, isRemote: true },
    { name: "feature", current: true, isDefault: false, worktreePath: "/repo-feature" },
  ];
  const base = {
    branches,
    projectCwd: "/repo",
    worktreeDefaultSettled: true,
  };

  it("bases a new worktree on the default branch, even when only the remote has it", () => {
    expect(
      fillNewTaskWorkspaceBranch({
        ...base,
        selection: { mode: "worktree", branch: null, worktreePath: null },
      }),
    ).toEqual({ mode: "worktree", branch: "origin/main", worktreePath: null });
  });

  it("follows the current checkout only for a local selection the user just chose", () => {
    const selection = { mode: "local", branch: null, worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
    expect(
      fillNewTaskWorkspaceBranch({
        ...base,
        selection: { ...selection, followsCurrentCheckout: true },
        projectCheckoutRoot: "/repo",
      }),
    ).toEqual({
      mode: "local",
      branch: "feature",
      worktreePath: "/repo-feature",
      followsCurrentCheckout: true,
    });
  });

  it("keeps an explicit branch", () => {
    const selection = { mode: "worktree", branch: "release", worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
  });
});

describe("filterNewTaskBranches", () => {
  it("finds a Greek branch when the uppercase query prefix ends in sigma", () => {
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      expect(filterNewTaskBranches([{ name: "feature/ΟΣΑ" }], query)).toEqual([
        { name: "feature/ΟΣΑ" },
      ]);
    }
  });
});
