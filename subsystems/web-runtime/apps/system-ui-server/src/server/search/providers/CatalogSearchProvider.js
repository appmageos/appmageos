import { OmniSearchProvider } from "../OmniSearchProvider.js";
import { catalogHints } from "../../services/app-center/CatalogHints.js";

const app = "org.appmage.AppCenter";

/** Available software in this user's enabled, already browsed catalogues. */
export class CatalogSearchProvider extends OmniSearchProvider {
  static id = "catalog";
  static holds = { none: "names of apps in App Center" };
  static label = "App Center";
  static icon = "bi bi-bag";
  static priority = 95;
  static ownThings = true;
  static actions = { package: ["rpc:AppCenterRpc.getAppDetails"], app: ["rpc:DesktopAppRegistryRpc.launchApp"] };

  /**
   * `own` is the Assistant's find and [Named here] (OmniSearchService.searchOwn). There a name the
   * host or another provider already publishes is reported as installed, with where it comes from,
   * so a Box install is never proposed for it, and the answer is a promise. The launcher's search
   * stays synchronous and keeps host precedence silently.
   */
  search(query, { limit = 20, mention = false, own = false } = {}) {
    const q = query.trim().toLowerCase();
    const indexes = catalogHints(this.appServer);
    if (!q || !indexes.size) return [];
    const words = mention ? OmniSearchProvider.nameWords(q, [], { mention: true }) : [];
    const results = [];
    const claimed = own ? new Map() : null;
    // Free-form messages mention many ordinary words that are also distro
    // packages. Only contribute whole names in a software request.
    if (mention && !/(?:^|\s)(?:install|download|package|instalar|descargar|paquete|تثبيت|تنزيل|حزمة|इंस्टॉल|पैकेज|நிறுவ|தொகுப்பு)(?:\s|$)/iu.test(q)) return [];
    for (const index of indexes.values()) {
      if (index.expires <= Date.now() || !index.runs.length) continue;
      const { id: provider, name, icon, runtimeType } = index.definition;
      const onClaimed = claimed ? (item) => {
        const seen = claimed.get(item.id) || { item, from: new Set() };
        seen.from.add(provider);
        claimed.set(item.id, seen);
      } : null;
      const matches = mention
        ? this.mentions(index, q, words, limit, onClaimed)
        : index.lookup(q, limit, false, onClaimed);
      for (const item of matches) {
        results.push(this.createResult({
          id: provider + "/" + item.id, title: item.name, subtitle: "Available in App Center · " + name,
          icon: "bi bi-" + icon, badge: name, score: 50,
          actions: [{ id: "default", label: "View in App Center", icon: this.icon }],
          ref: { kind: "package", app, id: item.id, provider, owned: false, status: "available from " + provider },
          payload: { provider, id: item.id, format: runtimeType }
        }));
      }
    }
    return claimed?.size ? this.installedHere(claimed).then((installed) => [...installed, ...results]) : results;
  }

  /** The registered app behind each claimed name: the host's own, or one a provider installed. */
  async installedHere(claimed) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const apps = new Map(((await registry?.getApps?.()) || []).map((entry) => [entry.id, entry]));
    const results = [];
    for (const [id, { item, from }] of claimed) {
      const entry = apps.get(id);
      if (!entry) continue; // installed by the catalogue's own provider and not exported: Machines finds it
      const where = entry.provider ? "installed from " + entry.provider : "installed on this computer";
      const others = [...from].filter((provider) => provider !== entry.provider);
      results.push(this.createResult({
        id: "installed/" + id, title: entry.name || item.name, subtitle: where,
        icon: this.icon, score: 60,
        actions: [{ id: "default", label: "Open", icon: this.icon }],
        ref: { kind: "app", app, id, ...(entry.provider ? { provider: entry.provider } : {}), owned: true,
          status: where + (others.length ? ", not from " + others.join(" or ") : "") },
      }));
    }
    return results;
  }

  mentions(index, query, words, limit, onClaimed = null) {
    const matches = [];
    if (index.apps.size) {
      for (const word of new Set(words)) {
        for (const app of index.byFirstWord.get(word) || []) {
          if (!OmniSearchProvider.nameScore(words, app.name, { mention: true })) continue;
          if (!index.claimed(app.id)) matches.push(app);
          else onClaimed?.(app);
          if (matches.length >= limit) return matches;
        }
      }
      return matches;
    }
    for (const word of new Set(query.split(/[^a-z0-9+._-]+/))) {
      // A name at the end of a sentence ("galculator.") keeps its dot in the split.
      const token = word.replace(/^[._-]+|[._-]+$/gu, "");
      if (token.length < 4) continue;
      matches.push(...index.lookup(token, 1, true, onClaimed));
      if (matches.length >= limit) break;
    }
    return matches;
  }

  async execute(item) {
    const { provider, id } = item.payload || {};
    const index = catalogHints(this.appServer).get(provider);
    if (!index?.contains(id) || item.rawId !== provider + "/" + id) {
      throw new Error("Catalogue result is no longer available. Search again.");
    }
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    return registry.launchApp(app, { tab: ["catalog", provider, index.definition.runtimeType, encodeURIComponent(id)].join("/") });
  }
}
