import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopPortForward } from "@t3tools/contracts/ipc";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const ENV_ID = EnvironmentId.make("env");

const makePresentation = (options?: {
  readonly localServerStop?: boolean;
  readonly revision?: number;
}) => ({
  connection: { phase: "connected" as const },
  entry: {
    target: {
      _tag: "BearerConnectionTarget" as const,
      connectionId: "saved:remote",
      label: "Remote",
    },
    profile: Option.none(),
    pinned: false,
  },
  serverConfig: {
    environment: {
      capabilities: {
        localServerStop: options?.localServerStop ?? false,
      },
    },
    revision: options?.revision ?? 0,
  },
});

const defaultServers: ReadonlyArray<DiscoveredLocalServer> = Array.from(
  { length: 10 },
  (_, index) =>
    ({
      host: "localhost",
      pid: index,
      port: 3000 + index,
      url: `http://localhost:${3000 + index}`,
      terminal: null,
      processName: "node",
    }) as DiscoveredLocalServer,
);

const mocks = vi.hoisted(() => ({
  shell: { openExternal: vi.fn(async (_url: string) => undefined) },
  forwardPort: vi.fn(
    async (environmentId: string, remotePort: number, _m: unknown, remoteHost?: string) => ({
      environmentId,
      ...(remoteHost && remoteHost !== "localhost" ? { remoteHost } : {}),
      remotePort,
      localPort: 45000,
    }),
  ),
  presentationAtom: null as Atom.Writable<ReturnType<typeof makePresentation> | null> | null,
  serversAtom: null as Atom.Writable<ReadonlyArray<DiscoveredLocalServer>> | null,
  forwardsAtom: null as Atom.Writable<ReadonlyArray<DesktopPortForward>> | null,
}));

vi.mock("~/env", () => ({ isElectron: true }));
vi.mock(import("../../state/portForwards"), async (importOriginal) => {
  const { useAtomValue } = await import("@effect/atom-react");
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const forwardsAtom = ReactivityAtom.make<ReadonlyArray<DesktopPortForward>>([]);
  mocks.forwardsAtom = forwardsAtom;
  return {
    ...(await importOriginal()),
    canForwardPorts: () => true,
    useForwardLocality: () => "remote" as const,
    usePortForwards: () => useAtomValue(forwardsAtom),
    forwardPort: ((...args: Parameters<typeof mocks.forwardPort>) =>
      mocks.forwardPort(...args)) as never,
  };
});
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const { useAtomValue } = await import("@effect/atom-react");
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const presentationAtom = ReactivityAtom.make<ReturnType<typeof makePresentation> | null>(null);
  mocks.presentationAtom = presentationAtom;
  const presentationsAtom = ReactivityAtom.make((get) => {
    const presentation = get(presentationAtom);
    return presentation === null ? new Map() : new Map([[EnvironmentId.make("env"), presentation]]);
  });
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: (() => presentationAtom) as never,
      presentationsAtom: presentationsAtom as never,
    },
    useEnvironmentPresentation: (() => ({
      isReady: true,
      presentation: useAtomValue(presentationAtom),
    })) as never,
  };
});
vi.mock(import("../../state/preview"), async (importOriginal) => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  return {
    ...actual,
    previewEnvironment: {
      ...actual.previewEnvironment,
      stopLocalServer: {
        ...actual.previewEnvironment.stopLocalServer,
        permissionAtom: (() => ReactivityAtom.make(true)) as never,
      },
    },
  };
});
vi.mock(import("../../localApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  readLocalApi: (() => ({ shell: mocks.shell })) as never,
}));
vi.mock(import("../../portDiscoveryState"), async (importOriginal) => {
  const { useAtomValue } = await import("@effect/atom-react");
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const serversAtom = ReactivityAtom.make<ReadonlyArray<DiscoveredLocalServer>>([]);
  mocks.serversAtom = serversAtom;
  return {
    ...(await importOriginal()),
    useThreadDiscoveredPorts: () => useAtomValue(serversAtom),
  };
});

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { ThreadServersPanel } from "./ThreadServersPanel";

