import { escapeHtml } from "@appmage/app-sdk";
import { popupPlacement } from "../../PanelGeometry.js";
import { DesktopComponentBase, fieldOwnsKey, textFieldOf } from "@appmage/app-sdk/component";
import { overlayBus } from "@appmage/app-sdk/hosting";
import { menuIndex } from "./overlayKeyboardNav.js";

export class OsContextMenu extends DesktopComponentBase {
  constructor(appClient, config = {}) {
    super(appClient, config);
    this.active = false;
  }

  async render() {
    this.applyStyles();
    this.root = this.el("section", "os-context-menu-wrapper");

    // Disable standard context menu and selection inside the menu
    this.root.addEventListener("contextmenu", (e) => e.preventDefault());
    this.root.addEventListener("selectstart", (e) => { if (!textFieldOf(e)) e.preventDefault(); });
    this.root.addEventListener("pointerdown", (e) => {
      if (performance.now() - (this.openedAt || 0) < 200) return;
      if (!e.target.closest(".os-context-menu")) {
        this.closeNativeMenu();
      }
    });
    this.root.addEventListener("keydown", (e) => {
      if (fieldOwnsKey(e)) return;
      if (this.isMenuToggleKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        this.closeNativeMenu();
      }
    });

    return this.root;
  }

  isMenuToggleKey(e) {
    if (!e || !e.key) return false;
    if (e.key === "Escape" || e.key === "F10") return true;
    if (e.key === " " && e.altKey) return true;
    if (e.key?.toLowerCase() === "m" && (e.altKey || (e.ctrlKey && e.shiftKey))) return true;

    try {
      const customStr = typeof localStorage !== "undefined" ? localStorage.getItem("appmage.shortcut.toggleAppMenu") : null;
      if (customStr) {
        const parts = customStr.split("+").map(p => p.trim());
        const key = parts[parts.length - 1] || "";
        const ctrl = parts.includes("Ctrl");
        const alt = parts.includes("Alt");
        const shift = parts.includes("Shift");
        const meta = parts.includes("Meta") || parts.includes("Super");
        if (
          e.key?.toLowerCase() === key.toLowerCase() &&
          Boolean(e.ctrlKey) === ctrl &&
          Boolean(e.altKey) === alt &&
          Boolean(e.shiftKey) === shift &&
          Boolean(e.metaKey) === meta
        ) {
          return true;
        }
      }
    } catch {}
    return false;
  }

  activate(config) {
    this.active = true;
    this.renderMenu(config);
  }

  deactivate() {
    this.active = false;
    this.stopPlacing();
    if (this.root) this.root.innerHTML = "";
  }

  stopPlacing() {
    if (this._place) window.removeEventListener?.("resize", this._place);
    this._place = null;
  }

