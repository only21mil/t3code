import { type CloudAccountSource, createCloudAccountService } from "@t3tools/client-runtime/relay";

export interface NitroClerkUser {
  readonly id: string;
  readonly primaryEmail?: string;
}

export interface NitroCloudAccountDeps {
  readonly configure: () => Promise<void>;
  readonly getUser: () => NitroClerkUser | undefined;
  readonly getToken: () => Promise<string | null>;
  readonly signOut: () => Promise<void>;
  readonly readRememberedAccount: () => string | null;
  readonly readActiveAccountId: () => string | null;
  readonly onDeactivate: () => void;
  readonly onCancelLaunchHandoff: () => void;
  readonly onActivate: (user: NitroClerkUser, readClerkToken: () => Promise<string | null>) => void;
  readonly onLoaded: () => void;
  readonly unregisterPushDevice: (
    readClerkToken: () => Promise<string | null>,
    accountId: string,
  ) => Promise<void>;
  readonly warmPushUnregistrationToken?: (
    readClerkToken: () => Promise<string | null>,
  ) => Promise<void>;
  readonly removeRelayEnvironments: () => Promise<void>;
  readonly resetRelayTokenCache: () => Promise<void>;
}

export function createNitroCloudAccountLifecycle(deps: NitroCloudAccountDeps) {
  let started: Promise<void> | undefined;
  let attached = false;
  let activationEpoch = 0;
  let unregisteredAccountId: string | null = null;
  let settleInitialLoad: (() => void) | null = null;
  let pendingSignedInOnboarding: {
    readonly beforeAccountId: string | null;
    readonly onAccountSignedIn: (accountId: string) => void;
    dismissed: boolean;
  } | null = null;
  const pendingSignOutWaiters: Array<PromiseWithResolvers<void>> = [];

  const finishInitialLoad = () => {
    const settle = settleInitialLoad;
    settleInitialLoad = null;
    settle?.();
  };

  const clearDismissedOnboarding = () => {
    if (pendingSignedInOnboarding?.dismissed) pendingSignedInOnboarding = null;
  };

  const resolveSignOutWaiters = () => {
    while (pendingSignOutWaiters.length > 0) pendingSignOutWaiters.shift()?.resolve();
  };

  const rejectSignOutWaiters = (error: unknown) => {
    while (pendingSignOutWaiters.length > 0) pendingSignOutWaiters.shift()?.reject(error);
  };

  type Listener = Parameters<CloudAccountSource["addListener"]>[0];
  const listeners = new Set<Listener>();
  const source: CloudAccountSource = {
    addListener: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  const emitUser = (user: NitroClerkUser | null | undefined) => {
    const nextUser = user ? { id: user.id } : null;
    for (const listener of listeners) {
      // T3Clerk only emits after configure() confirms the stored client state.
      listener({ user: nextUser, client: { id: "native_clerk", signedInSessions: [] } });
    }
  };

  const readTokenFor = (accountId: string): (() => Promise<string | null>) => {
    return async () => {
      if (deps.getUser()?.id !== accountId) return null;
      const token = await deps.getToken();
      return deps.getUser()?.id === accountId ? token : null;
    };
  };

  const deactivate = () => {
    finishInitialLoad();
    deps.onDeactivate();
  };

  const service = createCloudAccountService<CloudAccountSource>({
    deactivate,
    detach: () => {
      clearDismissedOnboarding();
      deactivate();
    },
    onSignOutTransition: clearDismissedOnboarding,
    cleanUp: async ({ accountId, wasActive }) => {
      try {
        await deps.removeRelayEnvironments();
        if (wasActive && accountId !== null && unregisteredAccountId !== accountId) {
          await deps.unregisterPushDevice(readTokenFor(accountId), accountId);
          unregisteredAccountId = accountId;
        }
        await deps.resetRelayTokenCache();
        unregisteredAccountId = null;
        resolveSignOutWaiters();
      } catch (error) {
        finishInitialLoad();
        rejectSignOutWaiters(error);
        throw error;
      }
    },
    prepare: async ({ accountId }) => {
      try {
        const storedAccount = deps.readRememberedAccount();
        if (storedAccount !== null && storedAccount !== accountId) {
          deps.onCancelLaunchHandoff();
          await deps.removeRelayEnvironments();
          await deps.resetRelayTokenCache();
        }
      } catch (error) {
        finishInitialLoad();
        throw error;
      }
    },
    activate: ({ accountId }) => {
      const user = deps.getUser();
      if (user?.id !== accountId) {
        emitUser(user);
        return;
      }
      activationEpoch += 1;
      unregisteredAccountId = null;
      deps.onActivate(user, readTokenFor(user.id));
      finishInitialLoad();
      resolveSignOutWaiters();
      if (pendingSignedInOnboarding?.dismissed) {
        const { beforeAccountId, onAccountSignedIn } = pendingSignedInOnboarding;
        pendingSignedInOnboarding = null;
        if (user.id !== beforeAccountId) onAccountSignedIn(user.id);
      }
    },
  });

  const ensureAttached = () => {
    if (attached) return;
    attached = true;
    service.attach(source);
  };

  const sync = () => {
    if (!attached) return;
    emitUser(deps.getUser());
  };

  const start = (): Promise<void> => {
    started ??= deps
      .configure()
      .then(async () => {
        ensureAttached();
        const user = deps.getUser();
        if (user === undefined) {
          emitUser(null);
          deps.onLoaded();
          return;
        }
        const settled = Promise.withResolvers<void>();
        settleInitialLoad = settled.resolve;
        emitUser(user);
        if (service.getState()._tag !== "Activating") finishInitialLoad();
        await settled.promise;
        deps.onLoaded();
      })
      .catch((error: unknown) => {
        started = undefined;
        throw error;
      });
    return started;
  };

  const presentAccount = async (
    present: (callbacks: {
      readonly onSignedIn: () => void;
      readonly onSignedOut: () => void;
      readonly onDismiss: () => void;
    }) => void,
    onAccountSignedIn?: (accountId: string) => void,
    onDismiss?: () => void,
  ): Promise<void> => {
    await start();
    sync();
    const before = deps.readActiveAccountId();
    if (before !== null) {
      void deps.warmPushUnregistrationToken?.(readTokenFor(before)).catch(() => undefined);
    }
    const onboarding = onAccountSignedIn
      ? { beforeAccountId: before, onAccountSignedIn, dismissed: false }
      : null;
    pendingSignedInOnboarding = onboarding;
    present({
      onSignedIn: sync,
      onSignedOut: () => emitUser(null),
      onDismiss: () => {
        onDismiss?.();
        sync();
        if (onboarding !== null && pendingSignedInOnboarding === onboarding) {
          onboarding.dismissed = true;
          const after = deps.readActiveAccountId();
          if (after !== null && after !== onboarding.beforeAccountId) {
            pendingSignedInOnboarding = null;
            onboarding.onAccountSignedIn(after);
          } else {
            const state = service.getState();
            const pendingNewAccount =
              (state._tag === "Activating" || state._tag === "Failed") &&
              state.accountId !== null &&
              state.accountId !== onboarding.beforeAccountId;
            if (!pendingNewAccount) {
              pendingSignedInOnboarding = null;
            }
          }
        }
      },
    });
  };

  const signOut = async (): Promise<void> => {
    ensureAttached();
    const userId = deps.getUser()?.id ?? null;
    if (userId !== null) {
      // Before the session ends, so the relay stops pushing to this device.
      const epoch = activationEpoch;
      try {
        await deps.unregisterPushDevice(readTokenFor(userId), userId);
        if (epoch === activationEpoch) unregisteredAccountId = userId;
      } catch {
        // Retry during cleanUp using the cached DPoP token once Clerk ends the session.
      }
      if (deps.getUser()?.id === userId) {
        await deps.signOut();
      }
    }
    const activeAfterSignOut = deps.getUser();
    if (activeAfterSignOut !== undefined) {
      emitUser(activeAfterSignOut);
      return;
    }
    emitUser(null);
    if (service.getState()._tag !== "SigningOut") return;
    const settled = Promise.withResolvers<void>();
    pendingSignOutWaiters.push(settled);
    await settled.promise;
  };

  return {
    start,
    sync,
    presentAccount,
    signOut,
    getState: service.getState,
  };
}