function setup(options?: {
  readonly servers?: ReadonlyArray<DiscoveredLocalServer>;
  readonly forwards?: ReadonlyArray<DesktopPortForward>;
  readonly localServerStop?: boolean;
}) {
  appAtomRegistry.set(
    mocks.presentationAtom!,
    makePresentation({ localServerStop: options?.localServerStop ?? false }),
  );
  appAtomRegistry.set(mocks.serversAtom!, options?.servers ?? defaultServers);
  appAtomRegistry.set(mocks.forwardsAtom!, options?.forwards ?? []);
  mocks.shell.openExternal.mockClear();
  mocks.forwardPort.mockClear();
}

const panel = (threadId: string) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <ThreadServersPanel environmentId={ENV_ID} threadId={ThreadId.make(threadId)} />
  </RegistryContext.Provider>
);

it("opens a remote server in the system browser through the forward a modified click starts", async () => {
  setup();
  await using _screen = await render(panel("a"));
  await page.getByText("localhost:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() =>
    expect(mocks.shell.openExternal).toHaveBeenCalledWith("http://localhost:45000/"),
  );
});

it("distinguishes same-port servers on different loopback hosts in keys, labels, and forwards", async () => {
  const primary = {
    host: "localhost",
    pid: 42,
    port: 3000,
    url: "http://localhost:3000",
    terminal: null,
    processName: "node",
  } as DiscoveredLocalServer;
  const secondary = {
    host: "127.0.0.2",
    pid: 42,
    port: 3000,
    url: "http://127.0.0.2:3000",
    terminal: null,
    processName: "node",
  } as DiscoveredLocalServer;
  const lower = {
    host: "localhost",
    pid: 99,
    port: 2999,
    url: "http://localhost:2999",
    terminal: null,
    processName: "vite",
  } as DiscoveredLocalServer;

  setup({
    servers: [primary, secondary],
    forwards: [
      {
        environmentId: ENV_ID,
        remoteHost: "127.0.0.2",
        remotePort: 3000,
        localPort: 45123,
      },
    ],
    localServerStop: true,
  });

  await using _screen = await render(panel("dual-host"));

  await expect.element(page.getByText("localhost:3000", { exact: true })).toBeVisible();
  await expect.element(page.getByText("127.0.0.2:3000", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Stop localhost:3000" }))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Stop 127.0.0.2:3000" }))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Forward localhost:3000 to this machine" }))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Stop forwarding 127.0.0.2:3000" }))
    .toBeInTheDocument();

  await page.getByText("127.0.0.2:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await vi.waitFor(() =>
    expect(mocks.forwardPort).toHaveBeenCalledWith(ENV_ID, 3000, expect.anything(), "127.0.0.2"),
  );

  // Inserting a lower-port server and removing the dual-host process must leave no stale rows.
  await act(() => {
    appAtomRegistry.set(mocks.serversAtom!, [lower, primary, secondary]);
  });
  await act(() => {
    appAtomRegistry.set(mocks.serversAtom!, [lower]);
  });
  await expect.element(page.getByText("localhost:2999", { exact: true })).toBeVisible();
  await expect.element(page.getByText("localhost:3000", { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText("127.0.0.2:3000", { exact: true })).not.toBeInTheDocument();
});

it("skips re-renders on unrelated environment config updates when servers are listed", async () => {
  setup();

  let updateCommits = 0;
  await using _screen = await render(
    <Profiler
      id="ThreadServersPanel-with-servers"
      onRender={(_id, phase) => {
        if (phase === "update") updateCommits += 1;
      }}
    >
      {panel("b")}
    </Profiler>,
  );

  await expect.element(page.getByText("localhost:3000", { exact: true })).toBeVisible();
  updateCommits = 0;

  for (let revision = 1; revision <= 3; revision++) {
    await act(() => {
      appAtomRegistry.set(
        mocks.presentationAtom!,
        makePresentation({ localServerStop: false, revision }),
      );
    });
  }
  expect(updateCommits).toBe(0);

  // Real capability change still updates the UI.
  await act(() => {
    appAtomRegistry.set(
      mocks.presentationAtom!,
      makePresentation({ localServerStop: true, revision: 4 }),
    );
  });
  await expect
    .element(page.getByRole("button", { name: "Stop localhost:3000" }))
    .toBeInTheDocument();
});
