import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function layerElectronApp(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: (options: Electron.RelaunchOptions) => Effect.Effect<void> = () => Effect.void,
) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        appListeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          appListeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit,
    exit,
    relaunch,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: (listener) => registerListener("before-quit-for-update", listener),
    on: (eventName, listener) =>
      registerListener(eventName, listener as unknown as (...args: readonly unknown[]) => void),
  } satisfies ElectronApp.ElectronApp["Service"]);
}

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
});

function layerElectronWindow(destroyAll: Effect.Effect<void> = Effect.void) {
  return Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window creation"),
    main: Effect.die("unexpected main window read"),
    currentMainOrFirst: Effect.die("unexpected current window read"),
    focusedMainOrFirst: Effect.die("unexpected focused window read"),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll,
    syncAllAppearance: () => Effect.void,
  });
}

function layerDesktopWindow(
  input: {
    readonly activate?: Effect.Effect<void>;
    readonly flushMainWindowBounds?: Effect.Effect<void>;
  } = {},
) {
  return Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected window creation"),
    ensureMain: Effect.die("unexpected window creation"),
    revealOrCreateMain: Effect.die("unexpected window creation"),
    activate: input.activate ?? Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: input.flushMainWindowBounds ?? Effect.void,
    prepareCaptureReveal: Effect.void,
    activateForCapture: Effect.void,
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    workingThreadPopout: Effect.succeedNone,
    runMainContentsCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

function sendSignal(signal: "SIGINT" | "SIGTERM") {
  const listener = process.listeners(signal).at(-1);
  assert.isDefined(listener);
  listener(signal);
}

/** Runs a main program shaped like DesktopApp's, whose backend stop blocks until `finish`. */
const runDesktopMain = Effect.fn("runDesktopMain")(function* (
  input: {
    readonly startup?: Effect.Effect<void>;
    readonly clock?: Clock.Clock;
    readonly isInstallActive?: Effect.Effect<boolean>;
    readonly platform?: NodeJS.Platform;
  } = {},
) {
  const events: string[] = [];
  const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const testClock = input.clock ?? (yield* Clock.Clock);
  const started = yield* Deferred.make<void>();
  const backendStopStarted = yield* Deferred.make<void>();
  const releaseBackendStop = yield* Deferred.make<void>();
  const quit = yield* Deferred.make<void>();
  const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
  const exited = yield* Deferred.make<number>();
  const processExit = yield* Deferred.make<number>();
  const stopped = yield* Deferred.make<void>();
  const testEnded = yield* Deferred.make<void>();
  const main = DesktopLifecycle.makeRunMain({
    exit: (code) => {
      Deferred.doneUnsafe(processExit, Exit.succeed(code));
    },
  });
  const record = (event: string) => Effect.sync(() => void events.push(event));
  const layer = DesktopLifecycle.layer(main.takeOverSignals).pipe(
    Layer.provideMerge(
      layerElectronApp(
        appListeners,
        record("quit").pipe(Effect.andThen(Deferred.succeed(quit, undefined)), Effect.asVoid),
        (code) =>
          record(`exit ${code}`).pipe(
            Effect.andThen(Deferred.succeed(exited, code)),
            Effect.asVoid,
          ),
        (options) =>
          record("relaunch").pipe(
            Effect.andThen(Deferred.succeed(relaunched, options)),
            Effect.asVoid,
          ),
      ),
    ),
    Layer.provideMerge(layerElectronTheme),
    Layer.provideMerge(layerElectronWindow(record("destroy"))),
    Layer.provideMerge(layerDesktopWindow()),
    Layer.provideMerge(
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: input.platform ?? "linux",
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
    Layer.provideMerge(DesktopShutdown.layer),
    Layer.provideMerge(DesktopState.layer),
  );
  const finish = Deferred.succeed(releaseBackendStop, undefined).pipe(
    Effect.andThen(Deferred.await(stopped)),
  );
  // Ends the runner after a failed assertion too, so its process listeners never leak.
  yield* Effect.addFinalizer(() =>
    Deferred.succeed(testEnded, undefined).pipe(Effect.andThen(finish)),
  );

  let canRelaunch: Effect.Effect<boolean> | undefined;
  let relaunch:
    | ((
        reason: string,
        channelSwitch?: {
          readonly execPath: string;
          readonly reportFailure: Effect.Effect<void>;
        },
      ) => Effect.Effect<boolean>)
    | undefined;
  let quitClosedWindows: Ref.Ref<boolean> | undefined;
  let quitting: Ref.Ref<boolean> | undefined;

  main.runMain(
    Effect.scoped(
      Effect.gen(function* () {
        const shutdown = yield* DesktopShutdown.DesktopShutdown;
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        const state = yield* DesktopState.DesktopState;
        const context = yield* Effect.context<DesktopLifecycle.DesktopLifecycleRuntimeServices>();
        quitClosedWindows = state.quitClosedWindows;
        quitting = state.quitting;
        canRelaunch = lifecycle.canRelaunch.pipe(Effect.provideContext(context));
        relaunch = (reason, channelSwitch) =>
          lifecycle
            .relaunch(reason, channelSwitch)
            .pipe(
              Effect.provideContext(context),
              Effect.provideService(HostProcess.Arguments, ["/opt/T3 Code/t3code"]),
              Effect.provideService(Clock.Clock, testClock),
            );
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(backendStopStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseBackendStop)),
            Effect.andThen(shutdown.markComplete),
          ),
        );
        yield* lifecycle.register(input.isInstallActive ?? Effect.succeed(false));
        if (input.startup) {
          yield* Deferred.succeed(started, undefined);
          yield* Effect.raceFirst(input.startup, Deferred.await(testEnded));
        }
        yield* lifecycle.takeOverSignals;
        yield* Deferred.succeed(started, undefined);
        yield* Effect.raceFirst(shutdown.awaitRequest, Deferred.await(testEnded));
      }),
    ).pipe(
      Effect.provide(layer),
      Effect.provideService(Clock.Clock, testClock),
      Effect.ensuring(Deferred.succeed(stopped, undefined)),
    ),
  );
  yield* Deferred.await(started);
  const emitBeforeQuit = () => {
    let prevented = false;
    const listener = appListeners.get("before-quit");
    if (listener) {
      listener({
        preventDefault: () => {
          prevented = true;
        },
      } as Electron.Event);
    }
    return prevented;
  };
  const emitBeforeQuitForUpdate = () => {
    appListeners.get("before-quit-for-update")?.();
  };
  return {
    events,
    backendStopStarted,
    quit,
    relaunched,
    exited,
    processExit,
    finish,
    emitBeforeQuit,
    emitBeforeQuitForUpdate,
    isCanRelaunch: () => {
      assert.isDefined(canRelaunch);
      return canRelaunch;
    },
    requestRelaunch: (
      reason: string,
      channelSwitch?: {
        readonly execPath: string;
        readonly reportFailure: Effect.Effect<void>;
      },
    ) => {
      assert.isDefined(relaunch);
      return relaunch(reason, channelSwitch);
    },
    isQuitClosedWindows: () => {
      assert.isDefined(quitClosedWindows);
      return Ref.get(quitClosedWindows);
    },
    setQuitting: (value: boolean) => {
      assert.isDefined(quitting);
      return Ref.set(quitting, value);
    },
  };
});

