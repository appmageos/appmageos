import { Logger, escapeHtml, fieldOwnsKey } from "@appmage/app-sdk";
import { loadProblemHtml } from "./loadProblem.js";
import { VOICE_THREAD_ID } from "./voiceCard.js";

// AgentThreadSidebar: the conversation list/switcher for the Assistant app. Matches
// AppBuilder's WorkspaceSidebar.js capabilities (single-agent-adapted -- no Direct/
// Groups/Agents filters, since there's exactly one configured agent here):
//   - Filter chips: All / Unread / Starred / Archived
//   - Pin (own section, always on top) / Star / Archive / Rename / Delete via a ⋮
//     context menu (viewport-aware: opens upward if it would overflow the bottom)
//   - Full-message-content search overlay (AiAgentRpc.searchThreadMessages), not just
//     title filtering
//   - Date-grouped list (Today/Yesterday/This Week/This Month/Older)
//   - Unread badge, cleared via AiAgentRpc.markThreadRead when a thread is opened
//   - Native confirmDialog for delete (never window.confirm/alert -- this OS has its
//     own themed dialog layer, see DesktopComponentBase.showDialog/confirmDialog)
//
// Same mount(parentEl)/render(state) component pattern as AgentMessageTimeline/
// AgentComposer (see OsAgentApp.js's own header comment). `this.host` is the OsAgentApp
// instance -- both for this.t()/this.log and because confirmDialog/rpc live there.

