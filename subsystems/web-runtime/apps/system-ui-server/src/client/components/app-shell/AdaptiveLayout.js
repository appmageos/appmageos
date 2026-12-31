// Every app adapts to the size of its window, down to a phone (a full remote desktop
// session opened on a phone). One shared behaviour for all apps, driven by the UI kit's markers,
// so no app writes its own breakpoints:
//
//   size     the window's width class on .oas-root[data-os-size]: phone (< 600 px),
//            tablet (600-899 px) or desktop. CSS in framework-base.css reads it.
//   drawer   a kit sidebar (.os-sidebar or [data-os-adaptive="sidebar"]) becomes a drawer on a
//            phone, opened by a button in the title bar; choosing an item closes it.
//   panes    [data-os-adaptive="list"] + [data-os-adaptive="detail"] show one at a time on a
//            phone (a list may name its items with data-os-open-items="<selector>");
//            opening an item in the list shows the detail, and the title bar's back button
//            returns. An app may also call showDetail()/showList() itself.
//   overflow a toolbar's [data-os-adaptive="secondary"] controls move behind one "more" button.
//
// The window width comes from .oas-root itself (a ResizeObserver), so a window resized on the
// desktop, a mini window and a phone-sized remote session all behave the same.

export const SIZE_BREAKPOINTS = Object.freeze({ phone: 600, tablet: 900 });

/** "phone" | "tablet" | "desktop" for a width in CSS pixels. */
export function sizeClassFor(width) {
  const w = Number(width) || 0;
  if (w > 0 && w < SIZE_BREAKPOINTS.phone) return "phone";
  if (w > 0 && w < SIZE_BREAKPOINTS.tablet) return "tablet";
  return "desktop";
}

const SIDEBAR = ':is(.os-sidebar, [data-os-adaptive="sidebar"]):not(:is([role="dialog"], dialog, .modal, .os-sidebar, [data-os-adaptive="sidebar"]) *)';
// (a kit sidebar inside a sidebar wrapper, as in Files, moves with its wrapper)
// What opening an item in a list pane looks like: rows, options and links, not the pane's own
// buttons (select-all, sort) or form fields.
const OPENS_ITEM = '[data-os-adaptive-open], .os-list-row, [role="option"], [role="row"], [role="listitem"], [role="treeitem"], li, tr, a[href]';
const NOT_OPENING = 'input, select, textarea, [contenteditable="true"], [data-os-adaptive-stay], [role="checkbox"], [type="checkbox"]';

export class AdaptiveLayout {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  /**
   * @param {{ root: HTMLElement, chrome: HTMLElement, workspace: HTMLElement, anchor?: HTMLElement|null,
   *           t?: (text: string) => string }} options
   */
  constructor({ root, chrome, workspace, anchor = null, t = (text) => text }) {
    this.root = root;
    this.chrome = chrome;
    this.workspace = workspace;
    this.t = t;
    this.size = "";
    this.drawerButton = this.chromeButton("oas-drawer-button", "layout-sidebar", "Show navigation", () => this.toggleDrawer());
    this.backButton = this.chromeButton("oas-back-button", "chevron-left", "Back", () => this.showList());
    this.drawerButton.setAttribute("aria-expanded", "false");
    if (anchor?.parentNode === chrome) anchor.after(this.backButton, this.drawerButton);
    else chrome.prepend(this.drawerButton, this.backButton);
    this.scrim = document.createElement("div");
    this.scrim.className = "oas-drawer-scrim";
    this.scrim.addEventListener("click", () => this.closeDrawer());
    workspace.append(this.scrim);

    this._onClick = (event) => this.onWorkspaceClick(event);
    this._onKey = (event) => {
      if (event.key !== "Escape" || this.size !== "phone") return;
      if (this.root.hasAttribute("data-sidebar-open")) { this.closeDrawer(); event.stopPropagation(); }
    };
    workspace.addEventListener("click", this._onClick);
    document.addEventListener("keydown", this._onKey, true);
    this.observer = typeof ResizeObserver === "function" ? new ResizeObserver((entries) => this.applySize(entries[0]?.contentRect?.width)) : null;
    this.observer?.observe(root);
    this.applySize(root.getBoundingClientRect?.().width || window.innerWidth);
  }

  chromeButton(className, icon, label, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `oas-menu-button ${className}`;
    button.innerHTML = `<i class="bi bi-${icon}" aria-hidden="true"></i>`;
    button.setAttribute("data-i18n-aria-label", label);
    button.setAttribute("data-i18n-title", label);
    button.setAttribute("aria-label", this.t(label));
    button.title = this.t(label);
    button.addEventListener("click", (event) => { event.stopPropagation(); onClick(); });
    return button;
  }

  applySize(width) {
    const size = sizeClassFor(width);
    if (size === this.size) return;
    this.size = size;
    this.root.setAttribute("data-os-size", size);
    if (size !== "phone") { this.closeDrawer(); this.root.removeAttribute("data-os-pane"); }
    else if (!this.root.hasAttribute("data-os-pane")) this.root.setAttribute("data-os-pane", "list");
    if (size === "phone") { this.collapseToolbars(); this.watchToolbars(true); } else this.watchToolbars(false);
    this.root.dispatchEvent(new CustomEvent("os-adaptive-size", { detail: { size }, bubbles: true }));
  }

  hasSidebar() { return Boolean(this.workspace.querySelector(SIDEBAR)); }

  toggleDrawer() { return this.root.hasAttribute("data-sidebar-open") ? this.closeDrawer() : this.openDrawer(); }

