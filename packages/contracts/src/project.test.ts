import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ApplicationProjectCreatedPayload,
  ApplicationProjectMetaUpdatedPayload,
} from "./applicationEvent.ts";
import { DesktopAppActivationRequest } from "./desktopAppActivation.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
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
