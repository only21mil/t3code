import { describe, expect, it } from "vite-plus/test";

import {
  ensureBrowseDirectoryPath,
  findProjectByPath,
  inferProjectTitleFromPath,
  resolveProjectPathForDispatch,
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

  it("keeps edge whitespace in POSIX workspace roots and derives non-blank titles", () => {
    expect(resolveProjectPathForDispatch("/workspace/client ", null, "Linux")).toBe(
      "/workspace/client ",
    );
    expect(resolveProjectPathForDispatch(" /workspace/client", null, "Linux")).toBe(
      "/workspace/client",
    );
    expect(resolveProjectPathForDispatch(" /workspace/client ", null, "Linux")).toBe(
      "/workspace/client ",
    );
    expect(resolveProjectPathForDispatch(" ~/code/repo", null, "Linux")).toBe("~/code/repo");
    expect(resolveProjectPathForDispatch(" ~/code/repo ", null, "Linux")).toBe("~/code/repo ");
    expect(resolveProjectPathForDispatch(" ./client ", "/workspace", "Linux")).toBe(
      "/workspace/client ",
    );
    expect(resolveProjectPathForDispatch("/workspace/client /", null, "Linux")).toBe(
      "/workspace/client ",
    );
    expect(resolveProjectPathForDispatch("/workspace/client /child/..", null, "Linux")).toBe(
      "/workspace/client ",
    );
    expect(resolveProjectPathForDispatch("./client /.", "/workspace", "Linux")).toBe(
      "/workspace/client ",
    );
    expect(ensureBrowseDirectoryPath("/workspace/client ")).toBe("/workspace/client /");
    expect(inferProjectTitleFromPath("/workspace/client ")).toBe("client");
    expect(inferProjectTitleFromPath("/workspace/   ")).toBe("workspace");
    expect(
      findProjectByPath([{ workspaceRoot: "/workspace/client" }], "/workspace/client "),
    ).toBeUndefined();
    expect(
      findProjectByPath([{ workspaceRoot: "/workspace/client " }], "/workspace/client /"),
    ).toEqual({ workspaceRoot: "/workspace/client " });
  });
});
