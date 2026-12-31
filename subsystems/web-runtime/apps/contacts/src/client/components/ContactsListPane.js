import { esc, safeImageSrc } from "../escape.js";
import { deleteContacts, deleteQuestion } from "../contactDeletion.js";
import { ComponentBase, fieldOwnsKey, state as agentState } from "@appmage/app-sdk";
/**
 * ContactsListPane
 * High-performance middle list pane for AppMageOS Contacts.
 * Implements chunked/virtualized rendering for 1,500+ contacts, real-time search,
 * in-app filter popovers, and batch multi-select operations.
 */

/** What contacts.contact.merge takes: one contact that stays and 49 that go into it. */
const MOST_MERGED = 50;

export class ContactsListPane extends ComponentBase {
  readListView = agentState({
    id: "contacts.list-view.state",
    description: "Read the mounted list pane's search/filter/selection presentation without contact content.",
    subscribe(notify) { return this.store.subscribe(notify); }
  }, function () {
    const state = this.store.getState();
    return { searchLength: state.searchQuery.length, filter: {...state.activeFilter},
      selectedRecordId: state.selectedContactId, selectedCount: state.selectedContactIds.size,
      multiSelect: state.isMultiSelectMode, renderedLimit: this.renderedChunkLimit,
      renderedCount: this.container.querySelectorAll(".contact-item-card").length };
  });

  constructor(store) {
    super({appClient: store.appClient, view: "list"});
    this.store = store;
    this.container = document.createElement("div");
    this.container.className = "contacts-list-pane";
    this.renderedChunkLimit = 60;
    this._shellBuilt = false;
    this.unsubscribe = this.store.subscribe(state => this.render(state));
    this.render(this.store.getState());
  }

  render(state) {
    if (!this._shellBuilt) {
      this._buildShell(state);
      this._shellBuilt = true;
    }
    this._updateFilterBar(state);
    this._updateSelectionToolbar(state);
    this._renderCards(state);
  }

