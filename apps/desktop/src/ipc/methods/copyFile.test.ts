import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { copyFile, removeStaleCopies } from "./copyFile.ts";

const { app, browserWindow, clipboard, fetch } = vi.hoisted(() => {
  const listeners = new Map<string, Set<() => void>>();
  const app = {
    once: (event: string, listener: () => void) => {
      const current = listeners.get(event) ?? new Set();
      current.add(listener);
      listeners.set(event, current);
    },
    removeListener: (event: string, listener: () => void) => {
      listeners.get(event)?.delete(listener);
    },
    emit: (event: string) => {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
  let focused = false;
  const browserWindow = {
    getFocusedWindow: vi.fn(() => (focused ? {} : null)),
    focus: () => {
      focused = true;
      app.emit("browser-window-focus");
    },
    reset: () => {
      focused = false;
    },
  };
  const clipboard = {
    has: vi.fn(async () => false),
    write: vi.fn(),
  };
  const fetch = vi.fn();
  return { app, browserWindow, clipboard, fetch };
});

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Electron focus and clipboard are process globals; this test drives their startup race.
vi.mock("electron", () => ({ app, BrowserWindow: browserWindow, clipboard }));

const environment = {
  path: {
    join: (...parts: ReadonlyArray<string>) => parts.join("/"),
    toFileUrl: (file: string) => Effect.succeed(new URL(`file://${file}`)),
  },
  platform: "darwin",
  stateDir: "/state",
} as unknown as DesktopEnvironment.DesktopEnvironment["Service"];

it.effect("cleans startup leftovers after a copy fails before first focus", () =>
  Effect.gen(function* () {
    browserWindow.reset();
    const fetchStarted = Deferred.makeUnsafe<void>();
    let rejectFetch: (reason?: unknown) => void = () => undefined;
    fetch.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          Deferred.doneUnsafe(fetchStarted, Effect.void);
          rejectFetch = reject;
        }),
    );
    const staleCopy = "/state/copied-files/copy-stale";
    const staleCopyRemoved = yield* Deferred.make<void>();
    const fs = FileSystem.makeNoop({
      readFileString: () => Effect.succeed(""),
      makeDirectory: () => Effect.void,
      makeTempDirectory: () => Effect.succeed("/state/copied-files/copy-new"),
      readDirectory: (path: string) =>
        Effect.succeed(path === "/state/copied-files" ? ["copy-stale"] : []),
      remove: (path: string) =>
        path === staleCopy ? Deferred.succeed(staleCopyRemoved, undefined) : Effect.void,
    });
    const window = {
      webContents: { session: { fetch } },
    } as unknown as Electron.BrowserWindow;

    const startupCleanup = yield* removeStaleCopies.pipe(
      (effect) => Effect.provideService(effect, FileSystem.FileSystem, fs),
      (effect) => Effect.provideService(effect, DesktopEnvironment.DesktopEnvironment, environment),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.yieldNow;
    const copy = yield* copyFile
      .handler({
        environmentId: null,
        path: null,
        url: "https://example.test/report.txt",
        name: "report.txt",
      })
      .pipe(
        (effect) => Effect.provideService(effect, FileSystem.FileSystem, fs),
        (effect) =>
          Effect.provideService(effect, DesktopEnvironment.DesktopEnvironment, environment),
        (effect) =>
          Effect.provideService(effect, ElectronWindow.ElectronWindow, {
            main: Effect.succeedSome(window),
          } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Effect.forkChild({ startImmediately: true }),
      );

    const fetchStartedResult = yield* Deferred.await(fetchStarted).pipe(
      Effect.timeoutOption("1 second"),
    );
    assert.isTrue(Option.isSome(fetchStartedResult));
    browserWindow.focus();
    rejectFetch(new Error("network unavailable"));
    assert.strictEqual(yield* Fiber.join(startupCleanup), undefined);
    const copyResult = yield* Fiber.join(copy).pipe(Effect.timeoutOption("1 second"));
    assert.isTrue(Option.isSome(copyResult));
    if (Option.isSome(copyResult)) assert.strictEqual(copyResult.value, "fetch-failed");
    const removed = yield* Deferred.await(staleCopyRemoved).pipe(Effect.timeoutOption("1 second"));
    assert.isTrue(Option.isSome(removed));
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(NodeServices.layer),
  ),
);
