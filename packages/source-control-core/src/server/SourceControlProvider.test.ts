import { assert, it } from "@effect/vitest";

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
  ["git@github.com:T3Tools/t3code.git", "T3Tools/t3code"],
  ["git@[2001:db8::1]:Team/Repo.git", "Team/Repo"],
  ["[git@2001:db8::1]:Team/Repo.git", "Team/Repo"],
  ["gitlab.com:T3Tools/platform/t3code", "T3Tools/platform/t3code"],
  ["https://github.com/T3Tools/t3code.git", "T3Tools/t3code"],
  ["https://dev.azure.com/Acme/My Project/_git/My Repo", "Acme/My Project/_git/My Repo"],
  ["ssh://git@git.example.test/Team Repos/My App.git", "Team Repos/My App"],
  ["ssh://git@git.example.test/team#1/spec#2026.git", "team#1/spec#2026"],
  ["git+ssh://git@github.com/Owner/Repo.git", "Owner/Repo"],
  ["ssh+git://git@github.com/Owner/Repo.git", "Owner/Repo"],
  ["git+ssh://git@git.example.test/team#1/spec#2026.git?ref=main", "team#1/spec#2026"],
  ["ssh+git://git@git.example.test/Team Repos/My App.git?ref=main", "Team Repos/My App"],
  ["git+ssh://git@git.example.test/Team%2FDocs/Repo.git", "Team/Docs/Repo"],
  ["ssh+git://git@git.example.test/Team%2fDocs%2F/Repo.git", "Team/Docs/Repo"],
  ["ssh://git@github.com/Team%2DDocs/Repo.git", "Team-Docs/Repo"],
  ["git+ssh://git@github.com/Team%2DDocs/Repo.git", "Team-Docs/Repo"],
  ["ssh+git://git@github.com/Team%2ddocs/Repo%2Egit", "Team-docs/Repo"],
  ["git+ssh://git@git.example.test/%7Ealice/Repo%5Fname.git", "~alice/Repo_name"],
  ["git+ssh://git@git.example.test/Team%252DDocs/Repo.git", "Team%252DDocs/Repo"],
  ["git+ssh://git@[2001:db8::1]/Team/Repo.git", "Team/Repo"],
  ["git://git.example.test/team#1/spec#2026.git", "team#1/spec#2026"],
  ["git://git.example.test/Team%2fDocs%2F/Repo.git", "Team/Docs/Repo"],
  ["git@git.example.test:Team%2FDocs/Repo.git", "Team%2FDocs/Repo"],
  ["git@git.example.test:Team%2DDocs/Repo.git", "Team%2DDocs/Repo"],
  ["https://dev azure.com/Acme/Repo", null],
  ["https://dev.azure.com/Acme/My\tProject/_git/My Repo", null],
  ["https://dev.azure.com/Acme/ /My Repo", null],
  ["C:/repos/t3code", null],
  ["file:///tmp/T3Tools/t3code.git", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
