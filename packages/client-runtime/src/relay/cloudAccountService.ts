import { reportAtomCommandResult, settlePromise } from "../state/runtime.ts";

/**
 * The slice of a Clerk instance the account service needs. Clerk emits on
 * every resource change (token refreshes, profile edits), so the service
 * dedupes emissions down to account changes.
 */
export interface CloudAccountSource {
  readonly addListener: (
    listener: (resources: {
      readonly client?:
        | {
            readonly id?: string | null | undefined;
            readonly signedInSessions?: ReadonlyArray<unknown> | undefined;
          }
        | null
        | undefined;
      readonly user?: { readonly id: string } | null | undefined;
    }) => void,
  ) => () => void;
}

/**
 * Clerk's load status cannot prove its API answered: offline it emits an
 * id-less client, a failed launch fetch emits a "client_init" placeholder
 * built from the session cookie, and Expo's resource cache starts empty with a
 * "client_DUMMY_ID" placeholder. Only a real /v1/client response has an id.
 */
const PLACEHOLDER_CLIENT_IDS = new Set(["client_init", "client_DUMMY_ID"]);
export const isClientFromClerkApi = (
  client: { readonly id?: string | null | undefined } | null | undefined,
) => Boolean(client?.id) && !PLACEHOLDER_CLIENT_IDS.has(client?.id ?? "");

interface CloudAccountSignIn {
  readonly _tag: "SignIn";
  readonly accountId: string;
  /** Signed-in account being replaced; its data is removed before activation. */
  readonly switchFromAccountId: string | null;
  readonly isAccountTransition: boolean;
}

export type CloudAccountStep =
  | { readonly _tag: "None" }
  | {
      readonly _tag: "SignOut";
      /** Account whose data is removed; null removes data of any account. */
      readonly previousAccountId: string | null;
      readonly isAccountTransition: boolean;
    }
  | CloudAccountSignIn;

type ActiveCloudAccountStep = Exclude<CloudAccountStep, { readonly _tag: "None" }>;

/**
 * `previous` is undefined until Clerk's first emission. A first emission that
 * is signed out still cleans up, so data left by an account that signed out
 * while the app was closed does not linger. The service only plans that step
 * once Clerk's API has confirmed the sign-out.
 */
function planCloudAccountStep(
  previous: string | null | undefined,
  next: string | null,
): CloudAccountStep {
  if (previous === next) return { _tag: "None" };
  const isAccountTransition = previous !== undefined;
  if (next === null) {
    return { _tag: "SignOut", previousAccountId: previous ?? null, isAccountTransition };
  }
  return {
    _tag: "SignIn",
    accountId: next,
    switchFromAccountId: previous ?? null,
    isAccountTransition,
  };
}

export interface CloudAccountHandlers<S extends CloudAccountSource> {
  /** Synchronously drops every credential so nothing reads the old account during cleanup. */
  readonly deactivate: () => void;
  readonly cleanUp: (input: {
    readonly source: S;
    readonly accountId: string | null;
    /** Whether `accountId` finished activating, so per-account registrations exist. */
    readonly wasActive: boolean;
  }) => Promise<void>;
  /** Async work that must finish before the session is visible (draft restore etc.). */
  readonly prepare?: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isCurrent: () => boolean;
  }) => Promise<void>;
  readonly activate: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isAccountTransition: boolean;
  }) => void;
  readonly onSignOutTransition?: () => void;
  /** Releases credentials when the service stops observing a Clerk instance. */
  readonly detach: () => void;
}

export type CloudAccountState =
  | { readonly _tag: "Unobserved" }
  | { readonly _tag: "SigningOut" }
  | { readonly _tag: "SignedOut" }
  | { readonly _tag: "Activating"; readonly accountId: string }
  | { readonly _tag: "Active"; readonly accountId: string }
  /**
   * Activation or sign-out cleanup rejected. The next emission for the same
   * account (or null) retries the remaining step, so a transient failure
   * recovers on Clerk's next resource change without re-requesting onboarding.
   */
  | {
      readonly _tag: "Failed";
      readonly accountId: string | null;
      readonly step: ActiveCloudAccountStep;
      readonly wasActive: boolean;
    };

export interface CloudAccountService<S extends CloudAccountSource> {
  /**
   * Observes `source` until the returned function runs. Attaching while another
   * source is attached detaches that one first.
   */
  readonly attach: (source: S) => () => void;
  readonly getState: () => CloudAccountState;
  /** Retries a failed cleanup or activation for the currently observed account. */
  readonly retry: () => void;
}

