import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { serverText } from "../desktop/serverText.js";

const languages = new WeakMap(); // per server: the person's language, as serverText gives it
const latest = new WeakMap();    // per server: the newest reading, which decides

/**
 * Base abstract class for all OmniSearch providers.
 */
export class OmniSearchProvider extends BaseClass {
  static id = "base-provider";
  static label = "General";
  static icon = "bi bi-search";
  static priority = 50;
  static defaultEnabled = true;
  /** True for a source that answers from memory alone, without a file, a program or another service's work:
   * its results are always in the first answer. */
  static inMemory = false;
  /** True when Enter on a result only opens or shows something: nothing runs, ends, is copied or changed. Only then may an
   * Enter that was pressed before the result was on screen act on it. A result of such a source that does more says
   * `opens: false`. */
  static opensOnly = false;
  /** True for providers of the person's own things (VMs, tasks, videos, contacts, files):
   * the Assistant's "find" searches these, and every result names the thing in `ref`. */
  static ownThings = false;
  /** The private kinds its results show (["clipboard"]), or { none: "<why none>" }: ai/permissions/PrivateSearch.js. */
  static holds = null;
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
   * @param {Object} context - { limit, incomplete, ... }; call `incomplete()` when a part could not be searched. A source that
   *   could not search at all throws.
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
    ref = null,
    opens = true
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
      ...(opens ? {} : { opens: false }),
      // { kind, app, id } -- what the thing is, its app, and the id that app's commands take.
      ...(ref ? { ref } : {})
    };
  }

  /**
   * A value kept between searches (a list of names), rebuilt only when `key` changes --
   * the owner's own change signal, never a timer; one rebuild at a time. Searching is then a scan
   * in memory, not disk reads on every keystroke or message. A value that `whole` refuses is used once and not kept.
   */
  async cached(key, build, whole = () => true) {
    const hit = this._cache;
    if (hit && hit.key === key) return hit.value;
    if (this._building?.key === key) return this._building.promise;
    const promise = build().then((value) => { if (whole(value)) this._cache = { key, value }; return value; })
      .finally(() => { if (this._building?.promise === promise) this._building = null; });
    this._building = { key, promise };
    return promise;
  }

  /** Text as it is compared: lower case, and Latin accents don't matter ("telefono" finds "Teléfono"). */
  static fold(text) {
    return String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/gu, "").normalize("NFC").toLowerCase().trim();
  }

  /**
   * The names of things the system itself names (apps, settings, actions), for the person's language: `t` gives the name to
   * show, `names` every way to find it, folded: the translated and the English one. A provider that lists such things
   * matches with `names` and shows `t`, or it finds nothing for a person who doesn't use the system in English.
   */
  async language() {
    const t = await (languages.get(this.appServer) || OmniSearchProvider.readLanguage(this.appServer));
    const names = (...texts) => [...new Set(texts.filter(Boolean).flatMap((text) => {
      const capital = String(text).charAt(0).toUpperCase() + String(text).slice(1);   // search words are written small, their translations are filed under the title
      return [text, t(text), t(capital)];
    }).map(OmniSearchProvider.fold))];
    return { t, names };
  }

  /** Reads the person's language for the searches that follow: at the start, and when it was changed. */
  static readLanguage(appServer) {
    const reading = serverText(appServer).then((t) => {
      if (latest.get(appServer) === reading) languages.set(appServer, t);
      return t;
    });
    latest.set(appServer, reading);
    // Until it is read, searches go on in the language before.
    if (!languages.has(appServer)) languages.set(appServer, reading);
    return reading;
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