function relativeTime(ts, t) {
  if (!ts) return "";
  const deltaMs = Date.now() - ts;
  const minute = 60_000, hour = 3_600_000, day = 86_400_000;
  if (deltaMs < minute) return t("now");
  if (deltaMs < hour) return t("{{n}}m", { n: Math.floor(deltaMs / minute) });
  if (deltaMs < day) return t("{{n}}h", { n: Math.floor(deltaMs / hour) });
  if (deltaMs < day * 7) return t("{{n}}d", { n: Math.floor(deltaMs / day) });
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Same bucketing as AppBuilder's WorkspaceSidebar.js getGroupLabel. */
function groupLabelFor(ts, t) {
  if (!ts) return t("Older");
  const diffDays = Math.floor((Date.now() - ts) / 86_400_000);
  if (diffDays <= 0) return t("Today");
  if (diffDays === 1) return t("Yesterday");
  if (diffDays <= 6) return t("This Week");
  if (diffDays <= 29) return t("This Month");
  return t("Older");
}

export const AGENT_THREAD_FILTERS = {
  all: { label: "All Conversations", icon: "bi-chat-left-text" },
  starred: { label: "Starred", icon: "bi-star-fill", style: "color:var(--os-warning);" },
  pinned: { label: "Pinned", icon: "bi-pin-angle-fill", style: "color:var(--bs-primary);" },
  archived: { label: "Archived", icon: "bi-archive" },
  // Conversations started after a moment (`since`): a recording shows only the chats made for it, and none of the
  // person's earlier ones are touched (`os-cfg studio prep --clean-chats`). Not in the menu.
  since: { label: "New conversations", icon: "bi-record-circle", menu: false }
};

/** The conversations a filter shows (archived ones only under "archived"). `since` is ms since the epoch. */
export function filterThreads(threads, filter, { since = null } = {}) {
  if (filter === "pinned") return threads.filter((t) => t.pinned && !t.archived);
  if (filter === "unread") return threads.filter((t) => t.unreadCount > 0);
  if (filter === "starred") return threads.filter((t) => t.starred);
  if (filter === "archived") return threads.filter((t) => t.archived);
  if (filter === "since") return threads.filter((t) => !t.archived && Number(t.createdAt ?? 0) >= Number(since ?? Infinity));
  return threads.filter((t) => !t.archived); // "all" still hides archived, matching AppBuilder
}

// The list draws this many conversations, then the next page as it scrolls near the end
// (1600 conversations used to be rebuilt in full on every streamed word).
export const SIDEBAR_PAGE = 80;
const SCROLL_MARGIN_PX = 400;

/** What the list shows, cheaply -- an unchanged one is not drawn again. */
export function sidebarSignature(threads, { activeThreadId, filter, query, limit, problem = false, working = null } = {}) {
  let sig = `${problem ? 1 : 0}\u0001${activeThreadId}\u0001${filter}\u0001${query}\u0001${limit}\u0001${threads.length}`;
  for (const t of threads) sig += `\u0002${t.threadId}\u0001${t.title || ""}\u0001${t.updatedAt || ""}\u0001${t.pinned ? 1 : 0}${t.starred ? 1 : 0}${t.archived ? 1 : 0}\u0001${t.unreadCount || 0}\u0001${t.totalTokens || 0}\u0001${t.wake ? 1 : 0}\u0001${t.draft || ""}\u0001${working?.has(t.threadId) ? 1 : 0}`;
  return sig;
}

export class AgentThreadSidebar {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(host, callbacks = {}) {
    this.host = host; // OsAgentApp instance (this.t/log/rpc/confirmDialog)
    this.callbacks = { onFilter: filter => this.setFilter(filter), ...callbacks };
    this.container = null;
    this._nodeById = new Map();
    this._renamingId = null; // threadId currently showing its inline rename input, if any
    this._searchQuery = "";
    this._activeFilter = "all";
    this._lastThreads = [];
    this._lastActiveThreadId = null;
    this._openMenuThreadId = null;
    this._searchResults = null; // set while the search overlay is showing full-message results
    this._searchToken = 0; // discards a stale in-flight search response if the query changed since
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "aga-sidebar";

    const header = document.createElement("div");
    header.className = "aga-sidebar-header";
    // "Chats" and "New chat" are in the window's title bar (OsAgentApp.titlebarSpec).

    const searchWrap = document.createElement("div");
    searchWrap.className = "aga-sidebar-search-wrap";
    this._searchInput = document.createElement("input");
    this._searchInput.type = "text";
    this._searchInput.className = "aga-sidebar-search";
    this._searchInput.placeholder = this.host.t("Search conversations");
    this._searchInput.addEventListener("input", () => {
      this._searchQuery = this._searchInput.value.trim();
      clearTimeout(this._searchDebounce);
      this._searchDebounce = setTimeout(() => this._runSearch(), 200);
      this._rebuildList();
    });
    this._searchClearBtn = document.createElement("button");
    this._searchClearBtn.type = "button";
    this._searchClearBtn.className = "aga-sidebar-search-clear";
    this._searchClearBtn.title = this.host.t("Clear search");
    this._searchClearBtn.innerHTML = `<i class="bi bi-x-circle-fill"></i>`;
    this._searchClearBtn.style.display = "none";
    // The ONLY way search mode/results are exited -- selecting a result does not
    // (see the row click handler below), so the user can click through several
    // matches in a row without the list resetting out from under them each time.
    this._searchClearBtn.addEventListener("click", () => {
      this._searchQuery = "";
      this._searchResults = null;
      this._searchToken += 1; // discard any in-flight search response for the old query
      this._searchInput.value = "";
      this._rebuildList();
    });
    searchWrap.append(this._searchInput, this._searchClearBtn);
    header.appendChild(searchWrap);

    const filterBar = document.createElement("div");
    filterBar.className = "aga-sidebar-filter-bar";

    const filterBtn = document.createElement("button");
    filterBtn.type = "button";
    filterBtn.className = "aga-sidebar-filter-btn";
    filterBtn.innerHTML = `
      <i class="bi bi-funnel"></i>
      <span class="aga-sidebar-filter-current">${escapeHtml(this.host.t("All Conversations"))}</span>
      <i class="bi bi-chevron-down" style="font-size:calc(var(--os-text-base) * 0.714);margin-inline-start:auto;opacity:0.7;"></i>
    `;

    const filterMenu = document.createElement("div");
    filterMenu.className = "aga-sidebar-filter-menu";
    filterMenu.style.display = "none";

    this._filterButton = filterBtn;
    this._filterMenu = filterMenu;

    for (const [id, definition] of Object.entries(AGENT_THREAD_FILTERS)) {
      if (definition.menu === false) continue;
      const f = { id, ...definition };
      const opt = document.createElement("button");
      opt.type = "button";
      opt.className = `aga-sidebar-filter-opt ${f.id === "all" ? "active" : ""}`;
      opt.dataset.filter = f.id;
      opt.innerHTML = `<i class="bi ${f.icon}" ${f.style ? `style="${f.style}"` : ""}></i> <span>${escapeHtml(this.host.t(f.label))}</span>`;
      opt.addEventListener("click", () => {
        this.callbacks.onFilter(f.id);
      });
      filterMenu.appendChild(opt);
    }

    filterBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const isOpen = filterMenu.style.display === "flex";
      filterMenu.style.display = isOpen ? "none" : "flex";
    });

    this._filterDocumentClick = () => {
      if (filterMenu.style.display === "flex") {
        filterMenu.style.display = "none";
      }
    };
    document.addEventListener("click", this._filterDocumentClick);

    filterBar.append(filterBtn, filterMenu);
    header.appendChild(filterBar);

    this.container.appendChild(header);

    this.listEl = document.createElement("div");
    this.listEl.className = "aga-sidebar-list";
    this.container.appendChild(this.listEl);
    this.listEl.addEventListener("keydown", (event) => this._listKey(event));
    // The next page of conversations as the list nears its end.
    this._limit = SIDEBAR_PAGE;
    this.listEl.addEventListener("scroll", () => {
      const el = this.listEl;
      if (el.scrollTop + el.clientHeight < el.scrollHeight - SCROLL_MARGIN_PX) return;
      // Everything loaded is drawn: the app loads the next page from the server.
      if (this._shownCount >= this._matchCount) { this.callbacks.onNeedMore?.(); return; }
      this._limit += SIDEBAR_PAGE;
      this._rebuildList();
    }, { passive: true });

    parentEl.insertBefore(this.container, parentEl.firstChild);
  }

  setFilter(filter, { since = null } = {}) {
    const definition = AGENT_THREAD_FILTERS[filter];
    if (!definition) throw new Error("Unknown Assistant filter");
    if (filter === "since" && (since === null || since === undefined || !Number.isFinite(Number(since)))) throw new Error("The since filter needs a time");
    this._activeFilter = filter;
    this._since = filter === "since" ? Number(since) : null;
    const label = this._filterButton?.querySelector(".aga-sidebar-filter-current");
    if (label) label.textContent = this.host.t(definition.label);
    this._filterMenu?.querySelectorAll(".aga-sidebar-filter-opt").forEach(item => item.classList.toggle("active", item.dataset.filter === filter));
    if (this._filterMenu) this._filterMenu.style.display = "none";
    this._rebuildList();
  }

  /** @param {{ threads: Array<{threadId,title,updatedAt,messageCount,pinned,starred,archived,unreadCount}>, activeThreadId: string }} state */
  render(state) {
    if (!this.listEl) return;
    this._lastThreads = state.threads || [];
    this._lastActiveThreadId = state.activeThreadId;
    this._working = state.working || new Set();
    this._problem = Boolean(state.problem); // the list could not be loaded, or not all of it
    // The app redraws on every streamed word; the list only when it changed.
    const sig = sidebarSignature(this._lastThreads, { activeThreadId: state.activeThreadId, filter: `${this._activeFilter}:${this._since ?? ""}`, query: this._searchQuery, limit: this._limit, problem: this._problem, working: this._working });
    if (sig === this._lastSignature && !(this._searchQuery && this._searchResults !== null)) return;
    this._rebuildList();
  }

  async _runSearch() {
    if (this._disposed) return;
    const query = this._searchQuery;
    if (!query) {
      this._searchResults = null;
      this._rebuildList();
      return;
    }
    const token = ++this._searchToken;
    try {
      const results = await this.host.rpc("AiAgentRpc.searchThreadMessages", { query });
      if (token !== this._searchToken) return; // a newer search superseded this one
      this._searchResults = results || [];
      this._searchFailed = false;
    } catch (error) {
      if (token !== this._searchToken) return;
      this.log.warn("Searching the conversations failed", { error: error?.message });
      this._searchResults = [];
      this._searchFailed = true;
    }
    this._rebuildList();
  }

  /** Filters by the active chip + title search, groups by date, and rebuilds the
   * list's DOM order (group headers + items) -- item NODES themselves are still reused
   * via `_nodeById` (only content is refreshed in place, never torn down and recreated).
   * When a full-message search is active (_searchResults set), renders those results
   * instead of the grouped thread list. */
  _rebuildList() { this._keepFocus(() => this._drawList()); }

  _drawList() {
    if (this._searchClearBtn) this._searchClearBtn.style.display = this._searchQuery ? "flex" : "none";
    if (this._searchQuery && this._searchResults !== null) {
      this._renderSearchResults();
      return;
    }

    let threads = filterThreads(this._lastThreads, this._activeFilter, { since: this._since });
    if (this._searchQuery) {
      const needle = this._searchQuery.toLowerCase();
      threads = threads.filter((t) => (t.title || "").toLowerCase().includes(needle) || t.threadId.includes(needle));
    }
    // A page at a time (the open conversation always included).
    const activeThreadId = this._lastActiveThreadId;
    const filterKey = `${this._activeFilter}\u0001${this._searchQuery}`;
    if (filterKey !== this._lastFilterKey) {
      // A new filter or search: the app also asks the server, since not every conversation is loaded.
      if (this._lastFilterKey !== undefined) this.callbacks.onQueryChange?.({ filter: this._activeFilter, query: this._searchQuery });
      this._limit = SIDEBAR_PAGE;
      this._lastFilterKey = filterKey;
    }
    const limit = this._limit || SIDEBAR_PAGE;
    this._matchCount = threads.length;
    const ordered = [...threads.filter((t) => t.pinned), ...threads.filter((t) => !t.pinned)];
    const page = ordered.filter((t, i) => i < limit || t.threadId === activeThreadId);
    this._shownCount = page.length;
    this._lastSignature = sidebarSignature(this._lastThreads, { activeThreadId, filter: `${this._activeFilter}:${this._since ?? ""}`, query: this._searchQuery, limit, problem: this._problem, working: this._working });
    const pinned = page.filter((t) => t.pinned);
    const unpinned = page.filter((t) => !t.pinned);

    this.listEl.innerHTML = ""; // group headers are cheap/few; only item nodes are reused below
    const seenIds = new Set();

    if (pinned.length) {
      const pinnedHeader = document.createElement("div");
      pinnedHeader.className = "aga-sidebar-group";
      pinnedHeader.innerHTML = `<i class="bi bi-pin-angle-fill"></i> ${escapeHtml(this.host.t("Pinned"))}`;
      this.listEl.appendChild(pinnedHeader);
      for (const thread of pinned) this._renderItem(thread, activeThreadId, seenIds);
    }

    let lastGroup = null;
    for (const thread of unpinned) {
      seenIds.add(thread.threadId);
      const group = groupLabelFor(thread.updatedAt, (k) => this.host.t(k));
      if (group !== lastGroup) {
        const groupHeader = document.createElement("div");
        groupHeader.className = "aga-sidebar-group";
        groupHeader.textContent = group;
        this.listEl.appendChild(groupHeader);
        lastGroup = group;
      }
      this._renderItem(thread, activeThreadId, seenIds);
    }

    for (const [id, node] of this._nodeById) {
      if (!seenIds.has(id)) {
        node.remove();
        this._nodeById.delete(id);
      }
    }

    if (this._problem) this._addProblem(threads.length ? "Not all conversations could be loaded." : "Your conversations couldn't be loaded. They're still saved.", () => this.callbacks.onTryAgain?.());
    else if (threads.length === 0) {
      const empty = document.createElement("div");
      empty.className = "aga-sidebar-empty";
      empty.textContent = this._searchQuery || this._activeFilter !== "all" ? this.host.t("No matching conversations") : this.host.t("No conversations yet");
      this.listEl.appendChild(empty);
    }
  }

  _renderItem(thread, activeThreadId, seenIds) {
    seenIds.add(thread.threadId);
    let node = this._nodeById.get(thread.threadId);
    if (!node) {
      node = this._buildItem(thread);
      this._nodeById.set(thread.threadId, node);
    } else {
      this._fillItem(node, thread);
    }
    node.classList.toggle("active", thread.threadId === activeThreadId);
    const title = node.querySelector(".aga-sidebar-item-title");
    if (title) title.ariaCurrent = thread.threadId === activeThreadId ? "true" : null;
    this.listEl.appendChild(node);
  }

  // ---- Keyboard: Tab reaches the list once (the open conversation), arrows move in it, Enter opens ----

  /** Makes `el` the way into a conversation: opened by Enter or Space as by a click. */
  _openable(el, open) {
    el.classList.add("aga-openable");
    el.role = "button";
    el.tabIndex = -1;
    el.addEventListener("keydown", (event) => {
      if (event.target !== el || fieldOwnsKey(event) || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      open();
    });
  }

  _openables() { return [...(this.listEl.querySelectorAll?.(".aga-openable") || [])]; }

  /** One entry of the list is in the Tab order, with its own menu button. */
  _tabStop(current) {
    for (const el of this._openables()) {
      el.tabIndex = el === current ? 0 : -1;
      const menu = el.closest?.(".aga-sidebar-item")?.querySelector(".aga-sidebar-item-menu-btn");
      if (menu) menu.tabIndex = el.tabIndex;
    }
  }

  _listKey(event) {
    const el = event.target?.closest?.(".aga-openable");
    if (!el || fieldOwnsKey(event) || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      const menu = el.closest?.(".aga-sidebar-item")?.querySelector(".aga-sidebar-item-menu-btn");
      if (!menu) return;
      event.preventDefault();
      menu.click();
      this.container.querySelector(".aga-sidebar-item-menu button")?.focus();
      return;
    }
    const all = this._openables(), at = all.indexOf(el);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = all[Math.max(0, Math.min(all.length - 1, to))];
    this._tabStop(next);
    next.focus();
  }

  /** Redrawing takes every row out and puts it back: the one with the keyboard keeps it. */
  _keepFocus(draw) {
    const had = this.listEl.contains?.(document.activeElement) ? document.activeElement : null;
    draw();
    const all = this._openables();
    this._tabStop(all.find((el) => el === had) || all.find((el) => el.closest?.(".aga-sidebar-item")?.classList.contains("active")) || all[0]);
    if (had && this.listEl.contains(had) && document.activeElement !== had) had.focus({ preventScroll: true });
  }

  _addProblem(text, again) {
    const el = document.createElement("div");
    el.className = "aga-load-problem";
    el.setAttribute("role", "alert");
    el.innerHTML = loadProblemHtml(text, (key) => this.host.t(key));
    el.querySelector("button").addEventListener("click", again);
    this.listEl.appendChild(el);
  }

  _renderSearchResults() {
    this._lastSignature = null;
    this.listEl.innerHTML = "";
    this._nodeById.clear();
    const results = this._searchResults || [];
    if (this._searchFailed) {
      this._addProblem("The search didn't work.", () => void this._runSearch());
      return;
    }
    if (results.length === 0) {
      const empty = document.createElement("div");
      empty.className = "aga-sidebar-empty";
      empty.textContent = this.host.t('No messages match "{{query}}"', { query: this._searchQuery });
      this.listEl.appendChild(empty);
      return;
    }
    for (const result of results) {
      const row = document.createElement("div");
      row.className = "aga-sidebar-search-result";
      row.innerHTML = `
        <i class="bi ${result.role === "user" ? "bi-person-fill" : "bi-robot"}"></i>
        <div class="aga-sidebar-sr-body">
          <div class="aga-sidebar-sr-title" data-i18n-skip></div>
          <div class="aga-sidebar-sr-snippet" data-i18n-skip></div>
        </div>
      `;
      row.querySelector(".aga-sidebar-sr-title").textContent = result.title || this.host.t("New conversation");
      row.querySelector(".aga-sidebar-sr-snippet").textContent = result.snippet;
      // Selecting a result switches to (and highlights) that specific message, but
      // deliberately does NOT clear the search -- the results stay visible so the user
      // can keep clicking through several matches in sequence; only the explicit
      // close (X) button on the search box exits search mode.
      const open = () => this.callbacks.onSelect?.(result.threadId, { messageIndex: result.messageIndex });
      row.addEventListener("click", open);
      this._openable(row, open);
      this.listEl.appendChild(row);
    }
  }

  _displayTitle(thread) {
    // Older wake-up threads were titled "[TRIGGER FIRED] ..."; the bolt says it now.
    const title = String(thread.title || "").replace(/^\[TRIGGER FIRED\]\s*/u, "");
    return title || thread.draft || this.host.t("New conversation");
  }

  _isWake(thread) {
    return Boolean(thread.wake) || /^\[TRIGGER FIRED\]/u.test(thread.title || "");
  }

  _buildItem(thread) {
    const item = document.createElement("div");
    item.className = "aga-sidebar-item";
    item.dataset.threadId = thread.threadId;
    item.addEventListener("click", (e) => {
      if (e.target.closest(".aga-sidebar-item-menu-btn") || e.target.closest(".aga-sidebar-rename-input") || this._renamingId === thread.threadId) return;
      this.callbacks.onSelect?.(thread.threadId);
    });

    const title = document.createElement("span");
    title.className = "aga-sidebar-item-title";
    title.dir = "auto"; // An English title in an RTL UI keeps its own direction
    this._openable(title, () => this.callbacks.onSelect?.(thread.threadId));

    const badges = document.createElement("span");
    badges.className = "aga-sidebar-item-badges";

    const meta = document.createElement("span");
    meta.className = "aga-sidebar-item-meta";

    const menuBtn = document.createElement("button");
    menuBtn.type = "button";
    menuBtn.className = "aga-sidebar-item-menu-btn";
    menuBtn.title = this.host.t("Options");
    menuBtn.innerHTML = `<i class="bi bi-three-dots-vertical"></i>`;
    menuBtn.addEventListener("click", (e) => { e.stopPropagation(); this._toggleItemMenu(item, menuBtn, thread); });

    item.append(title, badges, meta, menuBtn);
    this._fillItem(item, thread);
    return item;
  }

  _fillItem(item, thread) {
    if (this._renamingId === thread.threadId) return; // don't clobber the live input
    const titleEl = item.querySelector(".aga-sidebar-item-title");
    if (titleEl) {
      titleEl.textContent = titleEl.title = this._displayTitle(thread);
      if (thread.title || thread.draft) titleEl.setAttribute?.("data-i18n-skip", "");
      else titleEl.removeAttribute?.("data-i18n-skip");
      if (this._isWake(thread)) titleEl.insertAdjacentHTML?.("afterbegin", `<i class="bi bi-lightning-charge-fill aga-sidebar-wake" title="${escapeHtml(this.host.t("Started by a wake-up"))}" aria-label="${escapeHtml(this.host.t("Started by a wake-up"))}"></i> `);
    }
    const badges = item.querySelector(".aga-sidebar-item-badges");
    if (badges) {
      badges.innerHTML = [
        this._working?.has(thread.threadId) ? `<span class="aga-sidebar-working" role="img" title="${escapeHtml(this.host.t("Working…"))}" aria-label="${escapeHtml(this.host.t("Working…"))}"></span>` : "",
        thread.draft ? `<span class="aga-sidebar-draft" title="${escapeHtml(this.host.t("Written here and not sent yet"))}">${escapeHtml(this.host.t("Draft"))}</span>` : "",
        thread.pinned ? `<i class="bi bi-pin-angle-fill" style="color:var(--bs-primary);" title="${escapeHtml(this.host.t("Pinned"))}"></i>` : "",
        thread.starred ? `<i class="bi bi-star-fill" style="color:var(--os-warning);" title="${escapeHtml(this.host.t("Starred"))}"></i>` : "",
        thread.unreadCount > 0 ? `<span class="aga-sidebar-unread-badge">${escapeHtml(thread.unreadCount)}</span>` : "",
      ].join("");
    }
    const timeStr = relativeTime(thread.updatedAt, (k, r) => this.host.t(k, r));
    const metaEl = item.querySelector(".aga-sidebar-item-meta");
    if (metaEl) {
      metaEl.textContent = timeStr;
      metaEl.title = thread.totalTokens > 0 ? `${this.host.t("Total Token Usage")}: ${thread.totalTokens.toLocaleString()} • ${timeStr}` : timeStr;
    }
  }

  _toggleItemMenu(item, menuBtn, thread) {
    const wasOpen = this._openMenuThreadId === thread.threadId;
    this._menuCleanup?.();
    if (wasOpen) return;
    this._openMenuThreadId = thread.threadId;

    const menu = document.createElement("div");
    menu.className = "aga-sidebar-item-menu";
    menu.innerHTML = `
      <button class="aga-sidebar-menu-item" data-action="token-usage"><i class="bi bi-pie-chart"></i><span></span></button>
      <button class="aga-sidebar-menu-item" data-action="pin"><i class="bi bi-pin-angle${thread.pinned ? "-fill" : ""}"></i><span></span></button>
      <button class="aga-sidebar-menu-item" data-action="star"><i class="bi bi-star${thread.starred ? "-fill" : ""}"></i><span></span></button>
      <button class="aga-sidebar-menu-item" data-action="archive"><i class="bi bi-archive${thread.archived ? "-fill" : ""}"></i><span></span></button>
      <button class="aga-sidebar-menu-item" data-action="memory"><i class="bi bi-${thread.noMemory ? "lightbulb" : "lightbulb-off"}"></i><span></span></button>
      <button class="aga-sidebar-menu-item" data-action="rename"><i class="bi bi-pencil"></i><span></span></button>
      <button class="aga-sidebar-menu-item danger" data-action="delete"><i class="bi bi-trash"></i><span></span></button>
    `;
    menu.querySelector('[data-action="token-usage"] span').textContent = this.host.t("Usage & Details");
    menu.querySelector('[data-action="pin"] span').textContent = this.host.t(thread.pinned ? "Unpin" : "Pin");
    menu.querySelector('[data-action="star"] span').textContent = this.host.t(thread.starred ? "Unstar" : "Star");
    menu.querySelector('[data-action="archive"] span').textContent = this.host.t(thread.archived ? "Unarchive" : "Archive");
    // A conversation the Assistant should not recall in other conversations.
    menu.querySelector('[data-action="memory"] span').textContent = this.host.t(thread.noMemory ? "Remember this conversation" : "Don't remember");
    menu.querySelector('[data-action="rename"] span').textContent = this.host.t("Rename");
    menu.querySelector('[data-action="delete"] span').textContent = this.host.t("Delete");

    this.container.appendChild(menu);
    // Viewport-aware placement: open upward if there isn't room below the trigger.
    const btnRect = menuBtn.getBoundingClientRect?.() || { top: 0, bottom: 30 };
    const containerRect = this.container.getBoundingClientRect?.() || { top: 0, bottom: 500 };
    const menuHeight = menu.offsetHeight || 210;
    const spaceBelow = containerRect.bottom - btnRect.bottom;
    const top = spaceBelow < menuHeight
      ? btnRect.top - containerRect.top + (this.container.scrollTop || 0) - menuHeight - 4
      : btnRect.bottom - containerRect.top + (this.container.scrollTop || 0) + 4;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.right = `8px`;

    const closeMenu = () => {
      menu.remove();
      this._openMenuThreadId = null;
      if (typeof document !== "undefined") document.removeEventListener?.("mousedown", onDocClick);
      if (this._menuCleanup === closeMenu) this._menuCleanup = null;
    };
    const onDocClick = (evt) => { if (!menu.contains?.(evt.target) && evt.target !== menuBtn) closeMenu(); };
    if (typeof document !== "undefined") document.addEventListener?.("mousedown", onDocClick);
    this._menuCleanup = closeMenu;
    menu.addEventListener("keydown", (event) => {
      if (fieldOwnsKey(event)) return;
      const items = [...menu.querySelectorAll("button")], at = items.indexOf(event.target);
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
      if (event.key !== "Escape" && to === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") { closeMenu(); menuBtn.focus(); } else items.at(to % items.length).focus();
    });

    menu.querySelector('[data-action="token-usage"]').addEventListener("click", () => { closeMenu(); this._showTokenUsageModal(thread); });
    menu.querySelector('[data-action="pin"]').addEventListener("click", () => { this.callbacks.onSetFlag?.(thread.threadId, "pinned", !thread.pinned); closeMenu(); });
    menu.querySelector('[data-action="star"]').addEventListener("click", () => { this.callbacks.onSetFlag?.(thread.threadId, "starred", !thread.starred); closeMenu(); });
    menu.querySelector('[data-action="archive"]').addEventListener("click", () => { this.callbacks.onSetFlag?.(thread.threadId, "archived", !thread.archived); closeMenu(); });
    menu.querySelector('[data-action="memory"]').addEventListener("click", () => { this.callbacks.onSetFlag?.(thread.threadId, "noMemory", !thread.noMemory); closeMenu(); });
    menu.querySelector('[data-action="rename"]').addEventListener("click", () => { closeMenu(); this._startRename(item, thread); });
    menu.querySelector('[data-action="delete"]').addEventListener("click", async () => {
      closeMenu();
      const confirmed = await this.host.confirmDialog(thread.threadId === VOICE_THREAD_ID
        ? this.host.t("Delete this conversation? What the Assistant remembers from your voice calls is deleted too. This cannot be undone.")
        : this.host.t("Delete this conversation? This cannot be undone."), { title: this.host.t("Delete conversation"), isDestructive: true, humanOnly: true });
      if (confirmed) this.callbacks.onDelete?.(thread.threadId);
    });
  }

  _showTokenUsageModal(thread) {
    this._tokenModalCleanup?.();
    const targetMount = this.host?.container || this.container || (typeof document !== "undefined" ? document.body : null);

    const overlay = document.createElement("div");
    overlay.className = "aga-modal-overlay";

    const promptTokens = thread.promptTokens || 0;
    const completionTokens = thread.completionTokens || 0;
    const totalTokens = thread.totalTokens || (promptTokens + completionTokens);

    const promptPct = totalTokens > 0 ? Math.round((promptTokens / totalTokens) * 100) : 50;
    const completionPct = totalTokens > 0 ? 100 - promptPct : 50;

    const updatedStr = thread.updatedAt ? new Date(thread.updatedAt).toLocaleString() : this.host.t("Recently");

    overlay.innerHTML = `
      <div class="aga-token-modal" role="dialog" aria-modal="true">
        <div class="aga-token-modal-header">
          <h5 class="aga-token-modal-title"><i class="bi bi-cpu-fill" style="color:var(--bs-primary);"></i><span>${escapeHtml(this.host.t("Conversation Usage & Details"))}</span></h5>
          <button type="button" class="aga-token-modal-close" title="${escapeHtml(this.host.t("Close"))}"><i class="bi bi-x-lg"></i></button>
        </div>
        <div class="aga-token-modal-body">
          <div class="aga-token-info-card">
            <div class="aga-token-info-title" ${thread.title ? "data-i18n-skip" : ""}>${escapeHtml(thread.title || this.host.t("Untitled Conversation"))}</div>
            <div class="aga-token-info-meta">
              <span><i class="bi bi-chat-left-text"></i> ${escapeHtml(thread.messageCount || 0)} ${escapeHtml(this.host.t("messages"))}</span>
              <span>•</span>
              <span><i class="bi bi-clock"></i> ${escapeHtml(this.host.t("Updated"))}: ${escapeHtml(updatedStr)}</span>
            </div>
          </div>

          <div class="aga-token-stat-grid">
            <div class="aga-token-stat-card total">
              <div class="aga-token-stat-label"><i class="bi bi-speedometer2"></i><span>${escapeHtml(this.host.t("Total Token Usage"))}</span></div>
              <div class="aga-token-stat-value">${escapeHtml(totalTokens.toLocaleString())}</div>
            </div>
            <div class="aga-token-stat-card">
              <div class="aga-token-stat-label"><i class="bi bi-arrow-down-left" style="color:var(--bs-primary);"></i><span>${escapeHtml(this.host.t("Prompt / Input"))}</span></div>
              <div class="aga-token-stat-value">${escapeHtml(promptTokens.toLocaleString())}</div>
            </div>
            <div class="aga-token-stat-card">
              <div class="aga-token-stat-label"><i class="bi bi-arrow-up-right" style="color:var(--bs-info);"></i><span>${escapeHtml(this.host.t("Completion / Output"))}</span></div>
              <div class="aga-token-stat-value">${escapeHtml(completionTokens.toLocaleString())}</div>
            </div>
          </div>

          <div class="aga-token-meter-wrap">
            <div class="aga-token-meter-bar">
              <div class="aga-token-meter-prompt" style="width: ${promptPct}%;" title="${escapeHtml(this.host.t("Prompt"))}: ${promptPct}%"></div>
              <div class="aga-token-meter-completion" style="width: ${completionPct}%;" title="${escapeHtml(this.host.t("Completion"))}: ${completionPct}%"></div>
            </div>
            <div class="aga-token-meter-legend">
              <span><i class="bi bi-square-fill" style="color:var(--bs-primary); font-size: calc(var(--os-text-base) * 0.643);"></i> ${escapeHtml(this.host.t("Prompt"))} (${promptPct}%)</span>
              <span><i class="bi bi-square-fill" style="color:var(--bs-info); font-size: calc(var(--os-text-base) * 0.643);"></i> ${escapeHtml(this.host.t("Completion"))} (${completionPct}%)</span>
            </div>
          </div>
        </div>
        <div class="aga-token-modal-footer">
          <button type="button" class="aga-token-btn-done">${escapeHtml(this.host.t("Done"))}</button>
        </div>
      </div>
    `;

    const close = () => {
      overlay.remove();
      if (typeof document !== "undefined") document.removeEventListener?.("keydown", onKeyDown);
      if (this._tokenModalCleanup === close) this._tokenModalCleanup = null;
    };

    const onKeyDown = (e) => {
      if (e.key === "Escape") close();
    };
    if (typeof document !== "undefined") document.addEventListener?.("keydown", onKeyDown);
    this._tokenModalCleanup = close;

    overlay.querySelector(".aga-token-modal-close")?.addEventListener("click", close);
    overlay.querySelector(".aga-token-btn-done")?.addEventListener("click", close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });

    targetMount?.appendChild?.(overlay);
  }

  _startRename(item, thread) {
    this._renamingId = thread.threadId;
    const titleEl = item.querySelector(".aga-sidebar-item-title");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "aga-sidebar-rename-input";
    input.value = thread.title || "";
    input.placeholder = this.host.t("Conversation title");
    const commit = () => {
      this._renamingId = null;
      const value = input.value.trim();
      input.replaceWith(titleEl);
      if (value && value !== thread.title) this.callbacks.onRename?.(thread.threadId, value);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") commit();
      if (e.key === "Escape") { this._renamingId = null; input.replaceWith(titleEl); }
    });
    input.addEventListener("blur", commit);
    titleEl.replaceWith(input);
    input.focus();
    input.select();
  }

  destroy() {
    this._disposed = true; this._searchToken++;
    clearTimeout(this._searchDebounce);
    if (this._filterDocumentClick) document.removeEventListener("click", this._filterDocumentClick);
    this._menuCleanup?.(); this._tokenModalCleanup?.();
    this.container?.remove();
  }
}
