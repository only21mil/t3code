import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { stopChildProcessesBeforeExit, stopZygotesBeforeExit } from "./DesktopExitChildren.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

export class DesktopLifecycleRelaunchError extends Schema.TaggedError<DesktopLifecycleRelaunchError>()(
  "DesktopLifecycleRelaunchError",
  {
    reason: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop relaunch failed for reason "${this.reason}".`;
  }
}

export class DesktopLifecycleRelaunchBlockedError extends Schema.TaggedError<DesktopLifecycleRelaunchBlockedError>()(
  "DesktopLifecycleRelaunchBlockedError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return "Cannot restart T3 Code while an update or shutdown is already in progress.";
  }
}

export type DesktopLifecycleRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | DesktopWindow.DesktopWindow
  | ElectronApp.ElectronApp
  | ElectronTheme.ElectronTheme;

type DesktopLifecycleRegistrationServices =
  | DesktopLifecycleRuntimeServices
  | ElectronWindow.ElectronWindow;

/**
 * @effect-expect-leaking DesktopEnvironment | DesktopShutdown | DesktopState | DesktopWindow | ElectronApp | ElectronTheme | ElectronWindow
 */
export class DesktopLifecycle extends Context.Service<
  DesktopLifecycle,
  {
    readonly canRelaunch: Effect.Effect<boolean, never, DesktopState.DesktopState>;
    readonly relaunch: (
      reason: string,
      channelSwitch?: {
        readonly execPath: string;
        /** Shown before exiting when the switch cannot finish; the user reopens the target. */
        readonly reportFailure: Effect.Effect<void>;
      },
    ) => Effect.Effect<boolean, never, DesktopLifecycleRuntimeServices>;
    readonly register: (
      isInstallActive: Effect.Effect<boolean>,
    ) => Effect.Effect<void, never, Scope.Scope | DesktopLifecycleRegistrationServices>;
    readonly takeOverSignals: Effect.Effect<void, never, DesktopLifecycleRegistrationServices>;
  }
>()("@t3tools/desktop/app/DesktopLifecycle") {}

const { logInfo: logLifecycleInfo, logError: logLifecycleError } =
  makeComponentLogger("desktop-lifecycle");

function addScopedListener<Args extends ReadonlyArray<unknown>>(
  target: unknown,
  eventName: string,
  listener: (...args: Args) => void,
  options: { readonly prepend?: boolean } = {},
): Effect.Effect<void, never, Scope.Scope> {
  const eventTarget = target as {
    on: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    prependListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
  };
  const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
  return Effect.acquireRelease(
    Effect.sync(() => {
      if (options.prepend) eventTarget.prependListener(eventName, untypedListener);
      else eventTarget.on(eventName, untypedListener);
    }),
    () =>
      Effect.sync(() => {
        eventTarget.removeListener(eventName, untypedListener);
      }),
  ).pipe(Effect.asVoid);
}

const requestDesktopShutdownAndWait = Effect.fn("desktop.lifecycle.requestShutdownAndWait")(
  function* (
    afterBoundsFlush: Effect.Effect<void> = Effect.void,
  ): Effect.fn.Return<void, never, DesktopShutdown.DesktopShutdown | DesktopWindow.DesktopWindow> {
    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.flushMainWindowBounds;
    yield* afterBoundsFlush;
    yield* shutdown.request;
    yield* shutdown.awaitComplete;
  },
);

interface QuitState {
  phase: "running" | "waiting" | "allowed";
  waitingSinceNanos: bigint;
  channelSwitch: boolean;
  updaterAllowed: boolean;
  isInstallActive: Effect.Effect<boolean>;
}

const syncRecoveredUpdaterQuit = Effect.fn("desktop.lifecycle.syncRecoveredUpdaterQuit")(function* (
  quit: QuitState,
  state: DesktopState.DesktopState["Service"],
) {
  if (quit.phase !== "allowed" || !quit.updaterAllowed) return;
  if ((yield* Ref.get(state.quitting)) || (yield* quit.isInstallActive)) return;
  quit.phase = "running";
  quit.updaterAllowed = false;
});

// Longer than a backend's stop budget (SIGTERM, 5s grace, SIGKILL, 1s wait),
// so a double Cmd-Q at the start of a normal quit cannot cut the backend stop
// short and orphan it.
const SHUTDOWN_STALL_THRESHOLD = Duration.seconds(10);

const startWaitingForShutdown = Effect.fn("desktop.lifecycle.startWaitingForShutdown")(function* (
  quit: QuitState,
  channelSwitch = false,
) {
  const waitingSinceNanos = yield* Clock.monotonicTimeNanos;
  quit.phase = "waiting";
  quit.waitingSinceNanos = waitingSinceNanos;
  quit.channelSwitch = channelSwitch;
});

// While a quit waits on shutdown, `quitting` makes activation open nothing. If
// that shutdown stalls, a repeated Quit or SIGTERM is the user's only way out
// short of SIGKILL.
const exitIfShutdownStalled = Effect.fn("desktop.lifecycle.exitIfShutdownStalled")(function* (
  quit: QuitState,
  source: string,
) {
  const pendingMs = Number(
    ((yield* Clock.monotonicTimeNanos) - quit.waitingSinceNanos) / 1_000_000n,
  );
  // A channel switch owns its own shutdown timeout, failure dialog, and exit(1).
  if (quit.channelSwitch || pendingMs < Duration.toMillis(SHUTDOWN_STALL_THRESHOLD)) {
    yield* logLifecycleInfo("quit already in progress", { source, pendingMs });
    return;
  }
  yield* logLifecycleError("desktop shutdown stalled; exiting without it", { source, pendingMs });
  const electronApp = yield* ElectronApp.ElectronApp;
  yield* electronApp.exit(0);
});

const destroyWindowsBeforeShutdown = (electronWindow: ElectronWindow.ElectronWindow["Service"]) =>
  electronWindow.destroyAll.pipe(
    Effect.catchCause((cause) =>
      logLifecycleError("failed to destroy windows before shutdown", { cause }),
    ),
  );

function handleBeforeQuit(
  event: Electron.Event,
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
  isInstallActive: () => boolean,
): void {
  if (quit.phase === "allowed") {
    void runEffect(
      Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);
        yield* logLifecycleInfo("before-quit received");
      }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
    );
    return;
  }

  event.preventDefault();
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit, "before-quit"));
    return;
  }
  if (isInstallActive()) {
    void runEffect(
      logLifecycleInfo("ignoring before-quit while update install is active").pipe(
        Effect.withSpan("desktop.lifecycle.beforeQuit"),
      ),
    );
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* startWaitingForShutdown(quit);
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (!wasQuitting) yield* Ref.set(state.quitClosedWindows, true);
      yield* logLifecycleInfo("before-quit received");
      yield* requestDesktopShutdownAndWait(destroyWindowsBeforeShutdown(electronWindow));
    }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
  ).finally(() => {
    quit.phase = "allowed";
    quit.updaterAllowed = false;
    void runEffect(
      Effect.gen(function* () {
        const electronApp = yield* ElectronApp.ElectronApp;
        yield* electronApp.quit;
      }).pipe(Effect.withSpan("desktop.lifecycle.quitAfterShutdown")),
    );
  });
}

type ProcessSignal = "SIGINT" | "SIGTERM";
type SignalHandler = (signal: ProcessSignal) => void;

function quitFromSignal(
  signal: ProcessSignal,
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
): void {
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit, signal));
    return;
  }
  if (quit.phase === "allowed" && !quit.updaterAllowed) {
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ signal });
      const electronApp = yield* ElectronApp.ElectronApp;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const state = yield* DesktopState.DesktopState;
      yield* syncRecoveredUpdaterQuit(quit, state);
      if (quit.phase !== "running") return;
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (wasQuitting) return;
      yield* startWaitingForShutdown(quit);
      yield* Ref.set(state.quitClosedWindows, true);
      yield* logLifecycleInfo("process signal received", { signal });
      yield* requestDesktopShutdownAndWait(destroyWindowsBeforeShutdown(electronWindow)).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            quit.phase = "allowed";
            quit.updaterAllowed = false;
            yield* electronApp.quit;
          }),
        ),
      );
    }).pipe(Effect.withSpan("desktop.lifecycle.processSignal")),
  );
}

function reinstallProcessSignalListeners(signal: ProcessSignal): void {
  const listeners = process.rawListeners(signal);
  if (listeners.length === 0) return;
  process.removeAllListeners(signal);
  for (const listener of listeners) {
    process.on(signal, listener as (...args: Array<unknown>) => void);
  }
}

/**
 * NodeRuntime.runMain, except that `takeOverSignals` can redirect later signals from interrupting
 * the main fiber. The listeners stay until that fiber ends, after the backends have stopped.
 */
export function makeRunMain(options?: { readonly exit?: (code: number) => void }) {
  const exitProcess = options?.exit ?? ((code: number) => process.exit(code));
  let signalHandler: SignalHandler | undefined;

  const takeOverSignals = (handler: SignalHandler): void => {
    signalHandler = handler;
  };

  const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
    let receivedSignal = false;
    const onSignal = (signal: ProcessSignal) => {
      if (!receivedSignal && signalHandler !== undefined) {
        signalHandler(signal);
        return;
      }
      receivedSignal = true;
      fiber.interruptUnsafe(fiber.id);
    };
    const onSigint = () => onSignal("SIGINT");
    const onSigterm = () => onSignal("SIGTERM");

    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

    fiber.addObserver((exit) => {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      teardown(exit, (code) => {
        if (receivedSignal || code !== 0) {
          exitProcess(code);
        }
      });
    });
  });

  return { runMain, takeOverSignals } as const;
}

const checkCanRelaunch = Effect.fn("desktop.lifecycle.canRelaunch")(function* (
  quit: QuitState,
  state: DesktopState.DesktopState["Service"],
) {
  yield* syncRecoveredUpdaterQuit(quit, state);
  return (
    quit.phase === "running" && !(yield* quit.isInstallActive) && !(yield* Ref.get(state.quitting))
  );
});

const make = (
  quit: QuitState,
  onSignalTakeover: (handler: SignalHandler) => void,
): DesktopLifecycle["Service"] => ({
  canRelaunch: Effect.gen(function* () {
    const state = yield* DesktopState.DesktopState;
    return yield* checkCanRelaunch(quit, state);
  }),
  relaunch: Effect.fn("desktop.lifecycle.relaunch")(function* (reason, channelSwitch) {
    const electronApp = yield* ElectronApp.ElectronApp;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const state = yield* DesktopState.DesktopState;
    yield* syncRecoveredUpdaterQuit(quit, state);
    if (
      quit.phase !== "running" ||
      (yield* quit.isInstallActive) ||
      (yield* Ref.getAndSet(state.quitting, true))
    ) {
      return false;
    }
    yield* startWaitingForShutdown(quit, channelSwitch !== undefined);
    yield* logLifecycleInfo("desktop relaunch requested", { reason });
    yield* Effect.gen(function* () {
      yield* Effect.yieldNow;
      const shutdown = requestDesktopShutdownAndWait();
      yield* channelSwitch ? shutdown.pipe(Effect.timeout(SHUTDOWN_STALL_THRESHOLD)) : shutdown;
      if (environment.isDevelopment && !channelSwitch) {
        yield* electronApp.exit(75);
        return;
      }
      // Startup already acted on the app link that launched it; passing it on replays it.
      const appLinkPrefix = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}:`;
      const args = yield* HostProcess.Arguments;
      yield* electronApp.relaunch({
        execPath: channelSwitch?.execPath ?? (yield* HostProcess.ExecutablePath),
        args: channelSwitch
          ? []
          : args.slice(1).filter((arg) => !arg.toLowerCase().startsWith(appLinkPrefix)),
      });
      yield* electronApp.exit(0);
    }).pipe(
      Effect.catchCause((cause) => {
        const error = new DesktopLifecycleRelaunchError({ reason, cause });
        const logged = logLifecycleError(error.message, { error });
        if (!channelSwitch) return logged;
        // Teardown may already have stopped the backend. Release the profile even if the dialog fails.
        return logged.pipe(
          Effect.andThen(channelSwitch.reportFailure),
          Effect.ensuring(electronApp.exit(1)),
        );
      }),
      Effect.forkDetach,
      Effect.asVoid,
    );
    return true;
  }),
  register: Effect.fn("desktop.lifecycle.register")(function* (isInstallActive) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const electronApp = yield* ElectronApp.ElectronApp;
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const state = yield* DesktopState.DesktopState;
    const context = yield* Effect.context<DesktopLifecycleRegistrationServices>();
    const runEffect = Effect.runPromiseWith(context);
    quit.isInstallActive = isInstallActive;
    yield* electronTheme.onUpdated(() => {
      void runEffect(
        desktopWindow.syncAppearance.pipe(Effect.withSpan("desktop.lifecycle.themeUpdated")),
      );
    });
    yield* electronApp.onBeforeQuitForUpdate(() => {
      // Electron's updater owns the remaining quit/install/relaunch sequence.
      // Cancelling the following app "before-quit" event breaks that sequence,
      // most visibly on macOS where the native updater performs the relaunch.
      quit.phase = "allowed";
      quit.updaterAllowed = true;
      // The updater's quit closes the windows too and waits for them. destroyAll
      // ends that wait when a page does not answer.
      void runEffect(
        electronWindow.destroyAll.pipe(
          Effect.andThen(logLifecycleInfo("allowing updater-controlled quit")),
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before updater quit", { cause }),
          ),
          Effect.withSpan("desktop.lifecycle.beforeQuitForUpdate"),
        ),
      );
    });
    // Keep before-quit installed until backend shutdown finishes; DesktopApp closes its
    // app scope (removing scoped listeners) before its backend-stop finalizer completes.
    const beforeQuitScope = yield* Scope.make();
    yield* electronApp
      .on("before-quit", (event: Electron.Event) => {
        Effect.runSyncWith(context)(syncRecoveredUpdaterQuit(quit, state));
        // Linux runs dpkg asynchronously. On macOS and Windows, hold-to-quit has already hidden the windows.
        handleBeforeQuit(
          event,
          runEffect,
          quit,
          () => environment.platform === "linux" && Effect.runSyncWith(context)(isInstallActive),
        );
      })
      .pipe(Scope.provide(beforeQuitScope));
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (yield* shutdown.isComplete) {
          yield* Scope.close(beforeQuitScope, Exit.void);
          return;
        }
        yield* shutdown.awaitComplete.pipe(
          Effect.ensuring(Scope.close(beforeQuitScope, Exit.void)),
          Effect.forkDetach,
        );
      }),
    );
    yield* electronApp.on("activate", () => {
      void runEffect(
        Effect.gen(function* () {
          const state = yield* DesktopState.DesktopState;
          if (yield* Ref.get(state.quitting)) return;
          yield* desktopWindow.activate;
        }).pipe(Effect.withSpan("desktop.lifecycle.activate")),
      );
    });
    yield* electronApp.on("window-all-closed", () => {
      void runEffect(
        Effect.gen(function* () {
          const app = yield* ElectronApp.ElectronApp;
          const state = yield* DesktopState.DesktopState;
          if (environment.platform !== "darwin" && !(yield* Ref.get(state.quitting))) {
            yield* app.quit;
          }
        }).pipe(Effect.withSpan("desktop.lifecycle.windowAllClosed")),
      );
    });

    // Electron can exit without before-quit, e.g. when the X11/Wayland connection drops.
    // Children (the backend too) get SIGTERM while main still holds an AppImage mount open.
    // Prepended so the record is buffered before the trace sink's own exit flush runs.
    yield* addScopedListener(
      process,
      "exit",
      (exitCode: number) => {
        Effect.runSyncWith(context)(
          Effect.gen(function* () {
            const shutdown = yield* DesktopShutdown.DesktopShutdown;
            yield* syncRecoveredUpdaterQuit(quit, state);
            // "allowed" without a finished shutdown is the updater's quit; its relaunched app is a child.
            if (quit.phase === "allowed" || (yield* shutdown.isComplete)) return;
            const attributes = { exitCode, quitPhase: quit.phase };
            yield* Effect.gen(function* () {
              yield* logLifecycleError(
                "desktop main process exiting before shutdown completed",
                attributes,
              );
              if (environment.platform !== "linux") return;
              const killed = stopChildProcessesBeforeExit(process.pid);
              yield* Effect.annotateCurrentSpan({ killedChildPids: killed });
            }).pipe(Effect.withSpan("desktop.lifecycle.exit", { attributes }));
          }),
        );
      },
      { prepend: true },
    );

    if (environment.platform !== "win32") {
      // Electron replaces libuv's POSIX signal handlers during startup; re-adding from 0 reclaims them.
      yield* Effect.forkScoped(
        electronApp.whenReady.pipe(
          Effect.andThen(
            Effect.sync(() => {
              reinstallProcessSignalListeners("SIGINT");
              reinstallProcessSignalListeners("SIGTERM");
            }),
          ),
          Effect.ignore,
        ),
        { startImmediately: true },
      );
    }

    // Unscoped: the app scope closes before Electron exits, and every exit path must run this.
    if (environment.platform === "linux" && Option.isSome(environment.appImagePath)) {
      yield* Effect.sync(() => {
        process.once("exit", () => stopZygotesBeforeExit(process.pid));
      });
    }
  }),
  takeOverSignals: Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform === "win32") return;
    const context = yield* Effect.context<DesktopLifecycleRegistrationServices>();
    const runEffect = Effect.runPromiseWith(context);
    yield* Effect.sync(() => {
      onSignalTakeover((signal) => quitFromSignal(signal, runEffect, quit));
    });
  }).pipe(Effect.withSpan("desktop.lifecycle.takeOverSignals")),
});

export const layer = (onSignalTakeover: (handler: SignalHandler) => void) =>
  Layer.sync(DesktopLifecycle, () =>
    make(
      {
        phase: "running",
        waitingSinceNanos: 0n,
        channelSwitch: false,
        updaterAllowed: false,
        isInstallActive: Effect.succeed(false),
      },
      onSignalTakeover,
    ),
  );
