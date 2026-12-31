import { FilesUndo } from "./FilesUndo.js";
import { outermost, ownItems } from "./FolderTree.js";
import { contractError } from "@appmage/app-sdk";
import { FilePrint } from "./FilePrint.js";
import { taskOutcome } from "@appmage/app-sdk/tasks";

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
export const EXTRACT_POLICIES = [...CONFLICT_POLICIES, "keep-both", "skip"];
const CONTROL = /[\u0000-\u001f\u007f]/u;
const PATH_MAX = 4096;
const DIGEST_LIMIT = 8 * 1024 * 1024;
// Reading digests before a copy must not itself outlast the command (a slow stick): beyond this the copy worker alone checks.
const DIGEST_TOTAL = 32 * 1024 * 1024;
// One task per paste, so closing the window never loses a second batch that had not started. The service takes this many.
export const MAX_TRANSFER = 5000;
/** A refusal before anything starts; `reason` (a fileReason code) lets the window say it in the person's language. */
const EJECT_WAIT_MS = 1500; // the window stays usable while a slow stick writes; the sidebar and a notification tell the end
const refused = (code, reason, message) => Object.assign(contractError(code, message), { reason });
const refuseReadOnly = (folder, listing) => { if (listing.readOnly) throw refused("CONTROL_NOT_ACTIONABLE", "EROFS", `The folder "${folder}" is read-only; nothing was changed`); };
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
  if (!name || name === "." || name === ".." || name.length > 255 || /[\/\u0000-\u001f\u007f]/u.test(name)) throw Object.assign(contractError("INVALID_COMMAND_INPUT", "A name must be 1-255 printable characters without slashes"), { reason: "INVALID_NAME" });
  return name;
}

/**
 * Files domain: the ONE place Files operations are validated and executed. The toolbar, hotkeys, context actions, inline editors,
 * clipboard and drag-and-drop call these methods through the shared command executor, as does the agent contract. Every mutation
 * is confirmed against the actual filesystem through FileManagerRpc (listing, metadata and content digest), never from the
 * browser's cached items. A background task (copy, move, delete, archive) has no time limit: a command waits a while for it, then
 * answers that it is still running, with its id. That is neither a success nor a failure.
 */
export class FilesModel {
  constructor({ app, isLive }) {
    this.app = app;
    this.isLive = isLive || (() => true);
    this.listeners = new Set();
    this.home = null;
    this.undo = new FilesUndo({ model: this, onChange: () => this.app.refreshMenu?.() });
    this.pollMs = 8000;           // how long a verification waits for a background effect to appear
    this.transferWaitMs = 18_000; // how long a command waits for a background task before it answers "still running"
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
      disks: (app.sidebar?.removableMedia || []).slice(0, 16).map(disk => ({ id: text(disk.id, 64), name: disk.name ? text(disk.name, 128) : null, state: text(disk.state, 16), folders: disk.volumes.map(volume => volume.path).filter(Boolean).slice(0, 8).map(folder => text(folder, PATH_MAX)) })),
      space: { availableBytes: app.space?.availableBytes ?? null, totalBytes: app.space?.totalBytes ?? null },
      selection: { count: app.browser?.selectedIds?.size ?? 0 },
      tasks: (app.fileTasks?.active || []).slice(0, 20).map(task => ({ taskId: text(task.id, 128), kind: text(task.type, 16), status: text(task.status, 16), progress: Number.isFinite(task.progress) ? task.progress : null })),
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
      const result = await app.toggleTerminal(open === true);
      // Named only in the answer to who opened it, so that typing and reading (TerminalRpc) reach this shell; state has no id.
      return { ...result, sessionIds: result.open && Array.isArray(app.terminalPanel?.sessions) ? app.terminalPanel.sessions.map(session => String(session.id)) : [] };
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
    const items = ownItems(this.app.browser?.items);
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

  /** The entry, or null when it or its folder is not there. A folder that could not be read is an error, never "not there". */
  async find(path, folder = this.list(dirname(path))) {
    let listing;
    try { listing = await folder; } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw Object.assign(refused("TARGET_NOT_READY", error?.code || "UNKNOWN", `The folder of "${basename(path)}" could not be read`), { cause: error });
    }
    return listing.files.find(item => item.path === path || item.name === basename(path)) || null;
  }

  /** The same for many items: every folder is read once. `find.folder(path)` is the listing of a folder. */
  finder() {
    const folders = new Map();
    const folder = path => {
      if (!folders.has(path)) folders.set(path, this.list(path));
      return folders.get(path);
    };
    return Object.assign(path => this.find(path, folder(dirname(path))), { folder });
  }

