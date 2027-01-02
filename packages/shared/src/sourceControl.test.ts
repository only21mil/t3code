import { describe, expect, it } from "vite-plus/test";

import { isSshRemoteUrl, userlessScpRemoteHost } from "./sourceControl.ts";

describe("isSshRemoteUrl", () => {
  it.each([
    "git@github.com:owner/repo.git",
    "ssh://git@github.com/owner/repo.git",
    "git+ssh://git@github.com/owner/repo.git",
    "ssh+git://git@github.com/owner/repo.git",
    "GIT+SSH://git@github.com/owner/repo.git",
    "SSH+GIT://git@github.com/owner/repo.git",
    "github.com:owner/repo.git",
  ])("reads %s as SSH", (remoteUrl) => {
    expect(isSshRemoteUrl(remoteUrl)).toBe(true);
  });

  it.each([
    "https://github.com/owner/repo.git",
    "http://github.com/owner/repo.git",
    "git://github.com/owner/repo.git",
    "C:/repos/repo",
    "-oProxyCommand=x@github.com:owner/repo.git",
  ])("does not read %s as SSH", (remoteUrl) => {
    expect(isSshRemoteUrl(remoteUrl)).toBe(false);
    expect(userlessScpRemoteHost(remoteUrl)).toBeNull();
  });
});
