// Words the speech recognizer should expect on a call, generated from the OS's own sources.
// "Switch the system language to Tamil" was heard as "a file format", then as "toml" (2026-12-09,
// test laptop): a name the recognizer rarely hears loses to a common word. Deepgram boosts terms it is
// given (Nova-3/Flux: keyterm, up to 100 terms and 500 tokens; older models: keywords), so the
// names a person says to change a setting (the settings schema's value labels: languages, colour
// filters) and the installed apps' names are sent with every listening connection. Nothing is
// listed by hand: a new language or app is a new term.
import { AgentInstalledDiscovery } from "../../ai/tools/AgentInstalledDiscovery.js";
import { loadSettingsSchema } from "../../helpers/os-config/SettingsSchema.js";

// Deepgram recommends 20 to 50 terms; its hard limit is 100 terms / 500 tokens per request.
export const KEYTERM_LIMIT = 50;
export const KEYTERM_TOKEN_BUDGET = 400;
const CACHE_MS = 60_000;

// A name: Latin script, one to three words, starting with a capital ("Tamil", "Español",
// "Task Manager"). Descriptions in labels ("as big as it goes") are not names.
const NAME = /^\p{Lu}[\p{Script=Latin}\p{N}'’.-]*(?: [\p{Script=Latin}\p{N}'’.-]+){0,2}$/u;
const tokens = (term) => Math.ceil(term.length / 4) + 1;

// Only installed, shipped command metadata is a source of phrases. Never use a
// window title, a live app command, page contents, tool arguments or a transcript.
function commandPhrases(catalogue, appId) {
  const app = catalogue?.apps?.find(row => row.id === appId);
  if (!app?.name) return [];
  const scores = new Map();
  for (const entry of catalogue.entries || []) {
    if (entry.hidden || !entry.intents?.length) continue;
    const related = entry.source === "command" && entry.description?.includes(app.name);
    if (!related && !(entry.source === "app-command" && entry.app === app.id)) continue;
    for (const intent of entry.intents) {
      const words = intent.toLowerCase().match(/[\p{Script=Latin}]+/gu) || [];
      for (let i = 1; i < words.length; i++) {
        const left = words[i - 1], right = words[i];
        if (left.length < 3 || right.length < 2 || /^(the|this|that|and|what|how|are|can|you|please|with|from)$/u.test(left)
          || /^(the|this|that|with|my|me|to|of|and|for|your)$/u.test(right)) continue;
        const pair = left + " " + right;
        scores.set(pair, (scores.get(pair) || 0) + (related ? 2 : 1));
      }
    }
  }
  return [...scores].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, 12).map(([term]) => term);
}

export function keytermsFrom({ schema = null, apps = [], catalogue = null, appId = null } = {}) {
  const out = [];
  const seen = new Set();
  let budget = KEYTERM_TOKEN_BUDGET;
  const add = (raw, phrase = false) => {
    const term = String(raw || "").trim().replace(/\s+/gu, " ");
    const key = term.toLowerCase();
    if (!term || seen.has(key) || (!phrase && !NAME.test(term)) || out.length >= KEYTERM_LIMIT || tokens(term) > budget) return;
    seen.add(key);
    budget -= tokens(term);
    out.push(term);
  };
  for (const phrase of commandPhrases(catalogue, appId)) add(phrase, true);
  for (const group of Object.values(schema?.groups || {})) {
    for (const spec of Object.values(group?.settings || {})) {
      if (spec?.type !== "enum" || !spec.valueLabels || typeof spec.valueLabels !== "object") continue;
      for (const label of Object.values(spec.valueLabels)) String(label).split(",").forEach(label => add(label));
    }
  }
  for (const app of apps || []) if (app && !app.hidden && !app.noDisplay) add(app.name);
  return out;
}

const installed = new AgentInstalledDiscovery();
const cache = new WeakMap();

async function focusedApp(appServer) {
  const desktop = await appServer.getService("DesktopWindowService");
  const windows = (await desktop.listCompositorWindows()).filter(win => !win.minimized);
  const active = windows.find(win => win.active);
  const app = active?.nativeAppId || active?.appId;
  if (app !== "org.appmage.Agent") return app;
  const recent = windows.filter(win => win.nativeAppId === "org.appmage.Browser")
    .map(win => desktop.browserFocusTime?.(win)).filter(Number.isFinite);
  return recent.length ? "org.appmage.Browser" : app;
}

/** Cache only the name sources. Resolve the active app on each connection. */
export async function loadVoiceKeyterms(appServer, { now = Date.now(), discovery = installed } = {}) {
  const [appId, catalogue] = await Promise.all([
    focusedApp(appServer).catch(() => null),
    discovery.catalogue().catch(() => null)
  ]);
  let cached = cache.get(appServer);
  if (!cached || now - cached.at >= CACHE_MS) {
    const [schema, apps] = await Promise.all([
      loadSettingsSchema().catch(() => null),
      Promise.resolve(appServer?.getService?.("DesktopAppRegistryService")).then(s => s?.getApps?.() || []).catch(() => []),
    ]);
    cached = { at: now, schema, apps };
    if (appServer) cache.set(appServer, cached);
  }
  return keytermsFrom({ ...cached, catalogue, appId });
}
