import { catalogHints, CatalogHints } from "./app-center/CatalogHints.js";
import { assertMachineFeature } from "../helpers/machine-policy.js";
import { ProviderRegistry } from "./app-center/ProviderRegistry.js";
import { AutomaticUpdates } from "./app-center/AutomaticUpdates.js";
import { BaseService, withFileLock, savedOrInPlace, writeJsonAtomic, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "util";
import fs from "node:fs";
import path from "path";
import { resolveBuildDefaultPortalUrl } from "./portalUrlDefaults.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { networkProblem, sessionConnectivity } from "../helpers/network-problem.js";
import { isOffline } from "./PlatformCapabilityService.js";
import { assertAvailable, assertLiveSpace } from "../helpers/availability.js";
import { freeSpaceAt } from "../helpers/storage-space.js";

const execFileAsync = promisify(execFile);
// Per browse() call: whether a source could not reach its server and whether it used a saved copy.
const browseContext = new AsyncLocalStorage();
const FALLBACK_CURATION = Object.freeze({
  schemaVersion: 1,
  defaultDecision: { android: "allow", windows: "allow", oci: "block", cli: "block", flatpak: "allow", appmage: "allow", subsystem: "allow" },
  entries: [
    { provider: "android", appId: "askanimus.arbeitszeiterfassung2", decision: "allow", featured: true, rank: 100 },
    { provider: "windows", appId: "notepad-plus-plus", decision: "allow", featured: true, rank: 120 },
    { provider: "flatpak", appId: "app.curocalc.calculator", decision: "allow", featured: true, rank: 140 },
    { provider: "oci", appId: "alpine-toolbox", decision: "allow", featured: true, rank: 200 },
    { provider: "oci", appId: "nginx", decision: "allow", featured: true, rank: 210 },
    { provider: "oci", appId: "redis", decision: "allow", featured: false, rank: 220 },
    { provider: "oci", appId: "node-toolbox", decision: "allow", featured: false, rank: 230 },
    { provider: "cli", appId: "openai-codex", decision: "allow", featured: true, rank: 300 },
    { provider: "cli", appId: "anthropic-claude-code", decision: "allow", featured: true, rank: 310 },
    { provider: "cli", appId: "google-gemini-cli", decision: "allow", featured: true, rank: 320 },
    { provider: "cli", appId: "github-copilot-cli", decision: "allow", featured: true, rank: 330 },
    { provider: "cli", appId: "qwen-code", decision: "allow", featured: false, rank: 340 }
  ]
});
const CATEGORIES = Object.freeze([
  { id: "productivity", name: "Productivity" }, { id: "development", name: "Development" },
  { id: "games", name: "Games" }, { id: "graphics", name: "Graphics" },
  { id: "audio-video", name: "Audio & Video" }, { id: "internet", name: "Internet" },
  { id: "education", name: "Education" }, { id: "utilities", name: "Utilities" },
  { id: "system", name: "System" }, { id: "ai", name: "AI" },
  { id: "browsers", name: "Browsers" }, { id: "communication", name: "Communication" }
]);
const CONTENT_TYPES = Object.freeze([
  { id: "app", name: "Apps", icon: "grid" },
  { id: "subsystem", name: "Subsystems", icon: "cpu" },
  { id: "theme", name: "Themes", icon: "palette" },
  { id: "widget", name: "Widgets", icon: "columns-gap" },
  { id: "applet", name: "Applets", icon: "layout-text-sidebar-reverse" },
  { id: "container", name: "Containers", icon: "boxes" }
]);
export default class AppCenterService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.useEnvironment(this.userEnvironment());
    this.operationQueue = [];
    this.runningOperations = 0;
    this.maxConcurrentOperations = Math.max(1, Number(config.maxConcurrentOperations) || 2);
  }


  get automaticUpdates() { return this._automaticUpdates ||= new AutomaticUpdates(this); }

  get providers() { return this._providers ||= new ProviderRegistry(this); }

  async initialize() {
    this.useEnvironment(await this.resolveUserEnvironment());
    this.subsystems = await this.appServer.getService("SubsystemService");
    try {
      const supernet = await this.appServer.getService("OSSupernet");
      this.portalBaseUrl = String(await supernet.getPortalUrl()).replace(/\/$/, "");
    } catch {
      this.portalBaseUrl = this.resolvePortalBaseUrl();
    }
    await fs.promises.mkdir(path.dirname(this.statePath), { recursive: true });
    await fs.promises.mkdir(this.catalogCache, { recursive: true });
    // Any non-root uid can own a desktop session — live-mode's ephemeral "appmage"
    // user runs as uid 961, below the >=1000 range real installed users get, so
    // gating on >=1000 silently skipped Flathub bootstrap for every live session.
    if ((process.getuid?.() ?? 0) > 0) {
      setTimeout(() => Promise.all(this.providers.select().map(source => source.initialize?.())).catch(error => this.log.warn(`Deferred repository initialization failed: ${error.message}`)), 1500);
      this.automaticUpdates.start();
    }

  }

  /** Programs run with ENV, and the App Center's own files are in its folders. */
  useEnvironment(env) {
    this.userEnv = env;
    this.statePath = path.join(env.XDG_DATA_HOME, "appmage/app-center/state.json");
    this.catalogCache = path.join(env.XDG_CACHE_HOME, "appmage/app-center");
  }

  /** The name and home folder the account database has for this user; what the server was started with when it can't say. */
  async resolveUserEnvironment() {
    try {
      const { stdout } = await execFileAsync("getent", ["passwd", String(process.getuid?.() ?? 0)], { timeout: 3000, encoding: "utf8" });
      const [username, , , , , home] = stdout.trim().split(":");
      return this.userEnvironment(username, home);
    } catch (error) {
      this.log.warn("App Center: the account database did not answer; using the server's own HOME and USER", { code: error?.code, message: error?.message });
      return this.userEnvironment();
    }
  }

  userEnvironment(name, folder) {
    const username = name || process.env.USER || String(process.getuid?.() ?? 0);
    const given = folder || process.env.HOME;
    const home = given && given !== "/" ? given : `/home/${username}`;
    return childEnvironment({
      HOME: home,
      USER: username,
      LOGNAME: username,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME || path.join(home, ".local/share"),
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
      XDG_STATE_HOME: process.env.XDG_STATE_HOME || path.join(home, ".local/state"),
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || path.join(home, ".cache")
    });
  }

  async run(command, args, options = {}) {
    let env = options.env;
    if (!env) {
      try {
        const processService = await this.appServer.getService("OSProcessService");
        env = { ...this.userEnv, ...processService.buildUserEnvironment() };
      } catch {
        env = this.userEnv;
      }
    }
    const running = execFileAsync(command, args, { timeout: options.timeout || 60000, env });
    options.onChild?.(running.child);
    return running;
  }

  enqueueOperation(task, taskRunner, operation, release, group) {
    const entry = { task, taskRunner, operation, group };
    this.operationQueue.push(entry);
    task.onCancel = () => {
      const index = this.operationQueue.indexOf(entry);
      if (index === -1) throw new Error("Application operation already started");
      this.operationQueue.splice(index, 1);
      task.onCancel = null;
      task.metadata.indeterminate = false;
      task.phase = "cancelled";
      release();
    };
    task.status = "pending";
    task.message = `Queued: ${task.message}`;
    taskRunner.updateTask(task, {});
    this.drainOperationQueue();
  }

  drainOperationQueue() {
    while (this.runningOperations < this.maxConcurrentOperations && this.operationQueue.length) {
      // Preserve arrival order within each provider resource without holding a slot while waiting.
      const busy = this.runningOperationGroups ||= new Set();
      const index = this.operationQueue.findIndex(entry => !entry.group || !busy.has(entry.group));
      if (index < 0) return;
      const [{ task, taskRunner, operation, group }] = this.operationQueue.splice(index, 1);
      if (group) busy.add(group);
      this.runningOperations += 1;
      task.onCancel = null;
      task.status = "running";
      task.message = task.message.replace(/^Queued:\s*/, "");
      taskRunner.updateTask(task, {});
      Promise.resolve(operation()).finally(() => {
        if (group) busy.delete(group);
        this.runningOperations -= 1;
        this.drainOperationQueue();
      });
    }
  }

  // Mirrors the preflight check appmage-android-box already does for
  // Android: check available space at the actual install target before
  // starting, so a full disk fails immediately with a specific, actionable
  // message instead of partway through a download with a raw tool error
  // that only ever surfaced if the App Center detail modal was still open.
  async checkDiskSpace(label, requiredBytes, targetPath) {
    // A first install can have multiple missing parents. Never create them
    // during admission or assume an unrelated filesystem has enough space:
    // the one free-space helper measures the nearest existing parent.
    let availableBytes;
    try {
      ({ availableBytes } = await freeSpaceAt(targetPath, { nearestExisting: true }));
    } catch (error) {
      throw new Error(`Unable to check disk space for ${label} at ${targetPath}`, { cause: error });
    }
    if (availableBytes < requiredBytes) {
      const availableGb = (availableBytes / 1024 ** 3).toFixed(1);
      const requiredGb = (requiredBytes / 1024 ** 3).toFixed(1);
      throw new Error(`Not enough disk space to install ${label}: need ~${requiredGb}GiB free, only ${availableGb}GiB available at ${targetPath}. Free up space and try again.`);
    }
  }
  async getState() {
    const sources = this.providers.select();
    const providers = await Promise.all(sources.map(async source => {
      const available = await source.available();
      return { ...source.definition, available, enabled: available, chooseDestination: Boolean(source.destinations),
        supportsRepositories: Boolean(source.addRepository), runtimeState: available ? "ready" : "unavailable",
        reason: available ? null : "unavailable" };
    }));
    const repositories = this.defaultRepositories(await this.readState());
    for (const [index, source] of sources.entries()) {
      if (providers[index].available && source.repositories) repositories.push(...await source.repositories());
    }
    return { providers, repositories, categories: CATEGORIES, appTypes: sources.flatMap(source => source.formats), contentTypes: CONTENT_TYPES };
  }

  defaultRepositories(state = {}) {
    const base = this.portalBaseUrl || this.resolvePortalBaseUrl();
    return this.providers.select().flatMap(source => {
      const repository = source.constructor.repository;
      if (!repository) return [];
      const preference = state.repositories?.find(item => item.provider === repository.provider && item.id === repository.id);
      // A user's preference can disable a managed feed, never replace its origin.
      return [{ ...repository, url: base + repository.portalPath, enabled: preference?.enabled ?? repository.enabled }];
    });
  }

  // Last-resort fallback only — used when OSSupernet (the canonical resolver,
  // see initialize()) is unavailable. Delegates to the same shared default
  // AppCenterService, SubsystemService, and OSSupernet all draw from, so a
  // fallback here can never silently diverge from the real configured URL.
  resolvePortalBaseUrl() {
    return resolveBuildDefaultPortalUrl().replace(/\/$/, "");
  }

  /**
   * The catalog for the current filters. When a source could not reach its server the answer says
   * so: `problem` is offline | network-sign-in | portal-unreachable (helpers/network-problem.js,
   * from the one connectivity signal) and `savedCopy` marks rows that came from the last good copy
   * on disk (spec §2 rules 1 and 4). The client words it; no raw error or address reaches a person.
   */
  async browse(filters = {}) {
    const context = { networkFailed: false, savedCopy: false };
    const result = await browseContext.run(context, () => this.browseCatalog(filters));
    if (context.savedCopy) result.savedCopy = true;
    if (context.networkFailed) result.problem = networkProblem(await sessionConnectivity(this.appServer));
    return result;
  }

  /** A source fell back (or would have to go to the network while offline): noted for this browse only. */
  noteCatalogFallback({ savedCopy = false, network = true } = {}) {
    const context = browseContext.getStore();
    if (!context) return;
    if (network) context.networkFailed = true;
    if (savedCopy) context.savedCopy = true;
  }

  async browseCatalog(filters = {}) {
    const provider = filters.provider || "all";
    const type = filters.type || "all";
    const contentType = filters.contentType || "all";
    const query = String(filters.query || "").trim();
    const category = filters.category || "all";
    const limit = Math.max(1, Math.min(Number(filters.limit) || 120, 500));
    const fast = Boolean(filters.fast);

    const snapshots = new Map();
    // A repository or inventory change while a browse is in flight must win
    // over the older response, even when it arrives after the refresh.
    const generations = new Map();
    const requests = this.providers.select(provider)
      .filter(source => !source.definition.explicitCatalog || provider !== "all" || type !== "all")
      .filter(source => (!fast || source.definition.fast) && (type === "all" || source.formats.some(format => format.id === type)))
      .map(async source => {
        const definition = source.definition;
        generations.set(definition, source.catalogGeneration);
        if (!await source.available()) return [];
        const rows = definition.explicitCatalog && definition.boxTarget
          ? await source.browse(query, undefined, snapshot => snapshots.set(definition, snapshot))
          : await source.browse(query);
        if (!query && definition.boxTarget && !definition.explicitCatalog && !rows._providerError) {
          snapshots.set(definition, { rows, expires: Date.now() + 5 * 60000 });
        }
        return rows;
      });
    // A single provider going down (most commonly: OSPortal unreachable,
    // which every portal-backed provider depends on) must not take every
    // OTHER provider's results down with it -- flatpak and installed
    // subsystems, for instance, don't need the portal at all and should
    // still list normally. Promise.all would reject the whole browse() call
    // on any one rejection; Promise.allSettled keeps whatever succeeded.
    // When the caller asked for one specific provider, though, its error is
    // the only thing there is to report, so surface it directly rather than
    // silently returning an empty list.
    const settled = await Promise.allSettled(requests);
    // Providers that catch their own failures (browseOci/browseCli/
    // browseFlatpak/browseWindows -- see their own comments) never show up
    // as "rejected" here anymore; they mark their empty result with
    // _providerError instead. Collected either way so the caller (the App
    // Center UI) can tell "portal genuinely has nothing" apart from
    // "portal unreachable, here's nothing because everything failed" and
    // show a real retry affordance instead of a bare empty-state message.
    const providerErrors = [];
    let catalogSetup;
    for (const result of settled) {
      if (result.status === "rejected") {
        if (result.reason?.catalogSetup && requests.length === 1) {
          catalogSetup = result.reason.catalogSetup;
          continue;
        }
        if (provider !== "all") throw result.reason;
        const message = result.reason?.message || String(result.reason);
        this.log.warn(`App Center: a catalog provider failed to load: ${message}`);
        providerErrors.push(message);
      } else if (result.value?._providerError) {
        providerErrors.push(result.value._providerError);
      }
    }
    let apps = settled.filter(result => result.status === "fulfilled").flatMap(result => result.value);
    if (type !== "all") apps = apps.filter(app => app.runtimeType === type);
    if (category !== "all") apps = apps.filter(app => (app.categories || []).includes(category));
    const policy = fast ? FALLBACK_CURATION : await this.loadCurationPolicy();
    for (const [definition, snapshot] of snapshots) {
      const source = this.providers.get(definition.id);
      if (fast || snapshot.stale || source.repositoryWrites || generations.get(definition) !== source.catalogGeneration) continue;
      this.publishHints(definition, snapshot, policy);
    }
    apps = this.applyCuration(apps.map(app => this.normalizeCatalogRecord(app)), policy);
    if (contentType !== "all") apps = apps.filter(app => app.contentType === contentType);
    const stale = [...snapshots.values()].some(snapshot => snapshot.stale);
    return { apps: apps.slice(0, limit), total: apps.length, providerErrors, ...(stale ? { stale } : {}), ...(catalogSetup ? { catalogSetup } : {}) };
  }

  invalidateHints(provider) {
    this.providers.get(provider).catalogGeneration = Symbol();
    if (this.appServer) catalogHints(this.appServer).delete(provider);
  }

  publishHints(definition, snapshot, policy) {
    if (!this.appServer) return;
    const indexes = catalogHints(this.appServer);
    const { id } = definition;
    const rules = (policy.entries || []).filter(entry => entry.provider === id);
    const fallback = policy.defaultDecision?.[id] || "allow";
    const revision = snapshot.revision && JSON.stringify([snapshot.revision, fallback, rules]);
    let index = indexes.get(id);
    if (!revision || index?.revision !== revision) {
      index = new CatalogHints(definition, { ...snapshot, revision }, indexes);
      const decisions = new Map(rules.map(rule => [rule.appId, rule.decision]));
      index.allowed = key => (decisions.get(key) || fallback) === "allow";
      indexes.set(id, index);
      const current = () => indexes.get(id) === index;
      index.build(snapshot.rows, current).catch(error => {
        if (current()) indexes.delete(id);
        this.log.warn("Catalogue suggestions unavailable", error);
      });
    }
    index.installed = new Set(snapshot.installed);
  }

  async loadCurationPolicy() {
    const url = `${this.portalBaseUrl || this.resolvePortalBaseUrl()}/public/app-center/v1/curation.json`;
    try {
      const policy = await this.fetchCatalogJson("app-center-curation-v1.json", url, 60 * 1000);
      if (policy?.schemaVersion === 1 && Array.isArray(policy.entries)) return policy;
    } catch (error) { this.log.warn(`Using bundled App Center curation: ${error.message}`); }
    return FALLBACK_CURATION;
  }

  applyCuration(records, policy = FALLBACK_CURATION) {
    const entries = new Map((policy.entries || []).map(entry => [`${entry.provider}:${entry.appId}`, entry]));
    return records.flatMap(record => {
      const entry = entries.get(`${record.provider}:${record.id}`);
      const decision = entry?.decision || policy.defaultDecision?.[record.provider] || "allow";
      if (decision === "block") return [];
      const presentation = {};
      for (const key of ["name", "description", "summary", "icon"]) {
        if (typeof entry?.overrides?.[key] === "string") presentation[key] = entry.overrides[key];
      }
      return [{ ...record, ...presentation, featured: entry?.featured ?? record.featured, rank: entry?.rank ?? record.rank ?? 1000,
        categories: entry?.categories?.length ? entry.categories : record.categories, curated: Boolean(entry) }];
    }).sort((a, b) => Number(a.rank || 1000) - Number(b.rank || 1000) || String(a.name || a.id).localeCompare(String(b.name || b.id)));
  }

  async assertCatalogAllowed(providerId, appId) {
    const policy = await this.loadCurationPolicy();
    const entry = (policy.entries || []).find(item => item.provider === providerId && item.appId === appId);
    const decision = entry?.decision || policy.defaultDecision?.[providerId] || "allow";
    if (decision !== "allow") throw new Error(`${appId} is not approved by your AppMage Account's catalog policy.`);
  }

  normalizeCatalogRecord(record) {
    const contentType = record.contentType || record.kind || (record.provider === "subsystem" ? "subsystem" : "app");
    const builtIn = Boolean(record.builtIn || (record.provider === "appmage" && record.version === "system"));
    const installed = Boolean(record.installed || builtIn);
    const installable = !builtIn && record.installable !== false && Boolean(record.available);
    const removable = installed && !builtIn && record.removable !== false;
    return {
      ...record,
      contentType,
      builtIn,
      installed,
      installScope: record.installScope || (builtIn || contentType === "subsystem" ? "system" : "user"),
      capabilities: {
        install: installable && !installed,
        remove: removable,
        launch: contentType === "app" && installed && record.launchable !== false,
        update: installed && !builtIn && record.updatable !== false,
        apply: ["theme", "widget", "applet"].includes(contentType) && installed,
        start: contentType === "container" && installed && !record.running,
        stop: contentType === "container" && installed && Boolean(record.running),
        logs: contentType === "container" && installed,
        ...(record.capabilities || {})
      }
    };
  }

  async assertDesktopBoxAllowed() {
    // Existing device profiles can prohibit Android and Windows execution.
    await assertMachineFeature("subsystems");
  }

  async boxes() {
    const machines = await this.appServer.getService("org.appmage.Machines::MachinesService");
    if (!machines?.boxManager) throw new Error("Machines Box provider unavailable");
    return machines.boxManager;
  }

  async loadManagedCatalog(repository, fallbackName, maxAge = 60 * 60 * 1000, options) {
    if (!repository.url) throw new Error(`Connect to your AppMage Account to browse ${repository.name || repository.id}.`);
    const revision = Number(repository.catalogRevision || 1);
    return this.fetchCatalogJson(`${repository.provider}-${repository.id}-r${revision}.json`, repository.url, maxAge, options);
  }

  /**
   * The error a catalog read throws when neither the server nor a saved copy answered: a code and
   * the sentence for it, never the address or the library message (those go to the log). The code
   * comes from the one connectivity signal: offline, network sign-in, or the service not answering.
   */
  async catalogUnreachable(url, cause) {
    const problem = networkProblem(await sessionConnectivity(this.appServer));
    this.log.warn(`App Center: catalog not reachable (${problem})`, { url, error: cause?.message || String(cause || "") });
    const words = {
      offline: "You're offline. App Center will refresh when you're back online.",
      "network-sign-in": "This network needs you to sign in first. App Center will refresh once you're signed in.",
      "portal-unreachable": "App Center can't reach the AppMage service right now. It will try again by itself.",
    }[problem];
    return Object.assign(new Error(words), { code: "CATALOG_UNREACHABLE", problem });
  }

  async fetchCatalogJson(cacheName, url, maxAge, options) { return JSON.parse(await this.fetchCatalogText(cacheName, url, maxAge, options)); }
  async enabledRepository(provider, preferredId) {
    return this.defaultRepositories(await this.readState()).find(item =>
      item.provider === provider && item.id === preferredId && item.enabled !== false) || null;
  }

  async fetchCatalogText(cacheName, url, maxAge, { offline = false, timeoutMs = 5_000, decode } = {}) {
    const cachePath = path.join(this.catalogCache, cacheName);
    try {
      const stat = await fs.promises.stat(cachePath);
      // A date ahead of the clock (it was set back) says nothing about the age: far ahead is not fresh either.
      if (Math.abs(Date.now() - stat.mtimeMs) < maxAge) return fs.promises.readFile(cachePath, "utf8");
    } catch {}
    // Spec §2 rule 1: while the signal says offline or "sign in to this network", don't try and
    // fail: the saved copy answers, marked as such, and App Center refreshes on reconnect.
    const signalOffline = !offline && isOffline(await sessionConnectivity(this.appServer));
    if (offline || signalOffline) {
      // Callers that must never auto-connect (background registry refresh,
      // not an explicit "browse App Center" action) pass this. Serve a
      // stale cache if one exists; otherwise fail immediately instead of
      // attempting network I/O the user never asked for.
      try {
        const text = await fs.promises.readFile(cachePath, "utf8");
        if (signalOffline) this.noteCatalogFallback({ savedCopy: true });
        return text;
      } catch {
        if (signalOffline) { this.noteCatalogFallback(); throw await this.catalogUnreachable(url, "offline"); }
        throw new Error(`No cached catalog available for ${url} (offline)`);
      }
    }
    try {
      // Bulk indexes may opt into a longer deadline on explicit requests.
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "AppMageOS-AppCenter/1" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await fs.promises.mkdir(this.catalogCache, { recursive: true, mode: 0o700 });
      const text = decode ? await decode(response, this.catalogCache) : await response.text();
      const temporary = `${cachePath}.tmp`;
      await fs.promises.writeFile(temporary, text, { mode: 0o600 });
      await fs.promises.rename(temporary, cachePath);
      return text;
    } catch (error) {
      this.noteCatalogFallback();
      let text;
      try { text = await fs.promises.readFile(cachePath, "utf8"); }
      catch { throw await this.catalogUnreachable(url, error); }
      this.noteCatalogFallback({ savedCopy: true });
      this.log.warn("App Center: showing the saved catalog copy", { url, error: error.message });
      return text;
    }
  }

  inferCategories(value) {
    const text = value.toLowerCase();
    const matches = [];
    const rules = {
      development: /developer|development|code|ide|git|database|terminal/,
      games: /game|arcade|chess|strategy|puzzle/,
      graphics: /photo|image|graphic|paint|drawing|camera|gimp/,
      "audio-video": /audio|video|music|media|player|podcast|stream/,
      internet: /browser|internet|mail|chat|message|network|web/,
      education: /education|learn|school|science|math|language/,
      productivity: /office|document|calendar|note|task|productivity|finance/,
      system: /system|monitor|driver|settings|disk|package/,
      utilities: /utility|tool|archive|calculator|password|file/
    };
    for (const [category, pattern] of Object.entries(rules)) if (pattern.test(text)) matches.push(category);
    return matches.length ? matches : ["utilities"];
  }


  async boxApps(id, snapshot) {
    const state = snapshot || await this.readState();
    return this.providers.select().flatMap(source => source.collection
      ? Object.values(state[source.collection] || {}).filter(item => item.boxId === id)
          .map(item => ({ id: item.id, name: item.name, version: item.version, ...(item.command ? { command: item.command } : {}),
            ...source.boxDetails?.(item) }))
      : []);
  }

  async inventoryChanged(provider, boxId) {
    this.invalidateHints(provider);
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    await registry.refresh({ provider });
    if (boxId) this.appServer.io?.emit("app-center-content-changed", { provider, boxId });
  }

  async collect(provider, operation, options) {
    const sources = this.providers.select(provider);
    const batches = await Promise.allSettled(sources.map(async source => source[operation](options)));
    return batches.flatMap((batch, index) => {
      if (batch.status === "fulfilled") return batch.value;
      if (provider !== "all") throw batch.reason;
      this.log.warn("Unable to load " + sources[index].definition.id + " " + operation, batch.reason);
      return [];
    });
  }

  async listInstalled(providerId = "all", options = {}) {
    const [records, hidden] = await Promise.all([
      this.collect(providerId, "installed", options), options.visibility || this.getHiddenApps()
    ]);
    return records.flatMap(record => {
      const suppressed = Boolean(hidden[record.provider]?.includes(record.id));
      if (suppressed && !options.includeHidden) return [];
      return [this.normalizeCatalogRecord({ ...record, hidden: suppressed })];
    });
  }

  /**
   * { apps, unchecked: [{ provider, name }], problem? }. `unchecked` are the sources with installed apps whose newest
   * versions could not be read now (also when only a saved copy answered): nobody may say then that everything is up to
   * date. `problem` is the network's part in it, as in browse().
   */
  async listUpdates(providerId = "all") {
    let networkFailed = false;
    const answers = await Promise.all(this.providers.select(providerId).map(async source => {
      if (!await source.available()) return { apps: [] };
      const context = { networkFailed: false, savedCopy: false };
      let apps = [], failure = null;
      try { apps = await browseContext.run(context, () => source.updates()); }
      catch (error) { failure = error; }
      if (!failure && !context.networkFailed && !context.savedCopy) return { apps };
      const { id, name } = source.definition;
      this.log.warn(`The updates of ${id} could not be checked`, { code: failure?.code, error: failure?.message });
      const installed = apps.length ? apps : await source.installed().catch(() => [null]);
      networkFailed ||= context.networkFailed || Boolean(failure?.problem);
      return { apps, unchecked: installed.length ? { provider: id, name } : null };
    }));
    const unchecked = answers.map(answer => answer.unchecked).filter(Boolean);
    const offline = unchecked.length && (networkFailed || isOffline(await sessionConnectivity(this.appServer)));
    return { apps: answers.flatMap(answer => answer.apps), unchecked, ...(offline ? { problem: networkProblem(await sessionConnectivity(this.appServer)) } : {}) };
  }

  async planInstall(providerId, appId, repository, destination, operation = "install") {
    const source = this.providers.get(providerId);
    if (!source.run) throw new Error("This provider does not install applications");
    if (operation !== "install" && !source.definition.transactionPlan) throw new Error("Unsupported plan operation");
    const { actions, ...plan } = await source.plan(appId, { repository, destination, operation });
    const ready = plan.executable !== false;
    return { ...plan, appId, provider: providerId, repository, scope: source.definition.scope || "user",
      actions: ready ? [...actions, operation + "-" + providerId + "-application"] : actions, networkRequired: true,
      rebootRequired: false, executable: ready && await source.available() };
  }

  operationRequiresElevation(id) { return this.providers.get(id).definition.scope === "system"; }

  async getAppDetails(providerId, appId) {
    const source = this.providers.get(providerId);
    const record = await source.details(appId);
    const found = (await source.installed()).find(item => item.id === appId);
    const current = found && source.installedFacts ? source.installedFacts(found) : found;
    return this.normalizeCatalogRecord({
      id: appId, name: appId, provider: providerId, categories: ["utilities"], screenshots: [],
      ...record, ...(current ? { ...current, installed: true, version: current.version || record?.version,
        repository: current.repository || record?.repository } : {})
    });
  }

  async mutate(operation, providerId, appId, options = {}) {
    const source = this.providers.get(providerId);
    if (!source.run) throw new Error("Unsupported operation for " + providerId);
    // Installing and updating download: refused with the resolver's words while offline or behind a
    // network sign-in page (spec §2 rule 1), instead of a task that fails partway. Removal is local.
    if (operation !== "uninstall") await assertAvailable("network.internet");
    // While trying AppMageOS everything downloaded is kept in memory: ask first when little is left.
    if (operation !== "uninstall") await assertLiveSpace(null, { confirmed: options.spaceConfirmed === true });
    if (appId && operation !== "uninstall" && !source.definition.ownPolicy) await this.assertCatalogAllowed(providerId, appId);
    if (options.destination && !source.definition.boxTarget) throw new Error("Unsupported Box destination");
    return source.run(operation, appId, options);
  }

  install(provider, id, repository, destination, approved, spaceConfirmed = false) { return this.mutate("install", provider, id, { repository, destination, approved, spaceConfirmed }); }
  uninstall(provider, id, options = {}) { return this.mutate("uninstall", provider, id, options); }
  update(provider = "flatpak", id = null, options = {}) { return this.mutate("update", provider, id, options); }

  async launch(provider, id, options = {}) {
    const source = this.providers.get(provider);
    if (!source.launch) throw new Error("This provider has no launch action");
    return source.launch(id, options);
  }

  async search(query, providerId = "all") { return this.browse({ query, provider: providerId }); }

  repositorySource(provider, id, method) {
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(id)) throw new Error("Invalid repository ID.");
    const source = this.providers.get(provider);
    if (source.constructor.repository?.id === id) throw new Error("Managed catalogs can only be enabled or disabled");
    if (!source[method]) throw new Error("This provider does not support custom repositories");
    return source;
  }

  // Invalidate both sides of a write. A browse can start after the first
  // invalidation and still read the old settings before the atomic rename.
  async changeRepository(source, change) {
    const provider = source.definition.id;
    source.repositoryWrites = (source.repositoryWrites || 0) + 1;
    this.invalidateHints(provider);
    try { return await change(); }
    finally {
      source.repositoryWrites--;
      this.invalidateHints(provider);
    }
  }

  async addRepository(repository) {
    const url = new URL(repository.url);
    // What leaves the computer uses TLS: http is only for a server on this computer.
    const allowed = ["https:", "file:"].includes(url.protocol) || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    if (!allowed || url.username || url.password) throw Object.assign(new Error("Unsupported repository URL: use https, or a file address on this computer."), { code: "INVALID_COMMAND_INPUT" });
    const source = this.repositorySource(repository.provider, repository.id, "addRepository");
    await this.changeRepository(source, () => source.addRepository(repository));
    return source.repositories();
  }

  async removeRepository(provider, id) {
    const source = this.repositorySource(provider, id, "removeRepository");
    await this.changeRepository(source, () => source.removeRepository(id));
    return source.repositories();
  }

  async setRepositoryEnabled(provider, id, enabled) {
    const source = this.providers.get(provider);
    if (source.constructor.repository?.id !== id) {
      this.repositorySource(provider, id, "setRepositoryEnabled");
      await this.changeRepository(source, () => source.setRepositoryEnabled(id, enabled));
      return source.repositories();
    }
    return this.changeRepository(source, () => withFileLock(this.statePath, async () => {
      const state = await this.readState();
      state.repositories = (state.repositories || []).filter(item => item.provider !== provider || item.id !== id);
      state.repositories.push({ provider, id, enabled });
      await savedOrInPlace(writeJsonAtomic(this.statePath, state, { mode: 0o600 }));
      return this.defaultRepositories(state);
    }));
  }

  async commandExists(command) { try { await this.run("sh", ["-c", `command -v "$1" > /dev/null`, "sh", command]); return true; } catch { return false; } }
  async safeSubsystems() { try { return await this.subsystems.list(); } catch { return []; } }

  // --- App Visibility ---

  async getHiddenApps(provider = "all") {
    try {
      const config = await this.appServer.getService("OSConfigurationService");
      const hidden = (await config.getSettings("hidden-apps")) || {};
      if (provider === "all") return hidden;
      return hidden[provider] || [];
    } catch { return provider === "all" ? {} : []; }
  }

  hideApp(provider, appId) { return this.setHidden(provider, appId, true); }
  unhideApp(provider, appId) { return this.setHidden(provider, appId, false); }

  async setHidden(provider, appId, hidden) {
    this.providers.get(provider);
    const config = await this.appServer.getService("OSConfigurationService");
    await config.updateSettingsStrict("hidden-apps", current => {
      const ids = new Set(current[provider] || []);
      if (hidden) ids.add(appId);
      else ids.delete(appId);
      return { ...current, [provider]: [...ids] };
    });
    await this.inventoryChanged(provider);
    return { success: true, provider, appId, hidden };
  }

  // App Center runs in its own WebKitGTK window, a separate JS realm from
  // the desktop shell (dock/launcher/system overlay) — a same-window
  // CustomEvent cannot reach them. Round-tripping through the server, like
  // every other cross-window signal in this app, is what actually works.
  setAppCenterOpen(open) {
    if (this.appServer.io) this.appServer.io.emit("app-center-open-changed", { open: Boolean(open) });
    return { success: true, open: Boolean(open) };
  }

  async readState() {
    try { return JSON.parse(await fs.promises.readFile(this.statePath, "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return { repositories: [] };
      throw error;
    }
  }

  // Downloads and guest operations may run concurrently. Publish only the
  // affected installation, never the stale snapshot from before the task.
  async writeState(snapshot, collection, id) {
    const changed = new Set();
    await withFileLock(this.statePath, async () => {
      const state = await this.readState();
      if (id === undefined) state[collection] = snapshot[collection];
      else {
        state[collection] ||= {};
        // A removal has no new record. Preserve its destination for live subscribers.
        const before = state[collection][id]?.boxId;
        const after = snapshot[collection]?.[id]?.boxId;
        if (before) changed.add(before);
        if (after) changed.add(after);
        if (Object.hasOwn(snapshot[collection] || {}, id)) state[collection][id] = snapshot[collection][id];
        else delete state[collection][id];
      }
      await savedOrInPlace(writeJsonAtomic(this.statePath, state, { mode: 0o600 }));
    });
    // A disconnected desktop cannot invalidate an already committed installation.
    for (const boxId of changed) {
      try { this.appServer?.io?.emit("boxes-changed", { id: boxId }); }
      catch (error) { this.log.warn("Unable to refresh Box inventory", error); }
    }
  }
}