export function createCloudAccountService<S extends CloudAccountSource>(
  handlers: CloudAccountHandlers<S>,
): CloudAccountService<S> {
  let attached: { readonly source: S; readonly unsubscribe: () => void } | null = null;
  let state: CloudAccountState = { _tag: "Unobserved" };
  let pendingCleanUp: { readonly accountId: string | null; readonly wasActive: boolean } | null =
    null;
  // Bumped on every account change so a superseded activation never applies.
  let generation = 0;
  let tail: Promise<void> = Promise.resolve();

  const enqueue = (label: string, operation: () => Promise<void>) => {
    const run = tail.then(operation, operation);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    void settlePromise(() => run).then((result) => reportAtomCommandResult(result, { label }));
  };

  const observedAccount = (): string | null | undefined => {
    switch (state._tag) {
      case "Unobserved":
        return undefined;
      case "SigningOut":
      case "SignedOut":
        return null;
      default:
        return state.accountId;
    }
  };

  const runStep = (source: S, step: ActiveCloudAccountStep, initial: boolean) => {
    const attempt = generation;
    const isCurrent = () => attempt === generation;
    const isSignOut = step._tag === "SignOut";
    state = isSignOut ? { _tag: "SigningOut" } : { _tag: "Activating", accountId: step.accountId };
    if (initial) {
      if (isSignOut && step.isAccountTransition) handlers.onSignOutTransition?.();
      if (isSignOut || step.switchFromAccountId !== null) handlers.deactivate();
    }
    enqueue(isSignOut ? "cloud account cleanup" : "cloud account activation", async () => {
      if (!isCurrent()) return;
      try {
        const cleanUp = pendingCleanUp;
        if (cleanUp !== null) {
          if (isSignOut || (cleanUp.accountId !== null && cleanUp.accountId !== step.accountId)) {
            await handlers.cleanUp({ source, ...cleanUp });
            if (pendingCleanUp === cleanUp) pendingCleanUp = null;
          } else if (cleanUp.accountId === null) {
            // An ownerless launch cleanup retries on sign-out, but its failure never blocks sign-in.
            const result = await settlePromise(() => handlers.cleanUp({ source, ...cleanUp }));
            reportAtomCommandResult(result, { label: "cloud account cleanup" });
            if (pendingCleanUp === cleanUp && (result._tag === "Success" || isCurrent())) {
              pendingCleanUp = null;
            }
          }
        }
        if (!isCurrent()) return;
        if (!isSignOut) await handlers.prepare?.({ source, accountId: step.accountId, isCurrent });
      } catch (error) {
        if (isCurrent()) {
          const blockedCleanUp =
            pendingCleanUp !== null && (isSignOut || pendingCleanUp.accountId !== step.accountId)
              ? pendingCleanUp
              : null;
          const accountId = blockedCleanUp?.accountId ?? null;
          state = {
            _tag: "Failed",
            accountId: isSignOut ? null : step.accountId,
            step: isSignOut
              ? { ...step, previousAccountId: accountId }
              : { ...step, switchFromAccountId: accountId },
            wasActive: blockedCleanUp?.wasActive ?? false,
          };
        }
        throw error;
      }
      if (!isCurrent()) return;
      if (isSignOut) {
        state = { _tag: "SignedOut" };
        return;
      }
      if (pendingCleanUp?.accountId === step.accountId) pendingCleanUp = null;
      state = { _tag: "Active", accountId: step.accountId };
      handlers.activate({
        source,
        accountId: step.accountId,
        isAccountTransition: step.isAccountTransition,
      });
    });
  };

  const observe = (source: S, next: string | null) => {
    const previousState = state;
    if (previousState._tag === "Failed" && previousState.accountId === next) {
      generation += 1;
      runStep(source, previousState.step, false);
      return;
    }
    const step = planCloudAccountStep(observedAccount(), next);
    if (step._tag === "None") return;
    generation += 1;
    const wasActive = previousState._tag === "Active";
    if (step._tag === "SignOut") {
      pendingCleanUp ??= { accountId: step.previousAccountId, wasActive };
    } else if (step.switchFromAccountId !== null) {
      pendingCleanUp ??= { accountId: step.switchFromAccountId, wasActive };
    }
    runStep(source, step, true);
  };

  const detach = () => {
    if (!attached) return;
    const previous = attached;
    attached = null;
    pendingCleanUp = null;
    generation += 1;
    state = { _tag: "Unobserved" };
    previous.unsubscribe();
    handlers.detach();
  };

  return {
    attach(source) {
      detach();
      let unsubscribe: (() => void) | null = null;
      const current = { source, unsubscribe: () => unsubscribe?.() };
      attached = current;
      let nextUnsubscribe: () => void;
      try {
        nextUnsubscribe = source.addListener((resources) => {
          if (attached !== current) return;
          // Clerk reports `user: undefined` until it loads; pending sessions
          // still carry a user and count as signed in.
          if (resources.user === undefined) return;
          const next = resources.user?.id ?? null;
          // An unreachable Clerk API at launch looks signed out; stay unobserved
          // until Clerk confirms it, so saved environments survive offline starts.
          // A client that loads later emits before one of its sessions is selected.
          if (
            next === null &&
            state._tag === "Unobserved" &&
            (!isClientFromClerkApi(resources.client) || resources.client?.signedInSessions?.length)
          ) {
            return;
          }
          observe(source, next);
        });
      } catch (error) {
        if (attached === current) detach();
        throw error;
      }
      if (attached !== current) nextUnsubscribe();
      else unsubscribe = nextUnsubscribe;
      return () => {
        if (attached === current) detach();
      };
    },
    getState: () => state,
    retry() {
      if (attached && state._tag === "Failed") {
        observe(attached.source, state.accountId);
      }
    },
  };
}
