import { localDayTick } from "@t3tools/client-runtime/clock";
import { describe, expect, it, vi } from "vite-plus/test";

import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "./timestampFormat";

describe("timestamps in an explicit time zone", () => {
  // 23:00 UTC on July 1 is 7 PM on July 1 in New York, whatever the host zone.
  const now = Date.parse("2026-07-01T23:00:00.000Z");
  const zone = "America/New_York";

  it("picks relative days from the calendar in that zone", () => {
    expect(formatUpcomingTimestamp("2026-07-02T00:30:00.000Z", "12-hour", now, zone)).not.toMatch(
      /tomorrow/,
    );
    expect(formatUpcomingTimestamp("2026-07-02T05:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^tomorrow at /,
    );
    expect(formatDayAwareTimestamp("2026-07-01T03:30:00.000Z", "12-hour", now, zone)).toMatch(
      /^yesterday at /,
    );
  });
});

describe("localDayTick", () => {
  it("notifies once for a new local day or time zone, and never on the minutes between", () => {
    vi.stubEnv("TZ", "America/New_York");
    // 11 PM on December 23 in New York.
    vi.useFakeTimers({ now: Date.parse("2026-12-24T04:00:00.000Z") });
    const listener = vi.fn();
    const unsubscribe = localDayTick.subscribe(listener);
    try {
      vi.advanceTimersByTime(59 * 60_000);
      expect(listener).toHaveBeenCalledTimes(0);
      vi.advanceTimersByTime(60_000);
      expect(listener).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60 * 60_000);
      expect(listener).toHaveBeenCalledTimes(1);

      // Same calendar date in Chicago, but every clock time reads differently.
      vi.stubEnv("TZ", "America/Chicago");
      vi.advanceTimersByTime(60_000);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});
