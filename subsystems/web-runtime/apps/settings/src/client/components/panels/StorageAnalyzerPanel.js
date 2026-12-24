import { escapeHtml } from "@appmage/app-sdk";
export default class StorageAnalyzerPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("StorageAnalyzerPanel") : (window.Logger ? new window.Logger("StorageAnalyzerPanel") : console));
  }

  static id = "storage-analyzer";
  static label = "Storage & Space Analyzer";
  static icon = "bi bi-pie-chart-fill";
  static position = 137;
  static adminOnly = false;
  static immediate = true;

  constructor() {
    this.storageData = null;
    this.analysisData = null;
    this.activeScope = "pool";
    this.shell = null;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  formatBytes(bytes) {
    if (!bytes || bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
  }

  async render(shell, container) {
    this.shell = shell;
    try {
      this.storageData = await shell.rpc("DiskRpc.getStorageCategories");
    } catch (err) {
      this.log.warn("Failed to fetch storage categories:", err);
      this.storageData = null;
      container.textContent = shell.t("Analysis error");
      return;
    }

    this.caches = await shell.rpc("DiskRpc.getCaches").catch((err) => {
      this.log.warn("Failed to fetch cache sizes:", err);
      return null;
    });

    await this.loadKept(shell);

    const data = this.storageData || {};
    const total = data.totalBytes || 1;
    const free = data.freeBytes || 0;
    const cats = data.categories || {};

    const allocated = Object.values(cats).reduce((sum, bytes) => sum + bytes, 0);
    const scale = Math.max(total, allocated * total / Math.max(1, data.usedBytes));
    const pctSystem = ((cats.system || 0) / scale) * 100;
    const pctApps = ((cats.apps || 0) / scale) * 100;
    const pctUser = ((cats.userFiles || 0) / scale) * 100;
    const pctSubs = ((cats.subsystems || 0) / scale) * 100;
    const pctLogs = ((cats.logs || 0) / scale) * 100;
    const pctCache = ((cats.caches || 0) / scale) * 100;
    const pctFree = (free / total) * 100;

    const usedPct = Math.round(100 - pctFree);
    const poolDeviceCount = data.deviceCount || 1;

    container.innerHTML = `
      <style>
        .storage-bar-container {
          height: 18px;
          border-radius: var(--os-radius-sm);
          overflow: hidden;
          display: flex;
          background: var(--os-surface-2, rgba(255, 255, 255, 0.08));
          box-shadow: inset 0 1px 3px rgba(0,0,0,0.3);
        }
        .storage-bar-seg {
          height: 100%;
          transition: width var(--os-motion-duration-slow) var(--os-motion-easing-standard);
        }
        .storage-bar-seg.system { background: #3b82f6; }
        .storage-bar-seg.apps { background: #8b5cf6; }
        .storage-bar-seg.user { background: var(--os-success); }
        .storage-bar-seg.subs { background: var(--os-warning); }
        .storage-bar-seg.logs { background: var(--os-danger); }
        .storage-bar-seg.cache { background: #ec4899; }
        .storage-bar-seg.free { background: transparent; }

        .storage-cat-badge {
          display: inline-block;
          width: 10px;
          height: 10px;
          border-radius: 50%;
          margin-inline-end: 6px;
        }

        .scope-pill {
          padding: 6px 14px;
          border-radius: var(--os-radius-lg);
          font-size: var(--os-text-xs, 12px);
          font-weight: 600;
          cursor: pointer;
          background: var(--os-surface-2, rgba(255, 255, 255, 0.08));
          border: 1px solid var(--os-border-color, transparent);
          color: var(--os-text-secondary, var(--bs-secondary-color));
          transition: all var(--os-motion-duration-base);
        }
        .scope-pill:hover {
          background: var(--os-surface-3, rgba(255, 255, 255, 0.15));
          color: var(--os-text-primary, #ffffff);
        }
        .scope-pill.active {
          background: var(--os-accent, var(--bs-primary));
          color: #ffffff;
          border-color: transparent;
        }
      </style>

      <section class="settings-device-panel" data-testid="storage-analyzer-panel">
        <header class="settings-device-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <div>
            <h2 data-i18n="Storage & Space Analyzer" style="margin:0; font-size:var(--os-text-xl, 20px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
              ${shell.t("Storage & Space Analyzer")}
            </h2>
            <p data-i18n="Storage space breakdown, category allocations, directory analyzer, and space cleanup tools." style="margin:6px 0 0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));">
              ${shell.t("Storage space breakdown, category allocations, directory analyzer, and space cleanup tools.")}
            </p>
          </div>
          <button class="settings-btn" id="btn-refresh-storage" title="${shell.t("Refresh storage metrics")}" style="display:flex; align-items:center; gap:8px; font-size:var(--os-text-sm, 13px); height:36px; padding:0 14px;">
            <i class="bi bi-arrow-repeat"></i> <span data-i18n="Refresh">${shell.t("Refresh")}</span>
          </button>
        </header>

        <!-- 1. Hero Storage Stacked Bar -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; margin-bottom:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div style="display:flex; align-items:center; gap:10px;">
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Storage Pool Capacity">
                ${shell.t("Storage Pool Capacity")}
              </h3>
              ${poolDeviceCount > 1 ? `
                <span class="badge bg-primary" style="font-size:var(--os-text-2xs);" data-i18n="${escapeHtml(poolDeviceCount)} Drives Pooled">
                  <i class="bi bi-hdd-stack-fill"></i> ${escapeHtml(poolDeviceCount)} ${shell.t("Drives Pooled")}
                </span>
              ` : `
                <span class="badge bg-secondary" style="font-size:var(--os-text-2xs);" data-i18n="Single Drive Pool">
                  <i class="bi bi-device-hdd"></i> ${shell.t("Single Drive Pool")}
                </span>
              `}
            </div>

            <span style="font-size:var(--os-text-base, 14px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
              ${this.formatBytes(data.usedBytes)} / ${this.formatBytes(total)} (${usedPct}% used)
            </span>
          </div>

          <!-- Stacked Bar -->
          <div class="storage-bar-container">
            <div class="storage-bar-seg system" style="width:${pctSystem}%;" title="${shell.t("Other")}: ${this.formatBytes(cats.system)}"></div>
            <div class="storage-bar-seg apps" style="width:${pctApps}%;" title="${shell.t("Applications & Flatpaks")}: ${this.formatBytes(cats.apps)}"></div>
            <div class="storage-bar-seg user" style="width:${pctUser}%;" title="${shell.t("User Data & Home")}: ${this.formatBytes(cats.userFiles)}"></div>
            <div class="storage-bar-seg subs" style="width:${pctSubs}%;" title="${shell.t("Containers and Boxes")}: ${this.formatBytes(cats.subsystems)}"></div>
            <div class="storage-bar-seg logs" style="width:${pctLogs}%;" title="${shell.t("System Logs")}: ${this.formatBytes(cats.logs)}"></div>
            <div class="storage-bar-seg cache" style="width:${pctCache}%;" title="${shell.t("Caches & Temporary")}: ${this.formatBytes(cats.caches)}"></div>
            <div class="storage-bar-seg free" style="width:${pctFree}%;" title="${shell.t("Free Space")}: ${this.formatBytes(free)}"></div>
          </div>

          <!-- Legend Grid -->
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px; font-size:var(--os-text-xs, 12px); margin-top:4px;">
            <div style="display:flex; align-items:center;">
              <span class="storage-cat-badge" style="background:#3b82f6;"></span>
              <span><span data-i18n="Other">${shell.t("Other")}</span>: <strong>${this.formatBytes(cats.system)}</strong></span>
            </div>
            <div style="display:flex; align-items:center;">
              <span class="storage-cat-badge" style="background:#8b5cf6;"></span>
              <span><span data-i18n="Applications & Flatpaks">${shell.t("Applications & Flatpaks")}</span>: <strong>${this.formatBytes(cats.apps)}</strong></span>
            </div>
            <div style="display:flex; align-items:center;">
              <span class="storage-cat-badge" style="background:var(--os-success);"></span>
              <span><span data-i18n="User Data & Home">${shell.t("User Data & Home")}</span>: <strong>${this.formatBytes(cats.userFiles)}</strong></span>
            </div>
            <div style="display:flex; align-items:center;">
              <span class="storage-cat-badge" style="background:var(--os-warning);"></span>
              <span><span data-i18n="Containers and Boxes">${shell.t("Containers and Boxes")}</span>: <strong>${this.formatBytes(cats.subsystems)}</strong></span>
            </div>
            <div style="display:flex; align-items:center;">
              <span class="storage-cat-badge" style="background:var(--os-danger);"></span>
              <span><span data-i18n="System Logs">${shell.t("System Logs")}</span>: <strong>${this.formatBytes(cats.logs)}</strong></span>
            </div>
            <div style="display:flex; align-items:center;">
              <span class="storage-cat-badge" style="background:#ec4899;"></span>
              <span><span data-i18n="Caches & Temporary">${shell.t("Caches & Temporary")}</span>: <strong>${this.formatBytes(cats.caches)}</strong></span>
            </div>
            <div style="display:flex; align-items:center;">
              <span class="storage-cat-badge" style="background:var(--os-surface-3, #64748b);"></span>
              <span><span data-i18n="Free Space">${shell.t("Free Space")}</span>: <strong>${this.formatBytes(free)}</strong></span>
            </div>
          </div>
        </div>

        <!-- 2. Free Up Storage Space / Clean Up Tools -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; margin-bottom:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
                <i class="bi bi-stars text-warning"></i> <span data-i18n="Free Up Storage Space">${shell.t("Free Up Storage Space")}</span>
              </h3>
              <span data-i18n="Reclaim storage by clearing app caches, old system logs and the Trash." style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:3px;">
                ${shell.t("Reclaim storage by clearing app caches, old system logs and the Trash.")}
              </span>
            </div>

            <button type="button" class="settings-btn settings-btn-primary" id="btn-clean-all" style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-sm, 13px); height:34px; padding:0 14px;">
              <i class="bi bi-trash3-fill"></i> <span data-i18n="Clean Storage Now">${shell.t("Clean Storage Now")}</span>
            </button>
          </div>

          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:12px;">
            <div style="padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center;">
              <div>
                <strong style="font-size:var(--os-text-sm, 13px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Application Caches">${shell.t("Application Caches")}</strong>
                <span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Caches of apps that are not open">${shell.t("Caches of apps that are not open")}</span>
              </div>
              <button class="settings-btn btn-clean-target" data-target="caches" style="font-size:var(--os-text-xs, 11px); height:28px; padding:0 10px;" data-i18n="Clear">${shell.t("Clear")}</button>
            </div>

            <div style="padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center;">
              <div>
                <strong style="font-size:var(--os-text-sm, 13px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Archived System Logs">${shell.t("Archived System Logs")}</strong>
                <span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Old logs & diagnostic records">${shell.t("Old logs & diagnostic records")}</span>
              </div>
              <button class="settings-btn btn-clean-target" data-target="logs" style="font-size:var(--os-text-xs, 11px); height:28px; padding:0 10px;" data-i18n="Vacuum">${shell.t("Vacuum")}</button>
            </div>

            <div style="padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center;">
              <div>
                <strong style="font-size:var(--os-text-sm, 13px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Trash">${shell.t("Trash")}</strong>
                <span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Files you deleted, waiting in the Trash">${shell.t("Files you deleted, waiting in the Trash")}</span>
              </div>
              <button class="settings-btn btn-clean-target" data-target="trash" style="font-size:var(--os-text-xs, 11px); height:28px; padding:0 10px;" data-i18n="Empty">${shell.t("Empty")}</button>
            </div>
          </div>
        </div>

        <!-- Caches, per app and per account (the OS never trims a cache; clearing one is the person's choice) -->
        <div class="settings-group glass" id="storage-caches" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:12px; margin-bottom:20px;">
          <div>
            <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
              <i class="bi bi-archive"></i> <span data-i18n="Caches">${shell.t("Caches")}</span>
            </h3>
            <span style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:3px;" data-i18n="Apps keep caches to start and load faster. Clearing one frees space; the app builds it again as you use it.">${shell.t("Apps keep caches to start and load faster. Clearing one frees space; the app builds it again as you use it.")}</span>
          </div>
          <div id="storage-caches-body">${this.renderCaches(shell)}</div>
        </div>

        <!-- 3. Interactive Space Analyzer Tool -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
                <i class="bi bi-folder2-open text-primary"></i> <span data-i18n="Interactive Space Analyzer">${shell.t("Interactive Space Analyzer")}</span>
              </h3>
              <span data-i18n="Scan and drill down into storage areas to identify large files and folders." style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:3px;">
                ${shell.t("Scan and drill down into storage areas to identify large files and folders.")}
              </span>
            </div>

            <button type="button" class="settings-btn settings-btn-primary" id="btn-run-space-analysis" style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-sm, 13px); height:34px; padding:0 14px;">
              <i class="bi bi-search"></i> <span data-i18n="Analyze Storage">${shell.t("Analyze Storage")}</span>
            </button>
          </div>

          <!-- Scope Selection Pills -->
          <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center;">
            <span style="font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color)); font-weight:600; margin-inline-end:4px;" data-i18n="Scan Target:">${shell.t("Scan Target:")}</span>
            <button type="button" class="scope-pill ${this.activeScope === "pool" ? "active" : ""}" data-scope="pool" data-i18n="Whole Storage Pool">${shell.t("Whole Storage Pool")}</button>
            <button type="button" class="scope-pill ${this.activeScope === "home" ? "active" : ""}" data-scope="home" data-i18n="Home Directory">${shell.t("Home Directory")}</button>
            <button type="button" class="scope-pill ${this.activeScope === "apps" ? "active" : ""}" data-scope="apps" data-i18n="Applications & Flatpaks">${shell.t("Applications & Flatpaks")}</button>
            <button type="button" class="scope-pill ${this.activeScope === "subsystems" ? "active" : ""}" data-scope="subsystems" data-i18n="Containers and Boxes">${shell.t("Containers and Boxes")}</button>
            <button type="button" class="scope-pill ${this.activeScope === "logs" ? "active" : ""}" data-scope="logs" data-i18n="System Logs">${shell.t("System Logs")}</button>
          </div>

          <div id="storage-analysis-results-container">
            <div style="padding:24px; text-align:center; color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-sm, 13px);">
              <i class="bi bi-pie-chart" style="font-size:calc(var(--os-text-base) * 2.286); display:block; margin-bottom:8px; opacity:0.6;"></i>
              <span data-i18n="Select a scan target and click 'Analyze Storage' to inspect space consumers.">${shell.t("Select a scan target and click 'Analyze Storage' to inspect space consumers.")}</span>
            </div>
          </div>
        </div>
      </section>
    `;
  }

  renderAnalysisResults(shell, container, data) {
    const listEl = container.querySelector("#storage-analysis-results-container");
    if (!listEl) return;

    const items = data?.items || [];
    const totalSize = data?.totalSize || 1;

    if (items.length === 0) {
      listEl.innerHTML = `
        <div style="padding:24px; text-align:center; color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-sm, 13px);">
          <span data-i18n="No files found in selected directory.">${shell.t("No files found in selected directory.")}</span>
        </div>
      `;
      return;
    }

    listEl.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:8px;">
        <div style="font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom:4px;">
          <span data-i18n="Target Path">${shell.t("Target Path")}</span>: <code>${shell.escapeHtml(data.targetPath)}</code> (${this.formatBytes(data.totalSize)} <span data-i18n="total">${shell.t("total")}</span>)
        </div>
        ${items.map(item => {
          const itemPct = Math.min(100, Math.max(0, (item.sizeBytes / totalSize) * 100));
          return `
            <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); border:1px solid var(--os-border-color, transparent);">
              <div style="display:flex; align-items:center; gap:12px; flex:1; min-width:0; margin-inline-end:16px;">
                <i class="bi ${item.isDirectory ? "bi-folder-fill text-warning" : "bi-file-earmark-text text-info"}" style="font-size:var(--os-text-lg);"></i>
                <div style="flex:1; min-width:0;">
                  <strong style="font-size:var(--os-text-sm, 13px); display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:var(--os-text-primary, var(--bs-heading-color));">
                    ${shell.escapeHtml(item.name)}
                  </strong>
                  <div style="display:flex; align-items:center; gap:8px; margin-top:3px;">
                    <div style="flex:1; max-width:140px; height:4px; background:var(--os-surface-2, rgba(255,255,255,0.1)); border-radius:2px; overflow:hidden;">
                      <div style="width:${itemPct}%; height:100%; background:var(--os-accent, var(--bs-primary));"></div>
                    </div>
                    <span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));">${itemPct > 0 && itemPct < 1 ? "&lt;1" : Math.round(itemPct)}%</span>
                  </div>
                </div>
              </div>

              <div style="display:flex; align-items:center; gap:12px;">
                <span style="font-size:var(--os-text-sm, 13px); font-weight:600; color:var(--os-text-primary, var(--bs-heading-color));">
                  ${this.formatBytes(item.sizeBytes)}
                </span>
                <button type="button" class="settings-btn btn-open-folder" data-path="${shell.escapeHtml(item.path)}" title="${shell.t("Open in File Manager")}" style="padding:4px 8px; font-size:var(--os-text-xs, 12px); height:28px;">
                  <i class="bi bi-box-arrow-up-right"></i>
                </button>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `;

    listEl.querySelectorAll(".btn-open-folder").forEach(btn => {
      btn.addEventListener("click", () => {
        const p = btn.dataset.path;
        shell.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.FileManager", path: p }).catch(() => {});
      });
    });
  }

  cacheReason(shell, item) {
    if (item.reason === "in-use") return shell.t("In use by the desktop");
    if (item.reason === "app-running") return shell.t("Close the app to clear it");
    return "";
  }

  renderCaches(shell) {
    const own = this.caches?.own;
    if (!own) {
      return `<span style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Cache sizes are not available right now.">${shell.t("Cache sizes are not available right now.")}</span>`;
    }
    const row = (title, size, action) => `
      <div class="storage-cache-row" style="padding:10px 14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center; gap:12px;">
        <div style="min-width:0;">
          <strong style="font-size:var(--os-text-sm, 13px); display:block; color:var(--os-text-primary, var(--bs-heading-color)); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${title}</strong>
          <span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));">${size === null ? shell.t("Measuring size…") : this.formatBytes(size)}</span>
        </div>
        ${action}
      </div>`;
    const ownRows = own.items.filter(item => item.sizeBytes > 0).map(item => row(
      shell.escapeHtml(shell.t(item.label)), item.sizeBytes,
      item.clearable
        ? `<button type="button" class="settings-btn btn-clear-cache" data-key="${shell.escapeHtml(item.key)}" style="font-size:var(--os-text-xs, 11px); height:28px; padding:0 10px;">${shell.t("Clear cache")}</button>`
        : `<span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color)); text-align:end;">${this.cacheReason(shell, item)}</span>`
    )).join("");
    const others = (this.caches.accounts || []).filter(a => a.uid !== this.caches.uid && a.uid >= 1000 && a.cacheBytes > 0);
    const otherRows = others.map(account => row(
      shell.escapeHtml(account.name || String(account.uid)), account.cacheBytes,
      account.active
        ? `<span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color)); text-align:end;">${shell.t("Signed in: they can clear it themselves")}</span>`
        : `<button type="button" class="settings-btn btn-clear-account-cache" data-human-only data-uid="${Number(account.uid)}" style="font-size:var(--os-text-xs, 11px); height:28px; padding:0 10px;">${shell.t("Clear cache")}</button>`
    )).join("");
    const keptRows = (this.kept || []).map(entry => row(
      `${entry.username ? shell.t("{username} (deleted account)", { username: shell.escapeHtml(entry.username) }) : shell.t("A deleted account")} · ${shell.escapeHtml(this.keptDate(entry.createdAt))}`,
      entry.bytes,
      !this.canEraseKept && !entry.erasing ? "" : entry.erasing && !entry.failed
        ? `<span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color)); text-align:end;">${shell.t("Being erased")}</span>`
        : `${entry.failed ? `<span style="font-size:var(--os-text-xs, 11px); color:var(--os-danger, var(--bs-danger)); text-align:end;">${shell.t("Erasing didn't finish")}</span>` : ""}${this.canEraseKept ? `<button type="button" class="settings-btn btn-erase-kept" data-human-only data-target="${shell.escapeHtml(entry.target)}" style="font-size:var(--os-text-xs, 11px); height:28px; padding:0 10px;">${entry.failed ? shell.t("Try again…") : shell.t("Erase…")}</button>` : ""}`
    )).join("");
    const heading = (text) => `<div style="font-size:var(--os-text-xs, 12px); font-weight:600; color:var(--os-text-secondary, var(--bs-secondary-color)); margin:6px 0 2px;">${text}</div>`;
    return `
      ${heading(`${shell.t("Your caches")} · ${this.formatBytes(own.totalBytes)}`)}
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:8px;">${ownRows || `<span style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("No caches yet.")}</span>`}</div>
      ${otherRows || keptRows ? `${heading(shell.t("Other people on this computer"))}<div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:8px;">${otherRows}${keptRows}</div>` : ""}
      ${keptRows ? `<span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Data of deleted accounts is never given to a new account, even one with the same name.")}</span>` : ""}
    `;
  }

  /** Data kept from deleted accounts (user-home-persistence.md, "When an account is deleted"). */
  async loadKept(shell) {
    const answer = await shell.rpc("DiskRpc.listKeptAccounts").catch((err) => {
      shell.log?.warn?.("storage.kept.unavailable", { error: err?.message });
      return null;
    });
    this.kept = answer?.accounts || [];
    this.canEraseKept = answer?.canErase === true;
  }

  keptDate(ms) {
    return new Date(ms).toLocaleDateString(globalThis.document?.documentElement?.lang || undefined, { dateStyle: "medium" });
  }

  async eraseKept(shell, target) {
    const entry = (this.kept || []).find(item => item.target === target);
    if (!entry) return;
    const sure = await shell.destructiveDialog(
      shell.t("The files, Boxes and app data kept from this deleted account are erased from this computer. This can't be undone."),
      { title: entry.username ? shell.t("Erase the data of {username}?", { username: entry.username }) : shell.t("Erase the data of a deleted account?"),
        humanOnly: true, labels: { primary: shell.t("Erase data"), secondary: shell.t("Cancel") } });
    if (!sure) return;
    try {
      const elevationToken = await shell.ensureElevated();
      const result = await shell.rpc("DiskRpc.eraseKeptAccount", { target }, { elevationToken });
      if (result?.data === "erased") shell.showStatus(shell.t("The data was erased."), "success");
      else shell.showStatus(shell.t("The data is still being erased. It stays in this list until it's gone."), "info");
    } catch (err) {
      shell.log?.warn?.("storage.kept.erase-failed", { error: err?.message });
      shell.showStatus(shell.t("The data could not be erased."), "error");
    }
  }

  async refreshCaches(shell, container) {
    [this.caches] = await Promise.all([shell.rpc("DiskRpc.getCaches").catch(() => null), this.loadKept(shell)]);
    const body = container.querySelector("#storage-caches-body");
    if (body) body.innerHTML = this.renderCaches(shell);
    this.bindCacheEvents(shell, container);
  }

  bindCacheEvents(shell, container) {
    const errorText = (err) => {
      const message = String(err?.message || "");
      if (message.includes("Close the app")) return shell.t("Close the app to clear it");
      if (message.includes("signed in")) return shell.t("Signed in: they can clear it themselves");
      return shell.t("The cache could not be cleared.");
    };
    container.querySelectorAll(".btn-clear-cache").forEach(btn => {
      btn.addEventListener("click", async () => {
        await shell.runPanelOperation({ button: btn, loadingText: "Clearing...", successText: "" }, async () => {
          try {
            const res = await shell.rpc("DiskRpc.clearCache", { key: btn.dataset.key });
            shell.showStatus(shell.t("Freed {size}", { size: this.formatBytes(res?.freedBytes || 0) }), "success");
          } catch (err) {
            shell.showStatus(errorText(err), "error");
          }
          await this.refreshCaches(shell, container);
        });
      });
    });
    container.querySelectorAll(".btn-erase-kept").forEach(btn => {
      btn.addEventListener("click", async () => {
        await shell.runPanelOperation({ button: btn, loadingText: "Erasing...", successText: "" }, async () => {
          await this.eraseKept(shell, btn.dataset.target);
          await this.refreshCaches(shell, container);
        });
      });
    });
    container.querySelectorAll(".btn-clear-account-cache").forEach(btn => {
      btn.addEventListener("click", async () => {
        await shell.runPanelOperation({ button: btn, loadingText: "Clearing...", successText: "" }, async () => {
          try {
            const elevationToken = await shell.ensureElevated();
            const res = await shell.rpc("DiskRpc.clearAccountCache", { uid: Number(btn.dataset.uid) }, { elevationToken });
            shell.showStatus(shell.t("Freed {size}", { size: this.formatBytes(res?.freedBytes || 0) }), "success");
          } catch (err) {
            shell.showStatus(errorText(err), "error");
          }
          await this.refreshCaches(shell, container);
        });
      });
    });
  }

  async bindEvents(shell, container) {
    this.bindCacheEvents(shell, container);
    container.querySelector("#btn-refresh-storage")?.addEventListener("click", async () => {
      await this.render(shell, container);
      await this.bindEvents(shell, container);
      shell.showStatus(shell.t("Storage metrics refreshed!"), "success");
    });

    container.querySelectorAll(".scope-pill").forEach(pill => {
      pill.addEventListener("click", () => {
        container.querySelectorAll(".scope-pill").forEach(p => p.classList.remove("active"));
        pill.classList.add("active");
        this.activeScope = pill.dataset.scope;
        container.querySelector("#btn-run-space-analysis")?.click();
      });
    });

    container.querySelector("#btn-run-space-analysis")?.addEventListener("click", async () => {
      const resultsContainer = container.querySelector("#storage-analysis-results-container");
      if (resultsContainer) {
        resultsContainer.innerHTML = `
          <div style="padding:24px; text-align:center; color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-sm, 13px);">
            <i class="bi bi-arrow-repeat spin text-primary" style="font-size:calc(var(--os-text-base) * 2.286); display:block; margin-bottom:8px;"></i>
            <span data-i18n="Analyzing storage space usage...">${shell.t("Analyzing storage space usage...")}</span>
          </div>
        `;
      }

      try {
        const res = await shell.rpc("DiskRpc.analyzeDirectory", { scope: this.activeScope });
        this.analysisData = res;
        this.renderAnalysisResults(shell, container, res);
      } catch (err) {
        shell.showStatus(`${shell.t("Analysis error")}: ${err.message}`, "error");
      }
    });

    // One-Click Clean Storage Actions
    const runClean = async (targets, btn) => {
      // Caches and old logs come back by themselves. The Trash holds the person's own files.
      if (targets.includes("trash") && !await shell.destructiveDialog(
        shell.t("Are you sure you want to permanently delete all items in the Trash? This cannot be undone."),
        { title: shell.t("Empty Trash"), labels: { primary: shell.t("Delete all"), secondary: shell.t("Cancel") } })) return;
      await shell.runPanelOperation({ button: btn, loadingText: shell.t("Cleaning..."), successText: shell.t("Storage cleaned successfully!") }, async () => {
        // Asks for the administrator when the panel is not unlocked yet (a null token always failed).
        const elevationToken = await shell.ensureElevated();
        const res = await shell.rpc("DiskRpc.cleanStorage", { targets }, { elevationToken });
        const freed = this.formatBytes(res?.freedBytes || 0);
        shell.showStatus(`${shell.t("Reclaimed")} ${freed} ${shell.t("of disk space!")}`, "success");
        setTimeout(async () => {
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        }, 1000);
      });
    };

    container.querySelector("#btn-clean-all")?.addEventListener("click", (e) => {
      runClean(["caches", "logs", "trash"], e.currentTarget);
    });

    container.querySelectorAll(".btn-clean-target").forEach(btn => {
      btn.addEventListener("click", () => {
        runClean([btn.dataset.target], btn);
      });
    });
  }

  async save() { return { success: true }; }
}
