import { contractError } from "@appmage/app-sdk";

/**
 * A group operation where some items failed (usage B2/B3). The message counts what succeeded and names the first
 * failure; `partial` carries the same facts for a translated dialog.
 */
export function partialError(operation, total, failures, pathOf) {
  const first = failures[0] || {};
  const name = basename(String(pathOf(first) || ""));
  const code = first.code || "FAILED";
  const done = Math.max(0, total - failures.length);
  const verb = operation === "trash" ? "Moved" : "Restored";
  const where = operation === "trash" ? " to the Trash" : "";
  const message = `${verb} ${done} of ${total} items${where}. "${name}" could not be ${operation === "trash" ? "moved" : "restored"} (${code})`;
  const error = contractError(operation === "trash" || code === "TARGET_EXISTS" ? "CONTROL_NOT_ACTIONABLE" : "VERIFICATION_FAILED", message);
  error.partial = { operation, done, total, failed: failures.length, name, code };
  return error;
}

export const VIEW_MODES = ["icon", "grid", "tree"];
export const SORT_FIELDS = ["name", "size", "type", "date"];
export const CONFLICT_POLICIES = ["refuse", "replace"];
const CONTROL = /[\u0000-\u001f\u007f]/u;
const PATH_MAX = 4096;
const DIGEST_LIMIT = 8 * 1024 * 1024;
const text = (value, max) => String(value ?? "").slice(0, max);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const dirname = value => (value.lastIndexOf("/") <= 0 ? "/" : value.slice(0, value.lastIndexOf("/")));
const basename = value => value.slice(value.lastIndexOf("/") + 1);
const join = (dir, name) => (dir === "/" ? `/${name}` : `${dir}/${name}`);

/** A canonical absolute path (no .., no empty segments, no control characters) or an exact error. */
export function canonicalPath(value, { allowTilde = false } = {}) {
  const raw = String(value ?? "");
  if (allowTilde && /^~(\/.*)?$/u.test(raw) && !raw.includes("..")) return raw === "~" ? "~" : raw.replace(/\/+$/u, "");
  if (!raw.startsWith("/") || raw.length > PATH_MAX || CONTROL.test(raw) || raw.split("/").some((part, index, all) => part === ".." || part === "." || (part === "" && index !== 0 && index !== all.length - 1))) {
    throw contractError("INVALID_COMMAND_INPUT", "A canonical absolute path is required");
  }
  return raw.length > 1 ? raw.replace(/\/+$/u, "") : raw;
}

export function safeName(value) {
  const name = String(value ?? "");
  if (!name || name === "." || name === ".." || name.length > 255 || /[\/\u0000-\u001f\u007f]/u.test(name)) throw contractError("INVALID_COMMAND_INPUT", "A name must be 1-255 printable characters without slashes");
  return name;
}

/**
 * Files domain: the ONE place Files operations are validated and executed. The toolbar, hotkeys, context actions, inline editors,
 * clipboard and drag-and-drop call these methods through the shared command executor, as does the agent contract. Every mutation
 * is confirmed against the actual filesystem through FileManagerRpc (listing, metadata and content digest), never from the
 * browser's cached items. Background tasks (copy, move, delete) are polled until their effect is visible or the wait expires.
 */
export class FilesModel {
  constructor({ app, isLive }) {
    this.app = app;
    this.isLive = isLive || (() => true);
    this.listeners = new Set();
    this.home = null;
    this.pollMs = 8000;           // how long a verification waits for a background effect to appear
    this.transferWaitMs = 25_000; // copies and moves of large trees are given longer
  }

  dispose() { void this.search?.retire(); this.listeners.clear(); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }

  get alive() { return this.isLive() && !this.app.destroyed; }
  get ready() { return this.alive && Boolean(this.app.browser) && Boolean(this.app.sidebar) && Boolean(this.app.breadcrumbs); }
  rpc(method, params) { return this.app.rpc(method, params); }

  live() {
    if (!this.alive) throw contractError("STALE_TARGET", "The Files window changed or was closed");
    if (!this.ready) throw contractError("TARGET_NOT_READY", "Files is still starting");
    return this.app;
  }