  /**
   * Whether something can be changed is a question about the places named, never about the folder a tab shows: a
   * command names exact paths. Asked for all of them before anything starts, so that nothing is done by halves.
   */
  async requireRemovable(sources, find) {
    for (const folder of new Set(sources.map(dirname))) refuseReadOnly(folder, await find.folder(folder));
  }

  async requireEntry(path, find = item => this.find(item)) {
    const entry = await find(path);
    if (!entry) throw refused("TARGET_NOT_FOUND", "SOURCE_MISSING", `No such file or folder: ${basename(path)}`);
    return entry;
  }

  /** Open or eject a plugged-in disk. `answer` on the error is what the disk service said, for mediaReason(). */
  async removableDisk(action, { disk }) {
    const answer = await this.rpc(`RemovableMediaRpc.${action}`, { disk, ...(action === "eject" ? { waitMs: EJECT_WAIT_MS } : {}) });
    if (answer?.ok) return { disk, state: text(answer.state || "open", 16), path: answer.path ? text(answer.path, PATH_MAX) : null, readOnly: answer.readOnly === true, safeToRemove: answer.safeToRemove === true };
    throw Object.assign(refused("CONTROL_NOT_ACTIONABLE", String(answer?.code || "FAILED"), `The disk was not ${action === "eject" ? "ejected" : "opened"} (${answer?.code || "FAILED"})`), { answer: answer || {} });
  }

