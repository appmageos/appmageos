import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * Base abstract class for all OmniSearch providers.
 */
export class OmniSearchProvider extends BaseClass {
  static id = "base-provider";
  static label = "General";
  static icon = "bi bi-search";
  static priority = 50;
  static defaultEnabled = true;
  /** True for providers of the person's own things (VMs, tasks, videos, contacts, files):
   * the Assistant's "find" searches these, and every result names the thing in `ref`. */
  static ownThings = false;
  /** Per kind of thing, the catalogue entries that act on it (find shows them with the
   * thing, so the Assistant knows what to run with its id). Ids missing from the catalogue are
   * left out. */
  static actions = {};

  constructor(appServer, config = {}) {
    super(appServer);
    this.config = config;
  }

  get id() {
    return this.constructor.id;
  }

  get label() {
    return this.constructor.label;
  }

  get icon() {
    return this.constructor.icon;
  }

  get priority() {
    return this.config.priority ?? this.constructor.priority;
  }

  get enabled() {
    return this.config.enabled ?? this.constructor.defaultEnabled;
  }

  async initialize() {}

  /**
   * Search implementation.
   * @param {string} query - Clean query string.
   * @param {Object} context - { sessionUser, locale, activeWindow, ... }
   * @param {AbortSignal} [signal] - Optional cancellation signal.
   * @returns {Promise<Array<Object>>} Normalized results.
   */
  async search(query, context = {}, signal = null) {
    return [];
  }

  /**
   * Execute an action on a search result.
   * @param {Object} item - Result item.
   * @param {string} actionId - Action identifier ("default", "open", "call", etc.).
   * @param {Object} context - Execution context.
   * @returns {Promise<Object>} Execution result.
   */
  async execute(item, actionId = "default", context = {}) {
    throw new Error(`Execute not implemented for provider ${this.id}`);
  }

  /**
   * Helper to build a normalized search result object.
   */
  createResult({
    id,
    title,
    subtitle = "",
    icon = this.icon,
    iconType = "bi",
    category = this.label,
    score = 100,
    badge = "",
    preview = null,
    actions = [{ id: "default", label: "Open" }],
    payload = {},
    ref = null
  }) {
    return {
      id: `${this.id}:${id}`,
      rawId: id,
      providerId: this.id,
      title,
      subtitle,
      icon,
      iconType,
      category,
      score,
      badge,
      preview,
      actions,
      payload,
      // { kind, app, id } -- what the thing is, its app, and the id that app's commands take.
      ...(ref ? { ref } : {})
    };
  }

  /**
   * A value kept between searches (a list of names), rebuilt only when `key` changes --
   * the owner's own change signal, never a timer; one rebuild at a time. Searching is then a scan
   * in memory, not disk reads on every keystroke or message.
   */
  async cached(key, build) {
    const hit = this._cache;
    if (hit && hit.key === key) return hit.value;
    if (this._building?.key === key) return this._building.promise;
    const promise = build().then((value) => { this._cache = { key, value }; return value; })
      .finally(() => { if (this._building?.promise === promise) this._building = null; });
    this._building = { key, promise };
    return promise;
  }

  /**
   * An app's service, by its registered name. An app's own services register as
   * "<app id>::<Service>" (org.appmage.Machines::MachinesService); inside that app the short name
   * works, from here it does not. Null when the app is not installed.
   */
  async appService(appId, name) {
    for (const candidate of [`${appId}::${name}`, name]) {
      const service = await this.appServer.getService(candidate).catch(() => null);
      if (service) return service;
    }
    return null;
  }

  /**
   * Places this provider already shows as things of its own (absolute paths, or
   * "*.suffix" names). The file name index skips them, so each shows up once, at the level a
   * person thinks of it (a Studio video, not its project folder).
   */
  async ownedPaths() {
    return [];
  }

  /**
   * The words of a query that name the thing ("the plumber task" -> ["plumber"]). With
   * `mention`, the query is a whole message a name is looked for in (nameScore's mention mode):
   * every word is kept, since a name may hold a kind word or a small word itself. "Launch notes"
   * was never found in "a summary of the launch notes" with "notes" and "the" taken out of the
   * message, so the turn searched Files instead (2026-12-10 test laptop s05 rehearsal).
   */
  static nameWords(query, kindWords = [], { mention = false } = {}) {
    const skip = mention ? new Set() : new Set(["the", "my", "a", "an", "of", "called", "named", ...kindWords]);
    return String(query || "").toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter((w) => w && !skip.has(w));
  }

  /**
   * A score when every name word is in the text (exact name highest), else 0. With
   * `mention`, the other way round: the whole name appears among the words of a message ("stop
   * testvm please" mentions "testvm"); names shorter than 4 letters never count as mentioned.
   */
  static nameScore(words, text, { mention = false } = {}) {
    const t = String(text || "").toLowerCase();
    if (mention) {
      const name = t.split(/[^\p{L}\p{N}-]+/u).filter(Boolean);
      if (name.join("").length < 4 || !name.length) return 0;
      const said = ` ${words.join(" ")} `;
      return said.includes(` ${name.join(" ")} `) ? 400 : 0;
    }
    if (!words.length || !words.every((w) => t.includes(w))) return 0;
    const joined = words.join(" ");
    return t === joined ? 500 : t.startsWith(joined) ? 450 : 350;
  }

  async destroy() {}
}
