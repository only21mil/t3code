import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerObservability } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { setLocale } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";

const { state, updateSettings, checkOtlpEndpoint, checkOtlpEndpointCommand } = vi.hoisted(() => ({
  state: {
    observability: {
      otlpTracesUrl: "",
      otlpMetricsUrl: "",
      otlpLogsUrl: "",
    } as typeof DEFAULT_SERVER_SETTINGS.observability,
    serverConfig: {
      environment: {
        capabilities: {},
        platform: { machine: "laptop" },
      },
      settings: null as unknown as typeof DEFAULT_SERVER_SETTINGS,
    } as {
      environment: {
        capabilities: { otlpEndpointCheck?: boolean };
        platform: { machine: "laptop" };
      };
      settings: typeof DEFAULT_SERVER_SETTINGS;
      observability?: ServerObservability;
    },
    permissionAtom: null as Atom.Atom<boolean> | null,
    projects: [] as Project[],
  },
  updateSettings: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  checkOtlpEndpoint: vi.fn(async (_request: unknown) => ({
    _tag: "Success" as const,
    value: { _tag: "Accepted" as const, latencyMs: 12 },
  })),
  checkOtlpEndpointCommand: {
    permissionAtom: () => state.permissionAtom!,
  },
}));

const localEnvironmentId = EnvironmentId.make("local-env");
const remoteEnvironmentId = EnvironmentId.make("remote-env");
const remoteProject: Project = {
  id: ProjectId.make("proj-remote"),
  environmentId: remoteEnvironmentId,
  title: "Shared repo",
  workspaceRoot: "/work/shared-repo",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};
state.permissionAtom = Atom.make(true);
state.serverConfig.settings = DEFAULT_SERVER_SETTINGS;
state.projects = [remoteProject];

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === "updateSettings"
      ? updateSettings
      : command === checkOtlpEndpointCommand
        ? checkOtlpEndpoint
        : vi.fn()) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: "updateSettings",
      checkOtlpEndpoint: checkOtlpEndpointCommand,
    } as unknown as typeof actual.serverEnvironment,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    isReady: true,
    environments: [
      {
        environmentId: localEnvironmentId,
        label: "MAC1",
        displayUrl: "http://localhost:3773",
        connection: { phase: "connected" },
        serverConfig: state.serverConfig,
        pinned: false,
      },
      {
        environmentId: remoteEnvironmentId,
        label: "REMOTE",
        displayUrl: "http://remote:3773",
        connection: { phase: "connected" },
        serverConfig: state.serverConfig,
        pinned: false,
      },
    ],
  })) as never,
  usePrimaryEnvironmentId: () => localEnvironmentId,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => state.projects,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector ? selector(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS) as never,
}));
vi.mock(import("./SettingsSidebarNav"), () => ({
  SettingsSidebarNav: () => <></>,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: ((select?: (settings: typeof state) => unknown) =>
    select ? select(state) : { ...DEFAULT_CLIENT_SETTINGS, ...DEFAULT_SERVER_SETTINGS }) as never,
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { Route as SettingsRoute } from "../../routes/_chat.settings";
import { StatBlock } from "./DiagnosticsSettings";
import { SettingsPageContainer } from "./settingsLayout";
import {
  redirectSettingsEntry,
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "./settingsScopeNavigation";
import { TelemetryExportSettings } from "./TelemetryExportSettings";

function createDiagnosticsSettingsRouter(initialEntry: string) {
  const rootRoute = createRootRoute();
  const chatRoute = createRoute({ getParentRoute: () => rootRoute, id: "_chat" });
  const settingsRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
    beforeLoad: redirectSettingsEntry,
    component: SettingsRoute.options.component!,
  });
  const generalRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "general",
    component: () => <></>,
  });
  const diagnosticsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "diagnostics",
    component: () => (
      <SettingsPageContainer>
        <TelemetryExportSettings />
      </SettingsPageContainer>
    ),
  });
  return createRouter({
    routeTree: rootRoute.addChildren([
      chatRoute.addChildren([settingsRoute.addChildren([generalRoute, diagnosticsRoute])]),
    ]),
    history: createMemoryHistory({
      initialEntries: [initialEntry],
    }),
    disableGlobalCatchBoundary: true,
  });
}

it("names diagnostics stat details buttons in the selected language", async () => {
  await using _screen = await render(
    <StatBlock label="Arbeitsspeicher" value="1 GB" tooltip="Gesamter Arbeitsspeicher" />,
    { locale: "de" },
  );

  const details = page.getByRole("button", { name: /Arbeitsspeicher/ });
  await expect.element(details).toHaveAccessibleName("Details zu Arbeitsspeicher");
  const button = details.element();
  await setLocale("en");
  await expect.element(details).toHaveAccessibleName("Arbeitsspeicher details");
  expect(details.element()).toBe(button);
});

it("opens OpenTelemetry export directly when jumping to /settings/diagnostics#telemetry-export without a machine param", async () => {
  const router = createDiagnosticsSettingsRouter("/settings/diagnostics#telemetry-export");
  await router.load();

  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );

  await expect.element(page.getByLabelText("Traces endpoint")).toBeVisible();
  await expect
    .element(page.getByText(/is not available for the selected target/i))
    .not.toBeInTheDocument();
});

it("opens OpenTelemetry export directly when navigating from a project and checkout scoped settings URL", async () => {
  const snapshot = buildSidebarProjectSnapshots({
    projects: state.projects,
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: localEnvironmentId,
    resolveEnvironmentLabel: (id) => (id === remoteEnvironmentId ? "REMOTE" : "MAC1"),
  })[0]!;
  const checkout = snapshot.memberProjects[0]!.physicalProjectKey;
  const query = new URLSearchParams({
    project: snapshot.projectKey,
    machine: remoteEnvironmentId,
    checkout,
  });
  const router = createDiagnosticsSettingsRouter(`/settings/general?${query}`);
  await router.load();

  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );

  await router.navigate({
    to: "/settings/diagnostics",
    hash: "telemetry-export",
    replace: true,
    hashScrollIntoView: false,
  });

  expect(router.state.location.search).toEqual({
    project: snapshot.projectKey,
    machine: remoteEnvironmentId,
    checkout,
  });
  await expect.element(page.getByLabelText("Traces endpoint")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Environment scope: REMOTE" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /^Project scope/ }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByText(/is not available for the selected target/i))
    .not.toBeInTheDocument();
});
