import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AgentSessionImportInput, AgentSessionProjectCandidate } from "./agentSessions.ts";
import {
  ApplicationProjectCreatedPayload,
  ApplicationProjectMetaUpdatedPayload,
} from "./applicationEvent.ts";
import { CommandId, ProjectId, ThreadId } from "./baseSchemas.ts";
import { DesktopAppActivationRequest } from "./desktopAppActivation.ts";
import { LaunchEditorInput } from "./editor.ts";
import { RepositoryIdentity } from "./environment.ts";
import { FilesystemBrowseError, FilesystemBrowseInput } from "./filesystem.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import {
  OrchestrationV2Command,
  OrchestrationV2GetWorktreeThreadIdsInput,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2.ts";
import { OrchestratorMcpThreadImportInput } from "./orchestratorMcp.ts";
import {
  Project,
  ProjectCreateNewResult,
  ProjectCreatePayload,
  ProjectFaviconPath,
  ProjectListIgnoredFilesInput,
  ProjectReadFileInput,
  ProjectSearchContentsInput,
  ProjectSearchEntriesInput,
  ProjectUpdatePayload,
  ProjectWriteFileInput,
  ReceivedProjectIcon,
} from "./project.ts";
import {
  ProjectCloneSnapshot,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
} from "./projectClone.ts";
import { PullRequestDetail, PullRequestRoutingResult } from "./pullRequest.ts";
import {
  ThreadWorkspaceDestination,
  WsServerRefreshProvidersRpc,
  WsThreadsMoveWorkspaceRpc,
} from "./rpc.ts";
import {
  ProviderRuntimeModeLimitsInput,
  ServerConfig,
  ServerLifecycleWelcomePayload,
  ServerProviderWorkspaceSnapshot,
} from "./server.ts";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "./sourceControl.ts";
import { VcsRepositoryIdentity } from "./vcs.ts";
import {
  TaskFolder,
  WorkspaceScannedFolder,
  WorkspaceScanFoldersInput,
  WorkspaceScanFoldersResult,
  WorkspaceTaskFolderInput,
} from "./workspaceFolders.ts";
import { WorktreeMcpHandoffResult, WorktreeMcpStatusResult } from "./worktreeMcp.ts";
import { WorktreeSetupSnapshot } from "./worktreeSetup.ts";