  async requireWritableDirectory(directory) {
    let listing;
    try { listing = await this.list(directory); } catch { throw refused("TARGET_NOT_FOUND", "DESTINATION_MISSING", "The target folder does not exist"); }
    refuseReadOnly(directory, listing);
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
      const task = await this.readTask(taskId);
      return task && ["completed", "failed", "cancelled"].includes(task.status) ? task : null;
    }, timeout);
  }

  async readTask(taskId) {
    if (typeof taskId !== "string" || !taskId) return null;
    const records = await this.rpc("TaskRunnerRpc.listTasks", {});
    return (Array.isArray(records) ? records : []).find(item => item?.id === taskId) || null;
  }

  /**
   * Adds how the task stands to a command's result: "completed", or "running" when it is still going on after the wait.
   * A task that failed or was cancelled throws with its counts; one the session does not know stays "unknown" (verification fails).
   */
  async settled(started, accepted, wait = this.transferWaitMs) {
    const task = await this.awaitTask(started.taskId, wait);
    if (!task) {
      const running = await this.readTask(started.taskId);
      if (!running || !["pending", "running", "paused"].includes(running.status)) return { ...started, state: "unknown" };
      return { ...started, state: "running", finished: false, progress: Number.isFinite(running.progress) ? running.progress : null };
    }
    const problem = this.taskFailure(task, accepted);
    if (problem) throw this.taskError(task, problem);
    return { ...started, state: "completed", finished: true };
  }

  /** A file task that did not work, for the Assistant (message) and for a translated dialog (`task`). */
  taskError(task, problem = null) {
    const { total, done, first } = taskOutcome(task);
    const reason = first ? `"${first.name}" failed (${first.code})` : problem?.reason || task?.status || "unknown";
    const error = contractError("VERIFICATION_FAILED", `${done} of ${total} items were finished; ${reason}`);
    error.task = task;
    return error;
  }

  /** The evidence of a task that is still running: started, not finished. Null once it has ended. */
  stillRunning(result) {
    return result.state === "running" ? { passed: true, finished: false, taskId: result.taskId, scope: "task-started" } : null;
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

  /** Opens or closes one shown folder in the tree view. */
  async setFolderOpen({ path, open }) {
    const browser = this.live().browser, target = canonicalPath(path);
    if (browser.viewMode !== "tree") throw contractError("CONTROL_NOT_ACTIONABLE", "Only the tree view opens folders in place; use files.view.set first");
    if (!browser.items.some(item => item.path === target && item.isDir)) throw contractError("TARGET_NOT_FOUND", `Not a folder that is shown: ${basename(target)}`);
    await browser.tree.set(target, open);
    this.notify();
    return { path: target, open: browser.tree.isOpen(target), entries: browser.items.filter(item => item.treeParent === target).slice(0, 200).map(item => item.path) };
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
    if (path !== undefined) await this.list(await this.absolute(path)); // a folder that isn't there gets no tab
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
    if (all !== undefined) chosen = all ? ownItems(items) : [];
    else {
      const unique = [...new Set(paths.map(value => canonicalPath(value)))];
      const missing = unique.find(value => !byPath.has(value));
      if (missing) throw contractError("TARGET_NOT_FOUND", `Not in the current folder: ${basename(missing)}`);
      const outer = outermost(items, new Set(unique));
      chosen = unique.filter(value => outer.has(value)).map(value => byPath.get(value));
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

  async printEntries({ paths }) {
    const app = this.live(), files = [];
    for (const path of paths) {
      const target = await this.absolute(path, { allowTilde: true }), entry = await this.requireEntry(target);
      if (entry.isDir) throw contractError("CANNOT_PRINT", "A folder can't be printed");
      files.push(target);
    }
    return new FilePrint(app).print(files);
  }

  // ---- mutations --------------------------------------------------------------------------------------------------------------
  async createEntry({ kind, name, parentPath }) {
    const app = this.live();
    safeName(name);
    const parent = await this.absolute(parentPath ?? app.currentPath, { allowTilde: true });
    const listing = await this.requireWritableDirectory(parent);
    if (listing.files.some(item => item.name === name)) throw Object.assign(contractError("CONTROL_NOT_ACTIONABLE", `"${name}" already exists`), { reason: "TARGET_EXISTS" });
    await this.rpc(kind === "folder" ? "FileManagerRpc.createDirectory" : "FileManagerRpc.createFile", { parentPath: parent, name });
    if (parent === (await this.absolute(app.currentPath, { allowTilde: true }))) await app.refreshWorkspace();
    this.notify();
    return { path: join(parent, name), kind, parent };
  }

  async renameEntry({ path, newName, onConflict = "refuse", undoing = false }) {
    const app = this.live();
    safeName(newName);
    const source = await this.absolute(path);
    const entry = await this.requireEntry(source);
    const parent = dirname(source);
    const listing = await this.requireWritableDirectory(parent);
    const target = join(parent, newName);
    if (target === source) throw contractError("INVALID_COMMAND_INPUT", "The new name equals the current name");
    const taken = listing.files.some(item => item.name === newName);
    if (taken && onConflict !== "replace") throw contractError("CONTROL_NOT_ACTIONABLE", `"${newName}" already exists; pass onConflict: "replace" to replace it`);
    const sha256 = entry.isDir ? null : await this.digest(source, entry.size);
    // the policy reaches the owning backend, so a competing writer cannot be overwritten by a stale preflight
    await this.rpc("FileManagerRpc.renameOrMove", { sourcePath: source, targetPath: target, onConflict });
    if (taken) this.undo.forget();
    else if (!undoing) this.undo.record("rename", [{ now: target, was: source }]);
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
    const find = this.finder();
    for (const source of sources) await this.requireEntry(source, find);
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

  /** The names at the top of an archive, with whether each is a folder. */
  async archiveEntries(archive) {
    let listing;
    try { listing = await this.rpc("FileManagerRpc.listDirectory", { directoryPath: archive, showHidden: true }); }
    catch { throw contractError("CONTROL_NOT_ACTIONABLE", "The archive cannot be read"); }
    const entries = new Map();
    for (const item of listing?.files || []) { const [name, ...below] = String(item.name).split("/"); if (name) entries.set(name, { name, isDir: item.isDir === true || below.length > 0 }); }
    if (!entries.size) throw contractError("CONTROL_NOT_ACTIONABLE", "The archive lists no entries");
    return [...entries.values()];
  }

  /** What of an archive is already in the folder: [{ name, folder }], where one of the two is a folder. */
  async extractConflicts({ archivePath, targetDirectory }) {
    const there = new Map((await this.list(await this.absolute(targetDirectory))).files.map(item => [item.name, item]));
    return (await this.archiveEntries(await this.absolute(archivePath))).filter(({ name }) => there.has(name)).map(({ name, isDir }) => ({ name, folder: isDir || there.get(name).isDir === true }));
  }

  /** A name for an archive of several items: their folder's, or `otherwise` for the home folder and the root; with a number when it is taken. */
  async freeArchiveName(directory, format, otherwise) {
    const folder = await this.absolute(directory), taken = new Set((await this.list(folder)).files.map(item => item.name));
    const base = folder === "/" || folder === await this.homeDirectory() ? otherwise : basename(folder);
    for (let number = 1; ; number += 1) { const name = `${base}${number > 1 ? ` (${number})` : ""}.${format}`; if (!taken.has(name)) return name; }
  }

  /** Extract an archive into a folder (the archive's own folder by default); by default existing entries are refused per entry. */
  async extract({ archivePath, targetDirectory, onConflict = "refuse" }) {
    this.live();
    const archive = await this.absolute(archivePath);
    const entry = await this.requireEntry(archive);
    if (entry.isDir) throw contractError("INVALID_COMMAND_INPUT", "A folder is not an archive");
    const target = await this.absolute(targetDirectory ?? dirname(archive), { allowTilde: true });
    await this.requireWritableDirectory(target);
    // the archive's own top-level names, read through the owning listing, tell verification what must arrive
    const names = (await this.archiveEntries(archive)).map(({ name }) => name).slice(0, 200);
    const started = await this.rpc("FileManagerRpc.extractArchive", { archivePath: archive, targetPath: target, onConflict });
    this.notify();
    return { archivePath: archive, target, names, taskId: typeof started?.taskId === "string" ? started.taskId : null };
  }

  /** Checks a copy or move and starts it as ONE background task; the window follows it and an agent's command waits a while. */
  async transfer({ paths, targetDirectory, move = false, onConflict = "refuse", replacePaths = [], undoing = false }) {
    this.live();
    if (paths.length > MAX_TRANSFER) throw contractError("INVALID_COMMAND_INPUT", `At most ${MAX_TRANSFER} items at once`);
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    const target = await this.absolute(targetDirectory, { allowTilde: true });
    const targetListing = await this.requireWritableDirectory(target);
    const names = new Set(targetListing.files.map(item => item.name));
    const replacing = new Set(replacePaths);
    const find = this.finder(), folders = new Map(); // each source folder is read once, however many of its items are copied
    const plan = [];
    let digestBytes = 0;
    for (const source of sources) {
      const folder = dirname(source);
      if (!folders.has(folder)) folders.set(folder, new Map((await find.folder(folder).catch(() => ({ files: [] }))).files.map(item => [item.name, item])));
      const entry = folders.get(folder).get(basename(source));
      if (!entry) throw refused("TARGET_NOT_FOUND", "SOURCE_MISSING", `No such file or folder: ${basename(source)}`);
      if (entry.isDir && (target === source || target.startsWith(`${source}/`))) throw refused("INVALID_COMMAND_INPUT", "MOVE_INTO_SELF", "A folder cannot be moved or copied into itself");
      const sameDirectory = dirname(source) === target;
      if (move && sameDirectory) throw refused("INVALID_COMMAND_INPUT", "SAME_PATH", "The item is already in that folder");
      if (!sameDirectory && names.has(entry.name) && onConflict !== "replace" && !replacing.has(source)) throw refused("CONTROL_NOT_ACTIONABLE", "TARGET_EXISTS", `"${entry.name}" already exists in the target; pass onConflict: "replace" to replace it`);
      digestBytes += entry.isDir ? 0 : entry.size ?? 0;
      const sha256 = entry.isDir || digestBytes > DIGEST_TOTAL ? null : await this.digest(source, entry.size);
      plan.push({ source, name: entry.name, isDir: entry.isDir === true, size: entry.size ?? 0, sha256, sameDirectory });
    }
    if (move) { await this.guardDestructive(sources); await this.requireRemovable(sources, find); }
    const started = await this.rpc("FileManagerRpc.copyOrMove", { sourcePaths: sources, targetDirectory: target, isMove: move, onConflict, ...(replacing.size ? { onConflict: "replace", replacePaths: sources.filter(source => replacing.has(source)) } : {}) });
    const taskId = typeof started?.taskId === "string" ? started.taskId : null;
    if (plan.some(item => !item.sameDirectory && names.has(item.name))) this.undo.forget();
    else if (move && !undoing) this.followForUndo("move", plan.map(item => ({ now: join(target, item.name), was: item.source })), taskId);
    return { target, move, plan, taskId };
  }

  followForUndo(kind, items, taskId) {
    if (taskId && this.app.fileTasks) void this.undo.follow(kind, items, this.app.fileTasks.waitFor(taskId));
  }

  async cancelTask({ taskId }) {
    this.live();
    const task = await this.readTask(taskId);
    if (!task || !["copy", "move", "delete", "compress", "extract"].includes(task.type)) throw contractError("TARGET_NOT_FOUND", "No such file task");
    if (["completed", "failed", "cancelled"].includes(task.status)) throw contractError("CONTROL_NOT_ACTIONABLE", "The task has already ended");
    const answer = await this.rpc("TaskRunnerRpc.cancelTask", { id: taskId });
    if (answer?.success !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "This task cannot be stopped");
    return { taskId };
  }

  async trash({ paths }) {
    const app = this.live();
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    const trashDir = (await this.protectedPaths()).trash;
    if (!trashDir) throw contractError("TARGET_NOT_READY", "The Trash location is unknown");
    const find = this.finder();
    for (const source of sources) await this.requireEntry(source, find);
    await this.guardDestructive(sources);
    await this.requireRemovable(sources, find);
    for (const source of sources) if (source.startsWith(`${trashDir}/`)) throw contractError("INVALID_COMMAND_INPUT", "Items already in the Trash cannot be trashed again");
    const before = new Set((await this.list(trashDir).catch(() => ({ files: [] }))).files.map(item => item.name));
    const trashed = await this.rpc("FileManagerRpc.trashPaths", { paths: sources });
    const inTrash = (trashed?.results || []).filter(item => item.trashName).map(item => ({ now: join(trashDir, item.trashName), was: item.path, item }));
    const atOnce = inTrash.filter(({ item }) => item.trashed === true), later = inTrash.filter(({ item }) => item.pending === true);
    if (atOnce.length) this.undo.record("trash", atOnce);
    if (later.length) this.followForUndo("trash", later, trashed.taskId);
    // usage B3: refresh first, so the view shows what really moved, then report the count and the first failure
    await app.refreshWorkspace().catch(() => {});
    const failures = (trashed?.results || []).filter(item => item.trashed !== true && item.pending !== true);
    if (failures.length) throw partialError("trash", sources.length, failures, item => item.path);
    this.notify();
    const done = { sources, trashDir, trashBefore: [...before] };
    return trashed?.taskId ? this.settled({ ...done, taskId: trashed.taskId }, ["moved"]) : done;
  }

  /** `originals` (Undo): where each of `paths` came from; another item that got the same name in the Trash is refused. */
  async restore({ paths, originals = null }) {
    const app = this.live();
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    const { trash, home } = await this.protectedPaths();
    if (!trash) throw contractError("TARGET_NOT_READY", "The Trash location is unknown");
    const plan = [], find = this.finder();
    for (const source of sources) {
      if (dirname(source) !== trash) throw contractError("INVALID_COMMAND_INPUT", "Only items directly inside the Trash can be restored");
      await this.requireEntry(source, find);
      let original = join(home, basename(source)), noted = false;
      try {
        const info = await this.rpc("FileManagerRpc.readFile", { filePath: join(dirname(dirname(trash)), `Trash/info/${basename(source)}.trashinfo`), encoding: "utf8" });
        const line = String(info?.content ?? "").split("\n").find(item => item.startsWith("Path="));
        if (line) { noted = true; try { original = decodeURIComponent(line.slice(5).trim()); } catch { original = line.slice(5).trim(); } }
      } catch { /* no trash info: the service restores into the home folder */ }
      if (originals && !noted && !originals.includes(original)) throw Object.assign(refused("CONTROL_NOT_ACTIONABLE", "TRASH_METADATA_INVALID", `The Trash does not say where "${basename(source)}" came from`), { withoutNote: source });
      if (originals && !originals.includes(original)) throw refused("TARGET_NOT_FOUND", "SOURCE_MISSING", "The item is no longer in the Trash");
      if (await find(original)) throw contractError("CONTROL_NOT_ACTIONABLE", `Restoring would replace an existing "${basename(original)}"`);
      plan.push({ trashPath: source, original });
    }
    const restored = await this.rpc("FileManagerRpc.restorePaths", { paths: sources, onConflict: "refuse" });
    await app.refreshWorkspace().catch(() => {});
    const failures = (restored?.results || []).filter(item => item.restored !== true && item.pending !== true);
    if (failures.length) throw partialError("restore", sources.length, failures, item => item.path);
    this.notify();
    let state = { plan };
    const until = Date.now() + this.transferWaitMs;
    for (const { taskId } of (restored?.results || []).filter(item => item.taskId)) {
      if (Date.now() >= until) return { plan, taskId, state: "running", finished: false };
      state = await this.settled({ plan, taskId }, ["moved"], until - Date.now());
      if (state.state === "running") break;
    }
    return state;
  }

  async deleteEntries({ paths }) {
    const app = this.live();
    const sources = [...new Set(await Promise.all(paths.map(value => this.absolute(value))))];
    const find = this.finder();
    for (const source of sources) await this.requireEntry(source, find);
    await this.guardDestructive(sources);
    await this.requireRemovable(sources, find);
    const started = await this.rpc("FileManagerRpc.deletePaths", { paths: sources });
    this.notify();
    return { sources, taskId: typeof started?.taskId === "string" ? started.taskId : null, refreshed: await app.refreshWorkspace().then(() => true, () => false) };
  }
}
