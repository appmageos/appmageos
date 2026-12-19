// The installer's "Language, region and time" page: the languages and
// keyboards it offers, the network line from the one connectivity signal (spec §2), a plug-in
// warning when the battery is low, and whether the page was already confirmed this live session.
// The page itself is OsInstallerApp.renderLanguageForm(); the time zone and formats rows are the
// shared pickers (TimezonePicker.js, FormatsPicker.js).
import { t } from "./i18n.js";

const escapeHtml = value => String(value ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

export const LOW_BATTERY_PERCENT = 30;

/** The languages with translations (the five dictionaries) and the locale the system gets. */
export const LANGUAGES = Object.freeze([
  { code: "en", locale: "en_US.UTF-8", label: () => t("English") },
  { code: "es", locale: "es_ES.UTF-8", label: () => t("Spanish") },
  { code: "ar", locale: "ar_EG.UTF-8", label: () => t("Arabic") },
  { code: "ta", locale: "ta_IN.UTF-8", label: () => t("Tamil") },
  { code: "hi", locale: "hi_IN.UTF-8", label: () => t("Hindi") },
]);

export const KEYBOARDS = Object.freeze([
  { code: "us", label: () => t("English (US)") }, { code: "gb", label: () => t("English (UK)") },
  { code: "in", label: () => t("Indian (English)") }, { code: "es", label: () => t("Spanish") },
  { code: "fr", label: () => t("French") }, { code: "de", label: () => t("German") },
  { code: "it", label: () => t("Italian") }, { code: "ara", label: () => t("Arabic") },
  { code: "jp", label: () => t("Japanese") },
]);

/** The locale for a language code ("en", "en_GB.UTF-8" ...); unknown codes fall back to English. */
export function localeFor(language) {
  const code = String(language || "").split(/[_.]/)[0];
  return (LANGUAGES.find(entry => entry.code === code) || LANGUAGES[0]).locale;
}

export const languageLabel = locale => (LANGUAGES.find(entry => entry.locale === locale || entry.code === String(locale).split(/[_.]/)[0]) || LANGUAGES[0]).label();
export const keyboardLabel = code => KEYBOARDS.find(entry => entry.code === code)?.label() || String(code || "");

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
    <i class="bi ${net.icon}" aria-hidden="true"></i><span role="status">${escapeHtml(net.text)}</span>${connect ? `<button type="button" class="installer-link-button" id="installer-region-connect">${t("Connect")}</button>` : ""}</p>`;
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
export const regionOf = profile => ({ language: profile.language, keyboard: profile.keyboard, timezone: profile.timezone, formats: profile.formats });
export const sameRegion = (a, b) => Boolean(a && b) && ["language", "keyboard", "timezone", "formats"].every(key => a[key] === b[key]);
