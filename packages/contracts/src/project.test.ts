import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AgentSessionImportInput, AgentSessionProjectCandidate } from "./agentSessions.ts";
import {
  ApplicationProjectCreatedPayload,
  ApplicationProjectMetaUpdatedPayload,
} from "./applicationEvent.ts";
import { AssetResource, SOURCE_CONTROL_MEDIA_ASSET } from "./assets.ts";
import { DesktopAppActivationRequest } from "./desktopAppActivation.ts";
import { LaunchEditorInput } from "./editor.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import {
  OrchestrationV2Command,
  OrchestrationV2GetWorktreeThreadIdsInput,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2.ts";
import { OrchestratorMcpThreadImportInput } from "./orchestratorMcp.ts";
import {
  Project,
  ProjectCreateNewResult,
  ProjectCreatePayload,
  ProjectFaviconPath,
  ProjectReadFileInput,
  ProjectSearchEntriesInput,
  ProjectUpdatePayload,
  ReceivedProjectIcon,
} from "./project.ts";
import { WorktreeMcpHandoffResult, WorktreeMcpStatusResult } from "./worktreeMcp.ts";
import { WorktreeSetupSnapshot } from "./worktreeSetup.ts";

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);
const decodeProject = Schema.decodeEffect(Project);
const decodeProjectCreatePayload = Schema.decodeEffect(ProjectCreatePayload);
const decodeProjectUpdatePayload = Schema.decodeEffect(ProjectUpdatePayload);
const decodeProjectCreateNewResult = Schema.decodeEffect(ProjectCreateNewResult);
const decodeProjectCreatedEvent = Schema.decodeEffect(ApplicationProjectCreatedPayload);
const decodeProjectUpdatedEvent = Schema.decodeEffect(ApplicationProjectMetaUpdatedPayload);
const decodeDesktopAppActivationRequest = Schema.decodeEffect(DesktopAppActivationRequest);
const decodeProjectSearchEntriesInput = Schema.decodeEffect(ProjectSearchEntriesInput);
const decodeProjectReadFileInput = Schema.decodeEffect(ProjectReadFileInput);
const decodeAssetResource = Schema.decodeEffect(AssetResource);
const encodeAssetResource = Schema.encodeEffect(AssetResource);
const decodeAgentSessionCandidate = Schema.decodeEffect(AgentSessionProjectCandidate);
const decodeAgentSessionImportInput = Schema.decodeEffect(AgentSessionImportInput);
const decodeLaunchEditorInput = Schema.decodeEffect(LaunchEditorInput);
const decodeLaunchWorkspaceStrategy = Schema.decodeEffect(
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
);
const decodeGetWorktreeThreadIdsInput = Schema.decodeEffect(
  OrchestrationV2GetWorktreeThreadIdsInput,
);
const decodeOrchestrationV2Command = Schema.decodeEffect(OrchestrationV2Command);
const decodeWorktreeMcpStatusResult = Schema.decodeEffect(WorktreeMcpStatusResult);
const decodeWorktreeMcpHandoffResult = Schema.decodeEffect(WorktreeMcpHandoffResult);
const decodeWorktreeSetupSnapshot = Schema.decodeEffect(WorktreeSetupSnapshot);
const decodeThreadImportInput = Schema.decodeEffect(OrchestratorMcpThreadImportInput);
const decodeProviderThreadNativeMetadata = Schema.decodeEffect(
  OrchestrationV2ProviderThreadNativeMetadata,
);
const encodeProviderThreadNativeMetadata = Schema.encodeEffect(
  OrchestrationV2ProviderThreadNativeMetadata,
);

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

