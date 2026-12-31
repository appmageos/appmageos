import { DesktopComponentBase } from "@appmage/app-sdk";

export class OfficeRibbonBarBase extends DesktopComponentBase {
  static styles = `
    .orb-root {
      display: flex;
      flex-direction: column;
      container-type: inline-size;
      background: var(--os-surface-2, var(--bs-secondary-bg, #181824));
      user-select: none;
      border-bottom: 1px solid var(--os-border-color, var(--bs-border-color, rgba(128,128,128,0.2)));
      flex-shrink: 0;
      width: 100%;
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      font-family: var(--os-font-sans, system-ui, -apple-system, sans-serif);
    }
    .orb-tabs-row {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 0 12px;
      height: 30px;
      background: var(--os-surface-1, var(--bs-tertiary-bg, rgba(0, 0, 0, 0.2)));
      border-bottom: 1px solid var(--os-border-color, var(--bs-border-color, rgba(128,128,128,0.15)));
    }
    .orb-tab-btn {
      background: transparent;
      border: none;
      color: var(--os-text-secondary, var(--bs-secondary-color, rgba(255,255,255,0.7)));
      padding: 4px 14px;
      border-radius: var(--os-radius-sm, 6px) var(--os-radius-sm, 6px) 0 0;
      font-size: var(--os-button-size);
      cursor: pointer;
      font-weight: var(--os-button-weight);
      transition: all var(--os-motion-duration-fast);
    }
    .orb-tab-btn:hover {
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      background: var(--os-hover-bg, rgba(128, 128, 128, 0.12));
    }
    .orb-tab-btn.active {
      color: var(--os-accent, #3b82f6);
      background: var(--os-surface-2, var(--bs-secondary-bg, #181824));
      font-weight: 600;
      border-bottom: 2px solid var(--os-accent, #3b82f6);
    }
    .orb-content-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;   /* a narrow window gets a second line of buttons; nothing hides behind a sideways scrollbar */
      gap: 6px 8px;
      padding: 6px 12px;
      min-height: 48px;
    }
    .orb-group {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 3px;
      padding-inline-end: 8px;
      border-inline-end: 1px solid var(--os-border-color, rgba(128, 128, 128, 0.2));
      position: relative;
    }
    .orb-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      min-width: 30px;
      height: var(--os-button-height);
      padding: 0 8px;
      border-radius: var(--os-button-radius);
      border: 1px solid transparent;
      background: transparent;
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      font-size: var(--os-button-size);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast);
      white-space: nowrap;
    }
    .orb-btn:hover {
      background: var(--os-hover-bg, rgba(128, 128, 128, 0.15));
      border-color: var(--os-border-color, rgba(128, 128, 128, 0.25));
    }
    .orb-btn.active {
      background: var(--os-active-bg, rgba(59, 130, 246, 0.2));
      border-color: var(--os-accent, #3b82f6);
      color: var(--os-accent, #3b82f6);
    }
    .orb-btn:disabled {
      opacity: 0.35;
      cursor: not-allowed;
      pointer-events: none;
    }
    .orb-select {
      height: 30px;
      padding: 0 8px;
      border-radius: var(--os-radius-sm, 6px);
      border: 1px solid var(--os-border-color, var(--bs-border-color, rgba(128,128,128,0.3)));
      background: var(--os-surface-1, var(--bs-tertiary-bg, #13131e));
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      font-size: var(--os-text-sm, 13px);
      outline: none;
      cursor: pointer;
    }
    .orb-separator {
      width: 1px;
      height: 20px;
      background: var(--os-border-color, rgba(128, 128, 128, 0.2));
      margin: 0 2px;
      flex-shrink: 0;
    }
    @container (max-width: 760px) {
      .orb-tabs-row, .orb-content-row { padding-inline: 6px; }
      .orb-tab-btn { padding-inline: 9px; }
      .orb-group { padding-inline-end: 4px; }
      .orb-group:last-child { border-inline-end: 0; }
      .orb-select { max-inline-size: 116px; }
      .orb-btn { padding-inline: 6px; }
      .orb-btn.has-icon span { display: none; }   /* its title still says what it does */
    }
  `;

  constructor(documentComponent, activeTab = "Home") {
    super(documentComponent);
    this.documentComponent = documentComponent;
    this.tabs = ["Home"];
    this.activeTab = activeTab;
    this.applyStyles("OfficeRibbonBarBase-style", this.constructor.styles);
  }

  setTabs(tabs) {
    this.tabs = Array.isArray(tabs) ? tabs : [tabs];
    if (!this.tabs.includes(this.activeTab)) {
      this.activeTab = this.tabs[0] || "Home";
    }
  }

  render() {
    if (!this.container) {
      this.container = this.el("div", "orb-root");
    }
    this.container.replaceChildren();

    // Tabs strip
    const tabsRow = this.el("div", "orb-tabs-row");
    this.tabs.forEach(tabName => {
      const btn = this.el("button", `orb-tab-btn ${tabName === this.activeTab ? "active" : ""}`, this.t(tabName));
      btn.addEventListener("click", () => {
        this.activeTab = tabName;
        this.render();
      });
      tabsRow.appendChild(btn);
    });
    this.container.appendChild(tabsRow);

    // Active Tab Commands Content
    const contentRow = this.el("div", "orb-content-row");
    this.buildTabContent(this.activeTab, contentRow);
    this.container.appendChild(contentRow);

    return this.container;
  }

  buildTabContent(tabName, row) {
    // Override in subclasses
  }

  createGroup(container) {
    const group = this.el("div", "orb-group");
    container.appendChild(group);
    return group;
  }

  addButton(group, icon, label, title, action, active = false, disabled = false) {
    const btn = this.el("button", `orb-btn ${active ? "active" : ""}`);
    if (title) { btn.title = this.t(title); btn.setAttribute("aria-label", btn.title); }
    if (disabled) btn.disabled = true;

    if (icon) {
      const iconClass = icon.startsWith("bi-") ? icon : `bi-${icon}`;
      const i = this.el("i", `bi ${iconClass}`);
      btn.appendChild(i);
      if (title) btn.classList.add("has-icon");
    }
    if (label) {
      const span = this.el("span", "", this.t(label));
      btn.appendChild(span);
    }

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      if (typeof action === "function") action();
    });

    group.appendChild(btn);
    return btn;
  }

  addSelect(group, options, selected, onChange, title) {
    const select = this.el("select", "orb-select");
    if (title) select.title = this.t(title);

    options.forEach(opt => {
      const val = typeof opt === "object" ? opt.value : opt;
      const lbl = typeof opt === "object" ? opt.label : opt;
      const option = this.el("option", "", this.t(lbl));
      option.value = val;
      if (val === selected) option.selected = true;
      select.appendChild(option);
    });

    select.addEventListener("change", () => {
      if (typeof onChange === "function") onChange(select.value);
    });

    group.appendChild(select);
    return select;
  }

  addSeparator(group) {
    const sep = this.el("div", "orb-separator");
    group.appendChild(sep);
    return sep;
  }
}
