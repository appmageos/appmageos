import { OmniSearchProvider } from "../OmniSearchProvider.js";

/**
 * WebSearchProvider: Web search and browser navigation fallback.
 * Note: Low priority and defaultEnabled: false per system policy.
 */
export class WebSearchProvider extends OmniSearchProvider {
  static id = "web";
  static holds = { none: "the query itself and web addresses" };
  static label = "Web Search";
  static icon = "bi bi-globe2";
  static priority = 90;
  static defaultEnabled = false; // Off by default

  async search(query) {
    const q = query.trim();
    if (!q || q.length < 2) return [];

    // Web queries or explicit ? search
    const isExplicit = q.startsWith("?");
    const cleanQuery = isExplicit ? q.slice(1).trim() : q;

    if (!cleanQuery) return [];

    const isUrl = /^https?:\/\//i.test(cleanQuery) || /^[a-z0-9-]+(\.[a-z0-9-]+)+\/?/i.test(cleanQuery);
    const targetUrl = isUrl
      ? (cleanQuery.startsWith("http") ? cleanQuery : `https://${cleanQuery}`)
      : `https://duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}`;

    return [
      this.createResult({
        id: `web:${cleanQuery}`,
        title: isUrl ? `Open ${cleanQuery}` : `Search Web for "${cleanQuery}"`,
        subtitle: isUrl ? targetUrl : "Search with default web browser",
        icon: isUrl ? "bi bi-link-45deg" : "bi bi-search",
        category: "Web Search",
        badge: isUrl ? "URL" : "WEB",
        score: isExplicit ? 500 : 50,
        actions: [
          { id: "default", label: isUrl ? "Open URL" : "Search in Browser", icon: "bi bi-box-arrow-up-right" }
        ],
        payload: {
          url: targetUrl
        }
      })
    ];
  }

  async execute(item) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");

    const url = item.payload?.url;
    return registry.openUrl(url);
  }
}
