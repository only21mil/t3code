import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

export class DesktopUserDataInitializationError extends Schema.TaggedError<DesktopUserDataInitializationError>()(
  "DesktopUserDataInitializationError",
  {
    operation: Schema.Literals(["inspect", "read", "create-directory", "write"]),
    resourcePath: Schema.String,
    category: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not initialize Electron user data during ${this.operation} at ${this.resourcePath} (${this.category}).`;
  }

  static fromFileSystem(
    cause: PlatformError.PlatformError,
    operation: DesktopUserDataInitializationError["operation"],
    resourcePath: string,
  ) {
    return new DesktopUserDataInitializationError({
      operation,
      resourcePath,
      category: cause.reason._tag,
      cause,
    });
  }
}

const PACKAGED_PROFILE_NAME = "t3code-v2";
const MAX_PROFILE_LABEL_LENGTH = 32;
const textEncoder = new TextEncoder();

const normalizeComparisonPath = (
  value: string,
  platform: NodeJS.Platform,
  path: Path.Path,
): string => {
  if (platform !== "win32") {
    return path.resolve(value).replace(/\/+$/, "") || "/";
  }
  const isWindowsRooted = /^[a-zA-Z]:[\\/]/.test(value) || /^[\\/]{2}/.test(value);
  const slashes = (isWindowsRooted ? value : path.resolve(value)).replaceAll("\\", "/");
  const uncPrefix = slashes.startsWith("//") ? "//" : "";
  const normalized =
    uncPrefix + path.normalize(slashes.slice(uncPrefix.length)).replaceAll("\\", "/");
  const trimmed = normalized.replace(/\/+$/, "");
  return (
    trimmed.length === 0 ? "/" : /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}/` : trimmed
  ).toLowerCase();
};

const fnv1a64Hash8 = (value: string): string => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of textEncoder.encode(value)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return Number((hash >> 32n) ^ (hash & 0xffffffffn))
    .toString(16)
    .padStart(8, "0");
};

const resolvePackagedProfileName = (input: {
  readonly baseDir: string | undefined;
  readonly homeDirectory: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly path: Path.Path;
}): string => {
  if (input.baseDir === undefined || input.homeDirectory === undefined) {
    return PACKAGED_PROFILE_NAME;
  }
  const normalizedBaseDir = normalizeComparisonPath(input.baseDir, input.platform, input.path);
  const defaultBaseDir = normalizeComparisonPath(
    input.path.join(input.homeDirectory, ".t3"),
    input.platform,
    input.path,
  );
  if (normalizedBaseDir === defaultBaseDir) return PACKAGED_PROFILE_NAME;
  const label = (normalizedBaseDir.split("/").filter(Boolean).at(-1) ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, MAX_PROFILE_LABEL_LENGTH)
    .replace(/[-._]+$/, "");
  return `${PACKAGED_PROFILE_NAME}-${label || "custom"}-${fnv1a64Hash8(normalizedBaseDir)}`;
};

export const resolveUserDataPath = Effect.fn("desktop.userData.resolveUserDataPath")(
  function* (input: {
    readonly appDataDirectory: string;
    readonly homeDirectory?: string | undefined;
    readonly baseDir?: string | undefined;
    readonly userDataDirectoryOverride?: string | undefined;
    readonly isDevelopment: boolean;
    readonly platform: NodeJS.Platform;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (input.isDevelopment && input.userDataDirectoryOverride !== undefined) {
      return path.resolve(input.userDataDirectoryOverride);
    }
    const profileName = input.isDevelopment
      ? "t3code-dev"
      : resolvePackagedProfileName({
          baseDir: input.baseDir,
          homeDirectory: input.homeDirectory,
          platform: input.platform,
          path,
        });
    const destinationPath = path.join(input.appDataDirectory, profileName);
    const inspect = (resourcePath: string) =>
      fs
        .exists(resourcePath)
        .pipe(
          Effect.mapError((cause) =>
            DesktopUserDataInitializationError.fromFileSystem(cause, "inspect", resourcePath),
          ),
        );
    if (input.isDevelopment) {
      const legacyPath = path.join(input.appDataDirectory, "T3 Code (Dev)");
      return (yield* inspect(legacyPath)) ? legacyPath : destinationPath;
    }
    // Chromium databases require their own profile for each running version.
    if (input.platform !== "win32") return destinationPath;
    const destinationState = path.join(destinationPath, "Local State");
    if (yield* inspect(destinationState)) return destinationPath;
    const fallbackProfiles =
      profileName === PACKAGED_PROFILE_NAME
        ? ["T3 Code (Alpha)", "t3code"]
        : [PACKAGED_PROFILE_NAME, "T3 Code (Alpha)", "t3code"];
    let sourceState: string | undefined;
    for (const candidate of fallbackProfiles) {
      const candidateState = path.join(input.appDataDirectory, candidate, "Local State");
      if (yield* inspect(candidateState)) {
        sourceState = candidateState;
        break;
      }
    }
    if (sourceState === undefined) return destinationPath;
    // Windows safeStorage keys live here. Copy only these preferences, never locked databases.
    const state = yield* fs
      .readFileString(sourceState)
      .pipe(
        Effect.mapError((cause) =>
          DesktopUserDataInitializationError.fromFileSystem(cause, "read", sourceState),
        ),
      );
    yield* fs
      .makeDirectory(destinationPath, { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          DesktopUserDataInitializationError.fromFileSystem(
            cause,
            "create-directory",
            destinationPath,
          ),
        ),
      );
    yield* fs.writeFileString(destinationState, state, { flag: "wx" }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
      Effect.mapError((cause) =>
        DesktopUserDataInitializationError.fromFileSystem(cause, "write", destinationState),
      ),
    );
    return destinationPath;
  },
);

const GPU_CACHE_DIRECTORIES = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
];

// Keyed on Electron, not Chromium: Electron patches ship Chromium backports under the same Chrome version.
export const clearStaleGpuCaches = Effect.fn("desktop.userData.clearStaleGpuCaches")(
  function* (input: { readonly userDataPath: string; readonly electronVersion: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const markerPath = path.join(input.userDataPath, "gpu-cache-electron-version");
    const cachedVersion = yield* fs.readFileString(markerPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (cachedVersion?.trim() === input.electronVersion) return;
    for (const name of GPU_CACHE_DIRECTORIES) {
      yield* fs.remove(path.join(input.userDataPath, name), { recursive: true, force: true });
    }
    yield* fs.makeDirectory(input.userDataPath, { recursive: true });
    yield* fs.writeFileString(markerPath, input.electronVersion);
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.logWarning("could not clear stale GPU caches", {
          userDataPath: input.userDataPath,
          electronVersion: input.electronVersion,
          error: error.message,
        }),
      ),
    ),
);