  _buildShell(state) {
    this.container.innerHTML = `
      <div style="padding:12px 14px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; gap:8px; align-items:center; position:relative; z-index:60;">
        <button id="btn-open-sidebar" class="btn-sm-action btn-mobile-menu" style="display:none; padding:6px 10px;" title="Open Sidebar" data-i18n-title="Open Sidebar">
          <i class="bi bi-list" style="font-size:var(--os-text-md);"></i>
        </button>
        <div style="flex:1;"></div>
        <button id="btn-toggle-multiselect" class="btn-sm-action" title="Toggle multi-select mode" data-i18n-title="Toggle multi-select mode" style="display:flex; align-items:center; gap:6px; padding:6px 12px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); color:var(--os-on-color); cursor:pointer; font-size:var(--os-text-xs); font-weight:600;">
          <i class="bi bi-check2-square"></i> <span data-i18n="Select">Select</span>
        </button>
      </div>

      <div class="filter-chips-bar" id="contacts-filter-bar" style="padding:6px 12px; display:flex; align-items:center; gap:8px; overflow:visible; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.06)); background:var(--os-surface-1, rgba(0,0,0,0.1)); position:relative; z-index:80;"></div>

      <div id="contacts-selection-toolbar-wrap" class="selection-toolbar" style="display:none; padding:8px 14px; background:color-mix(in srgb, var(--os-accent, #6366f1) 16%, var(--os-surface-1, #181822)); border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.1)); align-items:center; justify-content:space-between;">
        <div style="display:flex; align-items:center; gap:8px;">
          <input type="checkbox" id="checkbox-select-all" class="contact-checkbox" title="Select All" data-i18n-title="Select All" style="cursor:pointer; width:16px; height:16px;">
          <span id="selection-count-label" style="font-size:var(--os-text-xs); font-weight:600;" ></span>
        </div>
        <div class="selection-actions" style="display:flex; align-items:center; gap:6px;">
          <button id="btn-batch-merge" class="btn-sm-action" disabled style="display:inline-flex; align-items:center; gap:4px; padding:4px 8px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.1)); border:1px solid var(--os-border-color, rgba(255,255,255,0.15)); color:var(--os-on-color); font-size:var(--os-text-2xs); font-weight:600; cursor:pointer;">
            <i class="bi bi-intersect"></i> <span data-i18n="Merge">Merge</span>
          </button>
          <button id="btn-batch-list" class="btn-sm-action" disabled title="Add to list" data-i18n-title="Add to list" style="display:inline-flex; align-items:center; gap:4px; padding:4px 8px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.1)); border:1px solid var(--os-border-color, rgba(255,255,255,0.15)); color:var(--os-on-color); font-size:var(--os-text-2xs); font-weight:600; cursor:pointer;">
            <i class="bi bi-tag-fill"></i> <span data-i18n="List">List</span>
          </button>
          <button id="btn-batch-delete" class="btn-sm-action" disabled title="Delete selected" data-i18n-title="Delete selected" style="display:inline-flex; align-items:center; gap:4px; padding:4px 8px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-danger) 15%, transparent); border:1px solid color-mix(in srgb, var(--os-danger) 30%, transparent); color:var(--os-danger); font-size:var(--os-text-2xs); font-weight:600; cursor:pointer;">
            <i class="bi bi-trash"></i>
          </button>
        </div>
      </div>

      <div style="flex:1; overflow-y:auto; overflow-x:hidden;" id="contacts-cards-list" tabindex="0" role="listbox" data-i18n-aria-label="Contacts" aria-label="Contacts"></div>
    `;

    // The search field is the title bar's (contacts.search.set).

    // Multi-Select Toggle Button
    const btnToggle = this.container.querySelector("#btn-toggle-multiselect");
    btnToggle?.addEventListener("click", () => {
      const state = this.store.getState();
      this.store.run("contacts.selection.set", { multiSelect: !(state.isMultiSelectMode || state.selectedContactIds.size > 0) });
    });

    // Select All Checkbox
    const selectAllCb = this.container.querySelector("#checkbox-select-all");
    selectAllCb?.addEventListener("change", (e) => {
      this.store.run("contacts.selection.set", { multiSelect: true, allVisible: e.target.checked });
    });

    // Batch Merge Button
    this.container.querySelector("#btn-batch-merge")?.addEventListener("click", () => {
      const selectedIds = Array.from(this.store.getState().selectedContactIds);
      if (selectedIds.length >= 2) {
        this.store.openMergeModal(selectedIds, { candidates: this.store.contactsOf(selectedIds) });
      }
    });

    // Batch List Button
    this.container.querySelector("#btn-batch-list")?.addEventListener("click", () => {
      this.store.openListModal(null);
    });

    // Batch Delete Button
    this.container.querySelector("#btn-batch-delete")?.addEventListener("click", () => {
      const ids = [...this.store.getState().selectedContactIds];
      this.store.openConfirmModal({
        ...deleteQuestion(this.store.contactsOf(ids), (key, params) => this.t(key, params)),
        confirmColor: "#ef4444",
        onConfirm: async () => {
          await deleteContacts(this.store, ids);
        }
      });
    });

    // Infinite Scroll Chunking Listener
    const listEl = this.container.querySelector("#contacts-cards-list");
    listEl?.addEventListener("keydown", event => { if (!fieldOwnsKey(event)) this._onListKey(event); });
    listEl?.addEventListener("scroll", () => {
      if (listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 200) {
        const state = this.store.getState();
        if (this.renderedChunkLimit < state.contacts.length) {
          this.renderedChunkLimit += 60;
          this._renderCards(state);
        }
      }
    });
  }