effectIt("project workspace roots and related paths keep edge spaces", () => {
  const spaced = "/tmp/Projects ";
  const leadingSpaced = "/tmp/ Projects";
  for (const candidate of [spaced, leadingSpaced]) {
    for (const schema of [
      Project.fields.workspaceRoot,
      ProjectCreatePayload.fields.workspaceRoot,
      ProjectUpdatePayload.fields.workspaceRoot,
      ProjectCreateNewResult.fields.workspaceRoot,
      OrchestrationProjectShell.fields.workspaceRoot,
      ApplicationProjectCreatedPayload.fields.workspaceRoot,
      ApplicationProjectMetaUpdatedPayload.fields.workspaceRoot,
      WorkspaceScanFoldersInput.fields.workspaceRoot,
      WorkspaceScanFoldersResult.fields.workspaceRoot,
      WorkspaceScannedFolder.fields.path,
      TaskFolder.fields.root,
      TaskFolder.fields.projectRoot,
      TaskFolder.fields.anchor,
      TaskFolder.fields.projectPath,
      WorkspaceTaskFolderInput.fields.worktreePath,
      FilesystemBrowseInput.fields.partialPath,
      FilesystemBrowseError.fields.partialPath,
      PullRequestRoutingResult.fields.workspaceRoot,
      PullRequestDetail.fields.workspaceRoot,
      DesktopAppActivationRequest.fields.workspaceRoot,
      LaunchEditorInput.fields.projectRoot,
      AgentSessionProjectCandidate.fields.path,
      ProjectCloneSnapshot.fields.destinationPath,
      ProjectCloneStartInput.fields.destinationPath,
      ProjectCloneStartResult.fields.cwd,
      SourceControlCloneRepositoryInput.fields.destinationPath,
      SourceControlCloneRepositoryResult.fields.cwd,
      WsThreadsMoveWorkspaceRpc.successSchema.fields.cwd,
      ServerProviderWorkspaceSnapshot.fields.cwd,
      ProviderRuntimeModeLimitsInput.fields.cwd,
      ServerConfig.fields.cwd,
      ServerLifecycleWelcomePayload.fields.cwd,
      VcsRepositoryIdentity.fields.rootPath,
      WorktreeMcpHandoffResult.fields.worktreePath,
      WorktreeMcpStatusResult.fields.projectWorkspaceRoot,
      OrchestrationV2ProviderSession.fields.cwd,
      OrchestrationV2GetWorktreeThreadIdsInput.fields.worktreePath,
    ]) {
      const codec = Schema.toCodecJson(schema);
      assert.strictEqual(Schema.decodeSync(codec)(candidate), candidate);
      assert.strictEqual(Schema.encodeSync(codec)(candidate), candidate);
      assert.throws(() => Schema.decodeSync(codec)("   "));
    }

    for (const schema of [
      VcsRepositoryIdentity.fields.metadataPath,
      WorktreeMcpStatusResult.fields.worktreePath,
      WorktreeSetupSnapshot.fields.worktreePath,
    ]) {
      const codec = Schema.toCodecJson(schema);
      assert.strictEqual(Schema.decodeSync(codec)(candidate), candidate);
      assert.strictEqual(Schema.encodeSync(codec)(candidate), candidate);
      assert.throws(() => Schema.decodeSync(codec)("   "));
    }

    const assertRoundTrips = <
      S extends Schema.Top & { DecodingServices: never; EncodingServices: never },
    >(
      schema: S,
      value: S["Type"],
    ) => {
      const codec = Schema.toCodecJson(schema);
      const wire = Schema.encodeSync(codec)(value);
      assert.deepStrictEqual(Schema.decodeSync(codec)(wire), value);
    };

    assertRoundTrips(AgentSessionImportInput, {
      projectId: ProjectId.make("project-1"),
      expectedWorkspaceRoot: candidate,
    });
    assertRoundTrips(WsServerRefreshProvidersRpc.payloadSchema, { cwd: candidate });
    assertRoundTrips(
      Schema.Struct({
        cwd: ServerProviderWorkspaceSnapshot.fields.cwd,
        fallbackCwd: ServerProviderWorkspaceSnapshot.fields.fallbackCwd,
      }),
      { cwd: candidate, fallbackCwd: candidate },
    );
    assertRoundTrips(Schema.Struct({ rootPath: RepositoryIdentity.fields.rootPath }), {
      rootPath: candidate,
    });
    assertRoundTrips(OrchestrationV2ProviderThreadNativeMetadata, {
      cursorStoreCwd: candidate,
    });
    assertRoundTrips(Schema.Struct({ subdirectory: ProjectCloneStartInput.fields.subdirectory }), {
      subdirectory: candidate,
    });
    assertRoundTrips(
      Schema.Struct({ worktreePath: OrchestratorMcpThreadImportInput.fields.worktreePath }),
      { worktreePath: candidate },
    );
    assertRoundTrips(ThreadWorkspaceDestination, { type: "directory", path: candidate });
    assertRoundTrips(ThreadWorkspaceDestination, { type: "project-directory", path: candidate });
    assertRoundTrips(OrchestrationV2ThreadLaunchWorkspaceStrategy, {
      type: "existing_worktree",
      worktreePath: candidate,
    });
    assertRoundTrips(OrchestrationV2Command, {
      type: "thread.metadata.update",
      commandId: CommandId.make("cmd-2"),
      threadId: ThreadId.make("thread-1"),
      worktreePath: candidate,
      expectedWorktreePath: candidate,
    });

    const importCodec = Schema.toCodecJson(AgentSessionImportInput);
    assert.throws(() =>
      Schema.decodeSync(importCodec)({ projectId: "project-1", expectedWorkspaceRoot: "   " }),
    );
    const moveTargetCodec = Schema.toCodecJson(ThreadWorkspaceDestination);
    assert.throws(() => Schema.decodeSync(moveTargetCodec)({ type: "directory", path: "   " }));
    assert.throws(() =>
      Schema.decodeSync(moveTargetCodec)({ type: "project-directory", path: "   " }),
    );
  }
});

effectIt("file and search requests keep the exact folder listed by the client", () => {
  const cwd = "/workspace/subrepo ";
  const file = { cwd, relativePath: "shared.txt" };
  const search = { cwd, query: "shared", limit: 10 };
  for (const [schema, input] of [
    [ProjectReadFileInput, file],
    [ProjectWriteFileInput, { ...file, contents: "edited" }],
    [ProjectSearchEntriesInput, search],
    [
      ProjectSearchContentsInput,
      { ...search, caseSensitive: false, wholeWord: false, useRegex: false },
    ],
    [ProjectListIgnoredFilesInput, { cwd }],
  ] as const) {
    const codec = Schema.toCodecJson(schema);
    const wire = Schema.encodeSync(codec)(input);
    assert.strictEqual(Schema.decodeSync(codec)(wire).cwd, cwd);
    assert.throws(() => Schema.decodeSync(codec)({ ...input, cwd: "   " }));
  }
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);

effectIt.effect("project favicon paths keep edge whitespace in file names", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath(" logo.png"), " logo.png");
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath("   ")))._tag, "Failure");
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      faviconPath: " logo.png",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(shell.faviconPath, " logo.png");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);
