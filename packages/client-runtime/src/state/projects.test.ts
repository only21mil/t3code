import { describe, expect, it } from "vite-plus/test";

import {
  ensureBrowseDirectoryPath,
  findProjectByPath,
  inferProjectTitleFromPath,
  resolveFolderPickerInitialPath,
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
});

describe("edge whitespace in project paths", () => {
  it("preserves trailing whitespace when normalizing and matching project paths", () => {
    expect(resolveProjectPathForDispatch("/workspace/demo ", null, "Linux")).toBe(
      "/workspace/demo ",
    );
    expect(resolveProjectPathForDispatch("/workspace/demo /", null, "Linux")).toBe(
      "/workspace/demo ",
    );
    expect(resolveProjectPathForDispatch("/workspace/demo /child/..", null, "Linux")).toBe(
      "/workspace/demo ",
    );
    expect(resolveProjectPathForDispatch("./demo /.", "/workspace", "Linux")).toBe(
      "/workspace/demo ",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\inbox\u3000\\", null, "Win32")).toBe(
      "C:\\Users\\me\\inbox\u3000",
    );
    expect(ensureBrowseDirectoryPath("/workspace/demo ")).toBe("/workspace/demo /");
    expect(
      findProjectByPath([{ workspaceRoot: "/workspace/demo" }], "/workspace/demo "),
    ).toBeUndefined();
    expect(
      findProjectByPath([{ workspaceRoot: "/workspace/demo " }], "/workspace/demo ")?.workspaceRoot,
    ).toBe("/workspace/demo ");
    expect(inferProjectTitleFromPath("/srv/demo ")).toBe("demo");
    expect(inferProjectTitleFromPath("/srv/   ")).toBe("srv");
    expect(inferProjectTitleFromPath("/tmp/   /")).toBe("tmp");
    expect(inferProjectTitleFromPath("/   ")).toBe("/");
    expect(inferProjectTitleFromPath("   ")).toBe("project");
    expect(inferProjectTitleFromPath("//server/share/   ")).toBe("share");
  });
});

describe("resolveFolderPickerInitialPath", () => {
  it.each([
    ["/workspace/demo /", "/workspace/demo "],
    ["./demo /", undefined],
  ])("keeps the space that ends the folder name in %j", (browseDirectoryPath, parentPath) => {
    expect(
      resolveFolderPickerInitialPath({
        browseDirectoryPath,
        browseParentPath: parentPath,
        currentProjectCwd: "/workspace",
        platform: "Linux",
      }),
    ).toBe("/workspace/demo ");
  });
});