effectIt.effect(
  "project workspace roots and cwds keep edge whitespace while rejecting blank values",
  () =>
    Effect.gen(function* () {
      const spacedRoot = "/tmp/client ";
      const project = yield* decodeProject({
        id: "project-1",
        title: "client",
        workspaceRoot: spacedRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      });
      assert.strictEqual(project.workspaceRoot, spacedRoot);

      const createPayload = yield* decodeProjectCreatePayload({
        title: "client",
        workspaceRoot: spacedRoot,
      });
      assert.strictEqual(createPayload.workspaceRoot, spacedRoot);

      const updatePayload = yield* decodeProjectUpdatePayload({
        workspaceRoot: spacedRoot,
      });
      assert.strictEqual(updatePayload.workspaceRoot, spacedRoot);

      const createNewResult = yield* decodeProjectCreateNewResult({
        projectId: "project-1",
        workspaceRoot: spacedRoot,
      });
      assert.strictEqual(createNewResult.workspaceRoot, spacedRoot);

      const shell = yield* decodeProjectShell({
        id: "project-1",
        title: "client",
        workspaceRoot: spacedRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      assert.strictEqual(shell.workspaceRoot, spacedRoot);

      const createdEvent = yield* decodeProjectCreatedEvent({
        projectId: "project-1",
        title: "client",
        workspaceRoot: spacedRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      assert.strictEqual(createdEvent.workspaceRoot, spacedRoot);

      const updatedEvent = yield* decodeProjectUpdatedEvent({
        projectId: "project-1",
        workspaceRoot: spacedRoot,
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      assert.strictEqual(updatedEvent.workspaceRoot, spacedRoot);

      const activation = yield* decodeDesktopAppActivationRequest({
        version: 1,
        requestId: "req-1",
        type: "open-workspace",
        workspaceRoot: spacedRoot,
        platform: "linux",
      });
      assert.strictEqual(activation.workspaceRoot, spacedRoot);

      const searchEntries = yield* decodeProjectSearchEntriesInput({
        cwd: spacedRoot,
        query: "",
        limit: 10,
      });
      assert.strictEqual(searchEntries.cwd, spacedRoot);

      const readFile = yield* decodeProjectReadFileInput({
        cwd: spacedRoot,
        relativePath: "README.md",
      });
      assert.strictEqual(readFile.cwd, spacedRoot);

      const faviconAsset = yield* decodeAssetResource({
        _tag: "project-favicon",
        cwd: spacedRoot,
      });
      assert.strictEqual(
        faviconAsset._tag === "project-favicon" ? faviconAsset.cwd : undefined,
        spacedRoot,
      );
      const encodedFaviconAsset = yield* encodeAssetResource(faviconAsset);
      assert.strictEqual(
        encodedFaviconAsset._tag === "project-favicon" ? encodedFaviconAsset.cwd : undefined,
        spacedRoot,
      );

      const draftAsset = yield* decodeAssetResource({
        _tag: "draft-workspace-file",
        cwd: spacedRoot,
        path: "README.md",
      });
      assert.strictEqual(
        draftAsset._tag === "draft-workspace-file" ? draftAsset.cwd : undefined,
        spacedRoot,
      );

      const mediaAsset = yield* decodeAssetResource({
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: spacedRoot,
        url: "https://example.com/image.png",
      });
      assert.strictEqual(
        mediaAsset._tag === SOURCE_CONTROL_MEDIA_ASSET ? mediaAsset.cwd : undefined,
        spacedRoot,
      );

      const sessionCandidate = yield* decodeAgentSessionCandidate({
        path: spacedRoot,
        title: "client",
        sources: ["claudeAgent"],
        threadCount: 1,
        lastActiveAt: null,
        alreadyImported: false,
      });
      assert.strictEqual(sessionCandidate.path, spacedRoot);

      const sessionImport = yield* decodeAgentSessionImportInput({
        projectId: "project-1",
        expectedWorkspaceRoot: spacedRoot,
      });
      assert.strictEqual(sessionImport.expectedWorkspaceRoot, spacedRoot);

      const editorLaunch = yield* decodeLaunchEditorInput({
        cwd: `${spacedRoot}/src/index.ts`,
        editor: "webstorm",
        projectRoot: spacedRoot,
      });
      assert.strictEqual(editorLaunch.projectRoot, spacedRoot);

      const existingWorktreeStrategy = yield* decodeLaunchWorkspaceStrategy({
        type: "existing_worktree",
        worktreePath: spacedRoot,
      });
      assert.strictEqual(
        existingWorktreeStrategy.type === "existing_worktree"
          ? existingWorktreeStrategy.worktreePath
          : undefined,
        spacedRoot,
      );

      const worktreeThreadIds = yield* decodeGetWorktreeThreadIdsInput({
        worktreePath: spacedRoot,
      });
      assert.strictEqual(worktreeThreadIds.worktreePath, spacedRoot);

      const metadataUpdateCommand = yield* decodeOrchestrationV2Command({
        type: "thread.metadata.update",
        commandId: "cmd-1",
        threadId: "thread-1",
        worktreePath: spacedRoot,
        expectedWorktreePath: spacedRoot,
      });
      assert.strictEqual(
        metadataUpdateCommand.type === "thread.metadata.update"
          ? metadataUpdateCommand.worktreePath
          : undefined,
        spacedRoot,
      );
      assert.strictEqual(
        metadataUpdateCommand.type === "thread.metadata.update"
          ? metadataUpdateCommand.expectedWorktreePath
          : undefined,
        spacedRoot,
      );

      const worktreeStatus = yield* decodeWorktreeMcpStatusResult({
        attached: true,
        worktreePath: spacedRoot,
        branch: null,
        projectWorkspaceRoot: spacedRoot,
        defaultStartFromOrigin: true,
      });
      assert.strictEqual(worktreeStatus.worktreePath, spacedRoot);

      const worktreeHandoff = yield* decodeWorktreeMcpHandoffResult({
        worktreePath: spacedRoot,
        branch: "feature",
        baseRef: "main",
        startedFromOrigin: false,
        setupScript: { status: "no-script" },
        continuation: { status: "skipped" },
        note: "ok",
      });
      assert.strictEqual(worktreeHandoff.worktreePath, spacedRoot);

      const worktreeSetup = yield* decodeWorktreeSetupSnapshot({
        threadId: "thread-1",
        phase: "done",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: null,
        branch: null,
        baseRef: null,
        worktreePath: spacedRoot,
        setupScript: null,
        stages: [],
        error: null,
        sequence: 1,
      });
      assert.strictEqual(worktreeSetup.worktreePath, spacedRoot);

      const threadImport = yield* decodeThreadImportInput({
        source: {
          environmentId: "env-1",
          threadId: "thread-1",
          handoffId: "handoff-1",
        },
        title: "Thread",
        modelSelection: { provider: "codex", model: "gpt-5" },
        worktreePath: spacedRoot,
        messages: [],
      });
      assert.strictEqual(threadImport.worktreePath, spacedRoot);

      const nativeMetadata = yield* decodeProviderThreadNativeMetadata({
        cursorStoreCwd: spacedRoot,
      });
      assert.strictEqual(nativeMetadata.cursorStoreCwd, spacedRoot);
      assert.strictEqual(
        (yield* encodeProviderThreadNativeMetadata(nativeMetadata)).cursorStoreCwd,
        spacedRoot,
      );

      assert.strictEqual(
        (yield* Effect.exit(
          decodeProjectCreatePayload({
            title: "client",
            workspaceRoot: "   ",
          }),
        ))._tag,
        "Failure",
      );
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
