import {
  makeSourceControlDefinitionRegistry,
  recognizeRemoteWith,
} from "@t3tools/source-control-core/shared/definition";
import { makeThreadPullRequests } from "@t3tools/source-control-core/shared/threadPullRequests";
import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";

const parse = (url: string) => definition.parseChangeRequestUrl(new URL(url));

describe("GitHub change request URLs", () => {
  it("reads a pull request on any host, lower-casing host and repository", () => {
    expect(parse("https://github.com/T3Tools/T3Code/pull/123/files?w=1#diff")).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      number: 123,
      repositoryUrl: "https://github.com/T3Tools/T3Code",
    });
    expect(parse("https://GHE.Example.com:8443/acme/web/pull/42/")).toEqual({
      host: "ghe.example.com",
      repository: "acme/web",
      number: 42,
      repositoryUrl: "https://ghe.example.com:8443/acme/web",
    });
  });

  it("builds pull request URLs below the repository, keeping an HTTP remote's origin", () => {
    expect(
      definition.changeRequestUrl({
        host: "github.acme.test",
        repository: "platform/api",
        number: 7,
        remoteUrl: "http://token@github.acme.test:8443/team/default.git",
      }),
    ).toBe("http://github.acme.test:8443/platform/api/pull/7");
    for (const remoteUrl of [
      "git@github.acme.test:team/default.git",
      "git://github.acme.test/team/default.git",
      "http://other.test/team/default.git",
    ]) {
      expect(
        definition.changeRequestUrl({
          host: "github.acme.test",
          repository: "platform/api",
          number: 9,
          remoteUrl,
        }),
        remoteUrl,
      ).toBe("https://github.acme.test/platform/api/pull/9");
    }
    expect(
      definition.changeRequestUrl({
        host: "github.com",
        repository: "pull/1",
        number: 43,
        webUrl: "https://github.com/pull/1",
      }),
    ).toBe("https://github.com/pull/1/pull/43");
    expect(
      definition.changeRequestUrl({
        host: "ssh.github.com",
        repository: "pingdotgg/t3code",
        number: 1,
        remoteUrl: "ssh://git@ssh.github.com:443/pingdotgg/t3code.git",
        webUrl: undefined,
      }),
    ).toBe("https://github.com/pingdotgg/t3code/pull/1");
    expect(
      definition.changeRequestUrl({
        host: "SSH.GitHub.COM",
        repository: "pingdotgg/t3code",
        number: 1,
        remoteUrl: "git@ssh.github.com:pingdotgg/t3code.git",
      }),
    ).toBe("https://github.com/pingdotgg/t3code/pull/1");
    expect(
      definition.changeRequestUrl({
        host: "ssh.github.com",
        repository: "pingdotgg/t3code",
        number: 1,
        remoteUrl: "https://ssh.github.com:8443/pingdotgg/t3code.git",
      }),
    ).toBe("https://github.com/pingdotgg/t3code/pull/1");
  });

  it("turns GitHub's shared issue route into a pull request candidate", () => {
    const candidate = (url: string) =>
      definition.changeRequestUrlFromReferenceAutolink(new URL(url));
    expect(candidate("https://github.com/pingdotgg/t3code/issues/8600#issuecomment-1")).toBe(
      "https://github.com/pingdotgg/t3code/pull/8600#issuecomment-1",
    );
    expect(candidate("https://code.github.example.com/acme/web/issues/42")).toBe(
      "https://code.github.example.com/acme/web/pull/42",
    );
    expect(candidate("https://github.com/pingdotgg/t3code/issues/not-a-number")).toBeNull();
    expect(candidate("https://code.example.test/acme/web/issues/42")).toBeNull();
  });
});

describe("GitHub commit URLs", () => {
  const parseCommit = (url: string) => definition.parseCommitUrl(new URL(url), false);

  it("reads pull request changes commit URLs and rejects ranges or files paths", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(parseCommit(`https://github.com/t3tools/t3code/pull/42/changes/${sha}`)).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      sha,
    });
    for (const url of [
      `https://github.com/t3tools/t3code/pull/42/changes/${sha}..${sha}`,
      `https://github.com/t3tools/t3code/pull/42/files/${sha}`,
    ]) {
      expect(parseCommit(url), url).toBeNull();
    }
  });

  it("links ssh.github.com commits on github.com", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(
      definition.commitUrl({
        host: "ssh.github.com",
        repository: "pingdotgg/t3code",
        sha,
        remoteUrl: "ssh://git@ssh.github.com:443/pingdotgg/t3code.git",
        webUrl: undefined,
      }),
    ).toBe(`https://github.com/pingdotgg/t3code/commit/${sha}`);
    expect(
      definition.commitUrl({
        host: "SSH.GitHub.COM",
        repository: "pingdotgg/t3code",
        sha,
        remoteUrl: "git@ssh.github.com:pingdotgg/t3code.git",
      }),
    ).toBe(`https://github.com/pingdotgg/t3code/commit/${sha}`);
  });
});

