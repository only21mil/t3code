import { localDayTick } from "@t3tools/client-runtime/clock";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../timestampFormat";

/** An instant in the viewer's current day; re-renders only when that day or the time zone changes. */
export function useLocalDay(): number {
  return useSyncExternalStore(
    localDayTick.subscribe,
    localDayTick.getSnapshot,
    localDayTick.getSnapshot,
  );
}

/** A message's time and its tooltip. Snapshots, so the compiler cannot keep yesterday's text. */
export function useMessageTime(isoDate: string, timestampFormat: TimestampFormat) {
  const m = useMessages();
  const readTime = () => formatDayAwareTimestamp(isoDate, timestampFormat, undefined, undefined, m);
  const readTooltip = () => formatChatTimestampTooltip(isoDate, timestampFormat, m);
  return {
    time: useSyncExternalStore(localDayTick.subscribe, readTime, readTime),
    tooltip: useSyncExternalStore(localDayTick.subscribe, readTooltip, readTooltip),
  };
}
