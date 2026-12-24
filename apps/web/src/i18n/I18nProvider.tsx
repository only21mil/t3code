import { GTProvider } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { resolveNumberLocale } from "./locales";
import { getFormattingLocale, subscribeI18n } from "./runtime";

const hostNumberLocale =
  typeof window === "undefined" ? undefined : window.desktopBridge?.getSystemNumberLocale?.();

export function useFormattingLocale(): string | undefined {
  return useSyncExternalStore(subscribeI18n, getFormattingLocale);
}

export function useNumberLocale(): string | undefined {
  const language = useClientSettings((settings) => settings.language);
  return resolveNumberLocale(language, hostNumberLocale);
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  return <GTProvider>{children}</GTProvider>;
}
