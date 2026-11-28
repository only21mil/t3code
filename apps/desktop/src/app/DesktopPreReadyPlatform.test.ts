import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const {
  appendSwitchMock,
  getSwitchValueMock,
  hasSwitchMock,
  registerSchemesMock,
  setDesktopNameMock,
  mkdirSyncMock,
  writeFileSyncMock,
  copyFileSyncMock,
  execFileSyncMock,
  readFileSyncMock,
  symlinkSyncMock,
} = vi.hoisted(() => ({
  appendSwitchMock: vi.fn(),
  getSwitchValueMock: vi.fn(),
  hasSwitchMock: vi.fn(),
  registerSchemesMock: vi.fn(),
  setDesktopNameMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  copyFileSyncMock: vi.fn(),
  execFileSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  symlinkSyncMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    setDesktopName: setDesktopNameMock,
    getVersion: () => "0.0.37",
    isPackaged: true,
    getAppPath: () => "/tmp/.mount_T3/resources/app.asar",
    commandLine: {
      appendSwitch: appendSwitchMock,
      getSwitchValue: getSwitchValueMock,
      hasSwitch: hasSwitchMock,
    },
  },
  protocol: {
    registerSchemesAsPrivileged: registerSchemesMock,
  },
}));

vi.mock("node:fs", () => ({
  readFileSync: readFileSyncMock,
  mkdirSync: mkdirSyncMock,
  writeFileSync: writeFileSyncMock,
  copyFileSync: copyFileSyncMock,
  symlinkSync: symlinkSyncMock,
}));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
}));

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