  async homeDirectory() {
    if (!this.home) {
      const dirs = await this.rpc("FileManagerRpc.getUserDirectories", {});
      if (typeof dirs?.home !== "string" || !dirs.home.startsWith("/")) throw contractError("TARGET_NOT_READY", "The home directory is unknown");
      this.home = dirs.home.replace(/\/+$/u, "");
    }
    return this.home;
  }

  async absolute(path, options) {
    // "~/Documents/x" resolves to the real home here, so every caller accepts it (the
    // Assistant's compress of "~/..." failed on "A canonical absolute path is required").
    const canonical = canonicalPath(path, { allowTilde: true, ...options });
    if (canonical === "~") return this.homeDirectory();
    if (canonical.startsWith("~/")) return join(await this.homeDirectory(), canonical.slice(2));
    return canonical;
  }

  // ---- state ------------------------------------------------------------------------------------------------------------------
  snapshot() {
    if (!this.alive) return { ready: false };
    const app = this.app;
    const load = app.workspaceLoadState || {};
    const tab = app.currentTab;
    return {
      ready: this.ready,
      activeTabId: app.activeTabId ? text(app.activeTabId, 128) : null,
      tabs: (app._tabs || []).slice(0, 32).map(item => ({ id: text(item.id, 128), path: text(item.path, PATH_MAX), customTitle: item.customTitle ? text(item.customTitle, 128) : null })),
      path: text(app.currentPath, PATH_MAX),
      readOnly: Boolean(tab?.readOnly),
      load: { phase: text(load.phase, 16), loadId: Number.isInteger(load.loadId) ? load.loadId : 0, entryCount: Number.isInteger(load.entryCount) ? load.entryCount : null },
      history: { index: app.historyIndex, length: app.history.length, canBack: app.historyIndex > 0, canForward: app.historyIndex < app.history.length - 1 },
      view: VIEW_MODES.includes(app.viewMode) ? app.viewMode : "icon",
      sort: { by: SORT_FIELDS.includes(app.browser?.sortBy) ? app.browser.sortBy : "name", order: app.browser?.sortOrder === "desc" ? "desc" : "asc" },
      showHidden: app.showHidden === true,
      panels: { preview: app.previewExpanded !== false, sidebar: app.sidebarExpanded !== false, widePreview: app.previewWide === true, rightTab: app.activeRightTab === "properties" ? "properties" : "preview" },
      selection: { count: app.browser?.selectedIds?.size ?? 0 },
      search: this.search?.snapshot() || { phase: "idle", count: 0 },
      terminal: this.terminalState()
    };
  }

  // ---- embedded terminal drawer --------------------------------------------------------------------------------------
  /** The toolbar link, the view menu and the contract command all end in the app's one serialised toggle. */
  async setTerminalOpen({ open }) {
    const app = this.live();
    if (typeof app.toggleTerminal !== "function") throw contractError("CONTROL_NOT_ACTIONABLE", "The terminal drawer is not available");
    try {
      return await app.toggleTerminal(open === true);
    } catch (error) {
      if (error?.code === "TERMINAL_UNAVAILABLE" || error?.code === "STALE_TARGET") throw contractError(error.code, error.message);
      throw error;
    }
  }

  /** Bounded, content-free drawer state: no session id, title, cwd or output. The drawer never follows folder changes. */
  terminalState() {
    const app = this.app;
    const panel = app.terminalPanel;
    const sessions = Array.isArray(panel?.sessions) ? panel.sessions.length : 0;
    const open = app.terminalExpanded === true && app.bottomDrawer?.dataset?.collapsed === "false";
    return { open, ready: Boolean(panel) && !panel._destroyed && sessions > 0, sessionCount: sessions, followsFolder: false, height: Number.isFinite(app.terminalHeight) ? Math.round(app.terminalHeight) : null };
  }

  /** True when the owning PTY service lists every shell this drawer owns (and at least one) as not exited. */
  async terminalSessionsExist() {
    const panel = this.app.terminalPanel;
    const ids = Array.isArray(panel?.sessions) ? panel.sessions.map(session => String(session.id)) : [];
    if (!ids.length) return false;
    const listed = await this.rpc("TerminalRpc.listSessions");
    const live = new Set((Array.isArray(listed) ? listed : []).filter(item => item && item.exited !== true).map(item => String(item.id)));
    return ids.every(id => live.has(id));
  }