describe("DesktopLifecycle", () => {
  it.effect.each(["darwin", "linux"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "lets the updater's quit event proceed on %s",
    (platform) => {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let windowsDestroyed = false;
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform,
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer(() => {}).pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          layerElectronWindow(
            Effect.sync(() => {
              windowsDestroyed = true;
            }),
          ),
        ),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          appListeners.get("before-quit-for-update")?.();
          yield* Effect.yieldNow;

          let prevented = false;
          const event = {
            preventDefault: () => {
              prevented = true;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          assert.isFalse(
            prevented,
            "cancelling this event prevents the updater from completing its relaunch",
          );
          assert.isTrue(windowsDestroyed);

          const state = yield* DesktopState.DesktopState;
          assert.isTrue(yield* Ref.get(state.quitting));
          assert.isFalse(yield* Ref.get(state.quitClosedWindows));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("destroys windows before waiting for backend shutdown", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const shutdownRequested = yield* Deferred.make<void>();
      const allowShutdown = yield* Deferred.make<void>();
      const quitRequested = yield* Deferred.make<void>();
      const events: string[] = [];

      const quit = Effect.sync(() => {
        events.push("quit");
      }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
      const destroyAll = Effect.sync(() => {
        events.push("destroy");
      });
      const flushMainWindowBounds = Effect.sync(() => {
        events.push("flush");
      });

      const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
        request: Effect.sync(() => {
          events.push("request");
        }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
        awaitRequest: Deferred.await(shutdownRequested),
        markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
        awaitComplete: Deferred.await(allowShutdown),
        isComplete: Deferred.isDone(allowShutdown),
      });

      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer(() => {}).pipe(
        Layer.provideMerge(layerElectronApp(appListeners, quit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow(destroyAll)),
        Layer.provideMerge(layerDesktopWindow({ flushMainWindowBounds })),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerDesktopShutdown),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const installing = yield* Ref.make(true);
          yield* lifecycle.register(Ref.get(installing));

          const event = { preventDefault: () => events.push("prevent") };
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(events, ["prevent"]);

          yield* Ref.set(installing, false);
          appListeners.get("before-quit")?.(event);

          yield* Deferred.await(shutdownRequested);
          const beforeCleanup = [...events];
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(quitRequested);

          assert.deepEqual(beforeCleanup, ["prevent", "prevent", "flush", "destroy", "request"]);
          assert.isTrue(yield* Ref.get((yield* DesktopState.DesktopState).quitClosedWindows));
          assert.deepEqual(events, [...beforeCleanup, "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("relaunches without the app link that launched it", () =>
    Effect.gen(function* () {
      const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer(() => {}).pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.void,
            () => Effect.void,
            (options) => Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      const options = yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* (yield* DesktopShutdown.DesktopShutdown).markComplete;
        yield* lifecycle.relaunch("network access changed");
        return yield* Deferred.await(relaunched);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code/t3code"),
        Effect.provideService(HostProcess.Arguments, [
          "/opt/T3 Code/t3code",
          "--no-sandbox",
          "T3CODE://pair?token=spent",
          "t3code://new?prompt=hello",
        ]),
      );

      assert.deepEqual(options, { execPath: "/opt/T3 Code/t3code", args: ["--no-sandbox"] });
    }),
  );

  it.effect("exits on a repeated quit only once shutdown has stalled", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const exitCodes: number[] = [];
      const exit = (code: number) =>
        Effect.sync(() => {
          exitCodes.push(code);
        });
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer(() => {}).pipe(
        Layer.provideMerge(layerElectronApp(appListeners, Effect.void, exit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        // Nothing marks this shutdown complete, so it stays pending.
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          let prevented = 0;
          const event = {
            preventDefault: () => {
              prevented += 1;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);
          appListeners.get("before-quit")?.(event);
          yield* TestClock.adjust("9999 millis");
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(
            exitCodes,
            [],
            "a repeat before the threshold must not cut shutdown short",
          );

          yield* TestClock.adjust("1 millis");
          appListeners.get("before-quit")?.(event);

          assert.deepEqual(exitCodes, [0]);
          assert.equal(prevented, 4);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a signal during startup interrupts it", () =>
    Effect.gen(function* () {
      const main = yield* runDesktopMain({ startup: Effect.never });
      sendSignal("SIGTERM");
      yield* Deferred.await(main.backendStopStarted);
      yield* main.finish;
      assert.equal(yield* Deferred.await(main.processExit), 130);
    }),
  );

  it.effect("signals stay handled until the backends have stopped", () =>
    Effect.gen(function* () {
      const main = yield* runDesktopMain();
      sendSignal("SIGTERM");
      yield* Deferred.await(main.backendStopStarted);

      yield* TestClock.adjust("9999 millis");
      sendSignal("SIGTERM");
      assert.deepEqual(main.events, ["destroy"]);

      yield* TestClock.adjust("1 millis");
      sendSignal("SIGINT");
      assert.deepEqual(main.events, ["destroy", "exit 0"]);

      yield* main.finish;
      yield* Deferred.await(main.quit);
      assert.deepEqual(main.events, ["destroy", "exit 0", "quit"]);
    }),
  );

  it.effect(
    "keeps before-quit prevented while backend shutdown finishes during a channel switch",
    () =>
      Effect.gen(function* () {
        const main = yield* runDesktopMain();
        assert.isTrue(
          yield* main.requestRelaunch("switch channel to Nightly", {
            execPath: "/opt/T3 Code Nightly/t3code",
            reportFailure: Effect.sync(() => {
              main.events.push("reportFailure");
            }),
          }),
        );
        // Signal before the detached relaunch fiber resumes from yieldNow.
        sendSignal("SIGTERM");
        assert.isTrue(main.emitBeforeQuit());
        yield* Deferred.await(main.backendStopStarted);

        assert.isTrue(main.emitBeforeQuit());
        sendSignal("SIGTERM");
        yield* Effect.yieldNow;

        assert.deepEqual(main.events, []);
        assert.isFalse(yield* main.isQuitClosedWindows());

        yield* main.finish;
        const options = yield* Deferred.await(main.relaunched);
        const code = yield* Deferred.await(main.exited);
        yield* Effect.yieldNow;

        assert.deepEqual(options, { execPath: "/opt/T3 Code Nightly/t3code", args: [] });
        assert.equal(code, 0);
        assert.deepEqual(main.events, ["relaunch", "exit 0"]);
      }),
  );

  it.effect("does not start a competing channel-switch relaunch after quit claims shutdown", () =>
    Effect.gen(function* () {
      const main = yield* runDesktopMain();
      sendSignal("SIGTERM");
      yield* Deferred.await(main.backendStopStarted);

      assert.isFalse(
        yield* main.requestRelaunch("switch channel to Nightly", {
          execPath: "/opt/T3 Code Nightly/t3code",
          reportFailure: Effect.sync(() => {
            main.events.push("reportFailure");
          }),
        }),
      );
      yield* Effect.yieldNow;

      yield* main.finish;
      yield* Deferred.await(main.quit);
      yield* Effect.yieldNow;

      assert.deepEqual(main.events, ["destroy", "quit"]);
    }),
  );

  it.effect(
    "refuses a competing channel-switch relaunch while an update install owns shutdown",
    () =>
      Effect.gen(function* () {
        const installing = yield* Ref.make(true);
        const main = yield* runDesktopMain({
          platform: "darwin",
          isInstallActive: Ref.get(installing),
        });
        // DesktopUpdates sets state.quitting while staging/installing with quit.phase still "running".
        yield* main.setQuitting(true);
        assert.isFalse(yield* main.isCanRelaunch());

        assert.isFalse(
          yield* main.requestRelaunch("switch channel to Nightly", {
            execPath: "/opt/T3 Code Nightly/t3code",
            reportFailure: Effect.sync(() => {
              main.events.push("reportFailure");
            }),
          }),
        );
        yield* Effect.yieldNow;

        // quitAndInstall still sees its before-quit-for-update listener and proceeds unimpeded.
        main.emitBeforeQuitForUpdate();
        yield* Effect.yieldNow;
        assert.isFalse(main.emitBeforeQuit());
        assert.deepEqual(main.events, ["destroy"]);
      }),
  );

  it.effect(
    "refuses a relaunch while an update install is active even before quitting is set",
    () =>
      Effect.gen(function* () {
        const main = yield* runDesktopMain({
          platform: "darwin",
          isInstallActive: Effect.succeed(true),
        });

        assert.isFalse(
          yield* main.requestRelaunch("switch channel to Nightly", {
            execPath: "/opt/T3 Code Nightly/t3code",
            reportFailure: Effect.sync(() => {
              main.events.push("reportFailure");
            }),
          }),
        );
        yield* Effect.yieldNow;
        assert.deepEqual(main.events, []);
      }),
  );

  it.effect("accepts a relaunch after recovering from a failed updater-controlled quit", () =>
    Effect.gen(function* () {
      const installing = yield* Ref.make(true);
      const main = yield* runDesktopMain({
        platform: "darwin",
        isInstallActive: Ref.get(installing),
      });
      yield* main.setQuitting(true);
      main.emitBeforeQuitForUpdate();
      yield* Effect.yieldNow;
      assert.isFalse(main.emitBeforeQuit());

      // DesktopUpdates.recoverFailedInstall clears install-active and quitting on updater error.
      yield* Ref.set(installing, false);
      yield* main.setQuitting(false);
      assert.isTrue(yield* main.isCanRelaunch());

      assert.isTrue(
        yield* main.requestRelaunch("switch channel to Nightly", {
          execPath: "/opt/T3 Code Nightly/t3code",
          reportFailure: Effect.sync(() => {
            main.events.push("reportFailure");
          }),
        }),
      );
      yield* Deferred.await(main.backendStopStarted);
      yield* main.finish;

      const options = yield* Deferred.await(main.relaunched);
      const code = yield* Deferred.await(main.exited);
      yield* Effect.yieldNow;

      assert.deepEqual(options, { execPath: "/opt/T3 Code Nightly/t3code", args: [] });
      assert.equal(code, 0);
      assert.deepEqual(main.events, ["destroy", "relaunch", "exit 0"]);
    }),
  );

  it.effect(
    "prevents before-quit to stop backends after recovering from a failed updater-controlled quit",
    () =>
      Effect.gen(function* () {
        const installing = yield* Ref.make(true);
        const main = yield* runDesktopMain({
          platform: "darwin",
          isInstallActive: Ref.get(installing),
        });
        yield* main.setQuitting(true);
        main.emitBeforeQuitForUpdate();
        yield* Effect.yieldNow;

        yield* Ref.set(installing, false);
        yield* main.setQuitting(false);

        assert.isTrue(main.emitBeforeQuit());
        yield* Deferred.await(main.backendStopStarted);
        yield* main.finish;
        yield* Deferred.await(main.quit);
        assert.deepEqual(main.events, ["destroy", "destroy", "quit"]);
      }),
  );

  it.effect(
    "preserves channel-switch timeout failure dialog and exit(1) when clock passes threshold before timeout fires",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let monotonicOffsetNanos = 0n;
        const clock: Clock.Clock = {
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
          currentTimeMillis: baseClock.currentTimeMillis,
          currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
          currentTimeNanos: baseClock.currentTimeNanos,
          monotonicTimeNanosUnsafe: () =>
            baseClock.monotonicTimeNanosUnsafe() + monotonicOffsetNanos,
          monotonicTimeNanos: baseClock.monotonicTimeNanos.pipe(
            Effect.map((now) => now + monotonicOffsetNanos),
          ),
          sleep: (duration) => baseClock.sleep(duration),
        };
        const main = yield* runDesktopMain({ clock });
        assert.isTrue(
          yield* main.requestRelaunch("switch channel to Nightly", {
            execPath: "/opt/T3 Code Nightly/t3code",
            reportFailure: Effect.sync(() => {
              main.events.push("reportFailure");
            }),
          }),
        );
        yield* Deferred.await(main.backendStopStarted);

        // Simulate a delayed timeout timer where monotonic time is already past 10s
        // when before-quit/SIGTERM arrive (with synchronous Electron.dialog.showErrorBox).
        monotonicOffsetNanos = 10_000_000_000n;
        assert.isTrue(main.emitBeforeQuit());
        sendSignal("SIGTERM");
        yield* Effect.yieldNow;
        assert.deepEqual(main.events, []);

        yield* TestClock.adjust("10 seconds");
        assert.equal(yield* Deferred.await(main.exited), 1);
        yield* Effect.yieldNow;
        assert.deepEqual(main.events, ["reportFailure", "exit 1"]);
      }),
  );
});
