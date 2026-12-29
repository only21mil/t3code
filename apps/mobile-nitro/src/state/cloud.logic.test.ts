import { describe, expect, it, vi } from "vite-plus/test";

import { createNitroCloudAccountLifecycle, type NitroClerkUser } from "./cloud.logic.ts";

function makeHarness() {
  let user: NitroClerkUser | undefined;
  let activeAccountId: string | null = null;
  let rememberedAccount: string | null = null;
  let loaded = false;
  let sheet: {
    readonly onSignedIn: () => void;
    readonly onSignedOut: () => void;
    readonly onDismiss: () => void;
  } | null = null;
  const log: string[] = [];

  const signOut = vi.fn(async () => {
    log.push(`clerkSignOut:${user?.id ?? "none"}`);
    user = undefined;
  });
  const unregisterPushDevice = vi.fn(
    async (readToken: () => Promise<string | null>, accountId: string): Promise<boolean | void> => {
      log.push(`unregisterPush:${accountId}:${(await readToken()) ?? "none"}`);
    },
  );
  const warmPushUnregistrationToken = vi.fn(
    async (readToken: () => Promise<string | null>, _accountId: string) => {
      await readToken();
    },
  );
  const removeRelayEnvironments = vi.fn(async () => {
    log.push("removeRelayEnvironments");
  });
  const resetRelayTokenCache = vi.fn(async () => {
    log.push("resetRelayTokenCache");
  });

  const lifecycle = createNitroCloudAccountLifecycle({
    configure: async () => undefined,
    getUser: () => user,
    getToken: async () => (user ? `token:${user.id}` : null),
    signOut,
    readRememberedAccount: () => rememberedAccount,
    readActiveAccountId: () => activeAccountId,
    onDeactivate: () => {
      log.push("deactivate");
      activeAccountId = null;
      rememberedAccount = null;
    },
    onCancelLaunchHandoff: () => {
      log.push("cancelHandoff");
      activeAccountId = null;
    },
    onActivate: (nextUser) => {
      log.push(`activate:${nextUser.id}`);
      activeAccountId = nextUser.id;
      rememberedAccount = nextUser.id;
    },
    onLoaded: () => {
      loaded = true;
    },
    unregisterPushDevice,
    warmPushUnregistrationToken,
    removeRelayEnvironments,
    resetRelayTokenCache,
  });

  const present = (onAccountSignedIn?: (accountId: string) => void) =>
    lifecycle.presentAccount((callbacks) => {
      sheet = callbacks;
    }, onAccountSignedIn);

  return {
    lifecycle,
    log,
    signOut,
    unregisterPushDevice,
    warmPushUnregistrationToken,
    removeRelayEnvironments,
    resetRelayTokenCache,
    present,
    getUser: () => user,
    setUser: (next: NitroClerkUser | undefined) => {
      user = next;
    },
    getActiveAccountId: () => activeAccountId,
    isLoaded: () => loaded,
    getSheet: () => sheet,
  };
}