describe("GitHub CLI commands", () => {
  it("recognizes shell pull request creates, including gh's `new` alias", () => {
    for (const command of ["gh pr create --fill", "gh pr new --fill"]) {
      expect(definition.changeRequestCreateCommand.test(command), command).toBe(true);
    }
    expect(definition.changeRequestCreateCommand.test("gh pr view 7")).toBe(false);
  });
});

describe("GitHub remotes", () => {
  const recognize = (url: string) => recognizeRemoteWith(definition, url);

  it("recognises github.com, ghe.com subdomains and hosts with a github label", () => {
    expect(recognize("deploy@github.com:owner/repo.git")).toEqual({
      kind: "github",
      name: "GitHub",
      baseUrl: "https://github.com",
    });
    expect(recognize("https://acme.ghe.com/owner/repo.git")).toEqual({
      kind: "github",
      name: "GitHub Self-Hosted",
      baseUrl: "https://acme.ghe.com",
    });
    expect(recognize("git@acme.ghe.com:owner/repo.git")?.kind).toBe("github");
    expect(recognize("https://github.example.com:8443/owner/repo.git")?.baseUrl).toBe(
      "https://github.example.com:8443",
    );
    expect(recognize("ssh://git@ssh.github.com:443/pingdotgg/t3code.git")).toEqual({
      kind: "github",
      name: "GitHub",
      baseUrl: "https://github.com",
    });
    expect(recognize("git@ssh.github.com:pingdotgg/t3code.git")).toEqual({
      kind: "github",
      name: "GitHub",
      baseUrl: "https://github.com",
    });
  });
});

describe("GitHub repository keys", () => {
  const registry = makeSourceControlDefinitionRegistry([definition]);
  const threadPullRequests = makeThreadPullRequests(registry);

  it.each([
    "git@github.com:Pingdotgg/T3Code.git",
    "git@ssh.github.com:Pingdotgg/T3Code.git",
    "ssh://git@ssh.github.com:443/Pingdotgg/T3Code.git",
  ])("names %s on github.com, where its pull requests live", (remoteUrl) => {
    const canonicalKey = registry.repositoryKeyFromRemote(remoteUrl);
    expect(canonicalKey).toBe("github.com/pingdotgg/t3code");
    const link = parse("https://github.com/pingdotgg/t3code/pull/5")!;
    expect(
      definition.isChangeRequestInRepository(
        {
          canonicalKey,
          displayName: "pingdotgg/t3code",
          locator: { source: "git-remote", remoteName: "origin", remoteUrl },
        },
        link,
      ),
    ).toBe(true);
    expect(registry.changeRequestHost({ canonicalKey }, "github")).toBe("github.com");
  });

  it("matches pull requests against saved ssh.github.com identities and keys", () => {
    const saved = {
      canonicalKey: "ssh.github.com/pingdotgg/t3code",
      displayName: "pingdotgg/t3code",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "ssh://git@ssh.github.com:443/pingdotgg/t3code.git",
      },
    };
    const link = parse("https://github.com/pingdotgg/t3code/pull/5")!;
    expect(definition.isChangeRequestInRepository(saved, link)).toBe(true);
    expect(definition.canReadChangeRequestOnHost(saved, link)).toBe(true);
    expect(definition.checkoutChangeRequestHost(saved)).toBe("github.com");
    expect(registry.changeRequestHost(saved, "github")).toBe("github.com");
    expect(registry.canonicalRepositoryKey("ssh.github.com/pingdotgg/t3code")).toBe(
      "github.com/pingdotgg/t3code",
    );
    expect(registry.canonicalRepositoryKey("SSH.GitHub.COM/pingdotgg/t3code")).toBe(
      "github.com/pingdotgg/t3code",
    );
    expect(registry.canonicalRepositoryKey("ssh.github.com/pingdotgg/t3code/extra")).toBe(
      "ssh.github.com/pingdotgg/t3code/extra",
    );
    expect(
      threadPullRequests.threadPullRequestKeysEqual(
        { host: "ssh.github.com", repository: "acme/one", number: 42 },
        {
          host: "github.com",
          repository: "acme/one",
          number: 42,
          url: "https://github.com/acme/one/pull/42",
        },
      ),
    ).toBe(true);
  });
});

