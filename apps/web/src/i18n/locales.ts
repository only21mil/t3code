import { resolveLocale } from "@t3tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

const isEnglish = (tag: string) => /^en(?:-|$)/i.test(tag);

export function resolveWebLocaleSelection(
  language: string,
  browserLocales: ReadonlyArray<string>,
  // Packaged desktop pins `navigator.languages` to en-US; the OS list matches the native menus.
  systemLocales: ReadonlyArray<string> = [],
) {
  const catalogLocale = resolveLocale(
    language,
    systemLocales.length > 0 ? systemLocales : browserLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  // Undefined formats with the host locale: "system", and English over a regional English browser.
  const keepEnglishRegion = language === DEFAULT_LOCALE && isEnglish(browserLocales[0] ?? "");
  const formattingLocale = language === catalogLocale && !keepEnglishRegion ? language : undefined;
  return { catalogLocale, formattingLocale };
}

/** A locale tag the desktop app read from the OS, or undefined when Intl would reject it. */
export function resolveHostLocale(systemLocale: string | null | undefined): string | undefined {
  const tag = systemLocale?.trim();
  if (!tag) return undefined;

  try {
    // Reject structurally invalid tags; let ICU fall back for valid tags it lacks data for.
    Intl.DateTimeFormat.supportedLocalesOf([tag]);
    return tag;
  } catch {
    return undefined;
  }
}

/**
 * The locale number fields read and show: the computer's region, not the chosen language, since a
 * Swiss computer set to German writes 1.5. Undefined, for English and in a browser, keeps the
 * page's own default, which packaged desktop pins to en-US.
 */
export function resolveNumberLocale(
  language: string,
  hostNumberLocale: string | null | undefined,
): string | undefined {
  return isEnglish(language) ? undefined : resolveHostLocale(hostNumberLocale);
}
