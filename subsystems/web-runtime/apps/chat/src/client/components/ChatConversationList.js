import { escapeHtml } from "@appmage/app-sdk";
import { clock, day, isMuted, photoOf, pressWithKeys, previewText, said, tr } from "../words.js";

/**
 * ChatConversationList
 * Unified Left Column for 2-column AppMageOS Unified Chat:
 * - Persistent static DOM layout (Search Input NEVER destroyed during typing)
 * - 250ms debounced search with continuous input focus
 * - SVG Icons for all filters (Unread, Read, Pinned, Muted, Archived, Direct, Groups)
 * - Exact WhatsApp chronological sorting & activity preservation
 * - Realtime conversation cards with avatars, badges, and media previews
 */
export class ChatConversationList {
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.container = null;
    this._activeDropdown = null;
    this._isMounted = false;
    this._searchDebounce = null;

    this._boundDocumentClick = (e) => {
      if (!e.target.closest(".chat-dropdown-wrap")) {
        this._closeDropdowns();
      }
    };
    document.addEventListener("click", this._boundDocumentClick);

    // Confirmed live 2026-08-27, from the user's own design ask: a
    // conversation with no content synced yet should have that content
    // requested as soon as it's actually visible in the list, not only
    // when clicked open. One requestConversationBackfill call ever per
    // conversation id (dedup set) -- repeatedly re-requesting the same
    // one on every scroll tick would just spam the bridge for no benefit.
    this._backfillRequested = new Set();
    this._visibilityObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const convId = entry.target.dataset.convId;
        if (!convId || this._backfillRequested.has(convId)) continue;
        this._backfillRequested.add(convId);
        this.store.rpc("ChatRpc.requestConversationBackfill", { conversationId: convId }).catch(() => {});
      }
    }, { root: null, rootMargin: "0px", threshold: 0.5 });
  }

  destroy() {
    clearTimeout(this._searchDebounce);
    document.removeEventListener("click", this._boundDocumentClick);
    this._visibilityObserver?.disconnect();
  }

  mount(parentEl) {
    this.container = parentEl;
    this._buildSkeleton();
    this._bindStaticEvents();
    this._isMounted = true;
    this.render(this.store.state);
  }

  _getSvgIcon(type) {
    switch (type) {
      case "all":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon></svg>`;
      case "unread":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z"/><circle cx="19" cy="5" r="3" fill="#38bdf8"/></svg>`;
      case "read":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z"/></svg>`;
      case "pinned":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>`;
      case "muted":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M1 1l22 22"/></svg>`;
      case "archived":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M20.54 5.23l-1.39-1.68C18.88 3.21 18.47 3 18 3H6c-.47 0-.88.21-1.16.55L3.46 5.23C3.17 5.57 3 6.02 3 6.5V19c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V6.5c0-.48-.17-.93-.46-1.27zM12 17.5L6.5 12H10v-2h4v2h3.5L12 17.5zM5.12 5l.81-1h12l.94 1H5.12z"/></svg>`;
      case "blocked":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"></circle><path d="M5.6 5.6l12.8 12.8"></path></svg>`;
      case "direct":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/></svg>`;
      case "group":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>`;
      case "whatsapp":
        return `<i class="bi bi-whatsapp" style="color:#25d366;"></i>`;
      case "google":
        return `<i class="bi bi-globe" style="color:#a855f7;"></i>`;
      case "recent":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>`;
      case "alphabetical":
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M3 12h12M3 18h6"/></svg>`;
      default:
        return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle></svg>`;
    }
  }

  _buildSkeleton() {
    this.container.innerHTML = `
      <div class="chat-list-pane">
        <!-- 3. Comprehensive Icon Dropdown Filters Toolbar -->
        <div class="chat-filter-toolbar">
          <!-- A. Status Filter Dropdown -->
          <div class="chat-dropdown-wrap">
            <button class="chat-filter-btn" id="btn-dropdown-status" title="Filter by Status" data-i18n-title="Filter by Status">
              <span class="filter-icon" id="icon-status">${this._getSvgIcon("all")}</span>
              <span class="filter-btn-label" id="label-status" data-i18n="All">All</span>
              <i class="bi bi-chevron-down dropdown-arrow"></i>
            </button>
            <div class="chat-dropdown-menu" id="menu-dropdown-status">
              <div class="chat-dropdown-header" data-i18n="FILTER STATUS">FILTER STATUS</div>
              <div class="chat-dropdown-item active" role="button" tabindex="0" data-status="all">
                ${this._getSvgIcon("all")}
                <span data-i18n="All Messages">All Messages</span>
              </div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-status="unread">
                ${this._getSvgIcon("unread")}
                <span data-i18n="Unread Only">Unread Only</span>
                <span class="badge-count" id="count-unread" style="display:none;"></span>
              </div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-status="read">
                ${this._getSvgIcon("read")}
                <span data-i18n="Read Only">Read Only</span>
              </div>
              <div class="chat-dropdown-divider"></div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-status="pinned">
                ${this._getSvgIcon("pinned")}
                <span data-i18n="Pinned">Pinned</span>
                <span class="badge-count" id="count-pinned" style="display:none;"></span>
              </div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-status="muted">
                ${this._getSvgIcon("muted")}
                <span data-i18n="Muted">Muted</span>
              </div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-status="archived">
                ${this._getSvgIcon("archived")}
                <span data-i18n="Archived">Archived</span>
              </div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-status="blocked">
                ${this._getSvgIcon("blocked")}
                <span data-i18n="Blocked">Blocked</span>
              </div>
              <div class="chat-dropdown-divider"></div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-status="direct">
                ${this._getSvgIcon("direct")}
                <span data-i18n="Direct Messages">Direct Messages</span>
              </div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-status="group">
                ${this._getSvgIcon("group")}
                <span data-i18n="Group Chats">Group Chats</span>
              </div>
            </div>
          </div>

          <!-- B. Channel / Source Filter Dropdown -->
          <div class="chat-dropdown-wrap">
            <button class="chat-filter-btn" id="btn-dropdown-source" title="Filter by Channel" data-i18n-title="Filter by Channel">
              <span class="filter-icon" id="icon-source"><i class="bi bi-globe2"></i></span>
              <span class="filter-btn-label" id="label-source" data-i18n="All Chan…">All Chan…</span>
              <i class="bi bi-chevron-down dropdown-arrow"></i>
            </button>
            <div class="chat-dropdown-menu" id="menu-dropdown-source">
              <div class="chat-dropdown-header" data-i18n="CHANNEL / SOURCE">CHANNEL / SOURCE</div>
              <div class="chat-dropdown-item active" role="button" tabindex="0" data-source-id="">
                <i class="bi bi-globe2"></i>
                <span data-i18n="All Channels">All Channels</span>
              </div>
              <div class="chat-dropdown-divider"></div>
              <div id="dynamic-sources-container"></div>
            </div>
          </div>

          <!-- C. Sort Order Dropdown -->
          <div class="chat-dropdown-wrap">
            <button class="chat-filter-btn" id="btn-dropdown-sort" title="Sort Order" data-i18n-title="Sort Order">
              <span class="filter-icon" id="icon-sort">${this._getSvgIcon("recent")}</span>
              <span class="filter-btn-label" id="label-sort" data-i18n="Recent">Recent</span>
              <i class="bi bi-chevron-down dropdown-arrow"></i>
            </button>
            <div class="chat-dropdown-menu" id="menu-dropdown-sort">
              <div class="chat-dropdown-header" data-i18n="SORT CONVERSATIONS">SORT CONVERSATIONS</div>
              <div class="chat-dropdown-item active" role="button" tabindex="0" data-sort="recent">
                ${this._getSvgIcon("recent")}
                <span data-i18n="Most Recent Activity">Most Recent Activity</span>
              </div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-sort="unread_first">
                ${this._getSvgIcon("unread")}
                <span data-i18n="Unread First">Unread First</span>
              </div>
              <div class="chat-dropdown-item" role="button" tabindex="0" data-sort="alphabetical">
                ${this._getSvgIcon("alphabetical")}
                <span data-i18n="Alphabetical (A-Z)">Alphabetical (A-Z)</span>
              </div>
            </div>
          </div>

          <!-- D. Reset Button -->
          <button class="chat-filter-reset-btn" id="btn-filter-reset" title="Clear all filters" data-i18n-title="Clear all filters" style="display:none;">
            <i class="bi bi-x-circle"></i>
            <span data-i18n="Clear">Clear</span>
          </button>
        </div>

        <!-- 4. Scrollable Conversations List Items -->
        <div class="chat-forward-bar" id="chat-account-bar" role="status" hidden></div>
        <div class="chat-forward-bar" id="chat-deleted-bar" role="status" hidden></div>
        <div class="chat-forward-bar" id="chat-forward-bar" role="status" hidden></div>
        <div class="chat-list-items" id="chat-list-items"></div>
      </div>
    `;
  }

  _bindStaticEvents() {
    const resetBtn = this.container.querySelector("#btn-filter-reset");

    // Infinite scroll -- confirmed live 2026-08-27 ("client is not listing
    // all the threads"): the list was always capped to a single page (50),
    // with no way to reach anything past it. This container element is
    // built once in _buildSkeleton and never recreated, so binding here
    // (rather than after every render()) is safe.
    const listContainer = this.container.querySelector("#chat-list-items");
    listContainer?.addEventListener("scroll", () => {
      if (this.store.state.isSearching) return;
      const { scrollTop, scrollHeight, clientHeight } = listContainer;
      if (scrollHeight - (scrollTop + clientHeight) < 200) {
        this.store.loadMoreConversations();
      }
    });

    // Search, Sync and New Message are in the title bar (chat.search.set, chat.sync.now,
    // chat.compose.open); Reset clears the search there too, through the store.
    resetBtn?.addEventListener("click", () => {
      this.store.clearAllFilters();
    });

    // Dropdown toggle buttons
    const dropdownTriggers = [
      { btnId: "#btn-dropdown-status", menuId: "#menu-dropdown-status", name: "status" },
      { btnId: "#btn-dropdown-source", menuId: "#menu-dropdown-source", name: "source" },
      { btnId: "#btn-dropdown-sort", menuId: "#menu-dropdown-sort", name: "sort" }
    ];

    dropdownTriggers.forEach(({ btnId, menuId, name }) => {
      const btn = this.container.querySelector(btnId);
      const menu = this.container.querySelector(menuId);
      btn?.addEventListener("click", (e) => {
        e.stopPropagation();
        const isOpen = menu?.classList.contains("open");
        this._closeDropdowns();
        if (!isOpen) {
          menu?.classList.add("open");
          btn?.classList.add("dropdown-open");
          this._activeDropdown = name;
        }
      });
    });

    // With the keyboard too (docs/usage.md K1): Enter or Space chooses, Escape closes.
    for (const { btnId, menuId } of dropdownTriggers) {
      const menu = this.container.querySelector(menuId), btn = this.container.querySelector(btnId);
      if (!menu) continue;
      pressWithKeys(menu);
      menu.addEventListener("click", () => btn?.focus?.());
      menu.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        this._closeDropdowns(); btn?.focus?.();
      });
    }

    // Status selection
    this.container.querySelector("#menu-dropdown-status")?.addEventListener("click", (e) => {
      const item = e.target.closest(".chat-dropdown-item");
      if (item && item.dataset.status) {
        this.callbacks.onFilter(item.dataset.status);
        this._closeDropdowns();
      }
    });

    // Channel selection
    this.container.querySelector("#menu-dropdown-source")?.addEventListener("click", (e) => {
      const item = e.target.closest(".chat-dropdown-item");
      if (item) {
        this.store.setSourceFilter(item.dataset.sourceId || null);
        this._closeDropdowns();
      }
    });

    // Sort selection
    this.container.querySelector("#menu-dropdown-sort")?.addEventListener("click", (e) => {
      const item = e.target.closest(".chat-dropdown-item");
      if (item && item.dataset.sort) {
        this.store.setSort(item.dataset.sort);
        this._closeDropdowns();
      }
    });
  }

  /** Many chats were deleted on the phone at once: here too? (usage.md D4) */
  _renderDeletedBar(sources) {
    const bar = this.container.querySelector("#chat-deleted-bar"), source = sources.find((s) => s.deletedOnPhone > 0);
    const key = source ? `${source.id}:${source.deletedOnPhone}` : "";
    if (!bar || key === this._deletedBarKey) return;
    this._deletedBarKey = key;
    bar.hidden = !source;
    bar.innerHTML = source ? `<span>${escapeHtml(tr("{count} chats were deleted on the phone. They are still on this computer.", { count: source.deletedOnPhone }))}</span>
      <button class="btn btn-secondary btn-sm" id="btn-deleted-keep">${escapeHtml(tr("Keep them"))}</button>
      <button class="btn btn-secondary btn-sm" id="btn-deleted-remove">${escapeHtml(tr("Delete them here too"))}</button>` : "";
    for (const [id, remove] of [["#btn-deleted-keep", false], ["#btn-deleted-remove", true]]) {
      bar.querySelector(id)?.addEventListener("click", () => void this.store.answerDeletedChats(source.id, remove));
    }
  }

  /** An account that isn't connected (usage.md A4). */
  _renderAccountBar() {
    const bar = this.container.querySelector("#chat-account-bar"), notice = this.store.accountNotice?.() || null;
    const key = notice ? `${notice.source.id}:${notice.unlinked}` : "";
    if (!bar || key === this._accountBarKey) return;
    this._accountBarKey = key;
    bar.hidden = !notice;
    if (!notice) { bar.innerHTML = ""; return; }
    const words = notice.unlinked ? "{account} was unlinked on the phone. Add WhatsApp again in Settings to go on. Your chats stay." : "{account} isn't connected right now. New messages wait and are sent when it is back.";
    bar.innerHTML = `<span>${escapeHtml(tr(words, { account: notice.source.displayName || "WhatsApp" }))}</span>${notice.unlinked ? `<button class="btn btn-secondary btn-sm" id="btn-account-settings">${escapeHtml(tr("Open Settings"))}</button>` : ""}`;
    bar.querySelector("#btn-account-settings")?.addEventListener("click", () => this.callbacks.onAccounts?.());
  }

  _closeDropdowns() {
    this._activeDropdown = null;
    this.container?.querySelectorAll(".chat-dropdown-menu").forEach(m => m.classList.remove("open"));
    this.container?.querySelectorAll(".chat-filter-btn").forEach(b => b.classList.remove("dropdown-open"));
  }

  render(state) {
    if (!this.container || !this._isMounted) return;
    const { conversations = [], activeConversationId, searchQuery, isSearching, searchResults, activeFilter = "all", activeSourceId, activeSort = "recent", isSyncing, sources = [] } = state;

    const items = isSearching ? (searchResults || []) : (conversations || []);
    const unreadTotal = (conversations || []).reduce((acc, c) => acc + (c.unreadCount || 0), 0);
    const pinnedTotal = (conversations || []).filter(c => c.isPinned).length;

    // 3. Status Filter UI
    const statusLabels = {
      all: "All", unread: "Unread", read: "Read", pinned: "Pinned",
      muted: "Muted", archived: "Archived", blocked: "Blocked", direct: "Direct", group: "Groups"
    };
    const statusBtn = this.container.querySelector("#btn-dropdown-status");
    const statusIcon = this.container.querySelector("#icon-status");
    const statusLabel = this.container.querySelector("#label-status");
    if (statusBtn) {
      if (activeFilter !== "all") statusBtn.classList.add("has-active");
      else statusBtn.classList.remove("has-active");
    }
    if (statusIcon) statusIcon.innerHTML = this._getSvgIcon(activeFilter);
    if (statusLabel) statusLabel.textContent = tr(statusLabels[activeFilter] || "All");

    // Unread and Pinned counts in status menu
    const unreadBadge = this.container.querySelector("#count-unread");
    if (unreadBadge) {
      unreadBadge.textContent = unreadTotal > 0 ? unreadTotal : "";
      unreadBadge.style.display = unreadTotal > 0 ? "inline-flex" : "none";
    }
    const pinnedBadge = this.container.querySelector("#count-pinned");
    if (pinnedBadge) {
      pinnedBadge.textContent = pinnedTotal > 0 ? pinnedTotal : "";
      pinnedBadge.style.display = pinnedTotal > 0 ? "inline-flex" : "none";
    }
    // Active marks on status menu items
    this.container.querySelectorAll("#menu-dropdown-status .chat-dropdown-item").forEach(item => {
      const isSel = item.dataset.status === activeFilter;
      item.classList.toggle("active", isSel);
    });

    // 4. Source Filter UI
    const selectedSource = sources.find(s => s.id === activeSourceId);
    let sourceLabelText = tr("All Channels");
    let sourceIconHtml = `<i class="bi bi-globe2"></i>`;
    if (selectedSource) {
      const isWa = selectedSource.providerType === "whatsapp" || selectedSource.id?.includes("whatsapp") || selectedSource.id?.startsWith("wa_");
      const isGoogle = selectedSource.providerType === "google" || selectedSource.id?.includes("google");
      sourceLabelText = selectedSource.displayName || (isWa ? "WhatsApp" : selectedSource.providerType);
      sourceIconHtml = isWa ? `<i class="bi bi-whatsapp" style="color:#25d366;"></i>` : (isGoogle ? `<i class="bi bi-globe" style="color:#a855f7;"></i>` : `<i class="bi bi-chat-left-text-fill" style="color:#3b82f6;"></i>`);
    }
    const sourceBtn = this.container.querySelector("#btn-dropdown-source");
    const sourceIcon = this.container.querySelector("#icon-source");
    const sourceLabel = this.container.querySelector("#label-source");
    if (sourceBtn) {
      if (activeSourceId) sourceBtn.classList.add("has-active");
      else sourceBtn.classList.remove("has-active");
    }
    if (sourceIcon) sourceIcon.innerHTML = sourceIconHtml;
    if (sourceLabel) sourceLabel.textContent = sourceLabelText.length > 9 ? sourceLabelText.slice(0, 8) + "…" : sourceLabelText;

    // Render dynamic sources in dropdown menu
    const dynamicSourcesContainer = this.container.querySelector("#dynamic-sources-container");
    if (dynamicSourcesContainer) {
      dynamicSourcesContainer.innerHTML = sources.map(src => {
        const isSelected = activeSourceId === src.id;
        const isWa = src.providerType === "whatsapp" || src.id?.includes("whatsapp") || src.id?.startsWith("wa_");
        const isGoogle = src.providerType === "google" || src.id?.includes("google");
        const icon = isWa ? "bi-whatsapp" : (isGoogle ? "bi-globe" : "bi-chat-left-text-fill");
        const color = isWa ? "#25d366" : (isGoogle ? "#a855f7" : "#3b82f6");
        return `
          <div class="chat-dropdown-item ${isSelected ? 'active' : ''}" role="button" tabindex="0" data-source-id="${escapeHtml(src.id)}">
            <i class="bi ${icon}" style="color: ${color};"></i>
            <span data-i18n-skip>${escapeHtml(src.displayName || src.providerType)}</span>
          </div>
        `;
      }).join("");
    }
    this.container.querySelectorAll("#menu-dropdown-source .chat-dropdown-item").forEach(item => {
      const isSel = (item.dataset.sourceId || null) === (activeSourceId || null);
      item.classList.toggle("active", isSel);
    });

    // 5. Sort Order UI
    const sortLabels = { recent: "Recent", unread_first: "Unread First", alphabetical: "A-Z" };
    const sortBtn = this.container.querySelector("#btn-dropdown-sort");
    const sortIcon = this.container.querySelector("#icon-sort");
    const sortLabel = this.container.querySelector("#label-sort");
    if (sortBtn) {
      if (activeSort !== "recent") sortBtn.classList.add("has-active");
      else sortBtn.classList.remove("has-active");
    }
    if (sortIcon) sortIcon.innerHTML = this._getSvgIcon(activeSort);
    if (sortLabel) sortLabel.textContent = tr(sortLabels[activeSort] || "Recent");
    this.container.querySelectorAll("#menu-dropdown-sort .chat-dropdown-item").forEach(item => {
      item.classList.toggle("active", item.dataset.sort === activeSort);
    });

    // 6. Reset Filters Button Visibility
    const hasActiveFilters = activeFilter !== "all" || !!activeSourceId || activeSort !== "recent" || !!searchQuery;
    const resetBtn = this.container.querySelector("#btn-filter-reset");
    if (resetBtn) resetBtn.style.display = hasActiveFilters ? "inline-flex" : "none";

    // 7. Render Conversation Cards
    const listContainer = this.container.querySelector("#chat-list-items");
    if (!listContainer) return;

    const forwardBar = this.container.querySelector("#chat-forward-bar");
    if (forwardBar && forwardBar.hidden === Boolean(state.forwarding)) {
      forwardBar.hidden = !state.forwarding;
      forwardBar.innerHTML = state.forwarding ? `<span>${escapeHtml(tr("Choose the chat to forward to"))}</span><button class="btn btn-secondary btn-sm" id="btn-cancel-forward">${escapeHtml(tr("Cancel"))}</button>` : "";
      forwardBar.querySelector("#btn-cancel-forward")?.addEventListener("click", () => this.store.cancelForward());
    }

    this._renderAccountBar();
    this._renderDeletedBar(sources);

    const failed = isSearching ? state.searchError : state.listError;
    if (items.length === 0 && failed) {
      listContainer.innerHTML = `
        <div class="chat-list-empty" role="alert">
          <div class="empty-icon"><i class="bi bi-exclamation-triangle"></i></div>
          <div class="empty-subtext">${escapeHtml(failed)}</div>
          <button class="btn btn-secondary btn-sm" id="btn-reload-list">${escapeHtml(tr("Try again"))}</button>
        </div>
      `;
      listContainer.querySelector("#btn-reload-list")?.addEventListener("click", () => void (isSearching ? this.store.search(searchQuery) : this.store.reload()));
      return;
    }

    if (items.length === 0) {
      listContainer.innerHTML = `
        <div class="chat-list-empty">
          <div class="empty-icon"><i class="bi bi-chat-dots"></i></div>
          <div class="empty-text" data-i18n="No conversations">No conversations</div>
          <div class="empty-subtext">${tr(hasActiveFilters ? "Try clearing your filters or search query" : "Start a new conversation to begin chatting")}</div>
          <button class="btn btn-secondary btn-sm" id="btn-empty-new-chat" style="margin-top: 8px;">
            <i class="bi bi-plus-lg"></i>
            <span data-i18n="New Message">New Message</span>
          </button>
        </div>
      `;
      listContainer.querySelector("#btn-empty-new-chat")?.addEventListener("click", () => {
        this.callbacks.onNewChat?.();
      });
      return;
    }

    // Search hits are message rows (messageId/conversationId/textContent/...),
    // not conversation rows (id/lastMessagePreview/...) -- rendering both
    // through the same conversation-shaped _renderItem() left every search
    // result with data-conv-id="undefined" (c.id doesn't exist on a search
    // hit), so clicking one called selectConversation("undefined") and
    // opened nothing. Confirmed live 2026-08-27 ("clicking on a message
    // does not correctly open the message list").
    // The list is written anew with every message: the keyboard stays on its row.
    const at = typeof document === "undefined" ? null : document.activeElement?.closest?.(".chat-list-card")?.dataset;
    listContainer.innerHTML = isSearching
      ? items.map(m => this._renderSearchItem(m, m.conversationId === activeConversationId)).join("")
      : items.map(c => this._renderItem(c, c.id === activeConversationId)).join("");

    // Bind card clicks
    listContainer.querySelectorAll(".chat-list-card").forEach(card => {
      pressWithKeys(card);
      if (at && card.dataset.convId === at.convId && card.dataset.messageId === at.messageId) card.focus?.({ preventScroll: true });
      card.addEventListener("click", () => {
        const convId = card.dataset.convId;
        if (convId && this.store.state.forwarding) {
          void said(this.store.forwardTo(convId));
        } else if (convId && card.dataset.messageId) {
          void said(this.store.openMessage(convId, card.dataset.messageId));
        } else if (convId) {
          this.store.selectConversation(convId);
        }
      });
    });

    // innerHTML above replaced every card element, so previously-observed
    // nodes are gone -- re-observe fresh. Only cards actually missing a
    // preview are marked (see _renderItem's data-needs-content), and the
    // observer callback itself dedupes by conversation id, so this is
    // cheap even on a render that doesn't change which cards need content.
    this._visibilityObserver?.disconnect();
    listContainer.querySelectorAll('.chat-list-card[data-needs-content="true"]').forEach(card => {
      this._visibilityObserver.observe(card);
    });
  }

  // A message-search hit, not a conversation -- distinct shape (messageId/
  // conversationId/conversationTitle/senderName/textContent/sentAt), no
  // avatar/preview/unread-count fields to reuse from _renderItem. Selecting
  // one opens its conversation (data-conv-id = m.conversationId, the real
  // target field -- not the nonexistent m.id _renderItem used to read).
  _renderSearchItem(m, isSelected) {
    const snippet = (m.textContent || "").slice(0, 140);
    return `
      <div class="chat-list-card chat-search-hit ${isSelected ? 'active' : ''}" role="button" tabindex="0" data-conv-id="${escapeHtml(m.conversationId)}" data-message-id="${escapeHtml(m.messageId || "")}">
        <div class="chat-card-avatar" style="background-color: var(--os-accent);">
          <i class="bi bi-chat-left-text-fill" style="font-size: var(--os-text-base);"></i>
        </div>
        <div class="chat-card-body">
          <div class="chat-card-top">
            <span class="chat-card-title" data-i18n-skip>${escapeHtml(m.conversationTitle || tr("(Untitled Chat)"))}</span>
            <span class="chat-card-time">${this._formatTime(m.sentAt)}</span>
          </div>
          <div class="chat-card-bottom">
            <span class="chat-card-preview" data-i18n-skip>${m.isFromSelf ? `${escapeHtml(tr("You"))}: ` : (m.senderName ? `${escapeHtml(m.senderName)}: ` : "")}${escapeHtml(snippet)}</span>
          </div>
        </div>
      </div>
    `;
  }

  _renderItem(c, isSelected) {
    const isUnread = (c.unreadCount || 0) > 0 || c.markedUnread;
    const isWa = c.sourceId?.includes("whatsapp") || c.sourceId?.startsWith("wa_") || c.providerType === "whatsapp";
    const isGroup = c.kind === "group" || c.providerConversationId?.includes("@g.us");
    const isGoogle = c.sourceId?.includes("google") || c.providerType === "google";
    const providerIcon = isWa ? "bi-whatsapp" : (isGoogle ? "bi-globe" : (isGroup ? "bi-people-fill" : "bi-chat-fill"));
    const providerColor = isWa ? (isGroup ? "#128c7e" : "#25d366") : (isGoogle ? "#a855f7" : "#3b82f6");
    const avatarContent = isGroup ? '<i class="bi bi-people-fill" style="font-size: var(--os-text-md);"></i>' : escapeHtml((c.title || "U").slice(0, 2).toUpperCase());
    const photoUrl = photoOf(c);

    return `
      <div class="chat-list-card ${isSelected ? 'active' : ''} ${isUnread ? 'unread' : ''}" role="button" tabindex="0" data-conv-id="${escapeHtml(c.id)}" ${!c.lastMessagePreview ? 'data-needs-content="true"' : ''}>
        <div class="chat-card-avatar" style="background-color: ${providerColor};" data-i18n-skip>
          ${photoUrl ? `
            <img class="chat-card-avatar-img" src="${escapeHtml(photoUrl)}" alt="${escapeHtml(c.title || '')}" loading="lazy" decoding="async" data-img-fallback="next" data-img-fallback-display="inline-flex" />
            <span class="chat-card-avatar-fallback" style="display: none;">${avatarContent}</span>
          ` : avatarContent}
          <div class="chat-provider-badge">
            <i class="bi ${providerIcon}"></i>
          </div>
        </div>
        <div class="chat-card-body">
          <div class="chat-card-top">
            <span class="chat-card-title" data-i18n-skip>${escapeHtml(c.title || tr(isGroup ? "WhatsApp Group" : "(Untitled Chat)"))}</span>
            <span class="chat-card-time">${this._formatTime(c.lastActivityAt)}</span>
          </div>
          <div class="chat-card-bottom">
            <span class="chat-card-preview" data-i18n-skip>${escapeHtml(previewText(c.lastMessagePreview))}</span>
            <div class="chat-card-badges">
              ${c.isPinned ? `<i class="bi bi-pin-angle-fill pin-icon" title="Pinned" data-i18n-title="Pinned"></i>` : ''}
              ${isMuted(c) ? `<i class="bi bi-bell-slash-fill mute-icon" title="Muted" data-i18n-title="Muted"></i>` : ''}
              ${c.isArchived ? `<i class="bi bi-archive-fill archive-icon" title="Archived" data-i18n-title="Archived"></i>` : ''}
              ${c.unreadCount > 0 ? `<span class="unread-badge">${escapeHtml(c.unreadCount)}</span>` : c.markedUnread ? `<span class="unread-badge" role="img" title="${escapeHtml(tr("Marked as unread"))}" aria-label="${escapeHtml(tr("Marked as unread"))}">•</span>` : ''}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  _formatTime(isoString) {
    if (!isoString) return "";
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return "";
    if (d.toDateString() === new Date().toDateString()) return clock(d);
    return day(d, (Date.now() - d) / 86400000 < 7 ? { weekday: "short" } : { month: "short", day: "numeric" });
  }
}
