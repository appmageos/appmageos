import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { OmniSearchRegistry } from "../search/OmniSearchRegistry.js";

/**
 * OmniSearchService: Central search coordinator, ranker, and action dispatcher.
 */
export default class OmniSearchService extends BaseService {
  async initialize() {
    this.registry = new OmniSearchRegistry(this.appServer);

    let configService = null;
    try {
      configService = await this.appServer.getService("OSConfigurationService");
    } catch {}
    let userConfig = { providers: {} };
    if (configService) {
      try {
        const loaded = await configService.getSettings("omnisearch");
        if (loaded && typeof loaded === "object") {
          userConfig = loaded;
        }
      } catch {}
    }

    await this.registry.initialize(userConfig);

    // Watch for live settings updates
    const eventManager = this.appServer.getEventManager ? this.appServer.getEventManager() : null;
    const eventBus = eventManager?.local || eventManager;
    if (eventBus && typeof eventBus.on === "function") {
      eventBus.on("settings:changed", (event) => {
        if (event?.key === "omnisearch" && event?.settings) {
          this.registry.updateConfig(event.settings);
        }
      });
    }
  }

  /**
   * Fast unified query across active search providers.
   * Resolves fast instant providers under 10ms and streams incremental updates over WebSocket.
   */
  async query({ query = "", category = "All", limit = 20, clientId = null } = {}) {
    const q = String(query || "").trim();
    if (!q) {
      return {
        query: "",
        results: [],
        categories: [],
        pendingProviders: 0,
        totalTimeMs: 0
      };
    }

    const startTime = performance.now();
    const providers = this.registry.getActiveProviders();

    // Fast instant search collection
    const collectedResults = [];
    const pendingPromises = [];
    const abortController = new AbortController();

    for (const provider of providers) {
      const pPromise = (async () => {
        try {
          const pStart = performance.now();
          const items = await provider.search(q, { clientId, limit }, abortController.signal);
          const pDuration = performance.now() - pStart;
          
          if (Array.isArray(items) && items.length > 0) {
            collectedResults.push(...items);
            
            // If streaming is requested for incremental results
            if (clientId && this.appServer.io) {
              this.appServer.io.to(clientId).emit("omnisearch:stream", {
                query: q,
                providerId: provider.id,
                items,
                durationMs: Math.round(pDuration)
              });
            }
          }
        } catch (err) {
          // Non-fatal per-provider error isolation
        }
      })();

      pendingPromises.push(pPromise);
    }

    // Wait for all providers with a hard timeout of 250ms
    await Promise.race([
      Promise.allSettled(pendingPromises),
      new Promise(resolve => setTimeout(resolve, 250))
    ]);

    // Filter by category if specified and not "All"
    const matchingItems = (category && category !== "All")
      ? collectedResults.filter(item => {
          const itemCat = (item.category || "").toLowerCase();
          const provId = (item.providerId || "").toLowerCase();
          const targetCat = category.toLowerCase();
          return itemCat === targetCat || provId === targetCat;
        })
      : collectedResults;

    // Central Relevance Ranking
    const rankedResults = this.rankResults(matchingItems, q).slice(0, limit);

    // Collect distinct categories with counts
    const categoryMap = new Map();
    categoryMap.set("All", collectedResults.length);
    for (const item of collectedResults) {
      const cat = item.category || "General";
      categoryMap.set(cat, (categoryMap.get(cat) || 0) + 1);
    }

    const categories = Array.from(categoryMap.entries()).map(([name, count]) => ({
      name,
      count
    }));

    const totalTimeMs = Math.round((performance.now() - startTime) * 100) / 100;

    return {
      query: q,
      results: rankedResults,
      categories,
      totalTimeMs,
      totalMatches: collectedResults.length
    };
  }

  /**
   * The person's own things by name (VMs, tasks, videos, experiences, contacts, files) for
   * the Assistant's "find": only providers marked ownThings, each result with its { kind, app, id }.
   * A provider slower than `timeoutMs` is left out and named in `skipped`, never waited on.
   */
  /** The kinds of the person's own things the active providers find (task, vm, video...). */
  ownKinds() {
    return [...new Set(this.registry.getActiveProviders().filter((p) => p.constructor.ownThings).flatMap((p) => Object.keys(p.constructor.actions || {})))];
  }

  async searchOwn(query, { kind = null, limit = 5, timeoutMs = 600, mention = false } = {}) {
    const q = String(query || "").trim();
    if (!q) return { items: [], skipped: [] };
    const providers = this.registry.getActiveProviders().filter((p) => p.constructor.ownThings);
    const items = [];
    const finished = new Set();
    await Promise.race([
      Promise.allSettled(providers.map(async (provider) => {
        try { items.push(...((await provider.search(q, { mention, limit, own: true })) || []).filter((item) => item.ref)); }
        catch (err) { this.log?.warn?.("OmniSearch: provider failed", { provider: provider.id, error: err?.message }); }
        finally { finished.add(provider.id); }
      })),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
    const wanted = kind ? String(kind).toLowerCase() : null;
    const matching = wanted ? items.filter((item) => item.ref.kind === wanted || item.providerId === wanted || String(item.ref.app).toLowerCase().includes(wanted)) : items;
    return {
      items: this.rankResults(matching, q).slice(0, limit).map((item) => {
        const actions = this.registry.getProvider(item.providerId)?.constructor.actions?.[item.ref.kind];
        return { title: item.title, ...item.ref, note: item.subtitle || "", ...(actions?.length ? { actions } : {}) };
      }),
      skipped: providers.filter((p) => !finished.has(p.id)).map((p) => p.id),
    };
  }

  /**
   * Central relevance scoring and sorting.
   */
  rankResults(items, query) {
    const qLower = query.toLowerCase();

    return [...items].sort((a, b) => {
      // Direct exact match boost
      const aExact = a.title.toLowerCase() === qLower ? 500 : 0;
      const bExact = b.title.toLowerCase() === qLower ? 500 : 0;

      // Base score + provider priority penalty
      const aPriority = this.registry.getProvider(a.providerId)?.priority || 50;
      const bPriority = this.registry.getProvider(b.providerId)?.priority || 50;

      const scoreA = (a.score || 100) + aExact - (aPriority * 2);
      const scoreB = (b.score || 100) + bExact - (bPriority * 2);

      return scoreB - scoreA;
    });
  }

  /**
   * Declarative action dispatcher.
   */
  async executeAction({ providerId, itemId, actionId = "default", payload = {}, context = {} } = {}) {
    const provider = this.registry.getProvider(providerId);
    if (!provider) {
      throw new Error(`Search provider '${providerId}' not found`);
    }

    const item = {
      id: itemId,
      rawId: itemId?.includes(":") ? itemId.split(":").slice(1).join(":") : itemId,
      providerId,
      payload
    };

    return provider.execute(item, actionId, context);
  }

  /**
   * List available search providers and their configuration.
   */
  listProviders() {
    return this.registry.listProviders();
  }

  async destroy() {
    if (this.registry) {
      await this.registry.destroy();
    }
  }
}
