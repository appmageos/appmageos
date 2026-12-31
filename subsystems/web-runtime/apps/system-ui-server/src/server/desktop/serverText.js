// Text the server shows (notifications) in the person's language, from the same dictionaries
// the client uses (client/i18n/<lang>.json, keyed by the English text). Loaded once per language.
import path from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isRightToLeftLanguage, isolated } from "../../client/core/TextDirection.js";

const I18N_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/i18n");
const cache = new Map();
let languages = null; // the dictionaries there are, listed once

function dictionary(language) {
  if (!cache.has(language)) {
    cache.set(language, language === "en" ? Promise.resolve({}) : readFile(path.join(I18N_DIR, `${language}.json`), "utf8").then(JSON.parse).catch(() => ({})));
  }
  return cache.get(language);
}

/** Each text as it is written in English and in every other language of the interface. */
export async function everyLanguage(texts) {
  const files = await (languages ||= readdir(I18N_DIR).catch(() => []));
  const dicts = await Promise.all(files.map((name) => /^([a-z]{2})\.json$/u.exec(name)?.[1]).filter(Boolean).map(dictionary));
  return [...new Set(texts.flatMap((text) => [text, ...dicts.map((dict) => dict[text])]).filter((text) => typeof text === "string" && text))];
}

/** @returns {Promise<((key: string, params?: object) => string) & { language: string }>} */
export async function serverText(appServer) {
  let language = "en";
  try {
    const osConfig = await appServer?.getService?.("OSConfigurationService");
    language = String((await osConfig?.getSettings?.("locale", undefined, { systemTime: false }))?.language || "en").slice(0, 2).toLowerCase();
  } catch { /* English */ }
  if (!/^[a-z]{2}$/u.test(language)) language = "en";
  const dict = await dictionary(language);
  const t = (key, params = {}) => (dict[key] || key).replace(/\{(\w+)\}/gu, (whole, name) => (Object.hasOwn(params, name) ? String(isolated(params[name], isRightToLeftLanguage(language))) : whole)); // once over the text: a name that holds {x} or $& stays as it is
  // The language too, for dates and times formatted in it (Intl).
  t.language = language;
  return t;
}
