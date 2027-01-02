import { describe, expect, it, vi } from "vite-plus/test";
import {
  buildSubscriptionUsageSnapshot,
  createWidgetRefresher,
  WIDGET_REFRESH_INTERVAL,
} from "./subscriptionUsageSnapshot.ts";
import {
  createWidgetPresenceTracker,
  installGatedSubscriptionUsageRefresh,
} from "./subscriptionUsageWidgetGate.ts";

function presentation(overrides: {
  driver: "codex" | "claudeAgent";
  checkedAt: string;
  remainingUsedPercent: number;
  resetsAt?: string;
  email?: string;
  displayName?: string;
}) {
  return {
    entry: { target: { label: "MacBook" } },
    serverConfig: {
      providers: [
        {
          driver: overrides.driver,
          enabled: true,
          installed: true,
          instanceId: `${overrides.driver}-1`,
          displayName: overrides.displayName,
          auth: { email: overrides.email },
          usageLimits: {
            checkedAt: overrides.checkedAt,
            windows: [
              {
                kind: "session",
                label: "Session",
                usedPercent: overrides.remainingUsedPercent,
                ...(overrides.resetsAt ? { resetsAt: overrides.resetsAt } : {}),
              },
            ],
          },
        },
      ],
    },
  };
}

describe("subscriptionUsageSnapshot", () => {
  it("redacts account email addresses into initials", () => {
    const checkedAt = "2026-12-01T10:00:00.000Z";
    const resetsAt = "2026-12-01T15:00:00.000Z";
    const snapshot = buildSubscriptionUsageSnapshot(
      new Map([
        [
          "env-1",
          presentation({
            driver: "claudeAgent",
            checkedAt,
            remainingUsedPercent: 30,
            resetsAt,
            email: "alice@example.com",
          }),
        ],
      ]) as never,
      "t3nitro://settings/usage?tab=limits",
    );

    expect(snapshot.providers).toHaveLength(1);
    const claude = snapshot.providers[0]!;
    expect(claude.name).toBe("Claude");
    expect(claude.windows[0]?.remaining).toBe(70);
    expect(claude.windows[0]?.accounts?.[0]?.name).toBe("AE");
    expect(JSON.stringify(snapshot)).not.toContain("alice@example.com");
  });

  it("reformats reset labels after the system time zone changes", () => {
    const previous = process.env.TZ;
    const originalZone = previous ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const checkedAt = "2026-12-01T10:00:00.000Z";
    const snapshotFor = (resetsAt: string, at = checkedAt) =>
      buildSubscriptionUsageSnapshot(
        new Map([
          [
            "env-1",
            presentation({
              driver: "claudeAgent",
              checkedAt: at,
              remainingUsedPercent: 30,
              resetsAt,
              email: "alice@example.com",
            }),
          ],
        ]) as never,
        "t3nitro://settings/usage?tab=limits",
      ).providers[0]!.windows[0]!;
    const expectedResetTime = (iso: string, timeZone: string) =>
      new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone,
      }).format(Date.parse(iso));
    const expectedTime = (iso: string, timeZone: string) =>
      new Intl.DateTimeFormat(undefined, {
        hour: "numeric",
        minute: "2-digit",
        timeZone,
      }).format(Date.parse(iso));
    const expectedWeekdayTime = (iso: string, timeZone: string) =>
      new Intl.DateTimeFormat(undefined, {
        weekday: "short",
        hour: "numeric",
        minute: "2-digit",
        timeZone,
      }).format(Date.parse(iso));
    const expectedMonthDay = (iso: string, timeZone: string) =>
      new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        timeZone,
      }).format(Date.parse(iso));
    const staleDateParts = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      timeZone: "America/Chicago",
    });
    const stalePart = (date: Date, type: "year" | "month" | "day") =>
      Number(staleDateParts.formatToParts(date).find((part) => part.type === type)?.value);
    const sameDayReset = "2026-12-01T15:00:00.000Z";
    const weekdayReset = "2026-12-03T15:00:00.000Z";
    const monthDayReset = "2026-12-20T06:30:00.000Z";
    const boundaryCheckedAt = "2026-12-01T05:00:00.000Z";
    const boundaryReset = "2026-12-01T07:00:00.000Z";
    try {
      process.env.TZ = "America/Chicago";
      expect(snapshotFor(sameDayReset).reset).toBe(
        `Next reset ${expectedResetTime(sameDayReset, "America/Chicago")}`,
      );
      expect(snapshotFor(sameDayReset).accounts?.[0]?.reset).toBe(
        expectedTime(sameDayReset, "America/Chicago"),
      );
      expect(snapshotFor(weekdayReset).accounts?.[0]?.reset).toBe(
        expectedWeekdayTime(weekdayReset, "America/Chicago"),
      );
      expect(snapshotFor(monthDayReset).accounts?.[0]?.reset).toBe(
        expectedMonthDay(monthDayReset, "America/Chicago"),
      );
      expect(snapshotFor(boundaryReset, boundaryCheckedAt).accounts?.[0]?.reset).toBe(
        expectedWeekdayTime(boundaryReset, "America/Chicago"),
      );

      // Simulate Hermes keeping its cold-start Chicago offset after Intl moves to Los Angeles.
      process.env.TZ = "America/Los_Angeles";
      const yearSpy = vi.spyOn(Date.prototype, "getFullYear").mockImplementation(function (
        this: Date,
      ) {
        return stalePart(this, "year");
      });
      const monthSpy = vi.spyOn(Date.prototype, "getMonth").mockImplementation(function (
        this: Date,
      ) {
        return stalePart(this, "month") - 1;
      });
      const daySpy = vi.spyOn(Date.prototype, "getDate").mockImplementation(function (this: Date) {
        return stalePart(this, "day");
      });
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
        yearSpy.mockRestore();
        monthSpy.mockRestore();
        daySpy.mockRestore();
      }
      expect(laSameDay.reset).toBe(
        `Next reset ${expectedResetTime(sameDayReset, "America/Los_Angeles")}`,
      );
      expect(laSameDay.accounts?.[0]?.reset).toBe(
        expectedTime(sameDayReset, "America/Los_Angeles"),
      );
      expect(laWeekday.accounts?.[0]?.reset).toBe(
        expectedWeekdayTime(weekdayReset, "America/Los_Angeles"),
      );
      expect(laMonthDay.accounts?.[0]?.reset).toBe(
        expectedMonthDay(monthDayReset, "America/Los_Angeles"),
      );
      expect(laBoundary.accounts?.[0]?.reset).toBe(
        expectedTime(boundaryReset, "America/Los_Angeles"),
      );
    } finally {
      process.env.TZ = originalZone;
      if (previous === undefined) delete process.env.TZ;
    }
  });

  it("reads the time zone once per warm snapshot rebuild", () => {
    const checkedAt = "2026-12-01T10:00:00.000Z";
    const windows = [
      { kind: "session", label: "5h", usedPercent: 10, resetsAt: "2026-12-01T15:00:00.000Z" },
      { kind: "weekly", label: "7d", usedPercent: 20, resetsAt: "2026-12-03T15:00:00.000Z" },
      { kind: "other", label: "Opus", usedPercent: 30, resetsAt: "2026-12-04T15:00:00.000Z" },
      { kind: "other", label: "Sonnet", usedPercent: 40, resetsAt: "2026-12-05T15:00:00.000Z" },
      { kind: "other", label: "Monthly", usedPercent: 50, resetsAt: "2026-12-20T06:30:00.000Z" },
    ];
    const makeProvider = (instanceId: string, email: string) => ({
      driver: "claudeAgent" as const,
      enabled: true,
      installed: true,
      instanceId,
      auth: { email },
      usageLimits: { checkedAt, windows },
    });
    const presentations = new Map([
      [
        "env-1",
        {
          entry: { target: { label: "MacBook" } },
          serverConfig: {
            providers: [
              makeProvider("claude-1", "alice@example.com"),
              makeProvider("claude-2", "bob@example.com"),
            ],
          },
        },
      ],
    ]) as never;

    buildSubscriptionUsageSnapshot(presentations, "t3nitro://settings/usage?tab=limits");

    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    let constructions = 0;
    const CountingDateTimeFormat = new Proxy(OriginalDateTimeFormat, {
      construct(target, args, newTarget) {
        constructions += 1;
        return Reflect.construct(target, args, newTarget);
      },
      apply(target, thisArg, args) {
        constructions += 1;
        return Reflect.apply(target, thisArg, args);
      },
    });
    const descriptor = Object.getOwnPropertyDescriptor(Intl, "DateTimeFormat");
    Object.defineProperty(Intl, "DateTimeFormat", {
      value: CountingDateTimeFormat,
      configurable: true,
      writable: true,
    });
    try {
      buildSubscriptionUsageSnapshot(presentations, "t3nitro://settings/usage?tab=limits");
    } finally {
      if (descriptor) Object.defineProperty(Intl, "DateTimeFormat", descriptor);
    }
    expect(constructions).toBe(1);
  });

  it("throttles refreshes per environment by WIDGET_REFRESH_INTERVAL", async () => {
    const refresh = vi.fn(async (_id: string) => undefined);
    const run = createWidgetRefresher(refresh);

    await run(["env-1"], 1_000);
    await run(["env-1"], 1_000 + WIDGET_REFRESH_INTERVAL - 1);
    expect(refresh).toHaveBeenCalledTimes(1);

    await run(["env-1"], 1_000 + WIDGET_REFRESH_INTERVAL);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("installGatedSubscriptionUsageRefresh", () => {
  it("refreshes quotas only while a usage widget is installed, checking again on each return", async () => {
    vi.useFakeTimers();
    try {
      let installed = false;
      let active = true;
      let notifyAppState = () => {};
      const refreshEnvironment = vi.fn(async (_id: string) => undefined);
      const stop = installGatedSubscriptionUsageRefresh({
        isAppActive: () => active,
        isCatalogReady: () => true,
        getRefreshableEnvironments: () => ["env"],
        refreshEnvironment,
        subscribeCatalog: () => () => {},
        subscribeEnvironments: () => () => {},
        subscribeAppState: (onChange) => {
          notifyAppState = onChange;
          return () => {};
        },
        startInterval: (run) => {
          const timer = setInterval(run, WIDGET_REFRESH_INTERVAL);
          return () => clearInterval(timer);
        },
        widgetPresence: createWidgetPresenceTracker(async () => installed),
      });
      const setActive = async (next: boolean) => {
        active = next;
        notifyAppState();
        await vi.advanceTimersByTimeAsync(0);
      };

      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL * 3);
      expect(refreshEnvironment).toHaveBeenCalledTimes(0);

      // Added while the app was in the background: the return refreshes at once.
      await setActive(false);
      installed = true;
      await setActive(true);
      expect(refreshEnvironment).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL);
      expect(refreshEnvironment).toHaveBeenCalledTimes(2);

      // Removed, then added again within the cooldown of the last refresh: it still refreshes.
      await setActive(false);
      installed = false;
      await setActive(true);
      await setActive(false);
      installed = true;
      await setActive(true);
      expect(refreshEnvironment).toHaveBeenCalledTimes(3);

      // Removed in the background: the return and the interval refresh nothing.
      await setActive(false);
      installed = false;
      await setActive(true);
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL * 3);
      expect(refreshEnvironment).toHaveBeenCalledTimes(3);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
