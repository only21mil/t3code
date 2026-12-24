import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { makeWindow } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { currentUsageWindow, refreshUsage, refreshUsageLimits, shownUsage } from "./usage.ts";

const input = {
  sinceDay: UsageDay.make("2026-09-05"),
  untilDay: UsageDay.make("2026-09-05"),
  timeZone: "UTC",
};
const pricing = { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 };
const summary: UsageSummary = {
  ...input,
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-05T12:00:00Z",
  buckets: [],
  sources: [],
  pricing,
  scanDurationMs: 1,
};
const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function harness(ids = ["a"], modelFilters: Record<string, UsageModelFilter> = {}) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const environments = ids.map((id) => {
    const environmentId = EnvironmentId.make(id);
    const rates = Promise.withResolvers<
      AsyncResult.Success<typeof pricing> | AsyncResult.Failure<never, Error>
    >();
    const scan = Promise.withResolvers<UsageSummary>();
    const scanStarted = Promise.withResolvers<void>();
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(() => {
        scanStarted.resolve();
        return scan.promise;
      }),
    );
    return { environmentId, rates, scan, scanStarted, presentation, query };
  });
  function get(environmentId: EnvironmentId) {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) throw new Error(`Unknown environment: ${environmentId}`);
    return environment;
  }
  const requested: { environmentId: EnvironmentId; input: UsageSummaryInput }[] = [];
  const options = {
    registry,
    environmentIds: environments.map((entry) => entry.environmentId),
    input,
    server: {
      usageSummary: (target: { environmentId: EnvironmentId; input: UsageSummaryInput }) => {
        requested.push(target);
        return get(target.environmentId).query;
      },
      holdUsageSummary: (_registry, _target, run) => run(() => {}),
      usageModelFilterAtom: (environmentId: EnvironmentId) =>
        Atom.make<UsageModelFilter | undefined>(modelFilters[environmentId]),
      refreshUsageRates: {
        label: "test:rates",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        run: (
          _registry: AtomRegistry.AtomRegistry,
          { environmentId }: { environmentId: EnvironmentId },
        ) =>
          Effect.promise(() => get(environmentId).rates.promise).pipe(
            Effect.flatMap((result) =>
              AsyncResult.isSuccess(result)
                ? Effect.succeed(result.value)
                : Effect.failCause(result.cause),
            ),
          ),
      },
    },
    presentations: {
      presentationAtom: (environmentId: EnvironmentId) => get(environmentId).presentation,
    },
  } satisfies Parameters<typeof refreshUsage>[0];
  return { registry, environments, requested, refresh: () => refreshUsage(options) };
}

describe("manual usage refresh", () => {
  it.each(["success"])("waits for the rescan after a pricing %s", async (result) => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    expect(finished).toBe(false);
    entry.rates.resolve(
      result === "success"
        ? AsyncResult.success(pricing)
        : AsyncResult.fail(new Error("Pricing offline")),
    );
    await entry.scanStarted.promise;
    expect(finished).toBe(false);
    entry.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("rescans each environment with its own configured model filter", async () => {
    const modelFilter = { include: [{ provider: "claude" as const, model: "orbit-1" }] };
    const { environments, requested, refresh } = harness(["filtered", "plain"], {
      filtered: modelFilter,
    });
    const refreshing = refresh();
    for (const entry of environments) {
      entry.rates.resolve(AsyncResult.success(pricing));
      entry.scan.resolve(summary);
    }
    await refreshing;
    expect(requested).toEqual([
      { environmentId: "filtered", input: { ...input, modelFilter } },
      { environmentId: "plain", input },
    ]);
  });
});

describe("returning to a chosen period", () => {
  it("moves the same period to now only when there is something newer to read", () => {
    const at = (time: string) => DateTime.toDateUtc(DateTime.makeUnsafe(time));
    const opened = at("2026-12-22T12:00:00Z");
    const nextDay = at("2026-12-23T12:00:00Z");
    const week = { days: 7, window: makeWindow(7, opened) };
    expect(currentUsageWindow(week, at("2026-12-22T12:30:00Z"))).toBe(week);
    expect(currentUsageWindow(week, nextDay)).toEqual({ days: 7, window: makeWindow(7, nextDay) });

    const past24Hours = { days: 1, window: makeWindow(1, opened, "hour") };
    expect(currentUsageWindow(past24Hours, at("2026-12-22T12:01:00Z"))).toBe(past24Hours);
    const later = at("2026-12-22T12:30:00Z");
    expect(currentUsageWindow(past24Hours, later)).toEqual({
      days: 1,
      window: makeWindow(1, later, "hour"),
    });
  });
});

describe("numbers shown while a period moves", () => {
  const at = (time: string) => DateTime.toDateUtc(DateTime.makeUnsafe(time));
  const day = at("2026-12-22T12:00:00Z");
  const nextDay = at("2026-12-23T12:00:00Z");
  // A waiting and a failed read look the same here: no environment has a summary.
  const usage = (
    window: UsageSummaryInput,
    answers: Record<string, UsageSummary | null>,
    hidden: readonly UsageProviderKind[] = [],
  ) => ({
    window,
    hidden: new Set(hidden),
    environments: Object.entries(answers).map(([id, answer]) => ({
      environmentId: EnvironmentId.make(id),
      summary: answer,
    })),
  });
  const month = usage(makeWindow(30, day), { a: summary, b: summary });

  it.each([
    ["30 days", month, makeWindow(30, nextDay)],
    [
      "24 hours",
      usage(makeWindow(1, day, "hour"), { a: summary, b: summary }),
      makeWindow(1, nextDay, "hour"),
    ],
  ])("keeps the last answer and its dates until the moved %s answers", (_, last, moved) => {
    expect(shownUsage(last, usage(moved, { a: null, b: null }))).toBe(last);
    // One new answer replaces everything, so no total mixes two periods.
    const partial = usage(moved, { a: summary, b: null });
    expect(shownUsage(last, partial)).toBe(partial);
  });

  it.each([
    ["period", usage(makeWindow(7, nextDay), { a: null, b: null })],
    ["24 hours", usage(makeWindow(1, nextDay, "hour"), { a: null, b: null })],
    ["environment", usage(makeWindow(30, nextDay), { a: null })],
    ["hidden agent", usage(makeWindow(30, nextDay), { a: null, b: null }, ["codex"])],
  ])("never shows the last answer for another %s", (_, asked) => {
    expect(shownUsage(month, asked)).toBe(asked);
  });
});

describe("limits refresh cooldown", () => {
  it("runs a manual refresh after an automatic one and shares it with later refreshes", async () => {
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const manual = refreshUsageLimits(id, newCheck);
    const otherManual = vi.fn(async () => "other limits");
    const joined = refreshUsageLimits(id, otherManual);
    expect(await refreshUsageLimits(id, newCheck, true)).toBeUndefined();
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await manual).toBe("new limits");
    expect(await joined).toBe("new limits");
    expect(newCheck).toHaveBeenCalledTimes(1);
    expect(otherManual).not.toHaveBeenCalled();
  });
});