  entries({ limit = 100, offset = 0 } = {}) {
    const items = this.app.browser?.items || [];
    const selected = this.app.browser?.selectedIds || new Set();
    const rows = items.slice(offset, offset + limit).map(item => ({
      name: text(item.name, 255), path: text(item.path, PATH_MAX), isDir: item.isDir === true, isSymlink: item.isSymlink === true,
      size: Number.isFinite(item.size) ? item.size : 0, mtime: Number.isFinite(item.mtime) ? item.mtime : null, selected: selected.has(item.path)
    }));
    return { path: text(this.app.currentPath, PATH_MAX), total: items.length, offset, returned: rows.length, truncated: offset + rows.length < items.length, rows };
  }

  // ---- listing helpers --------------------------------------------------------------------------------------------------------
  async list(directory) {
    const result = await this.rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: true });
    if (!Array.isArray(result?.files)) throw contractError("TARGET_NOT_FOUND", "The directory could not be listed");
    return { files: result.files, readOnly: result.readOnly === true };
  }

  async find(path) {
    const parent = dirname(path);
    try {
      const listing = await this.list(parent);
      return listing.files.find(item => item.path === path || item.name === basename(path)) || null;
    } catch { return null; }
  }

  async requireEntry(path) {
    const entry = await this.find(path);
    if (!entry) throw contractError("TARGET_NOT_FOUND", `No such file or folder: ${basename(path)}`);
    return entry;
  }

  async requireWritableDirectory(directory) {
    let listing;
    try { listing = await this.list(directory); } catch { throw contractError("TARGET_NOT_FOUND", "The target folder does not exist"); }
    if (listing.readOnly) throw contractError("CONTROL_NOT_ACTIONABLE", "The target folder is read-only");
    return listing;
  }

  async digest(path, size) {
    if (!Number.isFinite(size) || size > DIGEST_LIMIT) return null;
    try { return (await this.rpc("FileManagerRpc.getFileDigest", { filePath: path }))?.sha256 ?? null; } catch { return null; }
  }

  async until(check, timeout = this.pollMs) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() >= deadline) return null;
      await sleep(150);
    }
  }

  /**
   * The exact owning background task, read until it is terminal. Dispatch is not completion: the task identity retained
   * from the request is looked up in the task list and its per-path results are what the caller verifies.
   */
  async awaitTask(taskId, timeout = this.transferWaitMs) {
    if (typeof taskId !== "string" || !taskId) return null;
    return this.until(async () => {
      const records = await this.rpc("TaskRunnerRpc.listTasks", {});
      const task = (Array.isArray(records) ? records : []).find(item => item?.id === taskId);
      return task && ["completed", "failed", "cancelled"].includes(task.status) ? task : null;
    }, timeout);
  }

  /** Why a terminal task does not count as success; null when it completed and every path ended in an accepted state. */
  taskFailure(task, accepted) {
    if (!task) return { reason: "task-not-terminal" };
    if (task.status !== "completed") return { reason: `task-${task.status}`, error: task.error || null };
    const results = Array.isArray(task.metadata?.results) ? task.metadata.results : null;
    if (!results || !results.length) return { reason: "task-results-missing" };
    const bad = results.filter(item => !accepted.includes(item?.state) || item?.cleanup?.ok === false);
    if (bad.length) return { reason: "task-path-failed", paths: bad.slice(0, 8).map(item => ({ path: item.path || item.source, state: item.state, code: item.code || null })) };
    return null;
  }

  /** The user's home and the standard folders (and every ancestor of them) are never deletable or trashable by one command. */
  async protectedPaths() {
    const dirs = await this.rpc("FileManagerRpc.getUserDirectories", {});
    const keep = new Set(Object.values(dirs || {}).filter(value => typeof value === "string"));
    const trash = dirs?.trash;
    return { keep, trash: typeof trash === "string" ? trash : null, home: this.home || dirs?.home };
  }

  async guardDestructive(paths) {
    const { keep, trash, home } = await this.protectedPaths();
    for (const path of paths) {
      const normal = path.replace(/\/+$/u, "") || "/";
      if (normal === "/" || keep.has(normal) || (home && (home === normal || home.startsWith(`${normal}/`)))) throw contractError("CONTROL_NOT_ACTIONABLE", `Refusing to remove a protected folder: ${basename(normal) || "/"}`);
      if (trash && (normal === trash || normal === dirname(trash))) throw contractError("CONTROL_NOT_ACTIONABLE", "Refusing to remove the Trash folder itself");
    }
  }

  // ---- navigation and presentation --------------------------------------------------------------------------------------------
  async navigate({ path }) {
    const app = this.live();
    const target = canonicalPath(path, { allowTilde: true });
    const tabId = app.activeTabId;
    const state = await app.navigateDirect(target);
    if (app.activeTabId !== tabId || state?.phase === "stale") throw contractError("STALE_TARGET", "Files tab/path changed during navigation");
    if (state?.phase === "failed") throw contractError("TARGET_NOT_FOUND", "The directory could not be listed");
    if (state?.phase !== "ready" || state.directoryPath !== target) throw contractError("TARGET_NOT_READY", "The directory did not finish loading");
    this.notify();
    return { tabId: String(tabId), directoryPath: target, loadId: state.loadId, entryCount: state.entryCount };
  }

  async goHistory({ direction }) {
    const app = this.live();
    if (direction === "up") {
      if (app.currentPath === "/" || app.currentPath === "") throw contractError("CONTROL_NOT_ACTIONABLE", "Already at the root");
      return this.navigate({ path: dirname(await this.absolute(app.currentPath, { allowTilde: true })) });
    }
    const offset = direction === "back" ? -1 : 1;
    const next = app.historyIndex + offset;
    if (next < 0 || next >= app.history.length) throw contractError("CONTROL_NOT_ACTIONABLE", `There is nothing to go ${direction} to`);
    // the index is committed by navigateDirect only after the listing succeeded
    const state = await app.navigateDirect(app.history[next], true, { historyIndex: next });
    if (state?.phase === "failed") throw contractError("TARGET_NOT_FOUND", "The directory could not be listed; the previous folder and history are unchanged");
    if (state?.phase !== "ready") throw contractError("TARGET_NOT_READY", "The directory did not finish loading");
    this.notify();
    return { tabId: String(app.activeTabId), directoryPath: app.currentPath, loadId: state.loadId, entryCount: state.entryCount };
  }

  async refresh() {
    const app = this.live();
    const tabId = String(app.activeTabId);
    const directoryPath = app.currentPath;
    const before = app._workspaceLoadId;
    await app.refreshWorkspace();
    // A directory watch may supersede our request while its RPC is in flight.
    // Await the latest completed listing of THIS tab/folder, never an unrelated
    // view or a transient loading snapshot. No filesystem mutation is retried.
    const state = await this.until(() => {
      this.live();
      if (String(app.activeTabId) !== tabId || app.currentPath !== directoryPath) throw contractError("STALE_TARGET", "Files tab/path changed during refresh");
      const current = app.workspaceLoadState;
      if (current?.tabId !== tabId || current.directoryPath !== directoryPath || current.loadId <= before) return null;
      if (current.phase === "failed") throw contractError("TARGET_NOT_FOUND", "The directory could not be listed");
      return current.phase === "ready" ? { ...current } : null;
    }, 5000);
    if (!state) throw contractError("TARGET_NOT_READY", "The directory did not finish refreshing");
    this.notify();
    return { tabId, directoryPath, loadId: state.loadId, advanced: state.loadId > before, phase: state.phase, entryCount: state.entryCount };
  }

  setView({ mode }) { const app = this.live(); app.changeViewMode(mode); this.notify(); return { mode: app.viewMode }; }

  setSort({ by, order }) {
    const app = this.live();
    app.browser.sortBy = by;
    app.browser.sortOrder = order;
    app.browser.render();
    app.refreshMenu();
    this.notify();
    return { by, order };
  }

  async setHidden({ show }) {
    const app = this.live();
    if (app.showHidden !== show) app.toggleHiddenFiles();
    await this.until(() => app.workspaceLoadState?.phase === "ready", 5000);
    this.notify();
    return { show: app.showHidden };
  }

  setPanels(patch) {
    const app = this.live();
    if (!Object.keys(patch).length) throw contractError("INVALID_COMMAND_INPUT", "Provide at least one panel setting");
    if (patch.preview !== undefined && (app.previewExpanded !== false) !== patch.preview) app.togglePreviewPanel();
    if (patch.sidebar !== undefined && (app.sidebarExpanded !== false) !== patch.sidebar) app.toggleSidebar();
    if (patch.widePreview !== undefined && (app.previewWide === true) !== patch.widePreview) app.toggleWidePreview();
    if (patch.rightTab !== undefined) app.setRightTab(patch.rightTab);
    this.notify();
    return { applied: patch };
  }

  // ---- tabs -------------------------------------------------------------------------------------------------------------------
  async newTab({ path }) {
    const app = this.live();
    if ((app._tabs || []).length >= 32) throw contractError("CONTROL_NOT_ACTIONABLE", "At most 32 tabs");
    const target = path === undefined ? app.currentPath : canonicalPath(path, { allowTilde: true });
    const before = new Set(app._tabs.map(item => item.id));
    app.newTab(target);
    const created = app._tabs.find(item => !before.has(item.id));
    if (!created) throw contractError("CONTROL_NOT_ACTIONABLE", "The tab was not created");
    await this.until(() => app.workspaceLoadState?.tabId === String(created.id) && app.workspaceLoadState.phase !== "loading", 5000);
    this.notify();
    return { tabId: String(created.id), path: target };
  }

  tab(tabId) {
    const found = (this.app._tabs || []).find(item => String(item.id) === tabId);
    if (!found) throw contractError("TARGET_NOT_FOUND", "No such tab");
    return found;
  }

  selectTab({ tabId }) {
    const app = this.live();
    const tab = this.tab(tabId);
    app.selectTab(tab.id);
    this.notify();
    return { tabId: String(tab.id) };
  }

  closeTab({ tabId }) {
    const app = this.live();
    const tab = this.tab(tabId);
    if (app._tabs.length <= 1) throw contractError("CONTROL_NOT_ACTIONABLE", "The last tab cannot be closed");
    const remaining = app._tabs.length - 1;
    app.onTabClosed(tab.id);
    this.notify();
    return { closedTabId: tabId, remaining };
  }

  // ---- selection --------------------------------------------------------------------------------------------------------------
  setSelection({ paths, all }) {
    const app = this.live();
    if ((paths === undefined) === (all === undefined)) throw contractError("INVALID_COMMAND_INPUT", "Provide exactly one of paths or all");
    const items = app.browser.items;
    const byPath = new Map(items.map(item => [item.path, item]));
    let chosen;
    if (all !== undefined) chosen = all ? [...items] : [];
    else {
      const unique = [...new Set(paths.map(value => canonicalPath(value)))];
      const missing = unique.find(value => !byPath.has(value));
      if (missing) throw contractError("TARGET_NOT_FOUND", `Not in the current folder: ${basename(missing)}`);
      chosen = unique.map(value => byPath.get(value));
    }
    app.browser.selectedIds.clear();
    for (const item of chosen) app.browser.selectedIds.add(item.path);
    app.handleSelectionChanged(chosen);
    app.browser.updateSelections();
    this.notify();
    return { count: chosen.length, paths: chosen.slice(0, 200).map(item => item.path) };
  }

  // ---- reading ----------------------------------------------------------------------------------------------------------------
  async readEntry({ path, digest = false }) {
    this.live();
    const target = await this.absolute(path, { allowTilde: true });
    const entry = await this.requireEntry(target);
    let sha256 = null;
    if (digest && !entry.isDir) {
      if (entry.size > DIGEST_LIMIT) throw contractError("CONTROL_NOT_ACTIONABLE", "The file is too large for a bounded digest");
      sha256 = await this.digest(target, entry.size);
    }
    return { path: target, name: text(entry.name, 255), isDir: entry.isDir === true, isSymlink: entry.isSymlink === true, size: entry.size ?? 0, mtime: entry.mtime ?? null, sha256 };
  }

  // ---- mutations --------------------------------------------------------------------------------------------------------------
  async createEntry({ kind, name, parentPath }) {
    const app = this.live();
    safeName(name);
    const parent = await this.absolute(parentPath ?? app.currentPath, { allowTilde: true });
    const listing = await this.requireWritableDirectory(parent);
    if (listing.files.some(item => item.name === name)) throw contractError("CONTROL_NOT_ACTIONABLE", `"${name}" already exists`);
    await this.rpc(kind === "folder" ? "FileManagerRpc.createDirectory" : "FileManagerRpc.createFile", { parentPath: parent, name });
    if (parent === (await this.absolute(app.currentPath, { allowTilde: true }))) await app.refreshWorkspace();
    this.notify();
    return { path: join(parent, name), kind, parent };
  }

  async renameEntry({ path, newName, onConflict = "refuse" }) {
    const app = this.live();
    safeName(newName);
    const source = await this.absolute(path);
    const entry = await this.requireEntry(source);
    const parent = dirname(source);
    const listing = await this.requireWritableDirectory(parent);
    const target = join(parent, newName);
    if (target === source) throw contractError("INVALID_COMMAND_INPUT", "The new name equals the current name");
    if (listing.files.some(item => item.name === newName) && onConflict !== "replace") throw contractError("CONTROL_NOT_ACTIONABLE", `"${newName}" already exists; pass onConflict: "replace" to replace it`);
    const sha256 = entry.isDir ? null : await this.digest(source, entry.size);
    // the policy reaches the owning backend, so a competing writer cannot be overwritten by a stale preflight
    await this.rpc("FileManagerRpc.renameOrMove", { sourcePath: source, targetPath: target, onConflict });
    await app.refreshWorkspace();
    this.notify();
    return { from: source, to: target, isDir: entry.isDir === true, sha256, size: entry.size ?? 0 };
  }

  /** Create one NEW archive from entries of one folder. The archive name is exact; an existing name is refused. */
  async compress({ paths, archiveName, format, targetDirectory, onConflict = "refuse" }) {
    this.live();
    safeName(archiveName);
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    const parent = dirname(sources[0]);
    if (sources.some(source => dirname(source) !== parent)) throw contractError("INVALID_COMMAND_INPUT", "All items must be in the same folder");
    for (const source of sources) await this.requireEntry(source);
    const folder = await this.absolute(targetDirectory ?? parent, { allowTilde: true });
    const listing = await this.requireWritableDirectory(folder);
    if (!archiveName.endsWith(`.${format}`)) throw contractError("INVALID_COMMAND_INPUT", `The archive name must end with .${format}`);
    if (listing.files.some(item => item.name === archiveName) && onConflict !== "replace") throw contractError("CONTROL_NOT_ACTIONABLE", `"${archiveName}" already exists; pass onConflict: "replace" to replace it`);
    const archivePath = join(folder, archiveName);
    if (sources.includes(archivePath)) throw contractError("INVALID_COMMAND_INPUT", "The archive cannot contain itself");
    const started = await this.rpc("FileManagerRpc.compressPaths", { paths: sources, archivePath, format, onConflict });
    this.notify();
    return { archivePath, format, names: sources.map(basename), taskId: typeof started?.taskId === "string" ? started.taskId : null };
  }

  /** Extract an archive into a folder (the archive's own folder by default); existing entries are refused per entry. */
  async extract({ archivePath, targetDirectory, onConflict = "refuse" }) {
    this.live();
    const archive = await this.absolute(archivePath);
    const entry = await this.requireEntry(archive);
    if (entry.isDir) throw contractError("INVALID_COMMAND_INPUT", "A folder is not an archive");
    const target = await this.absolute(targetDirectory ?? dirname(archive), { allowTilde: true });
    await this.requireWritableDirectory(target);
    // the archive's own top-level names, read through the owning listing, tell verification what must arrive
    let listing;
    try { listing = await this.rpc("FileManagerRpc.listDirectory", { directoryPath: archive, showHidden: true }); }
    catch { throw contractError("CONTROL_NOT_ACTIONABLE", "The archive cannot be read"); }
    const names = [...new Set((listing?.files || []).map(item => String(item.name).split("/")[0]).filter(Boolean))].slice(0, 200);
    if (!names.length) throw contractError("CONTROL_NOT_ACTIONABLE", "The archive lists no entries");
    const started = await this.rpc("FileManagerRpc.extractArchive", { archivePath: archive, targetPath: target, onConflict });
    this.notify();
    return { archivePath: archive, target, names, taskId: typeof started?.taskId === "string" ? started.taskId : null };
  }

  async transfer({ paths, targetDirectory, move = false, onConflict = "refuse" }) {
    const app = this.live();
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    const target = await this.absolute(targetDirectory, { allowTilde: true });
    const targetListing = await this.requireWritableDirectory(target);
    const names = new Set(targetListing.files.map(item => item.name));
    const plan = [];
    for (const source of sources) {
      const entry = await this.requireEntry(source);
      if (entry.isDir && (target === source || target.startsWith(`${source}/`))) throw contractError("INVALID_COMMAND_INPUT", "A folder cannot be moved or copied into itself");
      const sameDirectory = dirname(source) === target;
      if (move && sameDirectory) throw contractError("INVALID_COMMAND_INPUT", "The item is already in that folder");
      if (!sameDirectory && names.has(entry.name) && onConflict !== "replace") throw contractError("CONTROL_NOT_ACTIONABLE", `"${entry.name}" already exists in the target; pass onConflict: "replace" to replace it`);
      plan.push({ source, name: entry.name, isDir: entry.isDir === true, size: entry.size ?? 0, sha256: entry.isDir ? null : await this.digest(source, entry.size), sameDirectory });
    }
    if (move) await this.guardDestructive(sources);
    const started = await this.rpc("FileManagerRpc.copyOrMove", { sourcePaths: sources, targetDirectory: target, isMove: move, onConflict });
    return { target, move, plan, existingBefore: [...names], taskId: typeof started?.taskId === "string" ? started.taskId : null };
  }

  async trash({ paths }) {
    const app = this.live();
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    const trashDir = (await this.protectedPaths()).trash;
    if (!trashDir) throw contractError("TARGET_NOT_READY", "The Trash location is unknown");
    for (const source of sources) await this.requireEntry(source);
    await this.guardDestructive(sources);
    for (const source of sources) if (source.startsWith(`${trashDir}/`)) throw contractError("INVALID_COMMAND_INPUT", "Items already in the Trash cannot be trashed again");
    const before = new Set((await this.list(trashDir).catch(() => ({ files: [] }))).files.map(item => item.name));
    const trashed = await this.rpc("FileManagerRpc.trashPaths", { paths: sources });
    // usage B3: refresh first, so the view shows what really moved, then report the count and the first failure
    await app.refreshWorkspace().catch(() => {});
    const failures = (trashed?.results || []).filter(item => item.trashed !== true);
    if (failures.length) throw partialError("trash", sources.length, failures, item => item.path);
    this.notify();
    return { sources, trashDir, trashBefore: [...before] };
  }

  async restore({ paths }) {
    const app = this.live();
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    const { trash, home } = await this.protectedPaths();
    if (!trash) throw contractError("TARGET_NOT_READY", "The Trash location is unknown");
    const plan = [];
    for (const source of sources) {
      if (dirname(source) !== trash) throw contractError("INVALID_COMMAND_INPUT", "Only items directly inside the Trash can be restored");
      await this.requireEntry(source);
      let original = join(home, basename(source));
      try {
        const info = await this.rpc("FileManagerRpc.readFile", { filePath: join(dirname(dirname(trash)), `Trash/info/${basename(source)}.trashinfo`), encoding: "utf8" });
        const line = String(info?.content ?? "").split("\n").find(item => item.startsWith("Path="));
        if (line) { try { original = decodeURIComponent(line.slice(5).trim()); } catch { original = line.slice(5).trim(); } }
      } catch { /* no trash info: the service restores into the home folder */ }
      if (await this.find(original)) throw contractError("CONTROL_NOT_ACTIONABLE", `Restoring would replace an existing "${basename(original)}"`);
      plan.push({ trashPath: source, original });
    }
    const restored = await this.rpc("FileManagerRpc.restorePaths", { paths: sources, onConflict: "refuse" });
    await app.refreshWorkspace().catch(() => {});
    const failures = (restored?.results || []).filter(item => item.restored !== true);
    if (failures.length) throw partialError("restore", sources.length, failures, item => item.path);
    this.notify();
    return { plan };
  }

  async deleteEntries({ paths }) {
    const app = this.live();
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    for (const source of sources) await this.requireEntry(source);
    await this.guardDestructive(sources);
    const started = await this.rpc("FileManagerRpc.deletePaths", { paths: sources });
    this.notify();
    return { sources, taskId: typeof started?.taskId === "string" ? started.taskId : null, refreshed: await app.refreshWorkspace().then(() => true, () => false) };
  }
}
