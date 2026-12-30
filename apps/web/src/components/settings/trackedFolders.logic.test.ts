import { describe, expect, it } from "vite-plus/test";

import { resolveTrackedFolderInput } from "./trackedFolders.logic";

describe("resolveTrackedFolderInput", () => {
  it.each([
    [
      "an absolute path that is not listed",
      { query: "/srv/repos/tools/", listedDirectoryPath: null, exactEntryPath: null },
      { path: "/srv/repos/tools", name: "tools" },
    ],
    [
      "a listed directory, which resolves the home prefix",
      { query: "~/code/", listedDirectoryPath: "/home/me/code", exactEntryPath: null },
      { path: "/home/me/code", name: "code" },
    ],
    [
      "an exact entry of the listed directory",
      {
        query: "~/code/tools",
        listedDirectoryPath: "/home/me/code",
        exactEntryPath: "/home/me/code/tools",
      },
      { path: "/home/me/code/tools", name: "tools" },
    ],
    [
      "a relative path to a folder whose name ends in a space",
      { query: "../demo /./", listedDirectoryPath: "/srv/demo ", exactEntryPath: null },
      { path: "/srv/demo ", name: "demo" },
    ],
    [
      "an unlisted absolute path ending in a space with leading space trimmed",
      { query: " /srv/demo ", listedDirectoryPath: null, exactEntryPath: null },
      { path: "/srv/demo ", name: "demo" },
    ],
  ])("resolves %s", (_label, input, expected) => {
    expect(
      resolveTrackedFolderInput({ platform: "linux", workspaceRoot: "/srv/current", ...input }),
    ).toEqual(expected);
  });
});
