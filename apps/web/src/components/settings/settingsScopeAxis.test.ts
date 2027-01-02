import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope } from "./settingsScope";
import {
  selectEnvironmentAxis,
  selectProjectAxis,
  selectSingleEnvironmentScope,
  settingsScopeEnvironmentLabels,
} from "./settingsScopeAxis";

describe("settings scope axes", () => {
  it("drops a checkout narrowing from older links when either axis changes", () => {
    const checkout = { project: "app", checkout: "app@first", machine: "first" };
    expect(selectEnvironmentAxis(checkout, "second")).toEqual({
      project: "app",
      machine: "second",
    });
    expect(selectProjectAxis(checkout, "app")).toEqual({ project: "app", machine: "first" });
  });

  it("tells apart environments that share both a name and an address", () => {
    const devbox = (environmentId: string) => ({
      environmentId: EnvironmentId.make(environmentId),
      label: "devbox",
      displayUrl: "http://devbox:3773",
    });
    const environments = [devbox("old"), devbox("new")];
    expect(environments.map((env) => settingsScopeEnvironmentLabels(env, environments))).toEqual([
      { primary: "devbox", secondary: "old" },
      { primary: "devbox", secondary: "new" },
    ]);
  });

  it("resolves environment-only routes to one environment while ignoring retained project/checkout keys", () => {
    const laptopId = EnvironmentId.make("laptop");
    const serverId = EnvironmentId.make("server");
    const environments = [
      { environmentId: laptopId, label: "Laptop", connection: { phase: "connected" as const } },
      { environmentId: serverId, label: "Server", connection: { phase: "connected" as const } },
    ];
    const member: SidebarProjectGroupMember = {
      id: ProjectId.make("remote-proj"),
      environmentId: serverId,
      title: "Remote",
      workspaceRoot: "/repos/remote",
      physicalProjectKey: `${serverId}:/repos/remote`,
      environmentLabel: "Server",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-09-07T00:00:00.000Z",
      updatedAt: "2026-09-07T00:00:00.000Z",
    };
    const groups: SidebarProjectSnapshot[] = [
      {
        ...member,
        projectKey: "remote-only",
        displayName: "Remote",
        memberProjects: [member],
        memberProjectRefs: [{ environmentId: serverId, projectId: member.id }],
        groupedProjectCount: 1,
        environmentPresence: "remote-only",
        allRemoteMembersAreDesktopLocal: false,
        allRemoteMembersAreWsl: false,
        remoteEnvironmentLabels: ["Server"],
        pinned: false,
        archived: false,
      },
    ];
    const resolve = (search: Parameters<typeof resolveSettingsScope>[0]) =>
      selectSingleEnvironmentScope(
        search,
        resolveSettingsScope(search, groups, environments),
        environments,
        laptopId,
        true,
      );

    expect(resolve({})).toEqual({ machine: laptopId });
    expect(
      resolve({ project: "remote-only", machine: serverId, checkout: member.physicalProjectKey }),
    ).toEqual({ machine: serverId });
    expect(resolve({ project: "remote-only" })).toEqual({ machine: serverId });
    expect(resolve({ project: "deleted-project" })).toEqual({ machine: laptopId });
    expect(resolve({ machine: "removed-env" })).toEqual({ machine: "removed-env" });
  });
});