describe("createNitroCloudAccountLifecycle", () => {
  it("blocks the next account until a failed native sign-out cleanup succeeds and preserves onboarding across sheet dismissal", async () => {
    const h = makeHarness();
    let failCleanUp = true;
    let cleanUpAttempts = 0;
    h.removeRelayEnvironments.mockImplementation(async () => {
      cleanUpAttempts += 1;
      h.log.push(`removeRelayEnvironments:${cleanUpAttempts}`);
      if (failCleanUp) throw new Error("storage failed");
    });

    h.setUser({ id: "account-a", primaryEmail: "a@example.com" });
    await h.lifecycle.start();
    expect(h.isLoaded()).toBe(true);
    expect(h.getActiveAccountId()).toBe("account-a");

    const onAccountSignedIn = vi.fn();
    await h.present(onAccountSignedIn);
    expect(h.warmPushUnregistrationToken).toHaveBeenCalledTimes(1);

    // Native profile signs out A while environment removal fails; B signs in from the same sheet
    // and the sheet is dismissed before cleanup recovers.
    h.setUser(undefined);
    h.getSheet()?.onSignedOut();
    expect(h.getActiveAccountId()).toBeNull();
    await vi.waitFor(() =>
      expect(h.lifecycle.getState()).toMatchObject({ _tag: "Failed", accountId: null }),
    );

    h.setUser({ id: "account-b", primaryEmail: "b@example.com" });
    h.getSheet()?.onSignedIn();
    await vi.waitFor(() =>
      expect(h.lifecycle.getState()).toMatchObject({ _tag: "Failed", accountId: "account-b" }),
    );
    expect(h.getActiveAccountId()).toBeNull();
    expect(h.signOut).not.toHaveBeenCalled();

    h.getSheet()?.onDismiss();
    await vi.waitFor(() =>
      expect(h.lifecycle.getState()).toMatchObject({ _tag: "Failed", accountId: "account-b" }),
    );
    expect(onAccountSignedIn).not.toHaveBeenCalled();
    expect(h.resetRelayTokenCache).not.toHaveBeenCalled();

    // Once storage recovers, foreground sync retries cleanup, activates B, and runs onboarding.
    failCleanUp = false;
    h.lifecycle.sync();
    await vi.waitFor(() => expect(h.getActiveAccountId()).toBe("account-b"));
    expect(h.signOut).not.toHaveBeenCalled();
    expect(h.unregisterPushDevice).toHaveBeenCalledWith(expect.any(Function), "account-a");
    expect(h.resetRelayTokenCache).toHaveBeenCalledTimes(1);
    expect(onAccountSignedIn).toHaveBeenCalledTimes(1);
    expect(onAccountSignedIn).toHaveBeenCalledWith("account-b");
  });

  it("serializes a racing sign-in behind in-flight sign-out cleanup and unregisters account-a before resetting the token cache", async () => {
    const h = makeHarness();
    const cleanUpStarted = Promise.withResolvers<void>();
    const cleanUpGate = Promise.withResolvers<void>();
    h.removeRelayEnvironments.mockImplementationOnce(async () => {
      h.log.push("removeRelayEnvironments:start");
      cleanUpStarted.resolve();
      await cleanUpGate.promise;
      h.log.push("removeRelayEnvironments:end");
    });

    h.setUser({ id: "account-a", primaryEmail: "a@example.com" });
    await h.lifecycle.start();
    await h.present();

    h.setUser(undefined);
    h.getSheet()?.onSignedOut();
    await cleanUpStarted.promise;

    // B signs in before A's cleanup completes.
    h.setUser({ id: "account-b", primaryEmail: "b@example.com" });
    h.getSheet()?.onSignedIn();
    expect(h.getActiveAccountId()).toBeNull();

    cleanUpGate.resolve();
    await vi.waitFor(() => expect(h.getActiveAccountId()).toBe("account-b"));
    expect(h.signOut).not.toHaveBeenCalled();
    expect(h.log).toEqual([
      "activate:account-a",
      "deactivate",
      "removeRelayEnvironments:start",
      "removeRelayEnvironments:end",
      "unregisterPush:account-a:none",
      "resetRelayTokenCache",
      "activate:account-b",
    ]);
  });

  it("preserves the token cache and retries when push unregistration fails transiently on native sign-out", async () => {
    const h = makeHarness();
    let failUnregister = true;
    h.unregisterPushDevice.mockImplementation(async (readToken, accountId) => {
      h.log.push(`unregisterPush:${accountId}:${(await readToken()) ?? "none"}`);
      if (failUnregister) throw new Error("relay unavailable");
    });

    h.setUser({ id: "account-a", primaryEmail: "a@example.com" });
    await h.lifecycle.start();
    await h.present();

    h.setUser(undefined);
    h.getSheet()?.onSignedOut();
    await vi.waitFor(() =>
      expect(h.lifecycle.getState()).toMatchObject({ _tag: "Failed", accountId: null }),
    );
    expect(h.resetRelayTokenCache).not.toHaveBeenCalled();

    failUnregister = false;
    h.lifecycle.sync();
    await vi.waitFor(() => expect(h.lifecycle.getState()).toEqual({ _tag: "SignedOut" }));
    expect(h.resetRelayTokenCache).toHaveBeenCalledTimes(1);
  });

  it("does not call native signOut on a newer account when signOut races with sign-in", async () => {
    const h = makeHarness();
    const unregisterStarted = Promise.withResolvers<void>();
    const unregisterGate = Promise.withResolvers<void>();
    h.unregisterPushDevice.mockImplementationOnce(async (readToken, accountId) => {
      h.log.push(`unregisterPush:${accountId}:${(await readToken()) ?? "none"}`);
      unregisterStarted.resolve();
      await unregisterGate.promise;
    });

    h.setUser({ id: "account-a", primaryEmail: "a@example.com" });
    await h.lifecycle.start();

    const signOutPromise = h.lifecycle.signOut();
    await unregisterStarted.promise;

    // Account B becomes active before signOut reaches nativeClerk().signOut().
    h.setUser({ id: "account-b", primaryEmail: "b@example.com" });
    unregisterGate.resolve();
    await signOutPromise;

    expect(h.signOut).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h.getActiveAccountId()).toBe("account-b"));
  });

  it("awaits a pending warmPushUnregistrationToken before unregistering and resetting on native sign-out", async () => {
    const h = makeHarness();
    const warmStarted = Promise.withResolvers<void>();
    const warmGate = Promise.withResolvers<void>();
    let warmedToken: string | null = null;
    h.warmPushUnregistrationToken.mockImplementationOnce(async (readToken) => {
      h.log.push("warm:start");
      warmStarted.resolve();
      const tokenPromise = readToken();
      await warmGate.promise;
      warmedToken = await tokenPromise;
      h.log.push(`warm:end:${warmedToken ?? "none"}`);
    });

    h.setUser({ id: "account-a", primaryEmail: "a@example.com" });
    await h.lifecycle.start();
    await h.present();
    await warmStarted.promise;

    // Sign out from native profile while the warm is still pending.
    h.setUser(undefined);
    h.getSheet()?.onSignedOut();
    await vi.waitFor(() => expect(h.removeRelayEnvironments).toHaveBeenCalledTimes(1));
    expect(h.unregisterPushDevice).not.toHaveBeenCalled();
    expect(h.resetRelayTokenCache).not.toHaveBeenCalled();

    warmGate.resolve();
    await vi.waitFor(() => expect(h.lifecycle.getState()).toEqual({ _tag: "SignedOut" }));
    expect(h.log).toEqual([
      "activate:account-a",
      "warm:start",
      "deactivate",
      "removeRelayEnvironments",
      "warm:end:token:account-a",
      "unregisterPush:account-a:none",
      "resetRelayTokenCache",
    ]);
  });

  it("does not skip cleanUp unregistration when pre-sign-out unregister returns false", async () => {
    const h = makeHarness();
    h.unregisterPushDevice
      .mockImplementationOnce(async () => {
        h.log.push("unregisterPush:pre:false");
        return false;
      })
      .mockImplementationOnce(async () => {
        h.log.push("unregisterPush:cleanup:true");
        return true;
      });

    h.setUser({ id: "account-a", primaryEmail: "a@example.com" });
    await h.lifecycle.start();

    await h.lifecycle.signOut();
    expect(h.log).toEqual([
      "activate:account-a",
      "unregisterPush:pre:false",
      "clerkSignOut:account-a",
      "deactivate",
      "removeRelayEnvironments",
      "unregisterPush:cleanup:true",
      "resetRelayTokenCache",
    ]);
  });
});
