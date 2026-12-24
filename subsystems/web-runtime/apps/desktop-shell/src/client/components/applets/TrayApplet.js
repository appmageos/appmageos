import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { shellSurfaceId } from "../../ShellSurface.js";

export class TrayApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.panelContext = config.panelContext || this.panel?.panelContext;
  }

  async render() {
    this.element = this.el("div", "os-system-tray");
    this.element.id = "system-tray-container";
    this.element.style.display = "flex";
    this.element.style.alignItems = "center";
    this.element.style.gap = "8px";
    this.element.style.marginRight = "8px";

    this.trayItems = this.panel.lastTrayItems || [];
    this.appItems = this.panel.lastAppTrayItems || [];
    this.updateTray(this.trayItems);
    return this.element;
  }

  update(type, data) {
    if (type === "tray") {
      this.updateTray(data);
    } else if (type === "app-tray") {
      this.appItems = Array.isArray(data) ? data : [];
      this.updateTray(this.trayItems || []);
    }
  }

  /** A web app's or installed app's tray icon: click opens its window, right-click Open / Quit. */
  appTrayButton(item) {
    const btn = document.createElement("button");
    btn.className = "tray-icon-btn tray-app-icon-btn";
    btn.dataset.appId = item.appId;
    btn.title = item.title || item.appId;
    btn.setAttribute("aria-label", btn.title);
    Object.assign(btn.style, { background: "transparent", border: "none", color: "inherit", cursor: "pointer", display: "grid", placeItems: "center", width: "28px", height: "28px", padding: "0", borderRadius: "4px" });
    const img = document.createElement("img");
    img.src = `/assets/icons?name=${encodeURIComponent(item.iconName || "application-x-executable")}`;
    img.alt = "";
    Object.assign(img.style, { width: "16px", height: "16px", objectFit: "contain" });
    img.addEventListener("error", () => { img.src = "/assets/icons?name=application-x-executable"; }, { once: true });
    btn.appendChild(img);
    btn.addEventListener("click", () => {
      this.panel.rpc("DesktopAppRegistryRpc.launchApp", { id: item.appId }).catch((error) => this.log.warn("Could not open the app from its tray icon", { appId: item.appId, error: error?.message }));
    });
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const t = (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), this.panel.t ? this.panel.t(key) : key);
      this.panel.rpc("DesktopWindowRpc.requestContextMenu", {
        type: "tray", surface: shellSurfaceId(), x: e.clientX, y: e.clientY, anchor: this.panel.anchorFor?.({ x: e.clientX, y: e.clientY }),
        items: [
          { type: "action", label: t("Open {app}", { app: item.title }), action: "app_tray_open", targetAppId: item.appId },
          { type: "divider" },
          { type: "action", label: t("Quit {app}", { app: item.title }), action: "app_tray_quit", targetAppId: item.appId },
        ],
        sourcePanelId: this.panelContext?.panelId, sourceEdge: this.panelContext?.position, sourceThickness: this.panelContext?.thickness
      }).catch((error) => this.log.warn("Failed to open the app tray menu", { error: error?.message }));
    });
    return btn;
  }

  updateTray(items = []) {
    if (!this.element) return;
    this.trayItems = Array.isArray(items) ? items : [];
    this.element.replaceChildren();
    (this.appItems || []).forEach(item => this.element.appendChild(this.appTrayButton(item)));
    // StatusNotifierItem spec: a Passive item is not shown; NeedsAttention shows its attention icon.
    this.trayItems.filter(item => item && item.status !== "Passive").forEach(item => this.element.appendChild(this.sniButton(item)));
  }

  /** The tooltip text for an item: its ToolTip title and description, else its Title, else its Id. */
  static tooltipText(item) {
    const tip = item.tooltip || {};
    const head = tip.title || item.title || item.id || "";
    return tip.text ? `${head}\n${tip.text}` : head;
  }

  /** An <img> or a glyph for one icon (data: URL from the daemon, else a theme name, else a glyph). */
  static iconElement(name, url) {
    if (url) {
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      Object.assign(img.style, { width: "16px", height: "16px", objectFit: "contain" });
      return img;
    }
    if (name && name.startsWith("bi-")) {
      const glyph = document.createElement("i");
      glyph.className = `bi ${name.replace(/[^a-z0-9-]/gi, "")}`;
      glyph.style.fontSize = "var(--os-text-md)";
      return glyph;
    }
    if (name) {
      const img = document.createElement("img");
      img.src = `/assets/icons?name=${encodeURIComponent(name)}`;
      img.alt = "";
      Object.assign(img.style, { width: "16px", height: "16px", objectFit: "contain" });
      return img;
    }
    const glyph = document.createElement("i");
    glyph.className = "bi bi-app-indicator";
    glyph.style.fontSize = "var(--os-text-md)";
    return glyph;
  }

  /** A StatusNotifierItem: left click Activate (or its menu when ItemIsMenu), middle SecondaryActivate,
   *  right click its dbusmenu (or ContextMenu when it has none), wheel Scroll. */
  sniButton(item) {
    const btn = document.createElement("button");
    btn.className = "tray-icon-btn tray-sni-icon-btn";
    btn.dataset.trayItem = item.service;
    btn.dataset.status = item.status || "Active";
    if (item.status === "NeedsAttention") btn.classList.add("needs-attention");
    const label = TrayApplet.tooltipText(item);
    btn.title = label;
    btn.setAttribute("aria-label", label.split("\n")[0] || "Tray item");
    Object.assign(btn.style, { position: "relative", background: "transparent", border: "none", color: "inherit", cursor: "pointer", display: "grid", placeItems: "center", width: "28px", height: "28px", padding: "0", borderRadius: "4px" });
    const attention = item.status === "NeedsAttention" && (item.attentionIconUrl || item.attentionIconName);
    const icon = attention
      ? TrayApplet.iconElement(item.attentionIconName, item.attentionIconUrl)
      : TrayApplet.iconElement(item.iconName, item.iconUrl);
    if (icon.tagName === "IMG") icon.addEventListener("error", () => btn.replaceChildren(TrayApplet.iconElement("", null)), { once: true });
    btn.appendChild(icon);
    if (item.overlayIconUrl || item.overlayIconName) {
      const overlay = TrayApplet.iconElement(item.overlayIconName, item.overlayIconUrl);
      overlay.classList.add("tray-icon-overlay");
      Object.assign(overlay.style, { position: "absolute", right: "3px", bottom: "3px", width: "9px", height: "9px", fontSize: "9px" });
      btn.appendChild(overlay);
    }
    const interact = (action, extra = {}) => this.panel.rpc("DesktopWindowRpc.interactWithTrayItem", { service: item.service, action, ...extra });
    btn.addEventListener("click", async (e) => {
      if (item.itemIsMenu && item.hasMenu) return this.openSniMenu(item, e);
      try {
        const res = await interact("activate", { x: e.screenX, y: e.screenY });
        if (res?.showMenu) this.openSniMenu(item, e);
      } catch (error) { this.log.warn("Tray item activate failed", { error: error?.message }); }
    });
    btn.addEventListener("auxclick", (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      interact("secondary", { x: e.screenX, y: e.screenY }).catch((error) => this.log.warn("Tray item secondary activate failed", { error: error?.message }));
    });
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (item.hasMenu) return this.openSniMenu(item, e);
      interact("context", { x: e.screenX, y: e.screenY }).catch((error) => this.log.warn("Tray item context menu failed", { error: error?.message }));
    });
    btn.addEventListener("wheel", (e) => {
      e.preventDefault();
      const now = performance.now();
      if (now - (btn._lastScroll || 0) < 80) return;
      btn._lastScroll = now;
      const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      const raw = horizontal ? e.deltaX : e.deltaY;
      if (!raw) return;
      // SNI Scroll: positive delta scrolls down/right, as hosts send one step per notch.
      interact("scroll", { delta: raw > 0 ? 1 : -1, orientation: horizontal ? "horizontal" : "vertical" })
        .catch((error) => this.log.warn("Tray item scroll failed", { error: error?.message }));
    }, { passive: false });
    return btn;
  }

  /** dbusmenu layout -> desktop context-menu items (one submenu level; deeper levels are flattened). */
  static menuItems(nodes, service, depth = 0) {
    const out = [];
    for (const node of nodes || []) {
      if (!node || node.visible === false) continue;
      if (node.type === "separator") { if (out.length && out[out.length - 1].type !== "divider") out.push({ type: "divider" }); continue; }
      const hasChildren = Array.isArray(node.children) && node.children.length > 0;
      if (hasChildren && depth === 0) {
        out.push({ type: "submenu", label: node.label, icon: node.iconUrl || undefined, disabled: node.enabled === false, children: TrayApplet.menuItems(node.children, service, 1) });
        continue;
      }
      if (hasChildren) { out.push(...TrayApplet.menuItems(node.children, service, depth + 1)); continue; }
      const type = node.toggleType === "checkmark" ? "checkbox" : node.toggleType === "radio" ? "radio" : "action";
      out.push({ type, label: node.label, checked: node.toggleState === 1, disabled: node.enabled === false, icon: node.iconUrl || undefined,
        shortcut: String(node.shortcut || "").replace(/[^A-Za-z0-9+ ,_-]/g, "") || undefined, action: "tray_menu_click", itemId: node.id, service });
    }
    while (out.length && out[out.length - 1].type === "divider") out.pop();
    return out;
  }

  async openSniMenu(item, e) {
    try {
      const res = await this.panel.rpc("DesktopWindowRpc.getTrayMenu", { service: item.service });
      const items = res?.success ? TrayApplet.menuItems(res.menu?.children, item.service) : [];
      if (!items.length) {
        await this.panel.rpc("DesktopWindowRpc.interactWithTrayItem", { service: item.service, action: "context", x: e.screenX, y: e.screenY });
        return;
      }
      await this.panel.rpc("DesktopWindowRpc.requestContextMenu", {
        type: "tray", surface: shellSurfaceId(), x: e.clientX, y: e.clientY, anchor: this.panel.anchorFor?.({ x: e.clientX, y: e.clientY }), items,
        sourcePanelId: this.panelContext?.panelId, sourceEdge: this.panelContext?.position, sourceThickness: this.panelContext?.thickness
      });
    } catch (error) {
      this.log.warn("Tray menu could not be opened", { error: error?.message });
    }
  }
}
