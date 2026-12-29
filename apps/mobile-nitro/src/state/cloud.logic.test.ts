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
  const unregisterPushDevice = vi.fn(async (readToken: () => Promise<string | null>) => {
    log.push(`unregisterPush:${(await readToken()) ?? "none"}`);
  });
  const cleanUpRelayState = vi.fn(async () => {
    log.push("cleanUpRelayState");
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
    cleanUpRelayState,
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
    cleanUpRelayState,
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
  it("blocks the next account until a failed native sign-out cleanup succeeds and never signs out the new account", async () => {
    const h = makeHarness();
    let failCleanUp = true;
    let cleanUpAttempts = 0;
    h.cleanUpRelayState.mockImplementation(async () => {
      cleanUpAttempts += 1;
      h.log.push(`cleanUpRelayState:${cleanUpAttempts}`);
      if (failCleanUp) throw new Error("storage failed");
    });

    h.setUser({ id: "account-a", primaryEmail: "a@example.com" });
    await h.lifecycle.start();
    expect(h.isLoaded()).toBe(true);
    expect(h.getActiveAccountId()).toBe("account-a");

    const onAccountSignedIn = vi.fn();
    await h.present(onAccountSignedIn);

    // Native profile signs out A while environment removal fails.
    h.setUser(undefined);
    h.getSheet()?.onSignedOut();
    expect(h.getActiveAccountId()).toBeNull();
    await vi.waitFor(() =>
      expect(h.lifecycle.getState()).toMatchObject({ _tag: "Failed", accountId: null }),
    );
    h.getSheet()?.onDismiss();

    // B signs in while removal still fails: B must stay blocked and never be signed out.
    await h.present(onAccountSignedIn);
    h.setUser({ id: "account-b", primaryEmail: "b@example.com" });
    h.getSheet()?.onSignedIn();
    await vi.waitFor(() =>
      expect(h.lifecycle.getState()).toMatchObject({ _tag: "Failed", accountId: "account-b" }),
    );
    expect(h.getActiveAccountId()).toBeNull();
    expect(h.signOut).not.toHaveBeenCalled();

    // Once storage recovers, foreground sync retries cleanup and activates B.
    failCleanUp = false;
    h.lifecycle.sync();
    await vi.waitFor(() => expect(h.getActiveAccountId()).toBe("account-b"));
    expect(h.signOut).not.toHaveBeenCalled();

    h.getSheet()?.onDismiss();
    expect(onAccountSignedIn).toHaveBeenCalledWith("account-b");
  });

  it("serializes a racing sign-in behind in-flight sign-out cleanup without signing out the new account", async () => {
    const h = makeHarness();
    const cleanUpStarted = Promise.withResolvers<void>();
    const cleanUpGate = Promise.withResolvers<void>();
    h.cleanUpRelayState.mockImplementationOnce(async () => {
      h.log.push("cleanUpRelayState:start");
      cleanUpStarted.resolve();
      await cleanUpGate.promise;
      h.log.push("cleanUpRelayState:end");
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
      "unregisterPush:none",
      "cleanUpRelayState:start",
      "cleanUpRelayState:end",
      "activate:account-b",
    ]);
  });

  it("does not call native signOut on a newer account when signOut races with sign-in", async () => {
    const h = makeHarness();
    const unregisterStarted = Promise.withResolvers<void>();
    const unregisterGate = Promise.withResolvers<void>();
    h.unregisterPushDevice.mockImplementationOnce(async (readToken) => {
      h.log.push(`unregisterPush:${(await readToken()) ?? "none"}`);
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
});
