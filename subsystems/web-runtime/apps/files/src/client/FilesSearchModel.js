import { contractError } from "@appmage/app-sdk";

const terminal = new Set(["completed", "cancelled", "failed"]);

export class FilesSearchModel {
  constructor(model) {
    this.files = model;
    this.app = model.app;
    this.epoch = 0;
    this.current = null;
    this.renderTimer = null;
  }

  same(record) {
    return this.files.alive && this.current === record && record.epoch === this.epoch
      && String(this.app.activeTabId) === record.tabId && this.app.currentPath === record.directoryPath;
  }

  snapshot() {
    const record = this.current;
    return record ? { searchId: record.searchId, tabId: record.tabId, directoryPath: record.directoryPath, mode: record.mode, recursive: record.recursive, queryLength: record.queryLength, phase: record.phase, count: record.count, truncated: record.truncated, errorCode: record.errorCode }
      : { searchId: null, phase: "idle", count: 0, truncated: false, errorCode: null, mode: this.app.searchMode === "content" ? "content" : "name", recursive: this.app.searchRecursive !== false };
  }

  publish() {
    const record = this.current;
    if (!record || !this.same(record)) return;
    this.app.statusBar?.setSearchLoading(record.phase === "running");
    this.app.statusBar?.setSearchError?.(record.phase === "failed" ? record.errorCode || "SEARCH_FAILED" : null, { partial: this.app.searchResults.length > 0 });
    this.files.notify();
  }

  render() {
    clearTimeout(this.renderTimer);
    this.renderTimer = null;
    if (!this.current || !this.same(this.current)) return;
    this.app.browser.setItems(this.app.searchResults, false);
    this.app.statusBar?.setStats(this.app.searchResults, []);
    this.publish();
  }

  accept(topic, data) {
    const record = this.current;
    if (!record || !this.same(record) || data?.searchId !== record.searchId || record.phase !== "running") return;
    if (topic === "chunk") {
      if (!Array.isArray(data.matches) || data.matches.length > 8 || this.app.searchResults.length + data.matches.length > 500) {
        record.phase = "failed"; record.errorCode = "INVALID_SEARCH_OUTPUT"; this.render(); return;
      }
      this.app.searchResults.push(...data.matches);
      record.count = this.app.searchResults.length;
      if (!this.renderTimer) this.renderTimer = setTimeout(() => this.render(), 80);
    } else {
      const valid = terminal.has(data.phase) && Number.isInteger(data.count) && data.count === this.app.searchResults.length;
      record.phase = valid ? data.phase : "failed";
      record.errorCode = valid ? data.errorCode : "SEARCH_RESULT_GAP";
      record.truncated = data.truncated === true;
      this.app.activeSearchId = null;
      this.render();
    }
  }

  async start({ query, mode = this.app.searchMode, recursive = this.app.searchRecursive, extension }) {
    const app = this.files.live();
    if (typeof query !== "string" || !query.trim() || query.length > 512 || query.includes("\0")) throw contractError("INVALID_COMMAND_INPUT", "Use a nonempty search query of at most 512 characters");
    if (!["name", "content"].includes(mode) || typeof recursive !== "boolean" || (extension !== undefined && !/^[a-zA-Z0-9]{1,24}$/u.test(extension))) throw contractError("INVALID_COMMAND_INPUT", "Invalid search options");
    await this.retire();
    this.files.live();
    const record = { epoch: ++this.epoch, searchId: `search-${crypto.randomUUID()}`, tabId: String(app.activeTabId), directoryPath: app.currentPath, queryLength: query.length, mode, recursive, phase: "running", count: 0, truncated: false, errorCode: null,
      input: { query, mode, recursive, ...(extension ? { extension } : {}) } }; // for "Try again"; what was searched for is in no state
    this.current = record;
    app.activeSearchId = record.searchId;
    app.searchQuery = query;
    if (app.searchInput) app.searchInput.value = query;
    app.searchMode = mode;
    app.searchRecursive = recursive;
    if (app.searchNameRadio) app.searchNameRadio.checked = mode === "name";
    if (app.searchContentRadio) app.searchContentRadio.checked = mode === "content";
    if (app.searchRecursiveCheckbox) app.searchRecursiveCheckbox.checked = recursive;
    app.searchResults = [];
    app.handleSelectionChanged([]);
    this.render();
    try {
      const admitted = await this.files.rpc("FileManagerRpc.searchFiles", { searchId: record.searchId, query, directoryPath: record.directoryPath, searchContent: mode === "content", recursive, filters: extension ? { extension } : {} });
      if (!this.same(record)) {
        await this.files.rpc("FileManagerRpc.cancelSearch", { searchId: record.searchId });
        throw contractError("STALE_TARGET", "Files tab/path changed during search admission");
      }
      if (admitted?.searchId !== record.searchId) throw contractError("VERIFICATION_FAILED", "Search owner did not acknowledge the exact search");
      this.publish();
      return { searchId: record.searchId, tabId: record.tabId, directoryPath: record.directoryPath, admitted: true };
    } catch (error) {
      if (this.same(record)) { record.phase = "failed"; record.errorCode = error.code || "SEARCH_FAILED"; app.activeSearchId = null; this.render(); }
      throw error;
    }
  }