describe("GitHub media URLs", () => {
  const media = (url: string) => definition.mediaUrl(new URL(url));

  it("fetches every spelling of an upload or committed file from one canonical URL", () => {
    expect(
      media("https://github.com/user-attachments/assets/1a1842fb-6383-492f-873c-57aa0033fa6c"),
    ).toEqual({
      fetchUrl: "https://github.com/user-attachments/assets/1a1842fb-6383-492f-873c-57aa0033fa6c",
      fileName: "1a1842fb-6383-492f-873c-57aa0033fa6c",
      kind: "unknown",
      immutable: true,
    });
    expect(media("https://github.com/owner/repo/blob/main/docs/shot.png")).toEqual({
      fetchUrl: "https://raw.githubusercontent.com/owner/repo/main/docs/shot.png",
      fileName: "shot.png",
    });
    expect(media("https://github.com/owner/repo/assets/45952064/1a1842fb")).toEqual({
      fetchUrl: "https://github.com/owner/repo/assets/45952064/1a1842fb",
      fileName: "1a1842fb",
      kind: "unknown",
      immutable: true,
    });
    expect(media("https://media.githubusercontent.com/media/owner/repo/main/a.mp4")).toEqual({
      fetchUrl: "https://media.githubusercontent.com/media/owner/repo/main/a.mp4",
      fileName: "a.mp4",
    });
    expect(media("https://raw.githubusercontent.com/o/r/main/100%.png")?.fileName).toBe("100%.png");
    expect(
      media("https://github.com/owner/repo/releases/download/v1%2Btest/shot%20%231%25.png?x=1#a"),
    ).toEqual({
      fetchUrl: "https://github.com/owner/repo/releases/download/v1%2Btest/shot%20%231%25.png",
      fileName: "shot #1%.png",
    });
    expect(
      media("https://www.github.com/owner/repo/releases/download/release%2Fv1/shot.png")?.fetchUrl,
    ).toBe("https://github.com/owner/repo/releases/download/release%2Fv1/shot.png");
  });

  it("claims nothing a request without a credential loads just as well", () => {
    for (const url of [
      "https://example.com/shot.png",
      "http://github.com/user-attachments/assets/1a1842fb",
      "https://github.com/owner/repo/pull/1",
      "https://github.com/owner/repo/blob/main/",
      "https://objects.githubusercontent.com/github-production-user-asset/shot.png",
      "https://user:password@github.com/owner/repo/releases/download/v1/shot.png",
      "https://github.com/owner/repo/releases/download/v1/shot%2Fprivate.png",
    ]) {
      expect(media(url), url).toBeNull();
    }
  });
});

describe("GitHub repository page URLs", () => {
  const repositoryUrl = (url: string) => definition.repositoryUrlFromPage(new URL(url), false);

  it("normalizes repository pages and bare URLs while leaving reserved and unknown paths alone", () => {
    expect(repositoryUrl("https://github.com/o/r?tab=readme-ov-file#readme")).toBe(
      "https://github.com/o/r",
    );
    expect(repositoryUrl("https://github.com/o/r.git?ref=main")).toBe("https://github.com/o/r.git");
    expect(repositoryUrl("https://github.com/o/r/pulls")).toBe("https://github.com/o/r");
    for (const page of [
      "fork",
      "forks",
      "new/main/docs?filename=guide.md",
      "upload/main",
      "delete/main/README.md",
      "insights",
      "pkgs/container/app",
      "queue/main",
      "rules",
      "contributors",
      "archive/refs/heads/main.zip",
      "releases.atom",
    ]) {
      expect(repositoryUrl(`https://github.com/o/r/${page}`), page).toBe("https://github.com/o/r");
    }
    expect(repositoryUrl("https://github.com/o/r/security/advisories")).toBe(
      "https://github.com/o/r",
    );
    expect(repositoryUrl("https://token@acme.ghe.com:8443/o/r/releases/tag/v1?x=1#y")).toBe(
      "https://token@acme.ghe.com:8443/o/r",
    );
    for (const url of [
      "https://github.com/orgs/pingdotgg/discussions",
      "https://github.com/pulls/review-requested?query=foo",
      "https://github.com/o/r/commit-list",
    ]) {
      expect(repositoryUrl(url), url).toBeNull();
    }
  });
});
