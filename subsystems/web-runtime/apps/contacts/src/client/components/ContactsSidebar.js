import { esc, safeImageSrc } from "../escape.js";
/**
 * ContactsSidebar
 * Left navigation panel for AppMageOS Contacts.
 * Displays smart views (All, Favorites), account sources (Google, WhatsApp, Local),
 * custom contact lists/tags, and action buttons.
 */

export class ContactsSidebar {
  constructor(store) {
    this.store = store;
    this.container = document.createElement("div");
    this.container.className = "os-sidebar contacts-sidebar";
    this.unsubscribe = this.store.subscribe(state => this.render(state));
    this.render(this.store.getState());
  }

  t(key, params) {
    if (window.appClient?.translationManager) {
      return window.appClient.translationManager.translate(key, params);
    }
    return key;
  }

  render(state) {
    const { contacts, sources, lists, activeFilter, isSyncing, totalAllCount, totalStarredCount } = state;
    const allCount = totalAllCount || (activeFilter.sourceId === "all" && activeFilter.listId === "all" && !activeFilter.starred ? contacts.length : 0) || contacts.length;
    const starredCount = totalStarredCount || contacts.filter(c => c.starred).length;

    this.container.innerHTML = `
      <div class="sidebar-header" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <div style="width:28px; height:28px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
            <i class="bi bi-people-fill"></i>
          </div>
          <span style="font-size:calc(var(--os-text-base) * 1.071); font-weight:700; letter-spacing:-0.2px;">${this.t("Contacts")}</span>
        </div>
      </div>

      <!-- Main Smart Views -->
      <div style="display:flex; flex-direction:column; gap:3px;">
        <button class="os-sidebar-item nav-item-btn ${activeFilter.sourceId === 'all' && activeFilter.listId === 'all' && !activeFilter.starred ? 'active' : ''}" data-nav="all">
          <i class="bi bi-person-lines-fill"></i>
          <span>${this.t("All Contacts")}</span>
          <span class="os-sidebar-badge nav-badge">${esc(allCount)}</span>
        </button>
        <button class="os-sidebar-item nav-item-btn ${activeFilter.starred ? 'active' : ''}" data-nav="starred">
          <i class="bi bi-star-fill" style="color:var(--os-warning);"></i>
          <span>${this.t("Favorites")}</span>
          ${starredCount > 0 ? `<span class="os-sidebar-badge nav-badge">${esc(starredCount)}</span>` : ''}
        </button>
      </div>

      <hr style="border:none; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); margin:4px 0;">

      <!-- Sources Section -->
      <div>
        <div style="display:flex; align-items:center; justify-content:space-between; padding:0 8px 6px;">
          <span class="os-sidebar-heading" style="padding:0;">${this.t("Sources")}</span>
        </div>
        <div style="display:flex; flex-direction:column; gap:2px;">
          <button class="os-sidebar-item nav-item-btn ${activeFilter.sourceId === 'all' && activeFilter.listId === 'all' ? 'active' : ''}" data-source-id="all">
            <i class="bi bi-globe2"></i>
            <span>${this.t("All Sources")}</span>
          </button>
          ${sources.map(s => {
            const isWa = s.providerType === "whatsapp" || s.id?.includes("wa");
            const isGoogle = s.providerType === "google" || s.id?.includes("google");
            const iconClass = isWa ? "bi bi-whatsapp text-success" : isGoogle ? "bi bi-google text-danger" : "bi bi-person-badge";
            const isSelected = activeFilter.sourceId === s.id;
            return `
              <button class="os-sidebar-item nav-item-btn ${isSelected ? 'active' : ''}" data-source-id="${esc(s.id)}">
                <i class="${iconClass}"></i>
                <span data-i18n-skip>${esc(s.displayName || s.name || s.id)}</span>
                ${s.contactCount ? `<span class="os-sidebar-badge nav-badge">${esc(s.contactCount)}</span>` : ''}
              </button>
            `;
          }).join("")}
        </div>
      </div>

      <hr style="border:none; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); margin:4px 0;">

      <!-- Lists Section -->
      <div style="flex:1;">
        <div style="display:flex; align-items:center; justify-content:space-between; padding:0 8px 6px;">
          <span class="os-sidebar-heading" style="padding:0;">${this.t("Lists")}</span>
          <button id="btn-sidebar-add-list" style="background:none; border:none; color:var(--os-accent, #6366f1); cursor:pointer; font-size:var(--os-text-base); padding:2px 4px; border-radius:var(--os-radius-xs);" title="${this.t("Create New List")}">
            <i class="bi bi-plus-circle"></i>
          </button>
        </div>
        <div style="display:flex; flex-direction:column; gap:2px;">
          ${lists.length === 0 ? `
            <div style="padding:8px 10px; font-size:var(--os-text-xs); color:var(--os-text-secondary, #adb5bd); font-style:italic;">
              ${this.t("No custom lists yet")}
            </div>
          ` : lists.map(l => {
            const isSelected = activeFilter.listId === l.id;
            return `
              <div class="os-sidebar-item nav-item-btn ${isSelected ? 'active' : ''}" data-list-id="${esc(l.id)}" style="display:flex; align-items:center; justify-content:space-between;">
                <div style="display:flex; align-items:center; gap:10px; flex:1; min-width:0;">
                  <i class="${esc(l.icon || 'bi bi-tag-fill')}" style="color:${esc(l.color || '#0d6efd')};"></i>
                  <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" data-i18n-skip>${esc(l.name)}</span>
                </div>
                <div style="display:flex; align-items:center; gap:4px;">
                  ${l.contactCount ? `<span class="os-sidebar-badge nav-badge">${esc(l.contactCount)}</span>` : ''}
                  <button class="btn-delete-list-item" data-list-id="${esc(l.id)}" data-list-name="${esc(l.name)}" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:2px; opacity:0.6;" title="${this.t("Delete list")}">
                    <i class="bi bi-trash" style="font-size:var(--os-text-xs);"></i>
                  </button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </div>

      <!-- Footer Sync Status -->
      <div style="padding-top:8px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between; font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd);">
        <span>${esc(isSyncing ? this.t("Syncing contacts...") : this.t(allCount === 1 ? "1 contact" : "{count} contacts", { count: allCount }))}</span>
        <button id="btn-sidebar-sync-footer" style="background:none; border:none; color:var(--os-accent, #6366f1); cursor:pointer; font-size:var(--os-text-sm); padding:2px 4px;" title="${this.t("Sync Now")}">
          <i class="bi bi-arrow-clockwise ${isSyncing ? 'spin-animation' : ''}"></i>
        </button>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    this.container.querySelector("#btn-sidebar-add-list")?.addEventListener("click", () => {
      this.store.openListModal(null);
    });

    // The header and footer sync buttons had one id between them; each has its own now.
    for (const id of ["#btn-sidebar-sync-footer"]) {
      this.container.querySelector(id)?.addEventListener("click", () => {
        this.store.run("contacts.sync.now");
      });
    }

    // Nav click handlers
    this.container.querySelectorAll("[data-nav]").forEach(btn => {
      btn.addEventListener("click", () => {
        const nav = btn.dataset.nav;
        if (nav === "all") {
          this.store.run("contacts.filter.set", { sourceId: "all", listId: "all", starred: false, hasPhone: false, hasEmail: false });
        } else if (nav === "starred") {
          this.store.run("contacts.filter.set", { starred: true, sourceId: "all", listId: "all" });
        }
      });
    });

    // Source filter buttons
    this.container.querySelectorAll("[data-source-id]").forEach(btn => {
      btn.addEventListener("click", () => {
        const sourceId = btn.dataset.sourceId;
        this.store.run("contacts.filter.set", { sourceId, listId: "all", starred: false });
      });
    });

    // List filter items
    this.container.querySelectorAll("[data-list-id]").forEach(item => {
      item.addEventListener("click", (e) => {
        if (e.target.closest(".btn-delete-list-item")) return;
        const listId = item.dataset.listId;
        this.store.run("contacts.filter.set", { listId, sourceId: "all", starred: false });
      });
    });

    // Delete list buttons
    this.container.querySelectorAll(".btn-delete-list-item").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const listId = btn.dataset.listId;
        const listName = btn.dataset.listName;
        this.store.openConfirmModal({
          title: this.t("Delete List"),
          message: this.t("Delete the list \"{name}\"? The contacts in it stay in your address book.", { name: listName }),
          confirmText: this.t("Delete List"),
          confirmColor: "#ff6b6b",
          onConfirm: async () => {
            await this.store.execute("contacts.list.delete", { listId });
          }
        });
      });
    });
  }

  destroy() {
    if (this.unsubscribe) {
      this.unsubscribe();
    }
  }
}