  /** The same search once more, from the button of a failed one. */
  retry() {
    const record = this.current;
    return record && this.same(record) && record.phase === "failed" ? this.app.run("files.search.start", record.input) : null;
  }

  require(searchId) {
    const record = this.current;
    if (!record || searchId !== record.searchId) throw contractError("TARGET_NOT_FOUND", "No current search with that ID");
    if (!this.same(record)) throw contractError("STALE_TARGET", "Search tab/path changed");
    return record;
  }

  async owner(searchId, options = {}) {
    const record = this.require(searchId);
    const result = await this.files.rpc("FileManagerRpc.getSearchStatus", { searchId, ...options });
    if (!this.same(record)) throw contractError("STALE_TARGET", "Files tab/path changed during search readback");
    // ~ is resolved by the server; IDs and terminal counts must still match.
    if (result?.searchId !== searchId || !["running", ...terminal].includes(result.phase)) throw contractError("VERIFICATION_FAILED", "Invalid search owner state");
    if (terminal.has(result.phase) && result.count !== this.app.searchResults.length) throw contractError("VERIFICATION_FAILED", "Search result stream and owner disagree");
    return result;
  }

  /** Whether the search has ended, for whatever reason. */
  async ended(searchId) {
    try { return terminal.has((await this.owner(searchId)).phase); }
    catch (error) { if (error.code === "SEARCH_FAILED") return true; throw error; }
  }

  results({ searchId, offset = 0, limit = 10, includeContent = false }) {
    const record = this.require(searchId);
    if (record.phase === "failed" && !this.app.searchResults.length) throw contractError("SEARCH_FAILED", `The search did not work (${record.errorCode}). It is not known whether anything matches. Start it again.`);
    const rows = this.app.searchResults.slice(offset, offset + limit).map(({ content, ...row }) => includeContent ? { ...row, content } : row);
    return { ...this.snapshot(), count: this.app.searchResults.length, offset, returned: rows.length, rows, verificationScope: "live-ui-snapshot" };
  }

  async cancel({ searchId }) {
    const record = this.require(searchId);
    const owner = await this.files.rpc("FileManagerRpc.cancelSearch", { searchId });
    if (!this.same(record)) throw contractError("STALE_TARGET", "Search target changed during cancellation");
    record.phase = owner.phase; record.count = owner.count; record.errorCode = owner.errorCode; record.truncated = owner.truncated;
    this.app.activeSearchId = null;
    this.render();
    return { searchId, phase: owner.phase };
  }

  async retire() {
    const old = this.current;
    this.current = null;
    this.epoch++;
    clearTimeout(this.renderTimer); this.renderTimer = null;
    this.app.activeSearchId = null;
    this.app.searchResults = [];
    if (old?.phase === "running") {
      try { await this.files.rpc("FileManagerRpc.cancelSearch", { searchId: old.searchId }); }
      catch (error) { if (error.code !== "TARGET_NOT_FOUND") this.app.log.warn("Files search retirement failed", { code: error.code || "SEARCH_CANCEL_FAILED" }); }
    }
  }

  async clear() {
    this.files.live();
    await this.retire();
    this.app.searchQuery = "";
    if (this.app.searchInput) this.app.searchInput.value = "";
    this.app.statusBar?.setSearchLoading(false);
    this.app.statusBar?.setSearchError?.(null);
    const listing = await this.app.updateWorkspace();
    this.files.live();
    if (listing?.phase !== "ready") throw contractError("TARGET_NOT_READY", "Folder listing did not finish after clearing search");
    this.files.notify();
    return { loadId: listing.loadId, tabId: listing.tabId, directoryPath: listing.directoryPath };
  }
}
