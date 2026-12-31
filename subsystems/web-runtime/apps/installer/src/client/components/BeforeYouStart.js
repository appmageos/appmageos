// The installer's "Language, region and time" page: the languages and
// keyboards it offers, the network line from the one connectivity signal (spec §2), a plug-in
// warning when the battery is low, and whether the page was already confirmed this live session.
// The page itself is OsInstallerApp.renderLanguageForm(); the time zone and formats rows are the
// shared pickers (TimezonePicker.js, FormatsPicker.js).
import { escapeHtml } from "@appmage/app-sdk";
import { t } from "./i18n.js";


export const LOW_BATTERY_PERCENT = 30;

// The languages: every language the OS is translated into (the page's TranslationManager list,
// the one Settings › Language & Region shows), each with the locale the system gets. These five
// are the default list and their usual locales; another language xx gets xx_XX, else its first
// generated locale (SystemRpc.listFormatLocales), and is left out when the system has none.
const LANGUAGE_LOCALES = Object.freeze({ en: "en_US.UTF-8", es: "es_ES.UTF-8", ar: "ar_EG.UTF-8", ta: "ta_IN.UTF-8", hi: "hi_IN.UTF-8" });
const LANGUAGE_NAMES = Object.freeze({ en: () => t("English"), es: () => t("Spanish"), ar: () => t("Arabic"), ta: () => t("Tamil"), hi: () => t("Hindi") });

export const LANGUAGES = Object.freeze(Object.keys(LANGUAGE_LOCALES).map(code => Object.freeze({ code, locale: LANGUAGE_LOCALES[code], label: LANGUAGE_NAMES[code] })));

/** The installer's languages from the translated languages (`[{ code, name }]`) and the system's
 *  generated locales (null when unknown); the default five when the first is unknown. */
export function languageList(available = null, formatLocales = null) {
  const codes = Array.isArray(available) && available.length ? available : LANGUAGES.map(entry => ({ code: entry.code }));
  const generated = Array.isArray(formatLocales) && formatLocales.length ? formatLocales : null;
  const list = [];
  for (const language of codes) {
    const code = String(language?.code || "").split(/[-_.]/)[0];
    if (!/^[a-z]{2,3}$/u.test(code) || list.some(entry => entry.code === code)) continue;
    const own = `${code}_${code.toUpperCase()}.UTF-8`;
    const locale = LANGUAGE_LOCALES[code]
      || (generated?.includes(own) ? own : generated?.find(name => name.startsWith(`${code}_`) && name.endsWith(".UTF-8")));
    if (!locale) continue;
    list.push({ code, locale, label: LANGUAGE_NAMES[code] || (() => String(language.name || code)) });
  }
  return list.length ? list : [...LANGUAGES];
}

// Offered only when the system's keyboard list (OSConfigurationRpc.getKeyboardState, the XKB
// registry) cannot be read.
export const KEYBOARDS = Object.freeze([
  { code: "us", label: () => t("English (US)") }, { code: "gb", label: () => t("English (UK)") },
  { code: "in", label: () => t("Indian (Devanagari)") }, { code: "es", label: () => t("Spanish") },
  { code: "fr", label: () => t("French") }, { code: "de", label: () => t("German") },
  { code: "it", label: () => t("Italian") }, { code: "ara", label: () => t("Arabic") },
  { code: "jp", label: () => t("Japanese") },
]);

/** The keyboards to choose from, [{ code, name, variants: [{ code, name }] }]: the system's full
 *  list (getKeyboardState's layoutsList), else the short list above. */
export function keyboardList(layoutsList = null) {
  const full = Array.isArray(layoutsList)
    ? layoutsList.filter(entry => typeof entry?.code === "string" && entry.code).map(entry => ({
      code: entry.code, name: String(entry.name || entry.code),
      variants: Array.isArray(entry.variants) ? entry.variants.filter(v => typeof v?.code === "string" && v.code).map(v => ({ code: v.code, name: String(v.name || v.code) })) : [],
    }))
    : [];
  return full.length ? full : KEYBOARDS.map(entry => ({ code: entry.code, name: entry.label(), variants: [] }));
}

/** The locale for a language code ("en", "en_GB.UTF-8" ...); unknown codes fall back to the first. */
export function localeFor(language, list = LANGUAGES) {
  const code = String(language || "").split(/[_.]/)[0];
  return (list.find(entry => entry.code === code) || list[0] || LANGUAGES[0]).locale;
}

