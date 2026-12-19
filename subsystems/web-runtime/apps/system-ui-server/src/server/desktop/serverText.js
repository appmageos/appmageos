// Text the server shows (notifications) in the person's language, from the same dictionaries
// the client uses (client/i18n/<lang>.json, keyed by the English text). Loaded once per language.
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const I18N_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/i18n");
const cache = new Map();

/** @returns {Promise<((key: string, params?: object) => string) & { language: string }>} */
export async function serverText(appServer) {
  let language = "en";
  try {
    const osConfig = await appServer?.getService?.("OSConfigurationService");
    language = String((await osConfig?.getSettings?.("locale"))?.language || "en").slice(0, 2).toLowerCase();
  } catch { /* English */ }
  if (!/^[a-z]{2}$/u.test(language)) language = "en";
  if (!cache.has(language)) {
    cache.set(language, language === "en" ? Promise.resolve({}) : readFile(path.join(I18N_DIR, `${language}.json`), "utf8").then(JSON.parse).catch(() => ({})));
  }
  const dict = await cache.get(language);
  const t = (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), dict[key] || key);
  // The language too, for dates and times formatted in it (Intl).
  t.language = language;
  return t;
}
