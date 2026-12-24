// The person's language setting is often a short UI code ("en", "es", "ta"). C programs need a
// real locale in LANG: with LANG=en, setlocale() fails, and speech-dispatcher then refuses to
// start, so the Orca screen reader is silent (found live 2026-12-06). LANGUAGE keeps the
// code, so translated messages still follow the person's language.

const REGION = Object.freeze({ en: "US", es: "ES", ar: "SA", hi: "IN", ta: "IN", fr: "FR", de: "DE", it: "IT", pt: "BR", ja: "JP", zh: "CN", ru: "RU", ko: "KR" });
export const FALLBACK_LOCALE = "en_US.UTF-8"; // the locale every image generates (mkosi.conf Locale=)

const normal = (name) => String(name).toLowerCase().replace(/utf-?8/u, "utf8");

/**
 * LANG for a language setting. A full locale ("ta_IN.UTF-8") is kept; a short code becomes its
 * usual region's UTF-8 locale when this machine has it, else the fallback. `available` is the
 * `locale -a` list; when unknown, only the fallback is trusted.
 */
export function posixLocaleFor(language, available = null) {
  const value = String(language || "").trim();
  const has = (name) => Boolean(available?.some((a) => normal(a) === normal(name)));
  if (/^[a-z]{2,3}_[A-Z]{2}/u.test(value)) {
    if (!available || has(value)) return value;
  } else {
    const code = value.toLowerCase().split(/[-_.@]/u)[0];
    const candidate = REGION[code] ? `${code}_${REGION[code]}.UTF-8` : null;
    if (candidate && has(candidate)) return candidate;
  }
  return FALLBACK_LOCALE;
}

/** The short language code for LANGUAGE ("en_US.UTF-8" -> "en_US", "en" -> "en"). */
export function languageCodeOf(language) {
  return String(language || "en").split(".")[0] || "en";
}

// Regional formats (`locale.formats`, OsRegionFormats.js): dates, numbers,
// currency, units and paper follow these categories, apart from LANG and LC_MESSAGES.
export const FORMAT_CATEGORIES = Object.freeze(["LC_TIME", "LC_NUMERIC", "LC_MONETARY", "LC_MEASUREMENT", "LC_PAPER"]);
const FORMATS_LOCALE = /^[a-z]{2,3}_[A-Z]{2}\.UTF-8$/u;

/**
 * The formats locale to put in the environment, or null: only a whole locale name (nothing else
 * can reach environment.d or systemctl) that this machine has, when its list is known.
 */
export function formatsLocaleFor(formats, available = null) {
  const value = String(formats || "").trim();
  if (!FORMATS_LOCALE.test(value)) return null;
  if (available && !available.some((name) => normal(name) === normal(value) || normal(name) === normal(value.split(".")[0]))) return null;
  return value;
}

/** The formats the installer wrote for the whole system (/etc/locale.conf LC_TIME), or "". */
export function systemFormatsFrom(localeConf) {
  const time = String(localeConf || "").match(/^LC_TIME=["']?([^"'\s]+)["']?\s*$/mu)?.[1] || "";
  return FORMATS_LOCALE.test(time) ? time : "";
}

/** The language of the system's LANG (/etc/locale.conf, written by the installer): "es" for
 *  LANG=es_ES.UTF-8, or "" when there is none (C, POSIX, unset). It is the login screen's language
 *  and a new person's until they choose one. */
export function systemLanguageFrom(localeConf) {
  const lang = String(localeConf || "").match(/^LANG=["']?([^"'\s]+)["']?\s*$/mu)?.[1] || "";
  return lang.match(/^([a-z]{2,3})(?:_[A-Z]{2})?(?:\.[A-Za-z0-9-]+)?(?:@[a-z]+)?$/u)?.[1] || "";
}
