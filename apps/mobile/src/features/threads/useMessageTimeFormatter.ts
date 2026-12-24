import { requireNativeModule } from "expo";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { localDayTick } from "@t3tools/client-runtime/clock";
import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";
import { useFormattingLocale } from "../../i18n/formattingLocale";

function systemUses24HourClock() {
  if (Platform.OS !== "android") return undefined;
  return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
}

export function useMessageTimeFormatter() {
  const locale = useFormattingLocale();
  const [is24Hour, setIs24Hour] = useState(systemUses24HourClock);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the native clock preference when Android returns to the foreground.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setIs24Hour(systemUses24HourClock());
    });
    return () => subscription.remove();
  }, []);
  const dayMs = useSyncExternalStore(localDayTick.subscribe, localDayTick.getSnapshot);
  // The feed redraws its cached rows when this function changes, so each day gets a new one.
  return useMemo(() => {
    const format = createMessageTimeFormatter(is24Hour, locale);
    return (input: string) => format(input, Math.max(dayMs, Date.now()));
  }, [is24Hour, locale, dayMs]);
}
