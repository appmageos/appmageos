import { escapeHtml } from "@appmage/app-sdk";
export default class LauncherAppsPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("LauncherAppsPanel") : (window.Logger ? new window.Logger("LauncherAppsPanel") : console));
  }

  static id = "launcher-apps";
  static label = "Launcher & Search";
  static icon = "bi bi-grid-fill";
  static position = 150;
  static adminOnly = false;
  static immediate = true;

  constructor() {
    this.allApps = [];
    this.hiddenApps = [];
    this.providers = [];
    this.omniConfig = { providers: {}, searchHistoryEnabled: true, maxResults: 20 };
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;

    // Fetch data in parallel
    const [appsResult, launcherSettings, providersResult, omniSettings] = await Promise.all([
      shell.rpc("DesktopAppRegistryRpc.listApps").catch(err => {
        this.log.warn("Failed to list apps:", err);
        return [];
      }),
      shell.rpc("OSConfigurationRpc.getSettings", { name: "desktop.launcher" }).catch(() => ({})),
      shell.rpc("OmniSearchRpc.listProviders").catch(err => {
        this.log.warn("Failed to list OmniSearch providers:", err);
        return [];
      }),
      shell.rpc("OSConfigurationRpc.getSettings", { name: "omnisearch" }).catch(() => ({}))
    ]);

    this.allApps = Array.isArray(appsResult) ? appsResult : [];
    this.hiddenApps = Array.isArray(launcherSettings?.hiddenApps) ? launcherSettings.hiddenApps : [];
    this.providers = Array.isArray(providersResult) && providersResult.length > 0 ? providersResult : [
      { id: "apps", label: "Applications", icon: "bi-grid-fill", priority: 10, defaultEnabled: true },
      { id: "settings", label: "Settings", icon: "bi-gear-fill", priority: 20, defaultEnabled: true },
      { id: "contacts", label: "Contacts & People", icon: "bi-person-lines-fill", priority: 30, defaultEnabled: true },
      { id: "files", label: "Files & Folders", icon: "bi-folder2-open", priority: 40, defaultEnabled: true },
      { id: "system", label: "System Actions", icon: "bi-power", priority: 50, defaultEnabled: true },
      { id: "commands", label: "Terminal Commands", icon: "bi-terminal-fill", priority: 60, defaultEnabled: true },
      { id: "calculator", label: "Calculator", icon: "bi-calculator-fill", priority: 10, defaultEnabled: true },
      { id: "units", label: "Units Converter", icon: "bi-arrow-left-right", priority: 15, defaultEnabled: true },
      { id: "currency", label: "Currency Converter", icon: "bi-currency-exchange", priority: 16, defaultEnabled: true },
      { id: "timezone", label: "World Clocks & Timezones", icon: "bi-clock-fill", priority: 17, defaultEnabled: true },
      { id: "web", label: "Web Search", icon: "bi-globe", priority: 90, defaultEnabled: false }
    ];

    const systemApps = [];
    const androidApps = [];
    const windowsApps = [];
    const userApps = [];

    for (const app of this.allApps) {
      if (app.id.startsWith("org.appmage.")) {
        systemApps.push(app);
      } else if (app.provider === "android" || app.runtimeType === "android") {
        androidApps.push(app);
      } else if (app.provider === "windows" || app.runtimeType === "windows") {
        windowsApps.push(app);
      } else {
        userApps.push(app);
      }
    }

    const totalApps = this.allApps.length;
    const hiddenCount = this.hiddenApps.length;
    const visibleCount = Math.max(0, totalApps - hiddenCount);

    const activeProvidersCount = this.providers.filter(p => {
      return this.omniConfig.providers?.[p.id]?.enabled ?? p.defaultEnabled ?? p.enabled ?? true;
    }).length;

    // Check if a deep link specified an active accordion section
    const activeSection = shell.activeTabOptions?.section || null;

    container.innerHTML = `
      <div class="launcher-search-settings-panel" style="display: flex; flex-direction: column; gap: 14px;">
        
        <!-- Accordion 1: OmniSearch Engine & Configuration -->
        <div class="settings-accordion-group ${activeSection === 'omnisearch-engine' ? 'expanded' : ''}" data-section="omnisearch-engine">
          <div class="settings-accordion-header">
            <div class="settings-accordion-title-wrap">
              <div class="settings-accordion-icon"><i class="bi bi-search"></i></div>
              <div class="settings-accordion-info">
                <h4 class="settings-accordion-title">${this.t("OmniSearch Engine & Configuration")}</h4>
                <span class="settings-accordion-subtitle">${this.t("Instant universal search, sub-10ms targets, and result caps")}</span>
              </div>
            </div>
            <div class="settings-accordion-actions">
              <span class="pa-badge pa-badge-connected" style="font-size: calc(var(--os-text-base) * 0.714);">
                <span></span>&lt; 10ms ${this.t("Target")}
              </span>
              <label class="settings-switch" title="${this.t("Enable/Disable OmniSearch")}">
                <input type="checkbox" id="omnisearch-master-toggle" ${this.omniConfig.enabled !== false ? "checked" : ""}>
                <span></span>
              </label>
              <i class="bi bi-chevron-down settings-accordion-chevron"></i>
            </div>
          </div>
          <div class="settings-accordion-body">
            <div class="settings-row" style="padding: 10px 16px; align-items: center; justify-content: space-between;">
              <div class="row-info" style="display: flex; flex-direction: column;">
                <span class="row-label" style="font-weight: 600; font-size: var(--os-text-sm);">${this.t("Search History")}</span>
                <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${this.t("Save recent queries locally for quick autocomplete suggestions.")}</span>
              </div>
              <label class="settings-switch">
                <input type="checkbox" id="omnisearch-history-toggle" ${this.omniConfig.searchHistoryEnabled !== false ? "checked" : ""}>
                <span></span>
              </label>
            </div>

            <div class="settings-row" style="padding: 10px 16px; align-items: center; justify-content: space-between;">
              <div class="row-info" style="display: flex; flex-direction: column;">
                <span class="row-label" style="font-weight: 600; font-size: var(--os-text-sm);">${this.t("Maximum Search Results")}</span>
                <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${this.t("Maximum number of prioritized matches rendered across all categories.")}</span>
              </div>
              <select id="omnisearch-max-results" class="settings-select form-select" style="max-width: 140px;">
                <option value="10" ${this.omniConfig.maxResults === 10 ? "selected" : ""} data-i18n="10 results">10 results</option>
                <option value="20" ${(this.omniConfig.maxResults || 20) === 20 ? "selected" : ""} data-i18n="20 results">20 results</option>
                <option value="30" ${this.omniConfig.maxResults === 30 ? "selected" : ""} data-i18n="30 results">30 results</option>
                <option value="50" ${this.omniConfig.maxResults === 50 ? "selected" : ""} data-i18n="50 results">50 results</option>
              </select>
            </div>

            <div class="settings-row" style="padding: 10px 16px; align-items: center; justify-content: space-between;">
              <div class="row-info" style="display: flex; flex-direction: column;">
                <span class="row-label" style="font-weight: 600; font-size: var(--os-text-sm);">${this.t("Incremental Stream Updates")}</span>
                <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${this.t("Renders sub-10ms instant results first, streaming async providers without moving selection.")}</span>
              </div>
              <span class="badge bg-secondary-subtle text-secondary" style="font-size: var(--os-text-2xs); padding: 4px 8px; border-radius: var(--os-radius-sm);">${this.t("Enabled")}</span>
            </div>
          </div>
        </div>

        <!-- Accordion 2: Search Providers & Modules -->
        <div class="settings-accordion-group ${activeSection === 'search-providers' ? 'expanded' : ''}" data-section="search-providers">
          <div class="settings-accordion-header">
            <div class="settings-accordion-title-wrap">
              <div class="settings-accordion-icon"><i class="bi bi-sliders"></i></div>
              <div class="settings-accordion-info">
                <h4 class="settings-accordion-title">${this.t("Search Providers & Modules")}</h4>
                <span class="settings-accordion-subtitle">${this.t("Enable or disable individual indexers, arithmetic engine, and converters")}</span>
              </div>
            </div>
            <div class="settings-accordion-actions">
              <span id="active-providers-badge" class="pa-badge pa-badge-connected" style="font-size: calc(var(--os-text-base) * 0.714);">
                <span></span>${activeProvidersCount} / ${this.providers.length} ${this.t("Active")}
              </span>
              <i class="bi bi-chevron-down settings-accordion-chevron"></i>
            </div>
          </div>
          <div class="settings-accordion-body">
            <p style="font-size: var(--os-text-sm); color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 0 0 12px 0;">
              ${this.t("Control which services, system entities, and offline calculators are invoked during query dispatch.")}
            </p>
            <div class="providers-list" style="display: flex; flex-direction: column; gap: 8px;">
              ${this.providers.map(p => this.renderProviderRow(p)).join("")}
            </div>
          </div>
        </div>

        <!-- Accordion 3: Launcher Application Visibility -->
        <div class="settings-accordion-group ${activeSection === 'launcher-visibility' ? 'expanded' : ''}" data-section="launcher-visibility">
          <div class="settings-accordion-header">
            <div class="settings-accordion-title-wrap">
              <div class="settings-accordion-icon"><i class="bi bi-grid-3x3-gap-fill"></i></div>
              <div class="settings-accordion-info">
                <h4 class="settings-accordion-title">${this.t("Launcher Application Visibility")}</h4>
                <span class="settings-accordion-subtitle">${this.t("Control which installed applications are displayed in the desktop launcher grid")}</span>
              </div>
            </div>
            <div class="settings-accordion-actions">
              <span id="app-visibility-badge" class="pa-badge pa-badge-connected" style="font-size: calc(var(--os-text-base) * 0.714);">
                <span></span>${visibleCount} / ${totalApps} ${this.t("Shown")}
              </span>
              <i class="bi bi-chevron-down settings-accordion-chevron"></i>
            </div>
          </div>
          <div class="settings-accordion-body">
            <div style="margin-bottom: 12px; display: flex; flex-direction: column; gap: 8px;">
              <p data-i18n="Control which applications are displayed in the desktop launcher. Uncheck a switch to hide the application." style="color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-sm); margin: 0;">
                ${this.t("Control which applications are displayed in the desktop launcher. Uncheck a switch to hide the application.")}
              </p>
              <div class="settings-input-wrap" style="position: relative; max-width: 320px;">
                <input type="text" id="app-visibility-search" class="settings-input theme-input" placeholder="${this.t("Filter applications...")}" style="width: 100%; padding-inline-start: 32px; font-size: var(--os-text-xs); height: 34px;">
                <i class="bi bi-search" style="position: absolute; left: 10px; top: 9px; font-size: var(--os-text-sm); opacity: 0.5;"></i>
              </div>
            </div>

            <div id="app-groups-container" style="display: flex; flex-direction: column; gap: 14px;">
              ${this.renderAppGroup("Applications", userApps)}
              ${this.renderAppGroup("Android Applications", androidApps)}
              ${this.renderAppGroup("Windows Applications", windowsApps)}
              ${this.renderAppGroup("System Applications", systemApps)}
            </div>
          </div>
        </div>

        <!-- Accordion 4: Shortcuts & Launch Interactions -->
        <div class="settings-accordion-group" data-section="launcher-shortcuts">
          <div class="settings-accordion-header">
            <div class="settings-accordion-title-wrap">
              <div class="settings-accordion-icon"><i class="bi bi-keyboard"></i></div>
              <div class="settings-accordion-info">
                <h4 class="settings-accordion-title">${this.t("Shortcuts & Launch Interactions")}</h4>
                <span class="settings-accordion-subtitle">${this.t("Key bindings, action triggers, and administrative elevation")}</span>
              </div>
            </div>
            <div class="settings-accordion-actions">
              <span class="pa-badge" style="font-size: calc(var(--os-text-base) * 0.714); background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);">
                <span></span>${this.t("Keyboard")}
              </span>
              <i class="bi bi-chevron-down settings-accordion-chevron"></i>
            </div>
          </div>
          <div class="settings-accordion-body">
            <div class="settings-row" style="padding: 10px 16px; align-items: center; justify-content: space-between;">
              <div class="row-info" style="display: flex; flex-direction: column;">
                <span class="row-label" style="font-weight: 600; font-size: var(--os-text-sm);">${this.t("Super / Windows Key")}</span>
                <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${this.t("Press Super to open the Universal Launcher instantly from any desktop workspace.")}</span>
              </div>
              <kbd style="padding: 4px 10px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, rgba(255,255,255,0.08)); border: 1px solid var(--os-border-color, rgba(255,255,255,0.15)); font-size: var(--os-text-xs); font-weight: 700;" data-i18n="Super">Super</kbd>
            </div>

            <div class="settings-row" style="padding: 10px 16px; align-items: center; justify-content: space-between;">
              <div class="row-info" style="display: flex; flex-direction: column;">
                <span class="row-label" style="font-weight: 600; font-size: var(--os-text-sm);">${this.t("Arrow Keys & Tab Navigation")}</span>
                <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${this.t("Arrow Down/Up cycles through ranked results; Tab opens the secondary action menu.")}</span>
              </div>
              <div style="display: flex; gap: 4px;">
                <kbd style="padding: 4px 8px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, rgba(255,255,255,0.08)); border: 1px solid var(--os-border-color, rgba(255,255,255,0.15)); font-size: var(--os-text-xs);">↑</kbd>
                <kbd style="padding: 4px 8px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, rgba(255,255,255,0.08)); border: 1px solid var(--os-border-color, rgba(255,255,255,0.15)); font-size: var(--os-text-xs);">↓</kbd>
                <kbd style="padding: 4px 8px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, rgba(255,255,255,0.08)); border: 1px solid var(--os-border-color, rgba(255,255,255,0.15)); font-size: var(--os-text-xs);" data-i18n="Tab">Tab</kbd>
              </div>
            </div>

            <div class="settings-row" style="padding: 10px 16px; align-items: center; justify-content: space-between;">
              <div class="row-info" style="display: flex; flex-direction: column;">
                <span class="row-label" style="font-weight: 600; font-size: var(--os-text-sm);">${this.t("Primary Action / Launch")}</span>
                <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${this.t("Pressing Enter launches the top-ranked item or selected secondary action.")}</span>
              </div>
              <kbd style="padding: 4px 10px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, rgba(255,255,255,0.08)); border: 1px solid var(--os-border-color, rgba(255,255,255,0.15)); font-size: var(--os-text-xs); font-weight: 700;" data-i18n="Enter ↵">Enter ↵</kbd>
            </div>

            <div class="settings-row" style="padding: 10px 16px; align-items: center; justify-content: space-between;">
              <div class="row-info" style="display: flex; flex-direction: column;">
                <span class="row-label" style="font-weight: 600; font-size: var(--os-text-sm);">${this.t("Administrator Elevation")}</span>
                <span class="row-desc" style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${this.t("Right-click an application or press Shift+Enter to launch with administrator elevation.")}</span>
              </div>
              <kbd style="padding: 4px 10px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, rgba(255,255,255,0.08)); border: 1px solid var(--os-border-color, rgba(255,255,255,0.15)); font-size: var(--os-text-xs); font-weight: 700;" data-i18n="Shift + ↵">Shift + ↵</kbd>
            </div>
          </div>
        </div>

      </div>
    `;
  }

  renderProviderRow(provider) {
    const isEnabled = this.omniConfig.providers?.[provider.id]?.enabled ?? provider.defaultEnabled ?? provider.enabled ?? true;
    const iconClass = provider.icon?.startsWith("bi ") ? provider.icon : `bi ${provider.icon || "bi-search"}`;

    return `
      <div class="settings-row provider-row" style="padding: 10px 16px; display: flex; align-items: center; justify-content: space-between; border-radius: var(--os-radius-sm); background: var(--os-surface-1, rgba(255, 255, 255, 0.03));">
        <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
          <div style="width: 32px; height: 32px; display: grid; place-items: center; border-radius: var(--os-radius-sm); background: var(--os-surface-2, rgba(255, 255, 255, 0.06)); color: var(--os-accent, #6366f1); flex-shrink: 0; font-size: var(--os-text-md);">
            <i class="${this.shell.escapeHtml(iconClass)}"></i>
          </div>
          <div style="min-width: 0; flex: 1;">
            <div style="font-weight: 600; font-size: var(--os-text-sm); color: var(--os-text-primary, #ffffff);">${this.shell.escapeHtml(this.t(provider.label))}</div>
            <div style="font-size: var(--os-text-2xs); color: var(--os-text-secondary, rgba(255, 255, 255, 0.5)); font-family: var(--app-font-terminal);">${this.shell.escapeHtml(provider.id)}</div>
          </div>
        </div>
        <label class="settings-switch">
          <input class="provider-toggle" type="checkbox" data-id="${this.shell.escapeHtml(provider.id)}" ${isEnabled ? "checked" : ""}>
          <span></span>
        </label>
      </div>
    `;
  }

  renderAppRow(app) {
    const isVisible = !this.hiddenApps.includes(app.id);
    const isBootstrapIcon = app.icon && app.icon.startsWith("bi-");
    const iconHtml = isBootstrapIcon
      ? `<i class="bi ${escapeHtml(app.icon)}" style="font-size: calc(var(--os-text-base) * 1.429); color: var(--os-accent, var(--bs-primary));"></i>`
      : (() => {
          const iconSrc = (app.icon && (app.icon.startsWith("/") || app.icon.startsWith("data:")))
            ? app.icon 
            : `/assets/icons?name=${encodeURIComponent(app.icon || "app")}`;
          return `<img src="${escapeHtml(iconSrc)}" data-img-fallback="icon" style="width: 24px; height: 24px; object-fit: contain;" />`;
        })();

    return `
      <div class="settings-row app-visibility-row" data-app-name="${this.shell.escapeHtml((app.name || "").toLowerCase())}" data-app-id="${this.shell.escapeHtml((app.id || "").toLowerCase())}" style="padding: 10px 16px; align-items: center; justify-content: space-between;">
        <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
          <div style="width: 32px; height: 32px; display: grid; place-items: center; border-radius: var(--os-radius-sm); background: var(--os-surface-1, var(--bs-secondary-bg)); overflow: hidden; flex-shrink: 0;">
            ${iconHtml}
          </div>
          <div style="min-width: 0; flex: 1;">
            <div style="font-weight: 600; font-size: var(--os-text-sm); color: var(--os-text-primary, var(--bs-heading-color));">${this.shell.escapeHtml(app.name)}</div>
            <div style="font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color)); font-family: var(--app-font-terminal); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${this.shell.escapeHtml(app.id)}</div>
          </div>
        </div>
        <label class="settings-switch">
          <input class="app-visibility-toggle" type="checkbox" data-id="${this.shell.escapeHtml(app.id)}" ${isVisible ? "checked" : ""}>
          <span></span>
        </label>
      </div>
    `;
  }

  renderAppGroup(title, apps) {
    if (!apps || apps.length === 0) return "";
    return `
      <div class="settings-group glass app-category-group" style="display: flex; flex-direction: column; gap: 8px;">
        <h5 class="group-title" data-i18n="${title}" style="font-size: var(--os-text-sm); font-weight: 700; margin-bottom: 2px; border-bottom: 1px solid var(--os-border-color, var(--bs-border-color-translucent)); padding-bottom: 4px;">${this.shell.t(title)} (${apps.length})</h5>
        <div class="app-group-list" style="display: flex; flex-direction: column; gap: 6px;">
          ${apps.map(a => this.renderAppRow(a)).join("")}
        </div>
      </div>
    `;
  }

  async bindEvents(shell, container) {
    // 1. Accordion expansion toggle
    container.querySelectorAll(".settings-accordion-header").forEach(header => {
      header.onclick = (e) => {
        if (e.target.closest(".settings-switch") || e.target.closest("a") || e.target.closest("button") || e.target.closest("input") || e.target.closest("select")) return;
        const group = header.closest(".settings-accordion-group");
        group?.classList.toggle("expanded");
      };
    });

    // 2. OmniSearch Master Toggle
    const masterToggle = container.querySelector("#omnisearch-master-toggle");
    if (masterToggle) {
      masterToggle.addEventListener("change", async () => {
        this.omniConfig.enabled = masterToggle.checked;
        await this.saveOmniConfig(shell);
      });
    }

    // 3. Search History Toggle
    const historyToggle = container.querySelector("#omnisearch-history-toggle");
    if (historyToggle) {
      historyToggle.addEventListener("change", async () => {
        this.omniConfig.searchHistoryEnabled = historyToggle.checked;
        await this.saveOmniConfig(shell);
      });
    }

    // 4. Max Results Select
    const maxResultsSelect = container.querySelector("#omnisearch-max-results");
    if (maxResultsSelect) {
      maxResultsSelect.addEventListener("change", async () => {
        this.omniConfig.maxResults = parseInt(maxResultsSelect.value, 10) || 20;
        await this.saveOmniConfig(shell);
      });
    }

    // 5. Provider Toggles
    container.querySelectorAll(".provider-toggle").forEach(toggle => {
      toggle.addEventListener("change", async (e) => {
        const providerId = e.target.dataset.id;
        const isEnabled = e.target.checked;

        if (!this.omniConfig.providers) this.omniConfig.providers = {};
        this.omniConfig.providers[providerId] = {
          ...(this.omniConfig.providers[providerId] || {}),
          enabled: isEnabled
        };

        await this.saveOmniConfig(shell);

        // Update active providers badge count
        const activeCount = this.providers.filter(p => {
          return this.omniConfig.providers?.[p.id]?.enabled ?? p.defaultEnabled ?? p.enabled ?? true;
        }).length;
        const badge = container.querySelector("#active-providers-badge");
        if (badge) {
          badge.innerHTML = `<span></span>${activeCount} / ${this.providers.length} ${this.t("Active")}`;
        }
      });
    });

    // 6. App Visibility Filter Input
    const filterInput = container.querySelector("#app-visibility-search");
    if (filterInput) {
      filterInput.addEventListener("input", (e) => {
        const q = (e.target.value || "").toLowerCase().trim();
        container.querySelectorAll(".app-visibility-row").forEach(row => {
          const name = row.dataset.appName || "";
          const id = row.dataset.appId || "";
          const matches = !q || name.includes(q) || id.includes(q);
          row.style.display = matches ? "flex" : "none";
        });
        container.querySelectorAll(".app-category-group").forEach(group => {
          const visibleRows = group.querySelectorAll(".app-visibility-row:not([style*='display: none'])");
          group.style.display = visibleRows.length > 0 ? "flex" : "none";
        });
      });
    }

    // 7. App Visibility Toggles
    container.querySelectorAll(".app-visibility-toggle").forEach(toggle => {
      toggle.onchange = async () => {
        const appId = toggle.dataset.id;
        const visible = toggle.checked;
        toggle.disabled = true;
        try {
          await shell.rpc("DesktopAppRegistryRpc.toggleAppVisibility", { appId, visible });
          if (visible) {
            const idx = this.hiddenApps.indexOf(appId);
            if (idx >= 0) this.hiddenApps.splice(idx, 1);
          } else {
            if (!this.hiddenApps.includes(appId)) this.hiddenApps.push(appId);
          }
          const badge = container.querySelector("#app-visibility-badge");
          if (badge) {
            const shown = Math.max(0, this.allApps.length - this.hiddenApps.length);
            badge.innerHTML = `<span></span>${shown} / ${this.allApps.length} ${this.t("Shown")}`;
          }
        } catch (err) {
          this.log.error("Failed to toggle app visibility:", err);
          toggle.checked = !visible;
        } finally {
          toggle.disabled = false;
        }
      };
    });
  }

  async saveOmniConfig(shell) {
    try {
      await shell.rpc("OSConfigurationRpc.saveSettings", {
        name: "omnisearch",
        settings: this.omniConfig
      });
      this.log.info("Saved OmniSearch configuration:", this.omniConfig);
    } catch (err) {
      this.log.error("Failed to save OmniSearch settings:", err);
    }
  }

  async save(shell) {
    return true;
  }
}

