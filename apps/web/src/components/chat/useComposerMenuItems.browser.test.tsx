import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { PullRequestListEntry, PullRequestListResult } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { pullRequestEnvironment } from "../../state/pullRequests";
import { useComposerMenuItems } from "./useComposerMenuItems";

const ENV_ID = EnvironmentId.make("env-composer-pr-host");
const PROJECT_ID = ProjectId.make("project-composer-pr-host");
const QUERY = "host-only-match";

function MenuItemsHarness() {
  const { items } = useComposerMenuItems({
    composerTrigger: {
      kind: "pull-request",
      query: QUERY,
      rangeStart: 0,
      rangeEnd: QUERY.length + 1,
    },
    environmentId: ENV_ID,
    linkedEnvironments: new Map(),
    gitCwd: null,
    activeThreadId: null,
    pullRequestProjectId: PROJECT_ID,
    pullRequestRepository: "acme/app",
    threadPullRequests: undefined,
    sideChatAvailable: false,
    sideChatDisabledReason: null,
    freshSessionAvailable: false,
    captainAvailable: false,
    forkAvailable: false,
    secretAvailable: false,
    compactSlashCommandAvailable: false,
    slashCommandAtPromptStart: false,
    selectedProvider: ProviderDriverKind.make("codex"),
    selectedProviderSkills: [],
    selectedProviderSlashCommands: [],
    showSkillsInSlashMenu: false,
    workspaceSkillsScanning: false,
    questionAttachmentTarget: null,
    modelMentions: {
      instanceEntries: [],
      modelOptionsByInstance: new Map(),
    },
  });
  return (
    <ul aria-label="menu-items">
      {items.map((item) => (
        <li key={item.id}>{item.label}</li>
      ))}
    </ul>
  );
}

it("matches pull request provider host case-insensitively for host-searched queries", async () => {
  const baseEntry = {
    provider: SourceControlProviderKind.make("github"),
    projectId: PROJECT_ID,
    projectTitle: "app",
    repository: "acme/app",
    title: "Unrelated row title",
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: "feat/update",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
  } as const;

  const hostSearchedEntry: PullRequestListEntry = {
    ...baseEntry,
    host: "git.corp.com",
    number: 42,
    url: "https://git.corp.com/acme/app/pull/42",
  };

  const localOnlyEntry: PullRequestListEntry = {
    ...baseEntry,
    host: "local.corp.com",
    number: 99,
    url: "https://local.corp.com/acme/app/pull/99",
  };

  const listResult: PullRequestListResult = {
    viewers: {},
    providers: [
      {
        host: "Git.Corp.com",
        kind: SourceControlProviderKind.make("github"),
        searchesOnHost: true,
        actions: [],
        projectCount: 1,
        configured: true,
        detail: null,
      },
      {
        host: "Local.Corp.com",
        kind: SourceControlProviderKind.make("github"),
        searchesOnHost: false,
        actions: [],
        projectCount: 1,
        configured: true,
        detail: null,
      },
    ],
    entries: [hostSearchedEntry, localOnlyEntry],
    errors: [],
    nextCursors: {},
    truncated: false,
  };

  const listAtom = pullRequestEnvironment.list({
    environmentId: ENV_ID,
    input: {
      state: "all",
      projectId: PROJECT_ID,
      limit: 99,
      query: QUERY,
    },
  });
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(listAtom, AsyncResult.success(listResult))],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <MenuItemsHarness />
    </RegistryContext.Provider>,
  );

  await expect.element(page.getByText("#42")).toBeVisible();
  await expect.element(page.getByText("#99")).not.toBeInTheDocument();
});