  _updateFilterBar(state) {
    const { sources, lists, activeFilter } = state;
    const filterBar = this.container.querySelector("#contacts-filter-bar");
    if (!filterBar) return;

    const selectedSource = sources.find(s => s.id === activeFilter.sourceId);
    const selectedList = lists.find(l => l.id === activeFilter.listId);
    const hasQuickFilter = activeFilter.starred || activeFilter.hasPhone || activeFilter.hasEmail;

    filterBar.innerHTML = `
      <!-- Source Filter (Icon Only) -->
      <div class="osa-popover-anchor" style="position:relative;">
        <button id="btn-popover-source" class="filter-icon-btn ${activeFilter.sourceId !== 'all' ? 'active' : ''}" style="background:${activeFilter.sourceId !== 'all' ? 'var(--os-accent, #6366f1)' : 'var(--os-surface-2, rgba(255,255,255,0.06))'}; border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); color:var(--os-on-color); padding:5px 8px; border-radius:var(--os-radius-sm); cursor:pointer; font-size:var(--os-text-xs); display:inline-flex; align-items:center; gap:4px;" title="${esc(this.t("Filter by Source ({name})", { name: selectedSource?.displayName || this.t('All Sources') }))}">
          <i class="bi bi-globe2"></i>
          <i class="bi bi-chevron-down" style="font-size:calc(var(--os-text-base) * 0.643); opacity:0.7;"></i>
        </button>
        <div id="dropdown-filter-source" class="osa-dropdown-menu" style="display:none; position:absolute; top:calc(100% + 4px); inset-inline-start:0; z-index:9999; min-width:190px; background:var(--os-surface-overlay, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); box-shadow:0 12px 36px color-mix(in srgb, var(--os-shadow-color) 55%, transparent); padding:4px; flex-direction:column; gap:2px;">
          <div class="dropdown-item ${activeFilter.sourceId === 'all' ? 'active' : ''}" data-source-id="all" style="padding:6px 10px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); cursor:pointer; display:flex; align-items:center; gap:8px;">
            <i class="bi bi-globe2"></i> <span data-i18n="All Sources">All Sources</span>
          </div>
          ${sources.map(s => `
            <div class="dropdown-item ${activeFilter.sourceId === s.id ? 'active' : ''}" data-source-id="${esc(s.id)}" style="padding:6px 10px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); cursor:pointer; display:flex; align-items:center; gap:8px;">
              <i class="bi bi-${s.providerType === 'whatsapp' ? 'whatsapp text-success' : s.providerType === 'google' ? 'google text-danger' : 'person-fill'}"></i>
              <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" data-i18n-skip>${esc(s.displayName || s.name || s.id)}</span>
            </div>
          `).join("")}
        </div>
      </div>

      <!-- List Filter (Icon Only) -->
      <div class="osa-popover-anchor" style="position:relative;">
        <button id="btn-popover-list" class="filter-icon-btn ${activeFilter.listId !== 'all' ? 'active' : ''}" style="background:${activeFilter.listId !== 'all' ? 'var(--os-accent, #6366f1)' : 'var(--os-surface-2, rgba(255,255,255,0.06))'}; border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); color:var(--os-on-color); padding:5px 8px; border-radius:var(--os-radius-sm); cursor:pointer; font-size:var(--os-text-xs); display:inline-flex; align-items:center; gap:4px;" title="${esc(this.t("Filter by List ({name})", { name: selectedList?.name || this.t('All Lists') }))}">
          <i class="bi bi-tags"></i>
          <i class="bi bi-chevron-down" style="font-size:calc(var(--os-text-base) * 0.643); opacity:0.7;"></i>
        </button>
        <div id="dropdown-filter-list" class="osa-dropdown-menu" style="display:none; position:absolute; top:calc(100% + 4px); inset-inline-start:0; z-index:9999; min-width:190px; background:var(--os-surface-overlay, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); box-shadow:0 12px 36px color-mix(in srgb, var(--os-shadow-color) 55%, transparent); padding:4px; flex-direction:column; gap:2px;">
          <div class="dropdown-item ${activeFilter.listId === 'all' ? 'active' : ''}" data-list-id="all" style="padding:6px 10px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); cursor:pointer; display:flex; align-items:center; gap:8px;">
            <i class="bi bi-tags"></i> <span data-i18n="All Lists">All Lists</span>
          </div>
          ${lists.map(l => `
            <div class="dropdown-item ${activeFilter.listId === l.id ? 'active' : ''}" data-list-id="${esc(l.id)}" style="padding:6px 10px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); cursor:pointer; display:flex; align-items:center; gap:8px;">
              <i class="${esc(l.icon || 'bi bi-tag-fill')}" style="color:${esc(l.color || '#0d6efd')};"></i>
              <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" data-i18n-skip>${esc(l.name)}</span>
            </div>
          `).join("")}
        </div>
      </div>

      <!-- Quick Filters Dropdown (Icon Only) -->
      <div class="osa-popover-anchor" style="position:relative;">
        <button id="btn-popover-quick" class="filter-icon-btn ${hasQuickFilter ? 'active' : ''}" style="background:${hasQuickFilter ? 'var(--os-accent, #6366f1)' : 'var(--os-surface-2, rgba(255,255,255,0.06))'}; border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); color:var(--os-on-color); padding:5px 8px; border-radius:var(--os-radius-sm); cursor:pointer; font-size:var(--os-text-xs); display:inline-flex; align-items:center; gap:4px;" title="Quick Filters (Favorites, Phone, Email)" data-i18n-title="Quick Filters (Favorites, Phone, Email)">
          <i class="bi bi-funnel-fill"></i>
          <i class="bi bi-chevron-down" style="font-size:calc(var(--os-text-base) * 0.643); opacity:0.7;"></i>
        </button>
        <div id="dropdown-filter-quick" class="osa-dropdown-menu" style="display:none; position:absolute; top:calc(100% + 4px); inset-inline-start:0; z-index:9999; min-width:180px; background:var(--os-surface-overlay, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); box-shadow:0 12px 36px color-mix(in srgb, var(--os-shadow-color) 55%, transparent); padding:6px; flex-direction:column; gap:4px;">
          <div class="dropdown-item ${activeFilter.starred ? 'active' : ''}" data-toggle-filter="starred" style="padding:6px 10px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); cursor:pointer; display:flex; align-items:center; justify-content:space-between;">
            <span style="display:flex; align-items:center; gap:8px;"><i class="bi bi-star-fill" style="color:var(--os-warning);"></i> <span data-i18n="Favorites">Favorites</span></span>
            ${activeFilter.starred ? `<i class="bi bi-check2 text-success"></i>` : ""}
          </div>
          <div class="dropdown-item ${activeFilter.hasPhone ? 'active' : ''}" data-toggle-filter="hasPhone" style="padding:6px 10px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); cursor:pointer; display:flex; align-items:center; justify-content:space-between;">
            <span style="display:flex; align-items:center; gap:8px;"><i class="bi bi-telephone-fill" style="color:var(--os-success);"></i> <span data-i18n="Has Phone">Has Phone</span></span>
            ${activeFilter.hasPhone ? `<i class="bi bi-check2 text-success"></i>` : ""}
          </div>
          <div class="dropdown-item ${activeFilter.hasEmail ? 'active' : ''}" data-toggle-filter="hasEmail" style="padding:6px 10px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); cursor:pointer; display:flex; align-items:center; justify-content:space-between;">
            <span style="display:flex; align-items:center; gap:8px;"><i class="bi bi-envelope-fill" style="color:var(--os-accent);"></i> <span data-i18n="Has Email">Has Email</span></span>
            ${activeFilter.hasEmail ? `<i class="bi bi-check2 text-success"></i>` : ""}
          </div>
          ${hasQuickFilter ? `
            <div style="border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); margin:4px 0;"></div>
            <div class="dropdown-item text-danger" data-reset-quick="true" style="padding:4px 10px; border-radius:var(--os-radius-sm); font-size:var(--os-text-2xs); cursor:pointer; display:flex; align-items:center; gap:6px; color:var(--os-danger);">
              <i class="bi bi-x-circle"></i> <span data-i18n="Reset Filters">Reset Filters</span>
            </div>
          ` : ""}
        </div>
      </div>
    `;

    // In-App Popover Logic
    const btnSource = filterBar.querySelector("#btn-popover-source");
    const dropSource = filterBar.querySelector("#dropdown-filter-source");
    const btnList = filterBar.querySelector("#btn-popover-list");
    const dropList = filterBar.querySelector("#dropdown-filter-list");
    const btnQuick = filterBar.querySelector("#btn-popover-quick");
    const dropQuick = filterBar.querySelector("#dropdown-filter-quick");

    const closeDropdowns = () => {
      if (dropSource) dropSource.style.display = "none";
      if (dropList) dropList.style.display = "none";
      if (dropQuick) dropQuick.style.display = "none";
    };

    btnSource?.addEventListener("click", (e) => {
      e.stopPropagation();
      const isVisible = dropSource && dropSource.style.display === "flex";
      closeDropdowns();
      if (!isVisible && dropSource) dropSource.style.display = "flex";
    });

    btnList?.addEventListener("click", (e) => {
      e.stopPropagation();
      const isVisible = dropList && dropList.style.display === "flex";
      closeDropdowns();
      if (!isVisible && dropList) dropList.style.display = "flex";
    });

    btnQuick?.addEventListener("click", (e) => {
      e.stopPropagation();
      const isVisible = dropQuick && dropQuick.style.display === "flex";
      closeDropdowns();
      if (!isVisible && dropQuick) dropQuick.style.display = "flex";
    });

    dropSource?.addEventListener("click", (e) => e.stopPropagation());
    dropList?.addEventListener("click", (e) => e.stopPropagation());
    dropQuick?.addEventListener("click", (e) => e.stopPropagation());

    dropSource?.querySelectorAll(".dropdown-item").forEach(item => {
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        closeDropdowns();
        this.store.run("contacts.filter.set", { sourceId: item.dataset.sourceId });
      });
    });

    dropList?.querySelectorAll(".dropdown-item").forEach(item => {
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        closeDropdowns();
        this.store.run("contacts.filter.set", { listId: item.dataset.listId });
      });
    });

    dropQuick?.querySelectorAll("[data-toggle-filter]").forEach(item => {
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        closeDropdowns();
        const key = item.dataset.toggleFilter;
        this.store.run("contacts.filter.set", { [key]: !this.store.getState().activeFilter[key] });
      });
    });

    dropQuick?.querySelector("[data-reset-quick]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeDropdowns();
      this.store.run("contacts.filter.set", { starred: false, hasPhone: false, hasEmail: false });
    });

    // One document-level close handler for the pane's lifetime (it used to add more on every render).
    this._closeDropdowns = closeDropdowns;
    if (!this._documentClick) {
      this._documentClick = () => this._closeDropdowns?.();
      document.addEventListener("click", this._documentClick);
    }
  }

  _updateSelectionToolbar(state) {
    const { isMultiSelectMode, selectedContactIds, contacts } = state;
    const isMulti = isMultiSelectMode || selectedContactIds.size > 0;
    const count = selectedContactIds.size;
    const allSelected = contacts.length > 0 && contacts.every(c => selectedContactIds.has(c.id));

    const toolbarWrap = this.container.querySelector("#contacts-selection-toolbar-wrap");
    if (toolbarWrap) {
      toolbarWrap.style.display = isMulti ? "flex" : "none";
    }

    const countLabel = this.container.querySelector("#selection-count-label");
    if (countLabel) countLabel.textContent = this.t("{count} selected", { count });

    const selectAllCb = this.container.querySelector("#checkbox-select-all");
    if (selectAllCb) selectAllCb.checked = allSelected;

    const btnMerge = this.container.querySelector("#btn-batch-merge");
    if (btnMerge) {
      btnMerge.disabled = count < 2 || count > MOST_MERGED;
      btnMerge.title = this.t(count > MOST_MERGED ? "At most {count} contacts can be merged at once" : "Merge selected contacts", { count: MOST_MERGED });
    }

    const btnList = this.container.querySelector("#btn-batch-list");
    if (btnList) btnList.disabled = count === 0;

    const btnDelete = this.container.querySelector("#btn-batch-delete");
    if (btnDelete) btnDelete.disabled = count === 0;

    const btnToggle = this.container.querySelector("#btn-toggle-multiselect");
    if (btnToggle) {
      btnToggle.style.background = isMulti ? "var(--os-accent, #6366f1)" : "";
      btnToggle.style.color = isMulti ? "#fff" : "";
      btnToggle.querySelector("span").textContent = this.t(isMulti ? "Cancel" : "Select");
    }
  }

  _renderCards(state) {
    const { contacts, selectedContactId, selectedContactIds, isMultiSelectMode, isLoading } = state;
    const listContainer = this.container.querySelector("#contacts-cards-list");
    if (!listContainer) return;

    if (contacts.length === 0) {
      listContainer.innerHTML = `
        <div style="padding:40px 20px; text-align:center; color:var(--os-text-secondary, #adb5bd);">
          <i class="bi bi-${isLoading ? 'arrow-clockwise spin-animation' : 'person-x'}" style="font-size:calc(var(--os-text-base) * 2.571); display:block; margin-bottom:8px; opacity:0.5;"></i>
          <p style="margin:0; font-size:var(--os-text-sm);">${this.t(isLoading ? 'Loading contacts...' : 'No contacts match filters')}</p>
        </div>
      `;
      return;
    }

    const isMulti = isMultiSelectMode || selectedContactIds.size > 0;
    const slice = contacts.slice(0, this.renderedChunkLimit);

    listContainer.innerHTML = slice.map(c => {
      const isSelected = selectedContactId === c.id;
      const isChecked = selectedContactIds.has(c.id);
      const initials = (c.displayName || "?").split(" ").map(n => n[0]).join("").toUpperCase().slice(0, 2);
      const subtitle = c.organizations?.[0]?.name || c.phones?.[0]?.value || c.emails?.[0]?.value || "";
      const avatarSrc = safeImageSrc(c.avatarUrl || c.photoUrl || c.photoBlobId);

      return `
        <div class="contact-item-card ${isSelected ? 'selected' : ''}" data-contact-id="${esc(c.id)}" id="contact-card-${esc(c.id)}" role="option" aria-selected="${isMulti ? isChecked : isSelected}" style="display:flex; align-items:center; gap:12px; padding:10px 14px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.04)); cursor:pointer; transition:all var(--os-motion-duration-fast) var(--os-motion-easing-standard);">
          ${isMulti ? `
            <input type="checkbox" class="contact-checkbox contact-item-checkbox" data-id="${esc(c.id)}" ${isChecked ? 'checked' : ''} style="cursor:pointer; width:16px; height:16px;">
          ` : ''}
          ${avatarSrc ? `
            <img src="${esc(avatarSrc)}" class="avatar-circle" style="width:38px; height:38px; border-radius:50%; object-fit:cover;" data-img-fallback="next">
            <div class="avatar-circle" style="display:none; width:38px; height:38px; border-radius:50%; background:var(--os-accent, #6366f1); color:var(--os-on-color); align-items:center; justify-content:center; font-weight:700; font-size:var(--os-text-sm);">${esc(initials)}</div>
          ` : `
            <div class="avatar-circle" style="width:38px; height:38px; border-radius:50%; background:var(--os-accent, #6366f1); color:var(--os-on-color); display:flex; align-items:center; justify-content:center; font-weight:700; font-size:var(--os-text-sm);">${esc(initials)}</div>
          `}
          <div style="flex:1; min-width:0;">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <span style="font-size:var(--os-text-sm); font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--os-text-primary);" ${c.displayName ? "data-i18n-skip" : ""}>${esc(c.displayName || this.t('Unnamed'))}</span>
              ${c.starred ? `<i class="bi bi-star-fill contact-card-star" style="color:var(--os-warning); font-size:var(--os-text-xs);"></i>` : ''}
            </div>
            <div style="font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-top:2px;" data-i18n-skip>
              ${esc(subtitle)}
            </div>
          </div>
        </div>
      `;
    }).join("");

    if (this.renderedChunkLimit < contacts.length) {
      listContainer.innerHTML += `
        <div style="padding:12px; text-align:center; font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd);">
          ${esc(this.t("Showing {count} of {total} contacts", { count: this.renderedChunkLimit, total: contacts.length }))}
        </div>
      `;
    }

    // Bind Card Click Events
    listContainer.querySelectorAll(".contact-item-card").forEach(card => {
      card.addEventListener("click", (e) => {
        const contactId = card.dataset.contactId;
        if (e.target.closest(".contact-item-checkbox") || this.store.getState().isMultiSelectMode) {
          this.toggleSelected(contactId);
        } else {
          this.store.run("contacts.select", { contactId });
        }
      });
    });

    listContainer.querySelectorAll(".contact-item-checkbox").forEach(cb => {
      cb.addEventListener("change", (e) => {
        e.stopPropagation();
        this.toggleSelected(cb.dataset.id);
      });
    });
  }

  /** Up, Down, Home and End move through the people; the list keeps the focus, so it survives every redraw. */
  _onListKey(event) {
    if (fieldOwnsKey(event) || event.ctrlKey || event.altKey || event.metaKey || event.target.closest?.("input, button")) return;
    const state = this.store.getState(), { contacts } = state;
    if (!contacts.length) return;
    const at = contacts.findIndex(contact => contact.id === state.selectedContactId);
    if (event.key === " " && (state.isMultiSelectMode || state.selectedContactIds.size)) { event.preventDefault(); if (at >= 0) this.toggleSelected(contacts[at].id); return; }
    const next = { ArrowDown: at + 1, ArrowUp: at < 0 ? 0 : at - 1, Home: 0, End: contacts.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    if (!contacts[next]) return;
    if (next >= this.renderedChunkLimit) this.renderedChunkLimit = next + 60;
    const contactId = contacts[next].id;
    return Promise.resolve(this.store.run("contacts.select", { contactId })).then(() => {
      const list = this.container.querySelector("#contacts-cards-list"), card = [...(list?.children || [])].find(item => item.dataset?.contactId === contactId);
      card?.scrollIntoView?.({ block: "nearest" });
      if (card) list.setAttribute("aria-activedescendant", card.id);
    });
  }

  toggleSelected(contactId) {
    const change = this.store.getState().selectedContactIds.has(contactId) ? "remove" : "add";
    return this.store.run("contacts.selection.set", { multiSelect: true, contactIds: [contactId], change });
  }

  destroy() {
    if (this._documentClick) document.removeEventListener("click", this._documentClick);
    if (this.unsubscribe) {
      this.unsubscribe();
    }
    super.destroy();
  }
}
