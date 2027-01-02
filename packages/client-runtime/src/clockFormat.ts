// oxlint-disable effecttsgo/global-date -- Labels show wall-clock times through Intl.
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

export const TIMESTAMP_FORMAT_LABELS: Readonly<Record<TimestampFormat, string>> = {
  locale: msg("System default"),
  "12-hour": msg("12-hour"),
  "24-hour": msg("24-hour"),
};

let clockFormat: TimestampFormat = "locale";

/** Applies the client's Time format setting to every label `clockOptions` formats. */
export function setClockFormat(format: TimestampFormat): void {
  clockFormat = format;
}

export function getClockFormat(): TimestampFormat {
  return clockFormat;
}

/** The hour cycle to add to a time's Intl options; empty when the device's own clock decides. */
export function clockOptions(
  format: TimestampFormat = clockFormat,
): Pick<Intl.DateTimeFormatOptions, "hourCycle"> {
  return format === "locale" ? {} : { hourCycle: format === "24-hour" ? "h23" : "h12" };
}

// toLocaleString builds a new ICU formatter per call, which is slow on Hermes.
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

// A formatter keeps the zone it was built in, and reading the zone builds one, so look once a second.
const ZONE_RECHECK_MS = 1_000;
let formattersZone = "";
let zoneCheckedAt = 0;

function dropFormattersOfAnotherZone(): void {
  const now = Date.now();
  if (Math.abs(now - zoneCheckedAt) < ZONE_RECHECK_MS) return;
  zoneCheckedAt = now;
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  if (timeZone === formattersZone) return;
  formattersZone = timeZone;
  dateTimeFormatters.clear();
}

function formatWithClock(
  iso: string,
  year: "numeric" | undefined,
  format: TimestampFormat,
): string {
  dropFormattersOfAnotherZone();
  const key = `${format}:${year ?? ""}`;
  let formatter = dateTimeFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(undefined, {
      ...(year === undefined ? {} : { year }),
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...clockOptions(format),
    });
    dateTimeFormatters.set(key, formatter);
  }
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : formatter.format(at);
}

/**
 * "Dec 24, 2026, 3:00 PM". A component that stays mounted while the setting changes passes the
 * format it subscribes to, or the React Compiler keeps the old label.
 */
export const formatDateAndTime = (iso: string, format: TimestampFormat = clockFormat): string =>
  formatWithClock(iso, "numeric", format);

/** "Dec 24, 3:00 PM" */
export const formatShortDateAndTime = (
  iso: string,
  format: TimestampFormat = clockFormat,
): string => formatWithClock(iso, undefined, format);

export interface ZonedClockFormatter {
  readonly clockLabel: (at: number, from: number) => string;
  readonly dateTime: (at: number) => string;
}

let zonedFormattersZone = "";
let zonedFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Cached Intl formatters pinned to the currently reported time zone.
 * Call once per snapshot rebuild so the zone is resolved once instead of per label.
 * Hermes keeps Date's cold-start offset (react/react-native#59131), so day checks
 * and formatting both pass `timeZone` explicitly.
 */
export function createZonedClockFormatter(): ZonedClockFormatter {
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  if (timeZone !== zonedFormattersZone) {
    zonedFormattersZone = timeZone;
    zonedFormatters = new Map();
  }
  const cache = zonedFormatters;
  const get = (key: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => {
    let formatter = cache.get(key);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(undefined, { ...options, timeZone });
      cache.set(key, formatter);
    }
    return formatter;
  };
  return {
    clockLabel(at, from) {
      const day = get("day", { year: "numeric", month: "numeric", day: "numeric" });
      if (day.format(at) === day.format(from)) {
        return get("time", { hour: "numeric", minute: "2-digit" }).format(at);
      }
      if (at - from < 6 * 86_400_000) {
        return get("weekdayTime", {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        }).format(at);
      }
      return get("monthDay", { month: "short", day: "numeric" }).format(at);
    },
    dateTime(at) {
      return get("dateTime", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(at);
    },
  };
}
