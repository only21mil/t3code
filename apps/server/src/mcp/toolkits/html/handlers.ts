import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Path from "effect/Path";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import { claudeTaskOutputRoot } from "../../../orchestration-v2/Adapters/ClaudeTaskOutputTail.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import { loadCaller } from "../../threadAccess.ts";
import * as Option from "effect/Option";
import { HtmlPreviewToolkit, HtmlRenderToolkit, type HtmlToolkit } from "./tools.ts";

type HtmlError = Effect.Error<ReturnType<HtmlRender.HtmlRender["Service"]["preview" | "publish"]>>;

const toFailure = (error: HtmlError) => {
  const { message } = error;
  switch (error._tag) {
    case "HtmlRenderLocalImagesDeniedError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message });
    case "HtmlRenderFileError":
    case "HtmlRenderFileNotFoundError":
    case "HtmlRenderFileTooLargeError":
    case "HtmlRenderImagesNotFoundError":
    case "HtmlRenderImageTooLargeError":
    case "HtmlRenderPageTooLargeError":
    case "HtmlRenderViewportHeightError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message });
    case "HtmlRenderPathDeniedError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message });
    case "HtmlRenderStoreError":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message });
    case "PreviewBrowserInstallingError":
      return ToolFailures.orchestrationFailure("browser_install_pending", message);
    case "PreviewBrowserInstallError":
      return ToolFailures.orchestrationFailure("browser_install_failed", message);
    case "PreviewBrowserUnsupportedError":
      return ToolFailures.orchestrationFailure("browser_unsupported", message);
    case "PreviewBrowserRootError":
      return ToolFailures.orchestrationFailure("browser_root", message);
    case "PreviewBrowserSandboxError":
      return ToolFailures.orchestrationFailure("browser_sandbox", message);
    case "PreviewBrowserLibrariesError":
      return ToolFailures.orchestrationFailure("browser_libraries", message);
    case "HtmlRenderBrowserError":
      return ToolFailures.orchestrationFailure(error.stage, message);
  }
};

// Full access may ask the server to read any path. Other threads may pass a page from their own
// workspace or a tracked folder, which is checked again after symlinks resolve in HtmlRender; local images still need
// full access because the page can name arbitrary files outside its workspace.
const pageSource = Effect.fn("HtmlToolkit.pageSource")(function* (input: {
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}) {
  const { caller, limits } = yield* loadCaller();
  const localImages = limits.runtimeMode === "full-access";
  // Some models fill the unused html with a space and repeat the call when it is refused.
  const html = input.path !== undefined && input.html?.trim() === "" ? undefined : input.html;
  if (html !== undefined && input.path === undefined) {
    return { html, localImages };
  }
  if (input.path === undefined || html !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass exactly one of html or path.",
    });
  }
  if (!localImages) {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const project =
      caller === undefined
        ? Option.none()
        : yield* projectStore.get(caller.projectId).pipe(Effect.orElseSucceed(() => Option.none()));
    const workspaceRoot =
      caller?.worktreePath ??
      Option.match(project, {
        onNone: () => undefined,
        onSome: (project) => project.workspaceRoot,
      });
    if (workspaceRoot === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Pass html instead of path: sandboxed threads may pass a path only from their workspace.",
      });
    }
    const path = yield* Path.Path;
    // Load lazily to keep the MCP toolkit registration independent of workspace discovery's
    // orchestration graph.
    const { WorkspaceFolders } = yield* Effect.promise(
      () => import("../../../workspace/WorkspaceFolders.ts"),
    );
    const workspaceFolders = yield* Effect.serviceOption(WorkspaceFolders);
    const extraRoots =
      caller === undefined || Option.isNone(workspaceFolders)
        ? []
        : (yield* workspaceFolders.value
            .forThread({ projectId: caller.projectId, worktreePath: caller.worktreePath })
            .pipe(Effect.orElseSucceed(() => ({ folders: [], extraRoots: [] })))).extraRoots;
    const providerInstances = yield* Effect.serviceOption(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
    );
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const providerInstance =
      caller === undefined || Option.isNone(providerInstances)
        ? undefined
        : yield* providerInstances.value.getInstance(caller.providerInstanceId);
    const isClaude =
      providerInstance?.driverKind === "claudeAgent" ||
      (Option.isNone(providerInstances) && caller?.providerInstanceId === "claudeAgent");
    const environment = { ...(yield* HostProcess.Environment) };
    if (caller !== undefined && Option.isSome(serverSettings)) {
      const settings = yield* serverSettings.value.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      for (const variable of settings?.providerInstances[caller.providerInstanceId]?.environment ??
        []) {
        if (typeof variable.value === "string") environment[variable.name] = variable.value;
      }
    }
    const platform = yield* HostProcess.Platform;
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const resolvedWorkspaceRoot = Option.isNone(fileSystem)
      ? path.resolve(workspaceRoot)
      : yield* fileSystem.value
          .realPath(path.resolve(workspaceRoot))
          .pipe(Effect.orElseSucceed(() => path.resolve(workspaceRoot)));
    const taskOutputRoot =
      isClaude && workspaceRoot !== undefined
        ? claudeTaskOutputRoot(environment, path, resolvedWorkspaceRoot, platform)
        : undefined;
    const scratchRoot =
      taskOutputRoot === undefined || workspaceRoot === undefined
        ? undefined
        : path.join(taskOutputRoot, resolvedWorkspaceRoot.replace(/[^a-zA-Z0-9]/g, "-"));
    return {
      path: input.path,
      pathRoots: [
        workspaceRoot,
        ...extraRoots,
        ...(scratchRoot === undefined ? [] : [scratchRoot]),
      ],
      localImages,
    };
  }
  return { path: input.path, localImages };
});

const handlers = {
  // Local-file access limits this host browser to T3-launched agents.
  html_preview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const { png, ...preview } = yield* htmlRender
        .preview({
          ...source,
          threadId: scope.thread?.threadId,
          width: input.width,
          appearance: input.appearance,
        })
        .pipe(Effect.mapError(toFailure));
      return {
        ...preview,
        screenshot: {
          mimeType: "image/png" as const,
          data: png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
  html_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "html_render");
      const htmlRender = yield* HtmlRender.HtmlRender;
      const source = yield* pageSource(input);
      const reference = yield* htmlRender
        .publish({ ...source, threadId: thread.threadId, title: input.title, height: input.height })
        .pipe(Effect.mapError(toFailure));
      return {
        htmlRender: reference,
        message:
          "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof HtmlToolkit.tools>;

export const layerPreview = McpToolAccess.toLayer(HtmlPreviewToolkit, {
  html_preview: handlers.html_preview,
});

export const layerRender = McpToolAccess.toLayer(HtmlRenderToolkit, {
  html_render: handlers.html_render,
});
