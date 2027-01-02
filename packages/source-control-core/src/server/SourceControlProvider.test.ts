import { assert, it } from "@effect/vitest";

import { parseGitRemoteHost } from "../shared/definition.ts";
import {
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it.each([
  ["git+ssh://git@ssh.github.com:443/pingdotgg/t3code.git", "ssh.github.com", "ssh.github.com"],
  ["ssh+git://git@git.example.test:2222/team/repo.git", "git.example.test", "git.example.test"],
  ["https://git.example.test:8443/team/repo.git", "git.example.test:8443", "git.example.test"],
])("parses host and hostname of %s", (remoteUrl, host, hostname) => {
  assert.deepStrictEqual(parseGitRemoteHost(remoteUrl), { remoteUrl, host, hostname });
});

it.each([
  ["git@github.com:T3Tools/t3code.git", "T3Tools/t3code"],
  ["git@[2001:db8::1]:Team/Repo.git", "Team/Repo"],
  ["[git@2001:db8::1]:Team/Repo.git", "Team/Repo"],
  ["gitlab.com:T3Tools/platform/t3code", "T3Tools/platform/t3code"],
  ["https://github.com/T3Tools/t3code.git", "T3Tools/t3code"],
  ["https://dev.azure.com/Acme/My Project/_git/My Repo", "Acme/My Project/_git/My Repo"],
  ["ssh://git@git.example.test/Team Repos/My App.git", "Team Repos/My App"],
  ["ssh://git@git.example.test/team#1/spec#2026.git", "team#1/spec#2026"],
  ["git+ssh://git@git.example.test/team#1/spec#2026.git", "team#1/spec#2026"],
  ["ssh+git://git@git.example.test/Team%2fDocs%2F/Repo.git", "Team/Docs/Repo"],
  ["git+ssh://git@github.com:22/T3Tools/t3code.git?ref=main", "T3Tools/t3code"],
  ["git://git.example.test/team#1/spec#2026.git", "team#1/spec#2026"],
  ["git://git.example.test/Team%2fDocs%2F/Repo.git", "Team/Docs/Repo"],
  ["git@git.example.test:Team%2FDocs/Repo.git", "Team%2FDocs/Repo"],
  ["https://dev azure.com/Acme/Repo", null],
  ["https://dev.azure.com/Acme/My\tProject/_git/My Repo", null],
  ["https://dev.azure.com/Acme/ /My Repo", null],
  ["C:/repos/t3code", null],
  ["file:///tmp/T3Tools/t3code.git", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