  renderMenu(config) {
    this.stopPlacing();
    this.openedAt = performance.now();
    this.root.innerHTML = "";
    if (!config) {
      this.root.innerHTML = `<div class="error-msg">${this.t("No config found")}</div>`;
      return;
    }

    const items = config.items || [];
    const menu = this.el("div", "os-context-menu glass");
    menu.dataset.menuType = config.type || "context-menu";
    menu.setAttribute("role", "menu");
    menu.tabIndex = 0;

    // Visible (non search-filtered-out), non-disabled items only -- so
    // keyboard navigation and Enter-to-activate skip anything the search
    // box above has hidden, matching how Chrome's own tab search behaves.
    const visibleItems = () => Array.from(menu.querySelectorAll(".menu-item:not([disabled])"))
      .filter(el => el.style.display !== "none");

    // The row the arrow keys go into: the focused one, else the one the pointer has opened.
    const submenuRow = (focused) => focused?.classList?.contains("menu-item-submenu") ? focused
      : focused?.classList?.contains("menu-item") ? null : openSubmenu?.owner;

    menu.addEventListener("keydown", (e) => {
      if (fieldOwnsKey(e)) return; // the search field
      const activeElement = document.activeElement;
      const itemsList = visibleItems();
      const currentIndex = itemsList.indexOf(activeElement);
      const searchFocused = activeElement?.classList?.contains("menu-search-input");

      if (this.isMenuToggleKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        this.closeNativeMenu();
      } else if (menuIndex(e.key, currentIndex, itemsList.length) !== null) {
        // Up/Down wrap around; Home/End jump to the first/last item.
        e.preventDefault();
        e.stopPropagation();
        itemsList[menuIndex(e.key, currentIndex, itemsList.length)]?.focus();
      } else if (submenuRow(activeElement) && this.isOpenSubmenuKey(e, submenuRow(activeElement))) {
        // The arrow toward the submenu opens it with its first item focused.
        e.preventDefault();
        e.stopPropagation();
        submenuRow(activeElement).dispatchEvent(new CustomEvent("menu-submenu-open-keyboard"));
      } else if (e.key === "Enter") {
        if (currentIndex !== -1) {
          e.preventDefault();
          e.stopPropagation();
          activeElement.click();
        } else if (searchFocused && itemsList[0]) {
          // Chrome-style "type then hit Enter" -- activates the top match
          // without needing to arrow down into the list first.
          e.preventDefault();
          e.stopPropagation();
          itemsList[0].click();
        }
      }
    });

    let searchInput = null;
    let openSubmenu = null;
    items.forEach((item) => {
      if (item.type === "submenu") {
        const row = this.button("menu-item menu-item-submenu", "", () => {});
        const isImageIcon = /^(data:image\/|https?:\/\/)/.test(item.icon || "");
        const iconHtml = item.icon
          ? (isImageIcon ? `<img class="menu-item-favicon" src="${this.escapeAttr(item.icon)}" alt="" />` : `<i class="bi bi-${escapeHtml(item.icon)}"></i> `)
          : "";
        row.innerHTML = `<div class="menu-item-left">${iconHtml}<span data-i18n="${this.escapeHtml(item.label)}">${this.escapeHtml(this.t(item.label))}</span></div><i class="bi bi-chevron-right menu-submenu-chevron" aria-hidden="true"></i>`;
        row.dataset.searchText = String(item.label || "").toLocaleLowerCase();
        row.setAttribute("aria-haspopup", "true");
        row.setAttribute("aria-expanded", "false");

        const closeSubmenu = () => {
          if (openSubmenu?.owner === row) {
            clearTimeout(openSubmenu.closeTimer);
            openSubmenu.panel.remove();
            openSubmenu = null;
            row.setAttribute("aria-expanded", "false");
          }
        };
        const openSubmenuNow = () => {
          if (openSubmenu?.owner === row) { clearTimeout(openSubmenu.closeTimer); return; }
          if (openSubmenu) openSubmenu.close();
          const panel = this.renderSubmenuPanel(item.children || [], row, config);
          const entry = { owner: row, panel, close: closeSubmenu, closeTimer: null };
          // Same open/away-hover pattern as any native menu bar: leaving the
          // row (or the panel itself) starts a short grace timer so moving
          // the cursor diagonally into the panel doesn't close it, but
          // hovering elsewhere in the menu does.
          const scheduleClose = () => { entry.closeTimer = setTimeout(closeSubmenu, 200); };
          const cancelClose = () => clearTimeout(entry.closeTimer);
          panel.addEventListener("mouseenter", cancelClose);
          panel.addEventListener("mouseleave", scheduleClose);
          entry.scheduleClose = scheduleClose;
          entry.cancelClose = cancelClose;
          openSubmenu = entry;
          row.setAttribute("aria-expanded", "true");
        };
        // Hover-to-open (matches every native OS menu bar's submenu
        // behavior). A click opens it too and never closes it: the pointer
        // is on the row then, so it is open already, and on a touch screen
        // the "hover" comes just before the click.
        row.addEventListener("mouseenter", () => {
          if (openSubmenu && openSubmenu.owner !== row) openSubmenu.close();
          openSubmenuNow();
        });
        row.addEventListener("mouseleave", () => {
          if (openSubmenu?.owner === row) openSubmenu.scheduleClose();
        });
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          openSubmenuNow();
          // Enter/Space on the row (a click with no pointer position) goes into the submenu.
          if (e.detail === 0) this.focusSubmenuFirst(openSubmenu?.panel);
        });
        row.addEventListener("menu-submenu-close-keyboard", closeSubmenu);
        row.addEventListener("menu-submenu-open-keyboard", () => {
          openSubmenuNow();
          this.focusSubmenuFirst(openSubmenu?.panel);
        });
        row.setAttribute("aria-haspopup", "menu");
        row.setAttribute("aria-expanded", "false");
        menu.appendChild(row);
        return;
      }
      if (item.type === "search-input") {
        searchInput = this.el("input", "menu-search-input");
        searchInput.type = "search";
        searchInput.placeholder = this.t(item.placeholder || "Search");
        searchInput.setAttribute("aria-label", this.t(item.placeholder || "Search"));
        searchInput.addEventListener("input", () => {
          const needle = searchInput.value.trim().toLocaleLowerCase();
          menu.querySelectorAll(".menu-item").forEach(el => {
            const match = !needle || (el.dataset.searchText || "").includes(needle);
            el.style.display = match ? "" : "none";
          });
          menu.querySelectorAll(".menu-header").forEach(el => { el.style.display = needle ? "none" : ""; });
        });
        menu.appendChild(searchInput);
      } else if (item.type === "divider" || item.type === "separator") {
        const divider = this.el("div", "menu-separator");
        menu.appendChild(divider);
      } else if (item.type === "header") {
        const header = this.el("div", "menu-header");
        if (item.literal) header.setAttribute("data-i18n-skip", "");
        else header.setAttribute("data-i18n", item.label);
        header.textContent = item.literal ? item.label : this.t(item.label);
        menu.appendChild(header);
      } else {
        menu.appendChild(this.renderActionItem(item, config));
      }
    });

    // Position immediately using fixed coordinates to prevent any jump or incorrect origin
    let x = Number(config.x) || 0;
    let y = Number(config.y) || 0;

    menu.style.position = "fixed";
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.style.right = "auto";
    menu.style.bottom = "auto";
    menu.style.insetInlineStart = "auto";
    menu.style.insetBlockStart = "auto";
    menu.style.margin = "0";

    this.root.appendChild(menu);
    // Placed before the first frame (reading the size lays it out now), so it never appears unclamped and then moves.
    // Placed again when the overlay takes its real size (it may still have the size of its last use, or none, while it
    // is being shown) or icons arrive: otherwise the end of a long menu can lie below the screen.
    this._place = () => this.placeMenu(menu, config);
    this._place();
    window.addEventListener?.("resize", this._place);
    requestAnimationFrame(() => {
      this._place?.();
      menu.classList.add("active");
      if (searchInput) searchInput.focus();
      else menu.focus();
    });
  }

  /** At the pointer, or beside a panel; moved only as far as needed to be whole on the screen. */
  placeMenu(menu, config) {
    // offsetWidth/Height: the opening animation scales what getBoundingClientRect gives.
    const placed = menu.getBoundingClientRect();
    const size = { width: menu.offsetWidth || placed.width || 220, height: menu.offsetHeight || placed.height || 200 };
    if (config.edge) {
      const place = popupPlacement({
        anchor: config.anchor, edge: config.edge, size,
        view: { width: window.innerWidth, height: window.innerHeight }, gap: 10, align: "start", rtl: document.documentElement?.dir === "rtl"
      });
      for (const side of ["top", "bottom", "left", "right"]) menu.style[side] = place[side] === undefined ? "auto" : `${place[side]}px`;
      return;
    }
    this.keepOnScreen(menu, { left: Number(config.x) || 0, top: Number(config.y) || 0 }, size);
  }

  /**
   * A menu that does not fit beside the point it was asked for is held by the screen's right or bottom edge, not by a
   * size measured now: it stays whole when it still grows (its font or icons arrive).
   */
  keepOnScreen(menu, { left, top }, { width, height }) {
    const right = left + (width || 220) + 8 > window.innerWidth, bottom = top + (height || 200) + 8 > window.innerHeight;
    menu.style.left = right ? "auto" : `${Math.max(8, left)}px`;
    menu.style.right = right ? "8px" : "auto";
    menu.style.top = bottom ? "auto" : `${Math.max(8, top)}px`;
    menu.style.bottom = bottom ? "8px" : "auto";
    menu.style.maxWidth = "calc(100% - 16px)";
  }

  // A real Chrome-style flyout for a `type: "submenu"` item (History,
  // Bookmarks, ...) -- confirmed live 2026-08-26/27 that flattening these
  // into the parent list inline (a header + rows, no actual nesting) still
  // read as "the menu doesn't have real submenus". Positioned beside the
  // anchor row the same way the top-level menu clamps to the viewport, and
  // reuses renderActionItem so its rows behave identically to top-level
  // ones (same RPC dispatch, same disabled/checked handling).
  /** The arrow pointing at the submenu: Right, or Left in a right-to-left menu. */
  isOpenSubmenuKey(e, row) {
    const rtl = getComputedStyle(row).direction === "rtl";
    return e.key === (rtl ? "ArrowLeft" : "ArrowRight");
  }

  focusSubmenuFirst(panel) {
    if (!panel) return;
    requestAnimationFrame(() => panel.querySelector(".menu-item:not([disabled])")?.focus());
  }

  renderSubmenuPanel(children, anchorRow, config) {
    const panel = this.el("div", "os-context-menu glass menu-submenu-panel");
    panel.setAttribute("role", "menu");
    panel.tabIndex = 0;
    panel.addEventListener("click", (e) => e.stopPropagation());
    // A submenu is used like the menu: Up/Down/Home/End move, Enter chooses, and the
    // arrow back (or Escape) closes just the submenu and returns to its row.
    panel.addEventListener("keydown", (e) => {
      if (fieldOwnsKey(e)) return;
      const items = [...panel.querySelectorAll(".menu-item:not([disabled])")];
      const index = items.indexOf(document.activeElement);
      const to = menuIndex(e.key, index, items.length);
      const rtl = getComputedStyle(anchorRow).direction === "rtl";
      if (to !== null) {
        e.preventDefault();
        e.stopPropagation();
        items[to]?.focus();
      } else if (e.key === "Escape" || e.key === (rtl ? "ArrowRight" : "ArrowLeft")) {
        e.preventDefault();
        e.stopPropagation();
        anchorRow.dispatchEvent(new CustomEvent("menu-submenu-close-keyboard"));
        anchorRow.focus();
      } else if (e.key === "Enter" && index !== -1) {
        e.preventDefault();
        e.stopPropagation();
        items[index].click();
      }
    });
    for (const rawItem of children) {
      const item = typeof rawItem === "function" ? rawItem() : rawItem;
      if (!item || item.visible === false) continue;
      if (item.type === "separator" || item.type === "divider") {
        panel.appendChild(this.el("div", "menu-separator"));
        continue;
      }
      panel.appendChild(this.renderActionItem(item, config));
    }
    this.root.appendChild(panel);
    const anchorRect = anchorRow.getBoundingClientRect();
    // Placed before the first frame, like the menu itself.
    const rect = { width: panel.offsetWidth, height: panel.offsetHeight };
    const rtl = getComputedStyle(anchorRow).direction === "rtl";
    let left = rtl ? anchorRect.left - rect.width : anchorRect.right;
    if (left + rect.width > window.innerWidth - 8) left = anchorRect.left - rect.width;
    if (left < 8) left = rtl ? 8 : Math.min(anchorRect.left, window.innerWidth - rect.width - 8);
    this.keepOnScreen(panel, { left, top: anchorRect.top }, rect);
    requestAnimationFrame(() => panel.classList.add("active"));
    return panel;
  }

  renderActionItem(item, config) {
    const isInstance = item.type === "instance";
    const className = `menu-item ${item.active ? 'active' : ''} ${isInstance ? 'instance-item' : ''}`;

    const checkIcon = (item.type === "checkbox" || item.type === "radio")
      ? (item.checked ? '<i class="bi bi-check-lg" style="width:16px; display:inline-block;"></i> ' : '<i class="bi bi-blank" style="visibility:hidden; width:16px; display:inline-block;"></i> ')
      : "";
    // A real favicon (data: URI or http(s) URL) renders as an <img>;
    // anything else is treated as a bootstrap-icon glyph name, same as
    // before -- lets tab search show actual site favicons (like Chrome's)
    // without touching any other caller of this shared menu.
    const isImageIcon = /^(data:image\/|https?:\/\/)/.test(item.icon || "");
    const standardIcon = !item.icon ? "" : isImageIcon
      ? `<img class="menu-item-favicon" src="${this.escapeAttr(item.icon)}" alt="" />`
      : `<i class="bi bi-${this.escapeHtml(item.icon)}"></i> `;
    const iconHtml = checkIcon || standardIcon || (isInstance ? '<i class="bi bi-window-sidebar"></i> ' : "");

    // literal: a name a person gave (a layout, a window's title), shown as it is in every language.
    const words = item.literal ? `<span data-i18n-skip>${this.escapeHtml(item.label)}</span>` : `<span data-i18n="${this.escapeHtml(item.label)}">${this.escapeHtml(this.t(item.label))}</span>`;
    const labelHtml = `<div class="menu-item-left">${iconHtml}${words}</div>`;
    const shortcutHtml = item.shortcut ? `<span class="menu-shortcut">${this.escapeHtml(item.shortcut)}</span>` : "";

    const btn = this.button(className, `${labelHtml}${shortcutHtml}`, () => {
      this.log.info("Clicked menu item", { action: item.action }); // no label: it can be a window's title

      const clickId = crypto.randomUUID();

      if (item.action === "tray_menu_click") {
        // A tray item's dbusmenu entry: exactly one Event("clicked") to the item, then the menu closes.
        this.rpc("DesktopWindowRpc.interactWithTrayItem", { service: item.service, action: "menu_click", id: item.itemId })
          .catch(err => this.log.warn("Failed to trigger tray menu action over RPC:", err));
        if (config.requestId && Number.isInteger(config.generation)) {
          this.rpc("DesktopWindowRpc.triggerTransientAction", { requestId: config.requestId, generation: config.generation, action: "tray_menu_click", payload: null })
            .catch(err => this.log.warn("Failed to close the tray menu:", err));
        } else {
          this.closeNativeMenu();
        }
        return;
      } else if (config.requestId && Number.isInteger(config.generation)) {
        this.rpc("DesktopWindowRpc.triggerTransientAction", {
          requestId: config.requestId,
          generation: config.generation,
          action: item.action || item.id,
          payload: item.payload || null
        }).catch(err => this.log.warn("Failed to complete transient action:", err));
      } else {
        this.closeNativeMenu();
        this.rpc("DesktopWindowRpc.triggerMenuAction", { ...item, appId: config.appId, clickId, timestamp: Date.now() })
          .catch(err => this.log.warn("Failed to trigger menu action over RPC:", err));
      }

      overlayBus().sendMenuAction({
        ...item,
        appId: config.appId,
        action: item.action,
        winId: item.winId,
        elevated: item.elevated,
        clickId,
        timestamp: Date.now()
      });

      if (!config.requestId) this.closeNativeMenu();
    });
    btn.disabled = Boolean(item.disabled);
    if (item.humanOnly === true || config.humanOnly === true) btn.setAttribute("data-human-only", "");
    if (item.action || item.id) btn.dataset.commandId = item.action || item.id;
    if (item.winId) btn.dataset.recordId = item.winId;
    btn.dataset.searchText = String(item.label || "").toLocaleLowerCase();
    return btn;
  }

  closeNativeMenu() {
    window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
  }

  destroy() {
    this.deactivate();
    super.destroy();
  }
}

