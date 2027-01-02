import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { persistPullRequestStats } from "./pullRequestStatsPersistence.ts";
import { EnvironmentQueryStore, persistQuery } from "./queryPersistence.ts";
import { queryPersistenceKey } from "./runtime.ts";

const env = EnvironmentId.make("one");
const persisted = persistQuery(Schema.Struct({ title: Schema.String }));

function store(records = new Map<string, string>()) {
  return {
    load: (environmentId: EnvironmentId, key: string) =>
      Effect.sync(() => Option.fromUndefinedOr(records.get(`${environmentId}:${key}`))),
    save: (environmentId: EnvironmentId, key: string, payload: string) =>
      Effect.sync(() => {
        records.set(`${environmentId}:${key}`, payload);
      }),
  };
}

describe("query persistence", () => {
  it.effect("ignores corrupt or incompatible records", () =>
    Effect.gen(function* () {
      expect(yield* persisted.load(env, "broken")).toEqual(Option.none());
      expect(yield* persisted.load(env, "incompatible")).toEqual(Option.none());
    }).pipe(
      Effect.provideService(
        EnvironmentQueryStore,
        store(
          new Map([
            ["one:broken", "not json"],
            ["one:incompatible", '{"title":42}'],
          ]),
        ),
      ),
    ),
  );
  it.effect("persists pull request stats when repository casing differs", () => {
    const records = new Map<string, string>();
    return Effect.gen(function* () {
      const persistence = persistPullRequestStats();
      const projectId = ProjectId.make("project-1");
      const key = queryPersistenceKey("environment-data:pull-requests:list-stats", {
        refs: [{ projectId, host: "GitHub.com", repository: "org/repo", number: 7 }],
      });
      const matchingStat = {
        projectId,
        host: "github.com",
        repository: "Org/Repo",
        number: 7,
        additions: 12,
        deletions: 3,
      };
      const otherRepoStat = {
        projectId,
        host: "github.com",
        repository: "org/other",
        number: 7,
        additions: 1,
        deletions: 1,
      };
      yield* persistence.save(env, key, { stats: [matchingStat, otherRepoStat] });
      expect(records.size).toBe(1);
      expect(yield* persistence.load(env, key)).toEqual(Option.some({ stats: [matchingStat] }));
    }).pipe(Effect.provideService(EnvironmentQueryStore, store(records)));
  });
});
