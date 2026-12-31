import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { OmniSearchRegistry } from "../search/OmniSearchRegistry.js";
import { firstResults, kindsOfProviders, markedResults, providersFor } from "../ai/permissions/PrivateSearch.js";
import { OmniSearchProvider } from "../search/OmniSearchProvider.js";
import { SEARCH_MS, SearchRound } from "../search/SearchRound.js";

/** After this time a search is answered with what was found; slower sources follow. */
const ANSWER_MS = 100;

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

    // A search is answered from memory: the person's language is read now and again when it changes, never while they type.
    void OmniSearchProvider.readLanguage(this.appServer);
    this._stopSettings = configService?.onSettingsSaved?.((name, settings) => {
      if (name === "omnisearch" && settings) this.registry.updateConfig(settings);
      if (name === "locale") void OmniSearchProvider.readLanguage(this.appServer);
    });
  }

  /** The active providers this caller may get results of, and what was left out for a conversation of the Assistant's. */
  async _providersFor(context, among = () => true) {
    const agent = await this.appServer?.getService?.("AIAgentService").catch(() => null);
    return providersFor(this.registry.getActiveProviders().filter(among), { context, readsOf: (threadId) => agent?.trailOf?.(threadId) ?? null });
  }

  /** The number of results chosen in Settings, for a search that asks for no number of its own. */
  maxResults() {
    const config = this.registry?.config || {};
    const chosen = Number(config.maxResults ?? config.general?.maxResults);
    return Number.isInteger(chosen) && chosen >= 1 && chosen <= 100 ? chosen : 20;
  }

  /** Puts a search to SOURCES; a failing one is written to the log once, until it works again. */
  _round(sources, ask, options = {}) {
    const failing = (this._failing ||= new Set());
    return new SearchRound(sources, async (provider, signal, incomplete) => {
      const items = await ask(provider, signal, incomplete);
      failing.delete(provider.id);
      return items;
    }, { ...options, onFailure: (provider, error) => {
      if (!failing.has(provider.id)) this.log?.warn?.("OmniSearch: a source failed", { provider: provider.id, error: error?.message });
      failing.add(provider.id);
    } });
  }

  /**
   * One search over all active sources. The answer holds what was found after `ANSWER_MS`, and always what the sources
   * with `inMemory` (apps, settings) found. `pending` names the sources that have not answered yet and `failed` those that
   * could not: as long as one of them is named, nobody may say that there is nothing.
   * A later answer goes to `onLate({ query, searchId, providerId, items, limit })`; the last call has `done: true` with the
   * final `failed` and `skipped` (no answer within SEARCH_MS).
   * `page` names the caller's connection: a new search of a page stops the one before, which then sends nothing more.
   * Every result carries its `rank`: whoever adds late results to a list sorts by it, so the order is the same as if
   * all had come in time.
   */
  async query({ query = "", category = "All", limit = this.maxResults(), searchId = null, page = null, onLate = null, context = {} } = {}) {
    const q = String(query || "").trim();
    const rounds = (this._rounds ||= new Map());
    if (page) rounds.get(page)?.stop();
    if (!q) return { query: "", searchId, results: [], categories: [], pending: [], failed: [], totalTimeMs: 0 };

    // Holds the page's place until the round is there: a newer search that comes meanwhile stops this one.
    const place = { stopped: false, stop() { this.stopped = true; } };
    if (page) rounds.set(page, place);

    const startTime = performance.now();
    const { allowed: providers, left } = await this._providersFor(context);
    const collectedResults = [];
    const wantedCategory = category && category !== "All" ? category.toLowerCase() : null;
    const inCategory = (item) => !wantedCategory || (item.category || "").toLowerCase() === wantedCategory || (item.providerId || "").toLowerCase() === wantedCategory;
    let answered = false;

    const round = this._round(providers, async (provider, signal, incomplete) => markedResults(provider, (await provider.search(q, { limit, incomplete }, signal)) || []), {
      onItems: (provider, items) => {
        if (!answered) { collectedResults.push(...items); return; }
        const late = this.rankResults(items.filter(inCategory), q);
        if (late.length) onLate?.({ query: q, searchId, providerId: provider.id, items: late, limit });
      },
    });
    if (place.stopped) round.stop();
    else if (page) {
      rounds.set(page, round);
      void round.finished.then(() => { if (rounds.get(page) === round) rounds.delete(page); });
    }
    await round.first(ANSWER_MS);
    answered = true;
    const pending = round.ended ? [] : [...round.open.keys()];
    if (pending.length) void round.finished.then(() => round.stopped || onLate?.({ query: q, searchId, items: [], done: true, failed: round.failed, skipped: round.skipped }));

    const rankedResults = firstResults(this.rankResults(collectedResults.filter(inCategory), q), limit);
    const counts = new Map([["All", collectedResults.length]]);
    for (const item of collectedResults) {
      const name = item.category || "General";
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return {
      query: q,
      searchId,
      results: rankedResults,
      categories: Array.from(counts, ([name, count]) => ({ name, count })),
      pending,
      failed: [...round.failed, ...round.skipped],
      totalTimeMs: Math.round((performance.now() - startTime) * 100) / 100,
      totalMatches: collectedResults.length,
      privateKinds: kindsOfProviders(providers),
      ...left
    };
  }

  /** The kinds of the person's own things the active providers find (task, vm, video...). */
  ownKinds() {
    return [...new Set(this.registry.getActiveProviders().filter((p) => p.constructor.ownThings).flatMap((p) => Object.keys(p.constructor.actions || {})))];
  }

  /**
   * The person's own things by name (VMs, tasks, videos, experiences, contacts, files) for
   * the Assistant's "find": only providers marked ownThings, each result with its { kind, app, id }.
   * It waits as long as the launcher does. `skipped` names the sources that failed or did not answer
   * within `timeoutMs`: what they hold is unknown, not absent.
   */
  async searchOwn(query, { kind = null, limit = 5, timeoutMs = SEARCH_MS, mention = false, threadId = null } = {}) {
    const q = String(query || "").trim();
    if (!q) return { items: [], skipped: [] };
    // Only the Assistant asks here, so a conversation that is not known gets nothing private.
    const { allowed: providers, left } = await this._providersFor({ actor: "assistant", thread: threadId }, (p) => p.constructor.ownThings);
    const items = [];
    const round = this._round(providers, (provider, signal, incomplete) => provider.search(q, { mention, limit, own: true, incomplete }, signal), {
      totalMs: timeoutMs, onItems: (_provider, found) => items.push(...found.filter((item) => item.ref)),
    });
    await round.finished;
    const wanted = kind ? String(kind).toLowerCase() : null;
    const matching = wanted ? items.filter((item) => item.ref.kind === wanted || item.providerId === wanted || String(item.ref.app).toLowerCase().includes(wanted)) : items;
    return {
      items: this.rankResults(matching, q).slice(0, limit).map((item) => {
        const actions = this.registry.getProvider(item.providerId)?.constructor.actions?.[item.ref.kind];
        return { title: item.title, ...item.ref, note: item.subtitle || "", ...(actions?.length ? { actions } : {}) };
      }),
      skipped: [...round.failed, ...round.skipped],
      ...left,
    };
  }

  /**
   * The one place that decides the order of results: best first, each with its `rank` and whether its default action only
   * `opens` something (OmniSearchProvider.opensOnly).
   */
  rankResults(items, query) {
    const wanted = OmniSearchProvider.fold(query);
    return items.map((item) => {
      const exact = OmniSearchProvider.fold(item.title) === wanted ? 500 : 0;
      const provider = this.registry.getProvider(item.providerId);
      const priority = provider?.priority || 50;
      const opens = provider?.constructor.opensOnly === true && item.opens !== false;
      return { ...item, opens, rank: (item.score || 100) + exact - (priority * 2) };
    }).sort((a, b) => b.rank - a.rank);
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
    this._stopSettings?.();
    if (this.registry) {
      await this.registry.destroy();
    }
  }
}
