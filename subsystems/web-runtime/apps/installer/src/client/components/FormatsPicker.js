// The installer's regional formats: dates, numbers, currency and units follow
// the country of the chosen time zone in the chosen language (en + Asia/Kolkata -> en_IN) until
// the person picks formats themselves; then they are never changed for them. The shared picker and
// rules are OsRegionFormats ("@appmage/app-sdk/region-formats"); this adds the installer's ids and
// words. appmage-installerd writes the choice as LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT
// and LC_PAPER next to LANG.
import { renderFormatsPicker, attachFormatsPicker, formatsLocaleFor, countryForZone, formatsPlace, parseFormatsLocale } from "@appmage/app-sdk/region-formats";
import { cachedTimezoneTable } from "@appmage/app-sdk/timezone-picker";
import { t } from "./i18n.js";

export { formatsPlace };

/** The country the formats follow: where the lookup put this computer when that is the chosen zone, else the zone's country. */
export function formatsCountry(app) {
  const zone = app.profile.timezone;
  if (app.geo?.countryCode && app.geo.timezone === zone) return app.geo.countryCode;
  return countryForZone(zone, cachedTimezoneTable());
}

/**
 * Until the person picks formats (app.formatsChosen), profile.formats follows the language and the
 * time zone's country, using only locales this system has (app.formatLocales). Sets
 * app.formatsFallback to the wanted country when its formats are not available. Returns true when
 * profile.formats changed.
 */
export function suggestInstallerFormats(app) {
  if (app.formatsChosen) return false;
  const result = formatsLocaleFor({ language: app.profile.language, country: formatsCountry(app), available: app.formatLocales || null });
  const changed = app.profile.formats !== result.locale;
  app.profile.formats = result.locale;
  app.formatsFallback = result.exact ? "" : result.wanted;
  return changed;
}

/** Formats are "Suggested" only while they follow a time zone: with none set yet they are simply
 *  the language's own. */
export function formatsSuggested(app) { return !app.formatsChosen && Boolean(app.profile.timezone); }

/** "Formats for Japan aren't available in English. Using United States." or "". */
export function formatsNote(app) {
  if (!app.formatsFallback || app.formatsChosen) return "";
  let country = app.formatsFallback;
  try { country = new Intl.DisplayNames([globalThis.document?.documentElement?.lang || "en", "en"], { type: "region" }).of(country) || country; } catch { /* the code */ }
  return t("Formats for {country} aren't available in this language. Using {place}.", { country, place: formatsPlace(app.profile.formats) });
}

/** The formats field of the Language, region and time page: a select-like button with the place
 *  and a sample that opens the search in place (as in Settings › Language & Region). */
export function renderInstallerFormatsPicker(app, { labelledBy = "" } = {}) {
  return renderFormatsPicker(app.profile.formats, {
    idPrefix: "installer-formats", name: "formats", popup: true, field: true, labelledBy, suggested: formatsSuggested(app),
    note: formatsNote(app), className: "installer-region-picker", summaryClass: "installer-timezone-current", t,
  });
}

/** Wire the picker; onChange(locale) runs in the same event as the click or Enter that chose it. */
export function attachInstallerFormatsEvents(root, onChange, app) {
  const suggestion = formatsLocaleFor({ language: app.profile.language, country: formatsCountry(app), available: app.formatLocales || null }).locale;
  return attachFormatsPicker(root, { onChange, t, available: app.formatLocales || [app.profile.formats], suggestion, language: parseFormatsLocale(app.profile.language)?.language || "" });
}
