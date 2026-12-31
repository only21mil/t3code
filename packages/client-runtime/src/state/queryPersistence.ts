import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_MEMORY_QUERY_ENTRIES = 400;

export class EnvironmentQueryStore extends Context.Reference<{
  readonly load: (
    environmentId: EnvironmentId,
    key: string,
  ) => Effect.Effect<Option.Option<string>>;
  readonly save: (
    environmentId: EnvironmentId,
    key: string,
    payload: string,
  ) => Effect.Effect<void>;
} | null>("@t3tools/client-runtime/EnvironmentQueryStore", {
  defaultValue: () => null,
}) {}

export interface QueryPersistence<A> {
  readonly load: (environmentId: EnvironmentId, key: string) => Effect.Effect<Option.Option<A>>;
  readonly save: (environmentId: EnvironmentId, key: string, value: A) => Effect.Effect<void>;
}

export function persistQuery<A, I>(schema: Schema.Codec<A, I>): QueryPersistence<A> {
  const codec = Schema.fromJsonString(Schema.toCodecJson(schema));
  return {
    load: Effect.fn("queryPersistence.load")(function* (environmentId, key) {
      const store = yield* EnvironmentQueryStore;
      if (store === null) return Option.none<A>();
      const stored = yield* store.load(environmentId, key);
      if (Option.isNone(stored)) return Option.none<A>();
      return yield* Schema.decodeEffect(codec)(stored.value).pipe(
        Effect.asSome,
        Effect.catch(() => Effect.succeedNone),
      );
    }),
    save: Effect.fn("queryPersistence.save")(
      function* (environmentId, key, value) {
        const store = yield* EnvironmentQueryStore;
        if (store === null) return;
        const payload = yield* Schema.encodeEffect(codec)(value);
        yield* store.save(environmentId, key, payload);
      },
      Effect.catch(() => Effect.logWarning("Offline query cache save failed")),
    ),
  };
}

/** Two independent 32-bit hashes so long JSON query keys map to short, safe filenames. */
export function hashQueryKey(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = ((h2 << 5) + h2 + code) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

const queryCachePath = (environmentId: EnvironmentId, key: string) =>
  `${encodeURIComponent(environmentId)}/queries/${hashQueryKey(key)}.json`;

const queryCacheDirectoryPath = (environmentId: EnvironmentId) =>
  `${encodeURIComponent(environmentId)}/queries`;

const StoredQueryEntry = Schema.Struct({
  key: Schema.String,
  payload: Schema.String,
});
const decodeStoredQueryEntry = Schema.decodeUnknownOption(Schema.fromJsonString(StoredQueryEntry));
const encodeStoredQueryEntry = Schema.encodeSync(Schema.fromJsonString(StoredQueryEntry));

export interface QueryStoreBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly waitUntilIdle?: Effect.Effect<void>;
  readonly maxEntries?: number;
}

/**
 * Memory + disk backing for EnvironmentQueryStore. Memory hits serve tab switches and
 * back-navigation immediately while disk files survive cold restarts.
 */
export function createEnvironmentQueryStore(backend: QueryStoreBackend) {
  const maxEntries = backend.maxEntries ?? MAX_MEMORY_QUERY_ENTRIES;
  const memory = new Map<string, string>();
  const memoryVersions = new Map<string, number>();
  const generations = new Map<EnvironmentId, number>();
  const clears = new Map<EnvironmentId, Promise<void>>();
  const operations = new Map<EnvironmentId, Promise<void>>();
  const pendingSaves = new Map<string, symbol>();
  let nextMemoryVersion = 0;

  const cacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}\0${key}`;
  const remember = (fullKey: string, payload: string) => {
    memory.delete(fullKey);
    memory.set(fullKey, payload);
    memoryVersions.set(fullKey, ++nextMemoryVersion);
    if (memory.size > maxEntries) {
      const oldest = memory.keys().next().value;
      if (oldest !== undefined) memory.delete(oldest);
    }
  };

  const clearEnvironment = (
    environmentId: EnvironmentId,
    removeEnvironment?: () => Promise<void>,
  ) => {
    generations.set(environmentId, (generations.get(environmentId) ?? 0) + 1);
    const prefix = `${environmentId}\0`;
    for (const key of memory.keys()) {
      if (key.startsWith(prefix)) memory.delete(key);
    }

    const previous = operations.get(environmentId) ?? Promise.resolve();
    const clear = previous
      .catch(() => undefined)
      .then(async () => {
        await backend.removeFiles(queryCacheDirectoryPath(environmentId));
        await removeEnvironment?.();
      });
    operations.set(environmentId, clear);
    clears.set(environmentId, clear);
    void clear.then(
      () => {
        if (clears.get(environmentId) === clear) clears.delete(environmentId);
      },
      () => {
        if (clears.get(environmentId) === clear) clears.delete(environmentId);
      },
    );
    return clear;
  };

  const store = {
    load: Effect.fn("EnvironmentQueryStore.load")(function* (
      environmentId: EnvironmentId,
      key: string,
    ) {
      const fullKey = cacheKey(environmentId, key);
      const cached = memory.get(fullKey);
      if (cached !== undefined) {
        remember(fullKey, cached);
        return Option.some(cached);
      }
      const clear = clears.get(environmentId);
      if (clear !== undefined) {
        yield* Effect.promise(() => clear);
        const current = memory.get(fullKey);
        return current === undefined ? Option.none<string>() : Option.some(current);
      }
      const generation = generations.get(environmentId) ?? 0;
      const memoryVersion = memoryVersions.get(fullKey) ?? 0;
      const raw = yield* Effect.tryPromise({
        try: () => backend.readFile(queryCachePath(environmentId, key)),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (raw === undefined) return Option.none<string>();
      const decoded = decodeStoredQueryEntry(raw);
      if (Option.isNone(decoded) || decoded.value.key !== key) return Option.none<string>();
      if ((generations.get(environmentId) ?? 0) !== generation) return Option.none<string>();
      if ((memoryVersions.get(fullKey) ?? 0) !== memoryVersion || pendingSaves.has(fullKey)) {
        const current = memory.get(fullKey);
        return current === undefined ? Option.none<string>() : Option.some(current);
      }
      remember(fullKey, decoded.value.payload);
      return Option.some(decoded.value.payload);
    }),
    save: Effect.fn("EnvironmentQueryStore.save")(function* (
      environmentId: EnvironmentId,
      key: string,
      payload: string,
    ) {
      const fullKey = cacheKey(environmentId, key);
      const generation = generations.get(environmentId) ?? 0;
      const saveId = Symbol();
      remember(fullKey, payload);
      pendingSaves.set(fullKey, saveId);
      if (backend.waitUntilIdle !== undefined) yield* backend.waitUntilIdle;

      const previous = operations.get(environmentId) ?? Promise.resolve();
      const write = previous
        .catch(() => undefined)
        .then(async () => {
          if (
            (generations.get(environmentId) ?? 0) !== generation ||
            pendingSaves.get(fullKey) !== saveId
          ) {
            return;
          }
          await backend.writeFile(
            queryCachePath(environmentId, key),
            encodeStoredQueryEntry({ key, payload }),
          );
        });
      operations.set(environmentId, write);
      try {
        yield* Effect.promise(() => write);
      } finally {
        if (pendingSaves.get(fullKey) === saveId) pendingSaves.delete(fullKey);
        if (operations.get(environmentId) === write) operations.delete(environmentId);
      }
    }),
  };

  return { store, clearEnvironment };
}