describe("DesktopPreReadyPlatform", () => {
  beforeEach(() => {
    appendSwitchMock.mockReset();
    getSwitchValueMock.mockReset();
    hasSwitchMock.mockReset();
    registerSchemesMock.mockReset();
    setDesktopNameMock.mockReset();
    mkdirSyncMock.mockReset();
    writeFileSyncMock.mockReset();
    copyFileSyncMock.mockReset();
    execFileSyncMock.mockReset();
    readFileSyncMock.mockReset().mockReturnValue("{}");
    symlinkSyncMock.mockReset();
  });

  it.effect("persists Linux scaling synchronously across relaunches and settings rewrites", () => {
    vi.stubEnv("T3CODE_HOME", "/isolated");
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    const settingsPath = "/isolated/userdata/desktop-settings.json";
    const files = new Map([[settingsPath, "{}"]]);
    const commandLine = new Map<string, string>();
    readFileSyncMock.mockImplementation((path: string) => {
      const contents = files.get(path);
      if (contents === undefined) throw new Error("ENOENT");
      return contents;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string) => {
      files.set(path, contents);
    });
    hasSwitchMock.mockImplementation((name: string) => commandLine.has(name));
    getSwitchValueMock.mockImplementation((name: string) => commandLine.get(name) ?? "");
    appendSwitchMock.mockImplementation((name: string, value: string) => {
      commandLine.set(name, value);
    });
    const launch = Effect.gen(function* () {
      const startup = Promise.resolve().then(() => commandLine.get("force-device-scale-factor"));
      yield* DesktopPreReadyPlatform.make;
      return yield* Effect.promise(() => startup);
    });

    return Effect.gen(function* () {
      for (const explicitScale of ["1.75", "1"]) {
        commandLine.clear();
        commandLine.set("force-device-scale-factor", explicitScale);
        appendSwitchMock.mockClear();
        assert.equal(yield* launch, explicitScale);
        assert.isFalse(
          appendSwitchMock.mock.calls.some(([name]) => name === "force-device-scale-factor"),
        );

        // The settings service discards fields it does not own when rewriting its document.
        files.set(settingsPath, JSON.stringify({ linuxPasswordStore: "basic" }));
        commandLine.clear();
        assert.equal(yield* launch, explicitScale);
      }
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
  });

  it.effect.each([
    { previousEntry: undefined, label: "missing" },
    { previousEntry: 'Exec="/Applications/deleted-previous.AppImage" %U', label: "stale" },
  ])("prepares a $label Linux desktop entry before startup yields", ({ previousEntry }) => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    let desktopName = "t3code.desktop";
    let desktopEntry = previousEntry;
    let iconInstalled = false;
    const iconSource = "/tmp/.mount_T3/resources/app.asar/apps/desktop/prod-resources/icon.png";
    const iconPath = "/xdg/icons/com.t3tools.T3Code.desktop.png";
    const iconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    readFileSyncMock.mockImplementation((path: string) => {
      if (path === iconSource) return iconBytes;
      return "{}";
    });
    setDesktopNameMock.mockImplementation((name: string) => {
      desktopName = name;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      if (path === "/xdg/applications/com.t3tools.T3Code.desktop") desktopEntry = String(contents);
      if (path === iconPath) iconInstalled = Buffer.compare(Buffer.from(contents), iconBytes) === 0;
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const portalIdentity = Promise.resolve().then(() => ({
          desktopName,
          desktopEntry,
          iconInstalled,
        }));
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
              }),
            ),
          ),
        );
        const identity = yield* Effect.promise(() => portalIdentity);
        assert.equal(identity.desktopName, "com.t3tools.T3Code.desktop");
        assert.include(identity.desktopEntry ?? "", "Exec=/Applications/current.AppImage %U");
        assert.include(identity.desktopEntry ?? "", "Name=T3 Code (Beta)");
        assert.include(identity.desktopEntry ?? "", "MimeType=x-scheme-handler/t3code;");
        assert.include(
          identity.desktopEntry ?? "",
          "Icon=/xdg/icons/com.t3tools.T3Code.desktop.png",
        );
        assert.equal(
          copyFileSyncMock.mock.calls.length,
          0,
          "icon must not be copied out of the app bundle",
        );
        assert.isTrue(identity.iconInstalled, "icon must be written from the bundled bytes");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect.each([
    { relaunchedByUpdater: "true", restored: true },
    { relaunchedByUpdater: "", restored: false },
  ])(
    "restores the versioned AppImage path an update removed (updater relaunch: $relaunchedByUpdater)",
    ({ relaunchedByUpdater, restored }) => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      getSwitchValueMock.mockReturnValue("");
      const entryPath = "/xdg/applications/com.t3tools.T3Code.desktop";
      const files = new Map([[entryPath, "Exec=/Applications/T3-Code-0.1.8-x86_64.AppImage %U\n"]]);
      readFileSyncMock.mockImplementation((path: string) => files.get(path) ?? "{}");
      writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
        files.set(path, String(contents));
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: "/Applications/T3-Code-x86_64.AppImage",
                  APPIMAGE_SILENT_INSTALL: relaunchedByUpdater,
                }),
              ),
            ),
          );
          assert.deepEqual(
            symlinkSyncMock.mock.calls,
            restored
              ? [["T3-Code-x86_64.AppImage", "/Applications/T3-Code-0.1.8-x86_64.AppImage"]]
              : [],
          );
          assert.include(files.get(entryPath), "Exec=/Applications/T3-Code-x86_64.AppImage %U");
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect("points the early portal entry at a configured distribution launcher", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                T3CODE_DESKTOP_LAUNCHER_PATH: " /opt/T3 Code/t3code ",
              }),
            ),
          ),
        );
        const entry = writeFileSyncMock.mock.calls.find(
          ([path]) => path === "/xdg/applications/com.t3tools.T3Code.desktop",
        )?.[1];
        assert.include(entry, 'Exec="/opt/T3 Code/t3code" %U');
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect(
    "acquires a synchronous pre-ready layer before an asynchronous Clerk-shaped layer",
    () =>
      Effect.gen(function* () {
        class ClerkShaped extends Context.Service<ClerkShaped, { readonly ready: true }>()(
          "@t3tools/desktop/app/DesktopPreReadyPlatform.test/ClerkShaped",
        ) {}

        const events: Array<string> = [];
        registerSchemesMock.mockImplementation(() => {
          events.push("pre-ready");
        });

        const layerPreReady = DesktopPreReadyPlatform.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        );

        const layerClerkShaped = Layer.effect(
          ClerkShaped,
          Effect.promise(() => Promise.resolve()).pipe(
            Effect.map(() => {
              events.push("clerk");
              return { ready: true as const };
            }),
          ),
        );

        const layerRuntime = layerClerkShaped.pipe(
          Layer.flatMap((clerkContext) => Layer.succeedContext(clerkContext)),
          Layer.provideMerge(layerPreReady),
        );

        const result = yield* Effect.all({
          clerk: ClerkShaped,
          preReady: DesktopPreReadyPlatform.DesktopPreReadyElectronOptions,
        }).pipe(Effect.provide(layerRuntime));

        assert.deepEqual(result, {
          clerk: { ready: true },
          preReady: {
            linux: null,
            linuxPasswordStoreCommandLine: null,
          },
        });
        assert.deepEqual(events, ["pre-ready", "clerk"]);
        assert.equal(registerSchemesMock.mock.calls.length, 1);
        assert.equal(appendSwitchMock.mock.calls.length, 0);
        assert.equal(setDesktopNameMock.mock.calls.length, 0);
      }),
  );

  it.effect(
    "packaged R3 ignores inherited T3CODE_HOME during early Linux startup unless T3CODE_APP_FLAVOR=r3",
    () => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      vi.stubEnv("T3CODE_HOME", "/home/alice/.t3-nightly");
      vi.stubEnv("T3CODE_PORT", "3774");
      vi.stubEnv("T3CODE_APP_FLAVOR", "");
      const readPaths: Array<string> = [];
      readFileSyncMock.mockImplementation((path: string) => {
        readPaths.push(path);
        if (path === "/tmp/.mount_T3/resources/app.asar/package.json") {
          return JSON.stringify({ t3codeAppFlavor: "r3" });
        }
        if (path === "/home/alice/.r3-code/userdata/desktop-settings.json") {
          return JSON.stringify({ linuxPasswordStore: "kwallet6" });
        }
        if (path === "/home/alice/.t3-nightly/userdata/desktop-settings.json") {
          return JSON.stringify({ linuxPasswordStore: "basic" });
        }
        throw new Error("ENOENT");
      });

      return Effect.sync(() => {
        const inherited =
          DesktopPreReadyPlatform.resolveEarlyLinuxElectronOptionsFromProcess("/home/alice");
        assert.equal(inherited.appFlavor, "r3");
        assert.equal(inherited.passwordStore, "kwallet6");
        assert.isFalse(readPaths.some((p) => p.includes(".t3-nightly")));

        vi.stubEnv("T3CODE_APP_FLAVOR", "standard");
        readPaths.length = 0;
        const standardEnv =
          DesktopPreReadyPlatform.resolveEarlyLinuxElectronOptionsFromProcess("/home/alice");
        assert.equal(standardEnv.appFlavor, "r3");
        assert.equal(standardEnv.passwordStore, "kwallet6");
        assert.isFalse(readPaths.some((p) => p.includes(".t3-nightly")));

        vi.stubEnv("T3CODE_APP_FLAVOR", "r3");
        vi.stubEnv("T3CODE_HOME", "/tmp/explicit-r3");
        readFileSyncMock.mockImplementation((path: string) => {
          if (path === "/tmp/.mount_T3/resources/app.asar/package.json") {
            return JSON.stringify({ t3codeAppFlavor: "r3" });
          }
          if (path === "/tmp/explicit-r3/userdata/desktop-settings.json") {
            return JSON.stringify({ linuxPasswordStore: "gnome-libsecret" });
          }
          throw new Error("ENOENT");
        });
        const explicit =
          DesktopPreReadyPlatform.resolveEarlyLinuxElectronOptionsFromProcess("/home/alice");
        assert.equal(explicit.appFlavor, "r3");
        assert.equal(explicit.passwordStore, "gnome-libsecret");
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect.each([
    { label: "unset env", env: { T3CODE_HOME: "", T3CODE_APP_FLAVOR: "" } },
    {
      label: "inherited ~/.t3-nightly",
      env: { T3CODE_HOME: "/home/alice/.t3-nightly", T3CODE_APP_FLAVOR: "" },
    },
    {
      label: "inherited standard flavor with ~/.t3-nightly",
      env: { T3CODE_HOME: "/home/alice/.t3-nightly", T3CODE_APP_FLAVOR: "standard" },
    },
  ])(
    "packaged R3 make isolates Linux device-scale reads and writes under ~/.r3-code ($label)",
    ({ env }) => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      vi.stubEnv("T3CODE_HOME", env.T3CODE_HOME);
      vi.stubEnv("T3CODE_APP_FLAVOR", env.T3CODE_APP_FLAVOR);
      const packageJsonPath = "/tmp/.mount_T3/resources/app.asar/package.json";
      const r3ScalePath = "/home/alice/.r3-code/userdata/linux-device-scale-factor";
      const readPaths: Array<string> = [];
      const written = new Map<string, string>();
      const commandLine = new Map<string, string>([["force-device-scale-factor", "1.5"]]);
      readFileSyncMock.mockImplementation((path: string) => {
        readPaths.push(path);
        if (path === packageJsonPath) {
          return JSON.stringify({ t3codeAppFlavor: "r3" });
        }
        const saved = written.get(path);
        if (saved !== undefined) return saved;
        throw new Error("ENOENT");
      });
      writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
        written.set(path, String(contents));
      });
      hasSwitchMock.mockImplementation((name: string) => commandLine.has(name));
      getSwitchValueMock.mockImplementation((name: string) => commandLine.get(name) ?? "");
      appendSwitchMock.mockImplementation((name: string, value: string) => {
        commandLine.set(name, value);
      });

      return Effect.gen(function* () {
        const result = yield* DesktopPreReadyPlatform.make;
        assert.equal(result.linux?.appFlavor, "r3");
        assert.equal(written.get(r3ScalePath), "1.5");
        assert.equal(
          readPaths.filter((path) => path === packageJsonPath).length,
          1,
          "package.json should be read once per pre-ready make",
        );
        assert.isFalse(
          readPaths.some((path) => path.includes("/.t3/") || path.includes("/.t3-nightly/")),
        );
        assert.isFalse(
          [...written.keys()].some(
            (path) => path.includes("/.t3/") || path.includes("/.t3-nightly/"),
          ),
        );

        commandLine.clear();
        readPaths.length = 0;
        yield* DesktopPreReadyPlatform.make;
        assert.equal(commandLine.get("force-device-scale-factor"), "1.5");
        assert.isFalse(
          readPaths.some((path) => path.includes("/.t3/") || path.includes("/.t3-nightly/")),
        );
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.HomeDirectory, "/home/alice"),
        Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
      );
    },
  );
});
