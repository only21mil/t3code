import { describe, expect, it } from "vite-plus/test";

import {
  hasUnrepresentableProjectPathWhitespace,
  inferProjectTitleFromPath,
  resolveProjectPathForDispatch,
  resolveWorktreePathForDispatch,
} from "./projects.ts";

describe("resolveProjectPathForDispatch", () => {
  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });
});

describe("hasUnrepresentableProjectPathWhitespace", () => {
  it("rejects paths that would lose whitespace from the final folder name", () => {
    for (const path of [
      "/workspace/demo ",
      "/workspace/demo /",
      "/workspace/demo /child/..",
      "demo /.",
    ]) {
      expect(hasUnrepresentableProjectPathWhitespace(path, "Linux"), path).toBe(true);
    }
    expect(hasUnrepresentableProjectPathWhitespace("./demo /.", "Linux", "/workspace")).toBe(true);
  });

  it("allows a normal folder with a trailing slash and whitespace in a parent folder", () => {
    expect(hasUnrepresentableProjectPathWhitespace("/workspace/demo /child/", "Linux")).toBe(false);
  });
});

describe("resolveWorktreePathForDispatch", () => {
  it("keeps POSIX trailing whitespace while trimming stray leading whitespace and separators", () => {
    expect(resolveWorktreePathForDispatch("/tmp/repo/feature ", null, "Linux")).toBe(
      "/tmp/repo/feature ",
    );
    expect(resolveWorktreePathForDispatch("/tmp/repo/feature /", null, "Linux")).toBe(
      "/tmp/repo/feature ",
    );
    expect(resolveWorktreePathForDispatch(" /tmp/repo/feature ", null, "Linux")).toBe(
      "/tmp/repo/feature ",
    );
    expect(resolveWorktreePathForDispatch("/tmp/repo/a/../feature /", null, "Linux")).toBe(
      "/tmp/repo/feature ",
    );
    expect(resolveWorktreePathForDispatch("./sub ", "/tmp/repo/wt ", "Linux")).toBe(
      "/tmp/repo/wt /sub ",
    );
    expect(resolveWorktreePathForDispatch(" C:\\repo\\feature ", null, "win32")).toBe(
      "C:\\repo\\feature",
    );
  });
});
