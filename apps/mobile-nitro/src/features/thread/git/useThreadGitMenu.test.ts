import { describe, expect, it, vi } from "vite-plus/test";

import { dispatchNavigationBarAction } from "../../../ui/navigationBarAction.ts";
import { gitQuickActionMenuId } from "./quickActionMenu.ts";

describe("git quick-action menu identity", () => {
  it("changes the row id across checkout, branch, and action changes", () => {
    const base = gitQuickActionMenuId({
      cwd: "/work/repo",
      branch: "topic",
      kind: "run_action",
      action: "commit",
    });

    expect(
      gitQuickActionMenuId({
        cwd: "/work/other-wt",
        branch: "topic",
        kind: "run_action",
        action: "commit",
      }),
    ).not.toBe(base);
    expect(
      gitQuickActionMenuId({
        cwd: "/work/repo",
        branch: "other",
        kind: "run_action",
        action: "commit",
      }),
    ).not.toBe(base);
    expect(
      gitQuickActionMenuId({
        cwd: "/work/repo",
        branch: null,
        kind: "run_action",
        action: "commit",
      }),
    ).not.toBe(base);
    expect(
      gitQuickActionMenuId({
        cwd: "/work/repo",
        branch: "topic",
        kind: "run_action",
        action: "commit_push",
      }),
    ).not.toBe(base);
    expect(
      gitQuickActionMenuId({
        cwd: "/work/repo",
        branch: "topic",
        kind: "run_pull",
        action: undefined,
      }),
    ).not.toBe(base);
  });

  it("rejects a stale quick-action ID without running the newer row or fallback header action", () => {
    const staleTopicId = gitQuickActionMenuId({
      cwd: "/work/repo",
      branch: "topic",
      kind: "run_action",
      action: "commit",
    });
    const currentOtherId = gitQuickActionMenuId({
      cwd: "/work/repo",
      branch: "other",
      kind: "run_action",
      action: "commit",
    });
    const onCommitOther = vi.fn();
    const onHeaderAction = vi.fn();

    const menuItems = [{ id: currentOtherId, onPress: onCommitOther }];
    const actions = {
      items: [{ id: "files" }],
      onSelect: onHeaderAction,
    };

    expect(dispatchNavigationBarAction({ id: staleTopicId, menuItems, actions })).toBe(false);
    expect(onCommitOther).not.toHaveBeenCalled();
    expect(onHeaderAction).not.toHaveBeenCalled();

    expect(dispatchNavigationBarAction({ id: currentOtherId, menuItems, actions })).toBe(true);
    expect(onCommitOther).toHaveBeenCalledTimes(1);
    expect(onHeaderAction).not.toHaveBeenCalled();

    expect(dispatchNavigationBarAction({ id: "files", menuItems, actions })).toBe(true);
    expect(onHeaderAction).toHaveBeenCalledWith("files");
  });
});