export const languageLabel = (locale, list = LANGUAGES) => (list.find(entry => entry.locale === locale || entry.code === String(locale).split(/[_.]/)[0]) || list[0] || LANGUAGES[0]).label();

/** "German", or "German (no dead keys)" with a variant, from the keyboards' own names. */
export function keyboardLabel(code, variant = "", list = keyboardList()) {
  const layout = list.find(entry => entry.code === code);
  if (!layout) return [code, variant].filter(Boolean).join(" ") || "";
  return (variant && layout.variants.find(entry => entry.code === variant)?.name) || layout.name;
}

/** Plug in when on battery below LOW_BATTERY_PERCENT and not charging (PowerRpc.getState battery). */
export function batteryLow(battery) {
  return Boolean(battery?.available && !battery.charging && Number.isFinite(battery.percentage) && battery.percentage < LOW_BATTERY_PERCENT);
}

function networkLine(phase, finding) {
  if (phase === "connected" && finding) return { icon: "bi-geo-alt", text: t("Finding your time zone…"), tone: "" };
  if (phase === "connected") return { icon: "bi-wifi", text: t("Connected to the internet"), tone: "" };
  if (phase === "sign-in") return { icon: "bi-box-arrow-in-right", text: t("This network needs you to sign in"), tone: "warning" };
  if (phase === "offline") return { icon: "bi-wifi-off", text: t("No internet. Connect to set your time zone and formats automatically — or continue without it."), tone: "warning" };
  return { icon: "bi-hourglass-split", text: t("Checking the internet connection…"), tone: "" };
}

/** The network status row at the top of the Language, region and time page: the state from the
 *  one connectivity signal, with Connect (the network step) when there is no internet or the
 *  network wants a sign-in, and "Finding your time zone…" while the location guess is out. */
export function renderNetworkLine(phase, { finding = false } = {}) {
  const net = networkLine(phase, finding);
  const connect = phase === "sign-in" || phase === "offline";
  return `<p class="installer-field wide installer-network-line installer-status-bar ${net.tone}" data-testid="installer-network-line" data-phase="${escapeHtml(phase || "checking")}"${finding && phase === "connected" ? ' data-finding="true"' : ""}>
    <i class="bi ${net.icon}" aria-hidden="true"></i><span role="status">${/* label-ok: our own sentence about the network */ escapeHtml(net.text)}</span>${connect ? `<button type="button" class="installer-link-button" id="installer-region-connect">${t("Connect")}</button>` : ""}</p>`;
}

/** "Plug in your computer" under LOW_BATTERY_PERCENT when not charging, or "". */
export function renderBatteryWarning(battery) {
  if (!batteryLow(battery)) return "";
  return `<p class="installer-field wide installer-network-line warning" role="alert" data-testid="installer-battery-low"><i class="bi bi-battery-half" aria-hidden="true"></i><span>${escapeHtml(t("Battery at {n}%. Plug in your computer before you install.", { n: Math.round(battery.percentage) }))}</span></p>`;
}

// The page is shown once a live session: confirmed in the live boot's first run,
// the installer opened from its icon starts at step 1 and the page is one Back away. The live
// session's home (and so its localStorage) is in memory and gone after a restart.
export const REGION_CONFIRMED_KEY = "appmage.installer.region-confirmed";
const storage = () => { try { return globalThis.localStorage || null; } catch { return null; } };

export function regionConfirmed() {
  try { return storage()?.getItem(REGION_CONFIRMED_KEY) === "1"; } catch { return false; }
}

export function rememberRegionConfirmed() {
  try { storage()?.setItem(REGION_CONFIRMED_KEY, "1"); } catch { /* not kept: the page is shown again next time */ }
}

/** The settings the Review summary lists and a plan was made with; a change means a new plan. */
export const regionOf = profile => ({ language: profile.language, keyboard: profile.keyboard, keyboardVariant: profile.keyboardVariant || "", timezone: profile.timezone, formats: profile.formats });
export const sameRegion = (a, b) => Boolean(a && b) && ["language", "keyboard", "keyboardVariant", "timezone", "formats"].every(key => (a[key] || "") === (b[key] || ""));