OsContextMenu.styles = `
  .os-context-menu-wrapper {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    overflow: hidden;
    padding: 0;
    margin: 0;
    box-sizing: border-box;
    pointer-events: auto !important;
  }
  .os-context-menu {
    position: fixed !important;
    pointer-events: auto !important;
  }
  [data-bs-theme="light"] .glass {
    --menu-bg-rgb: 248, 250, 252;
  }
  [data-bs-theme="dark"] .glass {
    --menu-bg-rgb: 16, 18, 26;
  }
  .glass {
    background: var(--os-surface-overlay, rgba(20, 22, 32, 0.96)) !important;
    backdrop-filter: blur(28px) saturate(140%);
    -webkit-backdrop-filter: blur(28px) saturate(140%);
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.12)) !important;
    box-shadow: 0 16px 48px color-mix(in srgb, var(--os-shadow-color) 45%, transparent);
    animation: osOverlayIn var(--os-motion-duration-open) cubic-bezier(0.16, 1, 0.3, 1);
  }
  [data-bs-theme="light"] .glass {
    background: var(--os-surface-overlay) !important;
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent) !important;
    box-shadow: 0 16px 48px color-mix(in srgb, var(--os-shadow-color) 18%, transparent);
  }
  .os-context-menu {
    position: fixed !important;
    width: 220px;
    height: auto;
    max-height: min(70vh, 620px);
    overflow-y: auto;
    overscroll-behavior: contain;
    border-radius: var(--os-radius-md, 12px);
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    box-sizing: border-box;
    outline: none !important;
    font-family: var(--os-font-ui, inherit); /* UI kit: controls use the UI font */
    background: var(--os-context-menu-bg, var(--os-surface-1, #ffffff)) !important;
    border-color: var(--os-context-menu-border, var(--os-border-color, var(--bs-border-color))) !important;
  }
  .os-context-menu[data-menu-type="app-shell-menu"] {
    width: min(360px, calc(100vw - 16px));
  }
  .os-context-menu[data-menu-type="app-shell-menu"] .menu-item-left span {
    white-space: nowrap;
  }
  .menu-search-input {
    flex-shrink: 0;
    min-block-size: var(--os-field-height);
    margin-block-end: 4px;
    padding-inline: 10px;
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, var(--bs-border-color));
    border-radius: var(--os-field-radius);
    color: var(--os-text-primary, var(--bs-body-color));
    background: var(--os-surface-2, var(--bs-body-bg));
    font-family: inherit;
    font-size: var(--os-field-size);
  }
  .menu-search-input:focus-visible { outline: none; box-shadow: var(--os-focus-ring); }
  .menu-header {
    font-size: var(--os-text-2xs);
    font-weight: var(--os-font-heading-weight, 700);
    text-transform: var(--os-text-transform-heading, uppercase);
    color: var(--os-text-muted, var(--bs-secondary-color));
    padding: 6px 14px 2px;
    letter-spacing: 0.5px;
  }
  .menu-item {
    background: transparent;
    border: none;
    color: var(--os-text-primary, var(--bs-body-color));
    padding: 8px 12px;
    text-align: start;
    font-size: var(--os-text-sm);
    border-radius: var(--os-radius-sm, 8px);
    cursor: pointer;
    font-weight: 500;
    display: flex;
    align-items: center;
    justify-content: space-between;
    transition: background var(--os-motion-duration-fast);
    width: 100%;
  }
  .menu-item-left {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .menu-item-favicon {
    inline-size: 16px;
    block-size: 16px;
    object-fit: contain;
    flex-shrink: 0;
  }
  .menu-shortcut {
    font-size: var(--os-text-2xs);
    color: var(--os-text-muted, var(--bs-secondary-color));
    margin-inline-start: auto;
    opacity: 0.7;
    font-weight: 400;
  }
  .menu-item:hover {
    background: var(--os-hover-bg, var(--os-hover-bg));
  }
  .menu-item:disabled,
  .menu-item:disabled:hover {
    background: transparent;
    cursor: default;
    opacity: 0.45;
  }
  .menu-item.active {
    background: var(--os-active-bg, var(--os-active-bg));
    border-left: 3px solid var(--os-accent, var(--bs-primary));
  }
  .instance-item {
    font-size: var(--os-text-xs);
    opacity: 0.9;
    padding-inline-start: 18px;
  }
  .menu-separator {
    height: 1px;
    background: var(--os-border-color, var(--bs-border-color));
    margin: 4px 0;
  }
  .menu-submenu-chevron {
    margin-inline-start: auto;
    opacity: 0.6;
    font-size: var(--os-text-2xs);
  }
  .menu-item-submenu[aria-expanded="true"] {
    background: var(--os-hover-bg, var(--os-hover-bg));
  }
  .menu-submenu-panel {
    position: fixed !important;
    width: 220px;
  }
  .error-msg {
    color: var(--bs-danger);
    padding: 10px;
    font-size: var(--os-text-xs);
  }
`;
