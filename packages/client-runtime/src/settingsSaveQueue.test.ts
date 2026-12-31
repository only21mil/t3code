import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { revokeToolApprovalWrites } from "./state/sharedSettings.ts";
import {
  createSettingsSaveQueue,
  droppedSettingKeys,
  saveScopedWrites,
} from "./settingsSaveQueue.ts";

describe("settings save queue", () => {
  it("accepts a revoke action after the server applies it", async () => {
    const environmentId = EnvironmentId.make("laptop");
    const approval = {
      projectId: ProjectId.make("project"),
      instanceId: ProviderInstanceId.make("codex"),
      server: "t3-code" as const,
      tool: "read_file",
    };
    const previous = { ...DEFAULT_SERVER_SETTINGS, codexMcpToolApprovals: [approval] };
    const target = {
      environment: { environmentId, label: "Laptop", serverConfig: { settings: previous } },
    };
    const queue = createSettingsSaveQueue(() => previous);
    const outcome = await saveScopedWrites(
      [target],
      () => revokeToolApprovalWrites([{ environmentId, approval }]),
      queue,
      async (_environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
        AsyncResult.success(applyServerSettingsPatch(previous, patch)),
    );

    expect(outcome.saved).toHaveLength(1);
    expect(outcome.failed).toHaveLength(0);
  });

  it("reports an unknown key that the server leaves unchanged", () => {
    const previous = DEFAULT_SERVER_SETTINGS;
    expect(
      droppedSettingKeys(
        { previous, patch: { futureSetting: true } as unknown as ServerSettingsPatch },
        previous,
      ),
    ).toEqual(["futureSetting"]);
  });

  it("reports a project MCP removal that the server leaves unchanged", () => {
    const projectId = ProjectId.make("project");
    const name = "constructor" as const;
    const previous = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      setProjectMcpServer: {
        projectId,
        name,
        server: {
          enabled: true,
          transport: { type: "stdio", command: "docs", args: [], env: [] },
        },
      },
    });
    const patch: ServerSettingsPatch = { removeProjectMcpServer: { projectId, name } };

    expect(droppedSettingKeys({ previous, patch }, previous)).toEqual(["removeProjectMcpServer"]);
    expect(
      droppedSettingKeys({ previous, patch }, applyServerSettingsPatch(previous, patch)),
    ).toEqual([]);
  });

  it("does not report coupled background activity reset fields as dropped", () => {
    const previous = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      backgroundActivityProfile: "performance",
    });
    const patch: ServerSettingsPatch = {
      backgroundActivity: DEFAULT_SERVER_SETTINGS.backgroundActivity,
      backgroundActivityProfile: DEFAULT_SERVER_SETTINGS.backgroundActivityProfile,
      automaticGitFetchInterval: DEFAULT_SERVER_SETTINGS.automaticGitFetchInterval,
      providerHealthRefreshInterval: DEFAULT_SERVER_SETTINGS.providerHealthRefreshInterval,
    };
    const saved = applyServerSettingsPatch(previous, patch);

    expect(droppedSettingKeys({ previous, patch }, saved)).toEqual([]);
  });
});
