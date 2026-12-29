import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { clearStaleGpuCaches, resolveUserDataPath } from "./DesktopUserData.ts";

it.effect.each(["t3code", "T3 Code (Alpha)"])(
  "preserves Windows credential keys from %s without copying browser databases",
  (sourceName) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-profile-" });
      const source = path.join(directory, sourceName);
      const destination = path.join(directory, "t3code-v2");
      const state = '{"os_crypt":{"encrypted_key":"test-encrypted-key"}}';
      yield* fs.makeDirectory(path.join(directory, "T3 Code (Alpha)"), { recursive: true });
      yield* fs.makeDirectory(path.join(source, "IndexedDB"), { recursive: true });
      yield* fs.writeFileString(path.join(source, "Local State"), state);
      yield* fs.writeFileString(path.join(source, "IndexedDB", "LOCK"), "V1 owns this database");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(yield* fs.readFileString(path.join(destination, "Local State")), state);
      assert.equal(yield* fs.readFileString(path.join(source, "Local State")), state);
      assert.isFalse(yield* fs.exists(path.join(destination, "IndexedDB")));
      yield* fs.writeFileString(path.join(destination, "Local State"), "existing V2 state");
      yield* resolveUserDataPath({
        appDataDirectory: directory,
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(
        yield* fs.readFileString(path.join(destination, "Local State")),
        "existing V2 state",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("isolates packaged userData profiles for custom T3CODE_HOME paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-custom-home-" });

    const defaultPosix = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "/Users/alice",
      baseDir: "/Users/alice/.t3/",
      isDevelopment: false,
      platform: "darwin",
    });
    assert.equal(defaultPosix, path.join(directory, "t3code-v2"));

    const defaultWindows = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "C:\\Users\\Alice",
      baseDir: "C:/users/alice/.t3/",
      isDevelopment: false,
      platform: "win32",
    });
    assert.equal(defaultWindows, path.join(directory, "t3code-v2"));

    const customWork = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "/Users/alice",
      baseDir: "/Users/alice/.t3-work",
      isDevelopment: false,
      platform: "linux",
    });
    const customWorkTrailingSlash = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "/Users/alice",
      baseDir: "/Users/alice/.t3-work/",
      isDevelopment: false,
      platform: "linux",
    });
    assert.equal(customWork, customWorkTrailingSlash);
    assert.match(path.basename(customWork), /^t3code-v2-t3-work-[0-9a-f]{8}$/);

    const sameNameOtherDir = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "/Users/alice",
      baseDir: "/Users/bob/.t3-work",
      isDevelopment: false,
      platform: "linux",
    });
    assert.match(path.basename(sameNameOtherDir), /^t3code-v2-t3-work-[0-9a-f]{8}$/);
    assert.notEqual(customWork, sameNameOtherDir);

    const sanitizedLong = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "/Users/alice",
      baseDir: "/Users/alice/My:Unsafe*Name?That_Is_Way_Longer_Than_Thirty_Two_Characters",
      isDevelopment: false,
      platform: "darwin",
    });
    const sanitizedName = path.basename(sanitizedLong);
    assert.match(sanitizedName, /^t3code-v2-[a-z0-9._-]{1,32}-[0-9a-f]{8}$/);

    const windowsCustomA = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "C:\\Users\\Alice",
      baseDir: "C:\\Users\\Alice\\Work",
      isDevelopment: false,
      platform: "win32",
    });
    const windowsCustomB = yield* resolveUserDataPath({
      appDataDirectory: directory,
      homeDirectory: "C:\\Users\\Alice",
      baseDir: "C:/users/alice/work/",
      isDevelopment: false,
      platform: "win32",
    });
    assert.equal(windowsCustomA, windowsCustomB);
    assert.match(path.basename(windowsCustomA), /^t3code-v2-work-[0-9a-f]{8}$/);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "migrates Windows Local State from t3code-v2 before legacy profiles for custom homes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-custom-win-" });
      const v2State = '{"os_crypt":{"encrypted_key":"v2-encrypted-key"}}';
      const legacyState = '{"os_crypt":{"encrypted_key":"legacy-encrypted-key"}}';
      yield* fs.makeDirectory(path.join(directory, "t3code-v2", "IndexedDB"), { recursive: true });
      yield* fs.makeDirectory(path.join(directory, "T3 Code (Alpha)"), { recursive: true });
      yield* fs.writeFileString(path.join(directory, "t3code-v2", "Local State"), v2State);
      yield* fs.writeFileString(path.join(directory, "t3code-v2", "IndexedDB", "LOCK"), "locked");
      yield* fs.writeFileString(
        path.join(directory, "T3 Code (Alpha)", "Local State"),
        legacyState,
      );

      const customDestination = yield* resolveUserDataPath({
        appDataDirectory: directory,
        homeDirectory: "C:\\Users\\Alice",
        baseDir: "C:\\Users\\Alice\\.t3-work",
        isDevelopment: false,
        platform: "win32",
      });
      assert.match(path.basename(customDestination), /^t3code-v2-t3-work-[0-9a-f]{8}$/);
      assert.equal(yield* fs.readFileString(path.join(customDestination, "Local State")), v2State);
      assert.isFalse(yield* fs.exists(path.join(customDestination, "IndexedDB")));

      yield* fs.remove(path.join(directory, "t3code-v2", "Local State"));
      const fallbackDestination = yield* resolveUserDataPath({
        appDataDirectory: directory,
        homeDirectory: "C:\\Users\\Alice",
        baseDir: "C:\\Users\\Alice\\.t3-fallback",
        isDevelopment: false,
        platform: "win32",
      });
      assert.equal(
        yield* fs.readFileString(path.join(fallbackDestination, "Local State")),
        legacyState,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const gpuCacheDirectories = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

it.effect.each([{ profile: "written by Electron 44.10.0", marker: "44.10.0" }])(
  "clears GPU caches $profile once when Electron 44.10.1 starts",
  ({ marker }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const userDataPath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-gpu-cache-" });
      for (const name of gpuCacheDirectories) {
        yield* fs.makeDirectory(path.join(userDataPath, name), { recursive: true });
        yield* fs.writeFileString(path.join(userDataPath, name, "data_0"), "44.10.0 shaders");
      }
      yield* fs.makeDirectory(path.join(userDataPath, "Local Storage"), { recursive: true });
      yield* fs.writeFileString(path.join(userDataPath, "Local Storage", "LOCK"), "profile");
      yield* fs.writeFileString(path.join(userDataPath, "Local State"), "profile");
      if (marker !== undefined) {
        yield* fs.writeFileString(path.join(userDataPath, "gpu-cache-electron-version"), marker);
      }

      yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });

      const survivingCaches: Array<string> = [];
      for (const name of gpuCacheDirectories) {
        if (yield* fs.exists(path.join(userDataPath, name))) survivingCaches.push(name);
      }
      assert.deepStrictEqual(survivingCaches, []);
      assert.equal(
        yield* fs.readFileString(path.join(userDataPath, "Local Storage", "LOCK")),
        "profile",
      );
      assert.equal(yield* fs.readFileString(path.join(userDataPath, "Local State")), "profile");

      yield* fs.makeDirectory(path.join(userDataPath, "GPUCache"));
      yield* fs.writeFileString(path.join(userDataPath, "GPUCache", "data_0"), "44.10.1 shaders");
      yield* clearStaleGpuCaches({ userDataPath, electronVersion: "44.10.1" });
      assert.equal(
        yield* fs.readFileString(path.join(userDataPath, "GPUCache", "data_0")),
        "44.10.1 shaders",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
