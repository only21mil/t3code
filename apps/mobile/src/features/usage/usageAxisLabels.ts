import { clockOptions, getClockFormat } from "@t3tools/client-runtime/clock-format";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { formatDayShort, formatHourInWindow, formatHourShort } from "@t3tools/shared/usageFormat";

import { DEFAULT_LOCALE } from "../../i18n/locales";

const HOUR_MS = 60 * 60 * 1000;

/** Month name in the UI language; English keeps the shared formatter's output. */
export function usageAxisDayLabel(day: string, locale: string): string {
  if (locale === DEFAULT_LOCALE) return formatDayShort(day);
  const [year, month, dayOfMonth] = day.split("-").map((part) => Number(part));
  if (year === undefined || month === undefined || dayOfMonth === undefined) return day;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(Date.UTC(year, month - 1, dayOfMonth));
}

/** Hour in the UI language, with the zone name on a repeated fall-back hour like the shared one. */
export function usageAxisHourLabel(
  hourStart: string,
  locale: string,
  timeZone?: string,
  format: TimestampFormat = getClockFormat(),
  hours?: readonly string[],
): string {
  if (locale === DEFAULT_LOCALE) {
    return hours === undefined
      ? formatHourShort(hourStart, timeZone, format !== "24-hour")
      : formatHourInWindow(hourStart, hours, timeZone, format !== "24-hour");
  }
  const zone = timeZone === undefined ? {} : { timeZone };
  const wallHourFormat = new Intl.DateTimeFormat("en-CA", {
    ...zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const formatSingle = (hour: string, withDate: boolean): string => {
    const instant = new Date(hour);
    if (Number.isNaN(instant.getTime())) return hour;
    const wallHour = wallHourFormat.format(instant);
    const isRepeatedHour = [-HOUR_MS, HOUR_MS].some(
      (offset) => wallHourFormat.format(new Date(instant.getTime() + offset)) === wallHour,
    );
    return new Intl.DateTimeFormat(locale, {
      ...zone,
      ...(withDate ? { month: "short" as const, day: "numeric" as const } : {}),
      hour: "numeric",
      ...clockOptions(format),
      ...(isRepeatedHour ? { timeZoneName: "short" as const } : {}),
    }).format(instant);
  };
  const first = hours?.[0];
  const last = hours?.at(-1);
  const endsCollide =
    first !== undefined &&
    last !== undefined &&
    first !== last &&
    formatSingle(first, false) === formatSingle(last, false);
  return formatSingle(hourStart, endsCollide && (hourStart === first || hourStart === last));
}
