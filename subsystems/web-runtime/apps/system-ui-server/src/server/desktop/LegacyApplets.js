// The legacy `custom/` panel applets are retired, not sandboxed (since
// 2026-12-06, app-spec section 11 "Trust boundary").
//
// A legacy applet was a JavaScript module in ~/.config/appmage/applets/<name>.js that the panel
// loaded into its own page: a component class with the desktop's session token, bridges and every
// RPC. Nothing from the home folder may run inside a system page any more, so the loader, its
// route and OSConfigurationRpc.listCustomApplets are gone.
//
// These files cannot be converted into `ext:` extensions: an extension is self-contained HTML in
// an opaque-origin sandbox with no imports, network, storage or RPC, while every legacy applet is
// a component module written against the panel's own API (imports, this.rpc, the panel element).
// So, once per session start (idempotent):
//   - `custom/<name>` ids are removed from the saved panel layout (only written when one exists);
//   - the person's files are never touched or deleted;
//   - each file is reported once, in one translated notification saying how to recreate it.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LEGACY_PREFIX = "custom/";
export const STATE_GROUP = "legacy-applets";
export const NOTICE_TITLE = "Old panel applets were not loaded";
export const NOTICE_TEXT = "Panel applets in ~/.config/appmage/applets ran with full access to your desktop, so they are no longer loaded. Your files were kept. Ask the Assistant to make the applet again: it will run safely in the panel.";

const I18N_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/i18n");

export const legacyAppletsDir = (home) => path.join(home, ".config", "appmage", "applets");

/** The legacy applet files in the person's home folder (names, sorted); none when the folder is missing. */
export async function findLegacyApplets(home) {
  const names = await readdir(legacyAppletsDir(home)).catch(() => []);
  return names.filter((name) => name.endsWith(".js")).sort();
}

const isLegacyId = (id) => typeof id === "string" && id.startsWith(LEGACY_PREFIX);

function cleanLayout(layout, removed) {
  if (!layout || typeof layout !== "object" || Array.isArray(layout)) return layout;
  const next = { ...layout };
  for (const [section, ids] of Object.entries(layout)) {
    if (!Array.isArray(ids)) continue;
    const kept = ids.filter((id) => !isLegacyId(id));
    if (kept.length !== ids.length) {
      removed.push(...ids.filter(isLegacyId));
      next[section] = kept;
    }
  }
  return next;
}

/** Panel settings without `custom/` applet ids (top-level layout and each panel's layout). */
export function withoutLegacyApplets(settings) {
  const removed = [];
  if (!settings || typeof settings !== "object") return { settings, removed };
  const next = { ...settings };
  if (settings.layout) next.layout = cleanLayout(settings.layout, removed);
  if (Array.isArray(settings.panels)) next.panels = settings.panels.map((panel) => panel && typeof panel === "object" ? { ...panel, layout: cleanLayout(panel.layout, removed) } : panel);
  return { settings: next, removed };
}

/** The person's language from the locale settings ("ta_IN.UTF-8" -> "ta"). */
export const languageOf = (locale) => String(locale?.language || "en").split(/[_.@-]/u)[0].toLowerCase() || "en";

/** Translate English source strings with the same files the desktop uses; English when missing. */
export async function translator(language) {
  if (!/^[a-z]{2,3}$/u.test(language) || language === "en") return (text) => text;
  const table = await readFile(path.join(I18N_DIR, `${language}.json`), "utf8").then(JSON.parse).catch(() => ({}));
  return (text) => (typeof table[text] === "string" && table[text] ? table[text] : text);
}

/**
 * Run once at session start. `config` is OSConfigurationService, `user` the session's owner (there is
 * no request context at start, so it is passed explicitly), `notify(notification)` posts one
 * notification. Returns what it did (for tests and the log).
 */
export async function retireLegacyApplets({ home, user, config, notify }) {
  const result = { removedFromLayout: [], notified: [] };
  const panel = await config.getSettingsStrict("panel", user);
  if (withoutLegacyApplets(panel).removed.length) {
    await config.updateSettingsStrict("panel", (settings) => {
      const cleaned = withoutLegacyApplets(settings);
      result.removedFromLayout = cleaned.removed;
      return cleaned.settings;
    }, user);
  }

  const files = await findLegacyApplets(home);
  if (!files.length) return result;
  const state = await config.getSettingsStrict(STATE_GROUP, user);
  const already = new Set(Array.isArray(state.notified) ? state.notified : []);
  const fresh = files.filter((name) => !already.has(name));
  if (!fresh.length) return result;

  const t = await translator(languageOf(await config.getSettingsStrict("locale", user).catch(() => null)));
  await notify({
    title: t(NOTICE_TITLE),
    text: `${t(NOTICE_TEXT)}\n${fresh.join(", ")}`,
    appName: "System",
    appId: "org.appmage.Settings",
    category: "system",
  });
  await config.updateSettingsStrict(STATE_GROUP, (settings) => ({ ...settings, notified: [...new Set([...already, ...fresh])].sort() }), user);
  result.notified = fresh;
  return result;
}
