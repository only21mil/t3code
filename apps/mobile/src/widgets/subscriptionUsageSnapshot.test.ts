import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import {
  applyServerProviderCheckStamps,
  applyUsageLimitSourceCheckStamps,
  serverProviderCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it, vi } from "vite-plus/test";
import { buildSubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);
const window = {
  id: "session",
  kind: "session",
  label: "5 hours",
  usedPercent: 40,
  resetsAt: "2026-09-05T12:10:00.000Z",
} as const;
const limits = { checkedAt, windows: [window] };
const deepLink = "t3code-dev://settings/usage?tab=limits";
function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: limits,
    ...overrides,
  };
}
function presentations(providers: readonly ServerProvider[] = [provider()]) {
  return new Map([
    [
      EnvironmentId.make("env"),
      { entry: { target: { label: "Remote" } }, serverConfig: { providers } },
    ],
  ]);
}

describe("subscription widget snapshots", () => {
  it("uses provider data and its observation time without exposing account emails", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([provider({ displayName: "private@example.com" })]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers[0]).toMatchObject({
      name: "Codex",
      windows: [{ remaining: 60 }],
      expiresAt: now + 10 * 60_000,
    });
    expect(snapshot.url).toBe(deepLink);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
  });
  it("uses the freshest copy of an account across environments before pooling", () => {
    const input = presentations();
    input.set(EnvironmentId.make("other"), {
      entry: { target: { label: "Other" } },
      serverConfig: {
        providers: [
          provider({
            usageLimits: {
              checkedAt: new Date(now + 60_000).toISOString(),
              windows: [{ ...window, usedPercent: 80 }],
            },
          }),
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(input, deepLink);
    expect(snapshot.providers[0]?.detail).toBe("Subscription remaining");
    expect(snapshot.providers[0]?.windows[0]?.remaining).toBe(20);
  });
  it("extends widget expiry after unchanged polls via check-stamp deltas without resending catalogs", () => {
    const farReset = "2026-09-05T18:00:00.000Z";
    const models = Array.from({ length: 20 }, (_, index) => ({
      slug: `model-${index}`,
      name: `Model ${index}`,
      isCustom: false,
      capabilities: null,
    }));
    const initialProvider = provider({
      models,
      usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
    });
    const initialHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Team Hub",
      checkedAt,
      accounts: [
        {
          id: "claude-acc",
          driver: ProviderDriverKind.make("claudeAgent"),
          email: "claude@example.com",
          models: ["claude-sonnet"],
          usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
        },
      ],
    };

    const makePresentations = (
      providers: ReadonlyArray<ServerProvider>,
      usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) =>
      new Map([
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { providers, usageLimitSources },
          },
        ],
      ]);

    const before = buildSubscriptionUsageSnapshot(
      makePresentations([initialProvider], [initialHub]),
      deepLink,
    );
    expect(before.checkedAt).toBe(now);
    expect(before.providers.map((entry) => entry.expiresAt)).toEqual([
      now + 15 * 60_000,
      now + 15 * 60_000,
    ]);

    const tenMinutesLater = "2026-09-05T12:10:00.000Z";
    const tenMinutesLaterMs = Date.parse(tenMinutesLater);
    const providerStamps = serverProviderCheckStamps(
      [initialProvider],
      [
        {
          ...initialProvider,
          checkedAt: tenMinutesLater,
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: tenMinutesLater },
        },
      ],
    );
    const sourceStamps = usageLimitSourceCheckStamps(
      [initialHub],
      [
        {
          ...initialHub,
          checkedAt: tenMinutesLater,
          accounts: [
            {
              ...initialHub.accounts[0]!,
              usageLimits: { ...initialHub.accounts[0]!.usageLimits, checkedAt: tenMinutesLater },
            },
          ],
        },
      ],
    );

    const updatedProviders = applyServerProviderCheckStamps([initialProvider], providerStamps);
    const updatedSources = applyUsageLimitSourceCheckStamps([initialHub], sourceStamps);
    expect(updatedProviders[0]?.models).toBe(models);
    expect(updatedSources[0]?.accounts[0]?.models).toBe(initialHub.accounts[0]?.models);

    const after = buildSubscriptionUsageSnapshot(
      makePresentations(updatedProviders, updatedSources),
      deepLink,
    );
    expect(after.checkedAt).toBe(tenMinutesLaterMs);
    expect(after.providers.map((entry) => entry.expiresAt)).toEqual([
      tenMinutesLaterMs + 15 * 60_000,
      tenMinutesLaterMs + 15 * 60_000,
    ]);
  });

  it("formats reset labels in the live Intl time zone even when Date keeps a stale offset", () => {
    const previous = process.env.TZ;
    const originalZone = previous ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const snapshotFor = (resetsAt: string, at = "2026-12-01T10:00:00.000Z") =>
      buildSubscriptionUsageSnapshot(
        presentations([
          provider({
            usageLimits: {
              checkedAt: at,
              windows: [{ ...window, resetsAt }],
            },
          }),
        ]),
        deepLink,
      ).providers[0]!.windows[0]!;
    const format = (iso: string, timeZone: string, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(undefined, { ...options, timeZone }).format(Date.parse(iso));
    const staleDate = new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "America/Chicago",
    });
    const staleFormat = (
      date: Date,
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) => new Intl.DateTimeFormat(locales, { ...options, timeZone: "America/Chicago" }).format(date);
    const sameDayReset = "2026-12-01T15:00:00.000Z";
    const weekdayReset = "2026-12-03T15:00:00.000Z";
    const monthDayReset = "2026-12-20T06:30:00.000Z";
    const boundaryCheckedAt = "2026-12-01T05:00:00.000Z";
    const boundaryReset = "2026-12-01T07:00:00.000Z";
    try {
      process.env.TZ = "America/Chicago";
      expect(snapshotFor(sameDayReset).reset).toBe(
        `Next reset ${format(sameDayReset, "America/Chicago", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`,
      );
      expect(snapshotFor(sameDayReset).accounts?.[0]?.reset).toBe(
        format(sameDayReset, "America/Chicago", { hour: "numeric", minute: "2-digit" }),
      );
      expect(snapshotFor(boundaryReset, boundaryCheckedAt).accounts?.[0]?.reset).toBe(
        format(boundaryReset, "America/Chicago", {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        }),
      );

      // Simulate Hermes keeping its cold-start Chicago offset after Intl moves to Los Angeles.
      process.env.TZ = "America/Los_Angeles";
      const toDateStringSpy = vi.spyOn(Date.prototype, "toDateString").mockImplementation(function (
        this: Date,
      ) {
        return staleDate.format(this);
      });
      const toLocaleTimeStringSpy = vi
        .spyOn(Date.prototype, "toLocaleTimeString")
        .mockImplementation(function (this: Date, locales, options) {
          return staleFormat(this, locales, options);
        });
      const toLocaleStringSpy = vi
        .spyOn(Date.prototype, "toLocaleString")
        .mockImplementation(function (this: Date, locales, options) {
          return staleFormat(this, locales, options);
        });
      const offsetSpy = vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(360);
      let laSameDay;
      let laWeekday;
      let laMonthDay;
      let laBoundary;
      try {
        laSameDay = snapshotFor(sameDayReset);
        laWeekday = snapshotFor(weekdayReset);
        laMonthDay = snapshotFor(monthDayReset);
        laBoundary = snapshotFor(boundaryReset, boundaryCheckedAt);
      } finally {
        toDateStringSpy.mockRestore();
        toLocaleTimeStringSpy.mockRestore();
        toLocaleStringSpy.mockRestore();
        offsetSpy.mockRestore();
      }
      expect(laSameDay.reset).toBe(
        `Next reset ${format(sameDayReset, "America/Los_Angeles", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`,
      );
      expect(laSameDay.accounts?.[0]?.reset).toBe(
        format(sameDayReset, "America/Los_Angeles", { hour: "numeric", minute: "2-digit" }),
      );
      expect(laWeekday.accounts?.[0]?.reset).toBe(
        format(weekdayReset, "America/Los_Angeles", {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        }),
      );
      expect(laMonthDay.accounts?.[0]?.reset).toBe(
        format(monthDayReset, "America/Los_Angeles", { month: "short", day: "numeric" }),
      );
      expect(laBoundary.accounts?.[0]?.reset).toBe(
        format(boundaryReset, "America/Los_Angeles", { hour: "numeric", minute: "2-digit" }),
      );
    } finally {
      process.env.TZ = originalZone;
      if (previous === undefined) delete process.env.TZ;
    }
  });
});
