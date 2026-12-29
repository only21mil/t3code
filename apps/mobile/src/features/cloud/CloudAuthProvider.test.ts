import { ManagedRelay, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Exit from "effect/Exit";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import {
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import { restoreCloudComposerDrafts } from "../../state/use-composer-drafts";

const { runAtomCommandMock, runPromiseExitMock } = vi.hoisted(() => ({
  runAtomCommandMock: vi.fn(),
  runPromiseExitMock: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>();
  return {
    ...actual,
    runAtomCommand: (...args: unknown[]) => runAtomCommandMock(...args),
  };
});

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn(),
  useAuth: vi.fn(),
}));

vi.mock("@clerk/expo/token-cache", () => ({
  tokenCache: {},
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: (...args: unknown[]) => runPromiseExitMock(...args),
  },
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

vi.mock("./cloud-drafts", () => ({ removeCloudEnvironments: {} }));
vi.mock("./connectOnboarding", () => ({
  clearConnectOnboardingRequest: vi.fn(),
  requestConnectOnboarding: vi.fn(),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: vi.fn(async () => null),
  restoreCloudComposerDrafts: vi.fn(async () => undefined),
}));

vi.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: vi.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: null },
  })),
  resolveRelayClerkTokenOptions: vi.fn(),
}));

vi.mock("../agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: vi.fn(),
  setAgentAwarenessRelayTokenProvider: vi.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: vi.fn(),
  warmAgentAwarenessUnregistrationToken: vi.fn(),
}));

type ClerkListener = (resources: { readonly user: { readonly id: string } | null }) => void;

function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: null,
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Parameters<typeof cloudAccountService.attach>[0];
  const emit = (userId: string | null) => {
    for (const listener of listeners) listener({ user: userId === null ? null : { id: userId } });
  };
  return { clerk, emit };
}

afterEach(() => {
  deactivateCloudRelayAccount();
  vi.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it("activates the signed-in account once its drafts are restored", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };

    emit("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(vi.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
    // Clerk already had this account on its first emission, so this is not a fresh sign-in.
    expect(vi.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });

  it("never passes the next account's token when unregistering the previous account on switch", async () => {
    runAtomCommandMock.mockResolvedValue(AsyncResult.success(undefined));
    runPromiseExitMock.mockResolvedValue(Exit.void);

    const listeners = new Set<ClerkListener>();
    const clerkState = {
      user: { id: "account-a" } as { readonly id: string } | null,
      session: {
        user: { id: "account-a" },
        getToken: vi.fn(async () => "token-a"),
      } as {
        readonly user: { readonly id: string };
        readonly getToken: () => Promise<string | null>;
      } | null,
      client: {
        signedInSessions: [] as Array<{
          readonly user: { readonly id: string };
          readonly getToken: () => Promise<string | null>;
        }>,
      },
      addListener: (listener: ClerkListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const emit = (userId: string | null) => {
      for (const listener of listeners) {
        listener({ user: userId === null ? null : { id: userId } });
      }
    };

    using _detach = {
      [Symbol.dispose]: cloudAccountService.attach(
        clerkState as unknown as Parameters<typeof cloudAccountService.attach>[0],
      ),
    };

    emit("account-a");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-a"),
    );

    // Switch to account-b while account-a still has a session in signedInSessions.
    const sessionA = {
      user: { id: "account-a" },
      getToken: vi.fn(async () => "token-a-retained"),
    };
    const sessionB = {
      user: { id: "account-b" },
      getToken: vi.fn(async () => "token-b"),
    };
    clerkState.user = { id: "account-b" };
    clerkState.session = sessionB;
    clerkState.client.signedInSessions = [sessionA, sessionB];
    emit("account-b");

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-b"),
    );
    const firstCall = vi.mocked(unregisterAgentAwarenessDeviceForCurrentUser).mock.calls[0];
    expect(firstCall?.[0]).toBeTypeOf("function");
    expect(firstCall?.[1]).toBe("account-a");
    expect(await firstCall?.[0]?.()).toBe("token-a-retained");
    expect(sessionB.getToken).not.toHaveBeenCalled();

    // Switch to account-c when account-b's session is already gone from Clerk.
    const sessionC = {
      user: { id: "account-c" },
      getToken: vi.fn(async () => "token-c"),
    };
    clerkState.user = { id: "account-c" };
    clerkState.session = sessionC;
    clerkState.client.signedInSessions = [sessionC];
    emit("account-c");

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-c"),
    );
    const secondCall = vi.mocked(unregisterAgentAwarenessDeviceForCurrentUser).mock.calls[1];
    expect(secondCall?.[0]).toBeTypeOf("function");
    expect(secondCall?.[1]).toBe("account-b");
    expect(await secondCall?.[0]?.()).toBeNull();
    expect(sessionC.getToken).not.toHaveBeenCalled();
  });

  it("passes the departing accountId on sign-out and retries a failed unregister before resetting the token cache", async () => {
    runAtomCommandMock.mockResolvedValue(AsyncResult.success(undefined));
    let unregisterAttempts = 0;
    let resetCalls = 0;
    const unregisterSentinel = Symbol("unregister");
    vi.mocked(unregisterAgentAwarenessDeviceForCurrentUser).mockReturnValue(
      unregisterSentinel as unknown as ReturnType<
        typeof unregisterAgentAwarenessDeviceForCurrentUser
      >,
    );
    runPromiseExitMock.mockImplementation(async (effect: unknown) => {
      if (effect === unregisterSentinel) {
        unregisterAttempts += 1;
        return unregisterAttempts === 1
          ? Exit.fail(
              new ManagedRelay.ManagedRelayRequestTimeoutError({
                activity: "Relay mobile device unregistration",
                timeoutMs: 10_000,
                traceId: null,
              }),
            )
          : Exit.void;
      }
      resetCalls += 1;
      return Exit.void;
    });

    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };

    emit("account-a");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-a"),
    );

    // Clerk clears user before emitting sign-out.
    emit(null);
    await vi.waitFor(() =>
      expect(cloudAccountService.getState()).toMatchObject({ _tag: "Failed", accountId: null }),
    );
    expect(unregisterAttempts).toBe(1);
    expect(resetCalls).toBe(0);
    const call = vi.mocked(unregisterAgentAwarenessDeviceForCurrentUser).mock.calls[0];
    expect(call?.[1]).toBe("account-a");
    expect(await call?.[0]?.()).toBeNull();

    // Foreground retry succeeds and only then clears the relay token cache.
    cloudAccountService.retry();
    await vi.waitFor(() => expect(cloudAccountService.getState()).toEqual({ _tag: "SignedOut" }));
    expect(unregisterAttempts).toBe(2);
    expect(resetCalls).toBe(1);
  });
});
