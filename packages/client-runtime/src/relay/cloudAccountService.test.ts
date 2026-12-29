import { describe, expect, it } from "vite-plus/test";

import { type CloudAccountSource, createCloudAccountService } from "./cloudAccountService.ts";

type Emit = (
  user: { readonly id: string } | null | undefined,
  clientId?: string,
  signedInSessions?: ReadonlyArray<unknown>,
) => void;

function makeSource() {
  let listener: Parameters<CloudAccountSource["addListener"]>[0] | null = null;
  const source: CloudAccountSource = {
    addListener: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  };
  const emit: Emit = (user, clientId = "client_1", signedInSessions = []) =>
    listener?.({ user, client: { id: clientId, signedInSessions } });
  return { source, emit, isSubscribed: () => listener !== null };
}

function makeService() {
  const log: string[] = [];
  const activated: Array<PromiseWithResolvers<void>> = [];
  const cleanedUp: Array<PromiseWithResolvers<void>> = [];
  const gates = new Map<
    string,
    { readonly started: PromiseWithResolvers<void>; readonly release: PromiseWithResolvers<void> }
  >();
  const service = createCloudAccountService<CloudAccountSource>({
    deactivate: () => log.push("deactivate"),
    detach: () => log.push("detach"),
    onSignOutTransition: () => log.push("signOutTransition"),
    cleanUp: async ({ accountId, wasActive }) => {
      log.push(`cleanUp:${accountId}:${wasActive}`);
      const next = cleanedUp.shift();
      if (next) queueMicrotask(() => next.resolve());
    },
    prepare: async ({ accountId }) => {
      log.push(`prepare:${accountId}`);
      const gate = gates.get(accountId);
      gate?.started.resolve();
      await gate?.release.promise;
    },
    activate: ({ accountId, isAccountTransition }) => {
      log.push(`activate:${accountId}:${isAccountTransition}`);
      activated.shift()?.resolve();
    },
  });
  const nextActivation = () => {
    const deferred = Promise.withResolvers<void>();
    activated.push(deferred);
    return deferred.promise;
  };
  const nextCleanUp = () => {
    const deferred = Promise.withResolvers<void>();
    cleanedUp.push(deferred);
    return deferred.promise;
  };
  const gate = (accountId: string) => {
    const deferred = {
      started: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    gates.set(accountId, deferred);
    return deferred;
  };
  return { service, log, nextActivation, nextCleanUp, gate };
}

describe("createCloudAccountService", () => {
  it("activates once per account however often Clerk emits", async () => {
    const { service, log, nextActivation } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);

    emit(undefined);
    expect(service.getState()).toEqual({ _tag: "Unobserved" });
    const activation = nextActivation();
    emit({ id: "a" });
    emit({ id: "a" });
    expect(service.getState()).toEqual({ _tag: "Activating", accountId: "a" });
    await activation;

    expect(service.getState()).toEqual({ _tag: "Active", accountId: "a" });
    expect(log).toEqual(["prepare:a", "activate:a:false"]);
  });

  it("drops credentials synchronously and cleans up before activating the next account", async () => {
    const { service, log, nextActivation } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);
    const first = nextActivation();
    emit({ id: "a" });
    await first;
    log.length = 0;

    const second = nextActivation();
    emit({ id: "b" });
    expect(log).toEqual(["deactivate"]);
    await second;

    expect(log).toEqual(["deactivate", "cleanUp:a:true", "prepare:b", "activate:b:true"]);
  });

  it("cleans up on sign-out, including a signed-out first observation", async () => {
    const { service, log, nextActivation, nextCleanUp } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);

    const initialCleanUp = nextCleanUp();
    emit(null);
    await initialCleanUp;
    expect(log).toEqual(["deactivate", "cleanUp:null:false"]);

    const activation = nextActivation();
    emit({ id: "a" });
    await activation;
    log.length = 0;

    const cleanUp = nextCleanUp();
    emit(null);
    await cleanUp;
    expect(service.getState()).toEqual({ _tag: "SignedOut" });
    expect(log).toEqual(["signOutTransition", "deactivate", "cleanUp:a:true"]);
  });

  it("waits for Clerk's API to confirm a signed-out launch before cleaning up", async () => {
    const { service, log, nextActivation, nextCleanUp } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);

    // Offline: an id-less client, the placeholder built from the session cookie,
    // or the placeholder Expo's empty resource cache loads.
    emit(null, "");
    emit(null, "client_init");
    emit(null, "client_DUMMY_ID");
    // Back online: the real client, before its session is selected.
    emit(null, "client_1", [{}]);
    expect(service.getState()).toEqual({ _tag: "Unobserved" });
    expect(log).toEqual([]);

    const cleanUp = nextCleanUp();
    emit(null);
    await cleanUp;
    expect(log).toEqual(["deactivate", "cleanUp:null:false"]);

    const activation = nextActivation();
    emit({ id: "a" });
    await activation;
    log.length = 0;
    const signOut = nextCleanUp();
    emit(null, "client_init");
    await signOut;
    expect(log).toEqual(["signOutTransition", "deactivate", "cleanUp:a:true"]);
  });

  it("never activates an account that signed out while it was activating", async () => {
    const { service, log, nextCleanUp, gate } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);
    const prepared = gate("a");
    emit({ id: "a" });
    await prepared.started.promise;
    const cleanUp = nextCleanUp();
    emit(null);
    prepared.release.resolve();
    await cleanUp;

    expect(service.getState()).toEqual({ _tag: "SignedOut" });
    expect(log).toEqual(["prepare:a", "signOutTransition", "deactivate", "cleanUp:a:false"]);
  });

  it("retries a rejected activation on the next emission for the same account", async () => {
    const log: string[] = [];
    const failed = Promise.withResolvers<void>();
    const activated = Promise.withResolvers<void>();
    let attempts = 0;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
      },
      prepare: async ({ accountId }) => {
        attempts += 1;
        log.push(`prepare:${accountId}`);
        if (attempts === 1) {
          // Queued before the rejection, so the service's catch runs before
          // the test's `await failed.promise` continuation.
          queueMicrotask(failed.resolve);
          throw new Error("restore failed");
        }
      },
      activate: ({ accountId, isAccountTransition }) => {
        log.push(`activate:${accountId}:${isAccountTransition}`);
        activated.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);
    emit(null);
    emit({ id: "a" });
    await failed.promise;
    expect(service.getState()).toMatchObject({ _tag: "Failed", accountId: "a" });

    emit({ id: "a" });
    await activated.promise;

    expect(service.getState()).toEqual({ _tag: "Active", accountId: "a" });
    expect(log).toEqual([
      "deactivate",
      "cleanUp:null:false",
      "prepare:a",
      "prepare:a",
      "activate:a:true",
    ]);
  });

  it("releases credentials and stops observing when detached", async () => {
    const { service, log, nextActivation } = makeService();
    const { source, emit, isSubscribed } = makeSource();
    const detach = service.attach(source);
    const activation = nextActivation();
    emit({ id: "a" });
    await activation;

    detach();
    expect(isSubscribed()).toBe(false);
    expect(service.getState()).toEqual({ _tag: "Unobserved" });
    expect(log).toEqual(["prepare:a", "activate:a:false", "detach"]);
  });

  it("does not repeat cleanUp when retrying a switch whose prepare step failed", async () => {
    const log: string[] = [];
    const failed = Promise.withResolvers<void>();
    const activatedA = Promise.withResolvers<void>();
    const activatedB = Promise.withResolvers<void>();
    let prepareBAttempts = 0;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
      },
      prepare: async ({ accountId }) => {
        log.push(`prepare:${accountId}`);
        if (accountId === "b" && ++prepareBAttempts === 1) {
          queueMicrotask(failed.resolve);
          throw new Error("restore failed");
        }
      },
      activate: ({ accountId, isAccountTransition }) => {
        log.push(`activate:${accountId}:${isAccountTransition}`);
        if (accountId === "a") activatedA.resolve();
        if (accountId === "b") activatedB.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);
    emit({ id: "a" });
    await activatedA.promise;
    log.length = 0;

    emit({ id: "b" });
    await failed.promise;
    expect(service.getState()).toEqual({
      _tag: "Failed",
      accountId: "b",
      step: {
        _tag: "SignIn",
        accountId: "b",
        switchFromAccountId: null,
        isAccountTransition: true,
      },
      wasActive: false,
    });

    emit({ id: "b" });
    await activatedB.promise;
    expect(service.getState()).toEqual({ _tag: "Active", accountId: "b" });
    expect(log).toEqual([
      "deactivate",
      "cleanUp:a:true",
      "prepare:b",
      "prepare:b",
      "activate:b:true",
    ]);
  });

  it("cleans up the stranded active account on sign-out or switch after cleanUp fails", async () => {
    for (const nextTarget of [null, { id: "c" }] as const) {
      const log: string[] = [];
      const failed = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      const activatedA = Promise.withResolvers<void>();
      let failOnce = true;
      const service = createCloudAccountService<CloudAccountSource>({
        deactivate: () => log.push("deactivate"),
        detach: () => log.push("detach"),
        onSignOutTransition: () => log.push("signOutTransition"),
        cleanUp: async ({ accountId, wasActive }) => {
          log.push(`cleanUp:${accountId}:${wasActive}`);
          if (accountId === "a" && failOnce) {
            failOnce = false;
            queueMicrotask(failed.resolve);
            throw new Error("cleanup failed");
          }
          if (nextTarget === null) queueMicrotask(done.resolve);
        },
        prepare: async ({ accountId }) => {
          log.push(`prepare:${accountId}`);
        },
        activate: ({ accountId, isAccountTransition }) => {
          log.push(`activate:${accountId}:${isAccountTransition}`);
          if (accountId === "a") activatedA.resolve();
          if (accountId === "c") done.resolve();
        },
      });
      const { source, emit } = makeSource();
      service.attach(source);
      emit({ id: "a" });
      await activatedA.promise;
      log.length = 0;

      emit({ id: "b" });
      await failed.promise;
      expect(service.getState()).toMatchObject({
        _tag: "Failed",
        accountId: "b",
        wasActive: true,
      });

      emit(nextTarget);
      await done.promise;
      if (nextTarget === null) {
        expect(service.getState()).toEqual({ _tag: "SignedOut" });
        expect(log).toEqual([
          "deactivate",
          "cleanUp:a:true",
          "signOutTransition",
          "deactivate",
          "cleanUp:a:true",
        ]);
      } else {
        expect(service.getState()).toEqual({ _tag: "Active", accountId: "c" });
        expect(log).toEqual([
          "deactivate",
          "cleanUp:a:true",
          "deactivate",
          "cleanUp:a:true",
          "prepare:c",
          "activate:c:true",
        ]);
      }
    }
  });

  it("preserves pending cleanUp when an in-flight switch cleanup fails after being superseded", async () => {
    const log: string[] = [];
    const activatedA = Promise.withResolvers<void>();
    const activatedC = Promise.withResolvers<void>();
    const firstCleanUpStarted = Promise.withResolvers<void>();
    const firstCleanUpGate = Promise.withResolvers<void>();
    let cleanUpCalls = 0;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
        if (++cleanUpCalls === 1) {
          firstCleanUpStarted.resolve();
          await firstCleanUpGate.promise;
        }
      },
      prepare: async ({ accountId }) => {
        log.push(`prepare:${accountId}`);
      },
      activate: ({ accountId, isAccountTransition }) => {
        log.push(`activate:${accountId}:${isAccountTransition}`);
        if (accountId === "a") activatedA.resolve();
        if (accountId === "c") activatedC.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);
    emit({ id: "a" });
    await activatedA.promise;
    log.length = 0;

    emit({ id: "b" });
    await firstCleanUpStarted.promise;
    emit({ id: "c" });
    firstCleanUpGate.reject(new Error("cleanup failed"));
    await activatedC.promise;

    expect(service.getState()).toEqual({ _tag: "Active", accountId: "c" });
    expect(log).toEqual([
      "deactivate",
      "cleanUp:a:true",
      "deactivate",
      "cleanUp:a:true",
      "prepare:c",
      "activate:c:true",
    ]);
  });

  it("retries failed sign-out cleanup on the next null emission and before a new sign-in", async () => {
    for (const recovery of [null, { id: "b" }] as const) {
      const log: string[] = [];
      const activatedA = Promise.withResolvers<void>();
      const failed = Promise.withResolvers<void>();
      const recovered = Promise.withResolvers<void>();
      let failOnce = true;
      const service = createCloudAccountService<CloudAccountSource>({
        deactivate: () => log.push("deactivate"),
        detach: () => log.push("detach"),
        onSignOutTransition: () => log.push("signOutTransition"),
        cleanUp: async ({ accountId, wasActive }) => {
          log.push(`cleanUp:${accountId}:${wasActive}`);
          if (failOnce) {
            failOnce = false;
            queueMicrotask(failed.resolve);
            throw new Error("sign-out cleanup failed");
          }
          if (recovery === null) queueMicrotask(recovered.resolve);
        },
        prepare: async ({ accountId }) => {
          log.push(`prepare:${accountId}`);
        },
        activate: ({ accountId, isAccountTransition }) => {
          log.push(`activate:${accountId}:${isAccountTransition}`);
          if (accountId === "a") activatedA.resolve();
          if (accountId === "b") recovered.resolve();
        },
      });
      const { source, emit } = makeSource();
      service.attach(source);
      emit({ id: "a" });
      await activatedA.promise;
      log.length = 0;

      emit(null);
      expect(service.getState()).toEqual({ _tag: "SigningOut" });
      await failed.promise;
      expect(service.getState()).toEqual({
        _tag: "Failed",
        accountId: null,
        step: { _tag: "SignOut", previousAccountId: "a", isAccountTransition: true },
        wasActive: true,
      });

      emit(recovery);
      await recovered.promise;
      if (recovery === null) {
        expect(service.getState()).toEqual({ _tag: "SignedOut" });
        expect(log).toEqual([
          "signOutTransition",
          "deactivate",
          "cleanUp:a:true",
          "cleanUp:a:true",
        ]);
      } else {
        expect(service.getState()).toEqual({ _tag: "Active", accountId: "b" });
        expect(log).toEqual([
          "signOutTransition",
          "deactivate",
          "cleanUp:a:true",
          "cleanUp:a:true",
          "prepare:b",
          "activate:b:true",
        ]);
      }
    }
  });

  it("detaches and unsubscribes cleanly when a synchronous addListener emission re-attaches", async () => {
    const log: string[] = [];
    const activatedB = Promise.withResolvers<void>();
    const source2 = makeSource();
    let unsub1Calls = 0;
    const detach2: { current: (() => void) | null } = { current: null };
    let reattached = false;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => {
        log.push("deactivate");
        if (!reattached) {
          reattached = true;
          detach2.current = service.attach(source2.source);
        }
      },
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
      },
      activate: ({ accountId, isAccountTransition }) => {
        log.push(`activate:${accountId}:${isAccountTransition}`);
        if (accountId === "b") activatedB.resolve();
      },
    });
    const source1: CloudAccountSource = {
      addListener: (listener) => {
        log.push("sub1");
        listener({ user: null, client: { id: "client_1", signedInSessions: [] } });
        return () => {
          unsub1Calls += 1;
          log.push("unsub1");
        };
      },
    };

    const detach1 = service.attach(source1);
    expect(unsub1Calls).toBe(1);
    expect(source2.isSubscribed()).toBe(true);

    // Detaching the superseded first attachment must not detach source2.
    detach1();
    expect(source2.isSubscribed()).toBe(true);

    source2.emit({ id: "b" });
    await activatedB.promise;
    expect(service.getState()).toEqual({ _tag: "Active", accountId: "b" });
    expect(log).toEqual(["sub1", "deactivate", "detach", "unsub1", "activate:b:false"]);

    detach2.current?.();
    expect(source2.isSubscribed()).toBe(false);
    expect(service.getState()).toEqual({ _tag: "Unobserved" });
  });

  it("does not block the returning account or a sign-in after a failed ownerless launch cleanup", async () => {
    for (const sequence of [
      [{ id: "a" }, null, { id: "a" }],
      [null, { id: "a" }],
    ] as const) {
      const log: string[] = [];
      let activatedA = Promise.withResolvers<void>();
      const cleanUpFailed = Promise.withResolvers<void>();
      let failedSignOut = false;
      const service = createCloudAccountService<CloudAccountSource>({
        deactivate: () => log.push("deactivate"),
        detach: () => log.push("detach"),
        onSignOutTransition: () => log.push("signOutTransition"),
        cleanUp: async ({ accountId, wasActive }) => {
          log.push(`cleanUp:${accountId}:${wasActive}`);
          if (!failedSignOut) {
            failedSignOut = true;
            queueMicrotask(cleanUpFailed.resolve);
          }
          throw new Error("outbox unreadable");
        },
        prepare: async ({ accountId }) => {
          log.push(`prepare:${accountId}`);
        },
        activate: ({ accountId, isAccountTransition }) => {
          log.push(`activate:${accountId}:${isAccountTransition}`);
          if (accountId === "a") activatedA.resolve();
        },
      });
      const { source, emit } = makeSource();
      service.attach(source);

      for (const user of sequence) {
        if (user === null) {
          emit(null);
          await cleanUpFailed.promise;
          expect(service.getState()).toMatchObject({ _tag: "Failed", accountId: null });
          activatedA = Promise.withResolvers<void>();
        } else {
          emit(user);
          await activatedA.promise;
        }
      }

      expect(service.getState()).toEqual({ _tag: "Active", accountId: "a" });
      if (sequence.length === 3) {
        expect(log).toEqual([
          "prepare:a",
          "activate:a:false",
          "signOutTransition",
          "deactivate",
          "cleanUp:a:true",
          "prepare:a",
          "activate:a:true",
        ]);
      } else {
        expect(log).toEqual([
          "deactivate",
          "cleanUp:null:false",
          "cleanUp:null:false",
          "prepare:a",
          "activate:a:true",
        ]);
      }
    }
  });

  it("retries a failed sign-out cleanup when retry() is called without a new source emission", async () => {
    const log: string[] = [];
    const activatedA = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    const recovered = Promise.withResolvers<void>();
    let failOnce = true;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      onSignOutTransition: () => log.push("signOutTransition"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
        if (failOnce) {
          failOnce = false;
          queueMicrotask(failed.resolve);
          throw new Error("relay offline");
        }
        queueMicrotask(recovered.resolve);
      },
      activate: ({ accountId }) => {
        log.push(`activate:${accountId}`);
        if (accountId === "a") activatedA.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);
    emit({ id: "a" });
    await activatedA.promise;
    log.length = 0;

    emit(null);
    await failed.promise;
    expect(service.getState()).toMatchObject({ _tag: "Failed", accountId: null });

    service.retry();
    await recovered.promise;
    expect(service.getState()).toEqual({ _tag: "SignedOut" });
    expect(log).toEqual(["signOutTransition", "deactivate", "cleanUp:a:true", "cleanUp:a:true"]);
  });
});
