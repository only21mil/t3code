import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopShutdown from "../../app/DesktopShutdown.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { getLocalEnvironmentEnabled, setLocalEnvironmentEnabled } from "./localEnvironment.ts";

const layerUnusedLifecycleRuntime = Layer.mergeAll(
  DesktopShutdown.layer,
  DesktopState.layer,
  Layer.succeed(
    DesktopEnvironment.DesktopEnvironment,
    DesktopEnvironment.DesktopEnvironment.of(
      {} as DesktopEnvironment.DesktopEnvironment["Service"],
    ),
  ),
  Layer.mock(DesktopWindow.DesktopWindow, {}),
  Layer.mock(ElectronApp.ElectronApp, {}),
  Layer.mock(ElectronTheme.ElectronTheme, {}),
);

describe("local environment IPC", () => {
  it.effect("relaunches only when the setting changes and keeps other settings", () => {
    const relaunchReasons: Array<string> = [];
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        wslBackendEnabled: true,
      }),
      Layer.mock(DesktopLifecycle.DesktopLifecycle, {
        canRelaunch: Effect.succeed(true),
        relaunch: (reason) =>
          Effect.sync(() => {
            relaunchReasons.push(reason);
            return true;
          }),
      }),
      layerUnusedLifecycleRuntime,
    );
    return Effect.gen(function* () {
      yield* setLocalEnvironmentEnabled.handler(false);
      assert.isFalse(yield* getLocalEnvironmentEnabled.handler());
      yield* setLocalEnvironmentEnabled.handler(false);
      assert.deepEqual(relaunchReasons, ["localEnvironmentEnabled=false"]);

      yield* setLocalEnvironmentEnabled.handler(true);
      assert.isTrue(yield* getLocalEnvironmentEnabled.handler());
      const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
      assert.isTrue((yield* appSettings.get).wslBackendEnabled);
      assert.deepEqual(relaunchReasons, [
        "localEnvironmentEnabled=false",
        "localEnvironmentEnabled=true",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects changing local environment before saving when relaunch is blocked", () => {
    let relaunchCalls = 0;
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        localEnvironmentEnabled: false,
      }),
      Layer.mock(DesktopLifecycle.DesktopLifecycle, {
        canRelaunch: Effect.succeed(false),
        relaunch: () =>
          Effect.sync(() => {
            relaunchCalls += 1;
            return false;
          }),
      }),
      layerUnusedLifecycleRuntime,
    );
    return Effect.gen(function* () {
      yield* setLocalEnvironmentEnabled.handler(false);
      assert.isFalse(yield* getLocalEnvironmentEnabled.handler());

      const exit = yield* Effect.exit(setLocalEnvironmentEnabled.handler(true));
      assert.isTrue(Exit.isFailure(exit));
      assert.isFalse(yield* getLocalEnvironmentEnabled.handler());
      assert.equal(relaunchCalls, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reverts and rejects when relaunch becomes blocked during save", () => {
    let relaunchCalls = 0;
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        localEnvironmentEnabled: false,
      }),
      Layer.mock(DesktopLifecycle.DesktopLifecycle, {
        canRelaunch: Effect.succeed(true),
        relaunch: () =>
          Effect.sync(() => {
            relaunchCalls += 1;
            return false;
          }),
      }),
      layerUnusedLifecycleRuntime,
    );
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(setLocalEnvironmentEnabled.handler(true));
      assert.isTrue(Exit.isFailure(exit));
      assert.isFalse(yield* getLocalEnvironmentEnabled.handler());
      assert.equal(relaunchCalls, 1);
    }).pipe(Effect.provide(layer));
  });
});