  openDrawer() {
    if (this.size !== "phone" || !this.hasSidebar()) return false;
    this.root.setAttribute("data-sidebar-open", "");
    this.drawerButton.setAttribute("aria-expanded", "true");
    this.workspace.querySelector(`${SIDEBAR} :is(.os-sidebar-item, a, button)`)?.focus?.({ preventScroll: true });
    return true;
  }

  closeDrawer() {
    if (!this.root.hasAttribute("data-sidebar-open")) return false;
    this.root.removeAttribute("data-sidebar-open");
    this.drawerButton.setAttribute("aria-expanded", "false");
    return true;
  }

  /** On a phone: show the detail pane (apps with their own "open" step may call this). */
  showDetail() {
    if (this.size !== "phone") return false;
    this.root.setAttribute("data-os-pane", "detail");
    return true;
  }

  showList() {
    if (this.size !== "phone") return false;
    this.root.setAttribute("data-os-pane", "list");
    return true;
  }

  onWorkspaceClick(event) {
    if (this.size !== "phone") return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    // A choice in the drawer: the drawer has done its job.
    const sidebar = target.closest(SIDEBAR);
    const chosen = sidebar?.getAttribute("data-os-open-items") || ".os-sidebar-item, a, [role='treeitem'], [role='tab'], [role='option'], [data-os-adaptive-open]";
    if (this.root.hasAttribute("data-sidebar-open") && sidebar && target.closest(chosen) && !target.closest(NOT_OPENING)) {
      setTimeout(() => this.closeDrawer(), 0);
      return;
    }
    // Opening an item in the list pane shows the detail pane (after the app's own handler ran).
    const list = target.closest('[data-os-adaptive="list"]');
    if (!list || list.getAttribute("data-os-open-on") === "explicit") return;
    // The list may name its own items (data-os-open-items=".mail-item-card"); a button inside an
    // item (star, delete) acts on the item and does not open it.
    const item = target.closest(list.getAttribute("data-os-open-items") || OPENS_ITEM);
    if (!item || !list.contains(item) || target.closest(NOT_OPENING)) return;
    const control = target.closest("button, a, [role='button']");
    if (control && control !== item && item.contains(control)) return;
    if (!this.workspace.querySelector('[data-os-adaptive="detail"]')) return;
    setTimeout(() => this.showDetail(), 0);
  }

  /** While on a phone, toolbars an app renders later get their "more" button too (debounced). */
  watchToolbars(on) {
    if (!on) { this.mutations?.disconnect(); this.mutations = null; return; }
    if (this.mutations || typeof MutationObserver !== "function") return;
    this.mutations = new MutationObserver(() => {
      clearTimeout(this._toolbarTimer);
      this._toolbarTimer = setTimeout(() => this.collapseToolbars(), 200);
    });
    this.mutations.observe(this.workspace, { childList: true, subtree: true });
  }

  /** Toolbars with secondary controls get one "more" button listing them (the originals stay put). */
  collapseToolbars() {
    for (const bar of this.workspace.querySelectorAll(".os-toolbar")) {
      if (!bar.querySelector('[data-os-adaptive="secondary"]') || bar.querySelector(":scope > .os-toolbar-overflow")) continue;
      const more = document.createElement("button");
      more.type = "button";
      more.className = "os-button os-button-ghost os-toolbar-overflow";
      more.innerHTML = '<i class="bi bi-three-dots" aria-hidden="true"></i>';
      more.setAttribute("aria-label", this.t("More"));
      more.setAttribute("aria-haspopup", "menu");
      more.title = this.t("More");
      more.addEventListener("click", (event) => { event.stopPropagation(); this.openOverflow(bar, more); });
      bar.append(more);
    }
  }

  openOverflow(bar, anchor) {
    this.overflowMenu?.remove();
    const menu = document.createElement("div");
    menu.className = "os-toolbar-overflow-menu";
    menu.setAttribute("role", "menu");
    for (const item of bar.querySelectorAll('[data-os-adaptive="secondary"]')) {
      const control = item.matches("button, a, [role='button']") ? item : item.querySelector("button, a, [role='button']");
      if (!control || control.disabled) continue;
      const label = control.getAttribute("aria-label") || control.title || control.textContent.trim();
      if (!label) continue;
      const entry = document.createElement("button");
      entry.type = "button";
      entry.className = "os-list-row";
      entry.setAttribute("role", "menuitem");
      const icon = control.querySelector("i.bi, .bi");
      if (icon) {
        const copy = document.createElement("i");
        copy.className = icon.className;
        copy.setAttribute("aria-hidden", "true");
        entry.append(copy);
      }
      // label-ok: the label of our own control
      entry.append(document.createTextNode(label));
      entry.addEventListener("click", () => { menu.remove(); control.click(); });
      menu.append(entry);
    }
    if (!menu.childElementCount) return;
    const box = anchor.getBoundingClientRect();
    const host = this.workspace.getBoundingClientRect();
    menu.style.insetBlockStart = `${box.bottom - host.top + 4}px`;
    menu.style.insetInlineEnd = `${Math.max(4, host.right - box.right)}px`;
    this.workspace.append(menu);
    this.overflowMenu = menu;
    const close = (event) => {
      if (menu.contains(event.target)) return;
      menu.remove();
      document.removeEventListener("pointerdown", close, true);
    };
    document.addEventListener("pointerdown", close, true);
    menu.querySelector("button")?.focus?.({ preventScroll: true });
  }

  destroy() {
    this.observer?.disconnect();
    this.watchToolbars(false);
    clearTimeout(this._toolbarTimer);
    this.workspace.removeEventListener("click", this._onClick);
    document.removeEventListener("keydown", this._onKey, true);
    this.overflowMenu?.remove();
    this.scrim.remove();
    this.drawerButton.remove();
    this.backButton.remove();
  }
}
