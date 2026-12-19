import { positionOptions } from "./windowPositions.js";
import { fileTypes } from "@appmage/app-sdk";

const DEFAULT_CATEGORIES = [
  { label: "Web Browser", mime: "text/html", icon: "globe", defaultApp: "org.appmage.Browser", schemes: ["x-scheme-handler/http", "x-scheme-handler/https"] },
  { label: "Mail Client", mime: "x-scheme-handler/mailto", icon: "envelope-fill", defaultApp: "org.appmage.Mail", secondaryMimes: ["message/rfc822"] },
  { label: "Messaging & Chat", mime: "x-scheme-handler/whatsapp", icon: "chat-dots-fill", defaultApp: "org.appmage.Chat", schemes: ["x-scheme-handler/tg", "x-scheme-handler/signal"], secondaryMimes: ["text/x-chat"] },
  { label: "Calendar", mime: "text/calendar", icon: "calendar-event-fill", defaultApp: "org.appmage.Calendar", schemes: ["x-scheme-handler/webcal"], secondaryMimes: ["application/ics"] },
  { label: "Contacts", mime: "text/vcard", icon: "person-lines-fill", defaultApp: "org.appmage.Contacts", secondaryMimes: ["text/x-vcard"] },
  { label: "File Manager", mime: "inode/directory", icon: "folder-fill", defaultApp: "org.appmage.Files" },
  { label: "Text Editor", mime: "text/plain", icon: "file-earmark-text-fill", defaultApp: "org.appmage.TextEditor", secondaryMimes: ["text/markdown", "application/json"] },
  { label: "Image Viewer", mime: "image/png", icon: "file-earmark-image-fill", defaultApp: "org.appmage.Photos", secondaryMimes: ["image/jpeg", "image/webp", "image/gif", "image/svg+xml"] },
  { label: "Audio Player", mime: "audio/mpeg", icon: "file-earmark-music-fill", defaultApp: "org.appmage.Media", secondaryMimes: ["audio/wav", "audio/ogg", "audio/flac", "audio/mp4", "audio/aac", "audio/opus"] },
  { label: "Video Player", mime: "video/mp4", icon: "file-earmark-play-fill", defaultApp: "org.appmage.Media", secondaryMimes: ["video/x-matroska", "video/webm", "video/quicktime", "video/x-msvideo"] },
  { label: "Document Viewer", mime: "application/pdf", icon: "file-earmark-pdf-fill" },
  { label: "Terminal Emulator", mime: "x-scheme-handler/terminal", icon: "terminal-fill", defaultApp: "org.appmage.Terminal" }
];

/**
 * Choices the person made for one file type ("Always open .log files with Text Editor" in Open With) that no
 * category above shows, each with the apps that open that type and a way to forget it. Without this, a choice
 * made in the chooser could be neither seen nor undone (2026-12-17).
 */
export function savedChoices(associations = {}, categories = [], allApps = []) {
  const shown = new Set();
  for (const cat of categories || []) {
    shown.add(cat.mime);
    for (const m of [...(cat.schemes || []), ...(cat.secondaryMimes || [])]) shown.add(m);
  }
  const table = fileTypes.mimeTable();
  return Object.entries(associations || {})
    .filter(([mime, appId]) => mime && appId && !shown.has(mime) && !mime.startsWith("x-scheme-handler/"))
    .map(([mime, appId]) => {
      const exts = Object.keys(table).filter((ext) => table[ext] === mime);
      const apps = allApps
        .map((app) => ({ app, distance: fileTypes.handlerDistance(app.mimeTypes, mime) }))
        .filter((entry) => entry.distance >= 0 || entry.app.id === appId)
        .sort((a, b) => (a.distance < 0 ? 99 : a.distance) - (b.distance < 0 ? 99 : b.distance))
        .map((entry) => entry.app);
      return { mime, appId, exts, apps };
    })
    .sort((a, b) => (a.exts[0] || a.mime).localeCompare(b.exts[0] || b.mime));
}

function savedChoicesSection(shell) {
  const rows = savedChoices(shell.settings.associations, shell.settings.categories || DEFAULT_CATEGORIES, shell.settings.allApps || []);
  if (!rows.length) return "";
  const esc = (v) => shell.escapeHtml(String(v ?? ""));
  const body = rows.map((row) => {
    const title = row.exts.length ? shell.t("{ext} files", { ext: row.exts.slice(0, 3).map((ext) => `.${ext}`).join(" ") }) : row.mime;
    const icon = fileTypes.fileType(`x.${row.exts[0] || ""}`).icon || "bi-file-earmark";
    const options = row.apps.map((app) => `<option value="${esc(app.id)}" ${app.id === row.appId ? "selected" : ""}>${esc(app.name || app.id)}</option>`).join("");
    return `
        <div class="settings-row default-app-row" data-saved-mime="${esc(row.mime)}" style="display:flex; align-items:center; justify-content:space-between; padding:12px 16px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, var(--bs-border-color)); margin-bottom:8px;">
          <div class="default-app-copy" style="display:flex; align-items:center; gap:12px;">
            <div class="default-app-icon" style="width:36px; height:36px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-accent) 10%, transparent); display:flex; align-items:center; justify-content:center; color:var(--os-accent, var(--bs-primary)); font-size:var(--os-text-lg);">
              <i class="bi ${esc(icon)}"></i>
            </div>
            <div>
              <div class="default-app-title" style="font-size:var(--os-text-sm, 13px); font-weight:700;" data-i18n-skip>${esc(title)}</div>
              <div class="default-app-mime" style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));">${esc(row.mime)}</div>
            </div>
          </div>
          <div class="default-app-controls" style="display:flex; align-items:center; gap:8px;">
            <select class="settings-select default-app-select" data-mime="${esc(row.mime)}" aria-label="${esc(title)}" style="min-width:200px; height:36px; border-radius:var(--os-radius-sm); padding:0 10px;">${options}</select>
            <button type="button" class="settings-btn btn-forget-assoc" data-mime="${esc(row.mime)}" title="${esc(shell.t("Forget this choice"))}" aria-label="${esc(shell.t("Forget this choice"))}" style="height:36px; width:36px; padding:0; display:flex; align-items:center; justify-content:center; border-radius:var(--os-radius-sm);">
              <i class="bi bi-x-lg"></i>
            </button>
          </div>
        </div>`;
  }).join("");
  return `
      <div class="settings-group glass default-apps-panel default-apps-saved" style="margin-top: 16px;">
        <h3 class="group-title" data-i18n="Your choices for other file types">${shell.t("Your choices for other file types")}</h3>
        <p class="settings-help" data-i18n="Set with 'Always open' when you open a file. Forget one to be asked again.">${shell.t("Set with 'Always open' when you open a file. Forget one to be asked again.")}</p>
        <div class="default-app-list" style="display: flex; flex-direction: column; margin-top: 12px;">${body}</div>
      </div>`;
}

/** The apps that declare themselves resident (kept ready in the background), each with
 * a switch, and one switch for the whole feature. Generic: listed from the app registry. */
export function readyAppsSection(shell) {
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const apps = (shell.settings.allApps || []).filter((a) => a?.window?.resident);
  if (!apps.length) return "";
  const behavior = shell.settings.behavior || {};
  const on = behavior.keepAppsReady !== false;
  const off = new Set(String(behavior.notReadyApps || "").split(",").map((x) => x.trim()).filter(Boolean));
  return `<div class="os-card settings-ready-apps" style="margin-top:12px; padding:12px 16px;">
    <label class="settings-row" style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
      <span><span class="default-app-title" style="font-weight:700;" data-i18n="Keep apps ready">${esc(shell.t("Keep apps ready"))}</span>
        <span class="default-app-mime" style="display:block; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="These apps stay loaded in the background so they open instantly. Turn one off to save memory.">${esc(shell.t("These apps stay loaded in the background so they open instantly. Turn one off to save memory."))}</span></span>
      <input type="checkbox" id="keep-apps-ready" ${on ? "checked" : ""} style="width:20px; height:20px;">
    </label>
    ${apps.map((a) => `<label class="os-list-row" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding-block:6px;">
      <span>${esc(a.name || a.id)}</span>
      <input type="checkbox" data-ready-app="${esc(a.id)}" ${off.has(a.id) ? "" : "checked"} ${on ? "" : "disabled"} style="width:18px; height:18px;">
    </label>`).join("")}
  </div>`;
}

export default class DefaultAppsPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("DefaultAppsPanel") : (window.Logger ? new window.Logger("DefaultAppsPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "default-apps";
  static label = "Default Applications";
  static icon = "bi bi-app-indicator";
  static position = 160;
  static adminOnly = false;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    await this.load(shell);
    const allApps = Array.isArray(shell.settings.allApps) ? shell.settings.allApps : [];
    const associations = shell.settings.associations || {};
    const categories = Array.isArray(shell.settings.categories) ? shell.settings.categories : DEFAULT_CATEGORIES;

    const rowsHtml = categories.map(cat => {
      let currentAppId = associations[cat.mime] || "";
      if (!currentAppId && cat.schemes) {
        for (const s of cat.schemes) {
          if (associations[s]) {
            currentAppId = associations[s];
            break;
          }
        }
      }
      if (!currentAppId && cat.defaultApp && allApps.some(a => a.id === cat.defaultApp)) {
        currentAppId = cat.defaultApp;
      }

      let compatibleApps = allApps.filter(app => {
        if (!Array.isArray(app.mimeTypes)) return false;
        if (app.mimeTypes.includes(cat.mime)) return true;
        if (cat.schemes && cat.schemes.some(s => app.mimeTypes.includes(s))) return true;
        if (cat.secondaryMimes && cat.secondaryMimes.some(m => app.mimeTypes.includes(m))) return true;
        return false;
      });

      if (compatibleApps.length === 0) {
        compatibleApps = allApps.filter(app => app.id !== "org.appmage.Settings");
      }

      const optionsHtml = [
        `<option value="" data-i18n="Choose an application...">${shell.t("Choose an application...")}</option>`,
        ...compatibleApps.map(app => {
          const selected = app.id === currentAppId ? "selected" : "";
          return `<option value="${shell.escapeHtml(app.id)}" ${selected}>${shell.escapeHtml(app.name || app.id)}</option>`;
        })
      ].join("");

      return `
        <div class="settings-row default-app-row" style="display:flex; align-items:center; justify-content:space-between; padding:12px 16px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, var(--bs-border-color)); margin-bottom:8px;">
          <div class="default-app-copy" style="display:flex; align-items:center; gap:12px;">
            <div class="default-app-icon" style="width:36px; height:36px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-accent) 10%, transparent); display:flex; align-items:center; justify-content:center; color:var(--os-accent, var(--bs-primary)); font-size:var(--os-text-lg);">
              <i class="bi bi-${shell.escapeHtml(cat.icon || "app")}"></i>
            </div>
            <div>
              <div class="default-app-title" style="font-size:var(--os-text-sm, 13px); font-weight:700;" data-i18n="${shell.escapeHtml(cat.label)}">${shell.escapeHtml(shell.t(cat.label))}</div>
              <div class="default-app-mime" style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));">${shell.escapeHtml(cat.mime)}</div>
            </div>
          </div>
          <div class="default-app-controls" style="display:flex; align-items:center; gap:8px;">
            <select class="settings-select default-app-select" data-mime="${shell.escapeHtml(cat.mime)}" style="min-width:200px; height:36px; border-radius:var(--os-radius-sm); padding:0 10px;">${optionsHtml}</select>
            <button type="button" class="settings-btn settings-btn-danger btn-delete-cat" data-mime="${shell.escapeHtml(cat.mime)}" title="${this.t("Delete Category")}" style="height:36px; width:36px; padding:0; display:flex; align-items:center; justify-content:center; border-radius:var(--os-radius-sm);">
              <i class="bi bi-trash"></i>
            </button>
          </div>
        </div>`;
    }).join("");

    container.innerHTML = `
      <div class="settings-group glass default-apps-panel">
        <h3 class="group-title" data-i18n="Default Applications">${shell.t("Default Applications")}</h3>
        <p class="settings-help" data-i18n="Choose default applications for common tasks, internet browsing, and file types.">${shell.t("Choose default applications for common tasks, internet browsing, and file types.")}</p>
        <div class="default-app-list" style="display: flex; flex-direction: column; margin-top: 12px;">${rowsHtml}</div>
      </div>
      ${savedChoicesSection(shell)}

      <div class="settings-group glass default-apps-panel" style="margin-top: 16px;">
        <h3 class="group-title" data-i18n="Add Custom Default Category">${shell.t("Add Custom Default Category")}</h3>
        <p class="settings-help" data-i18n="Create a new category for a specific file format or MIME type.">${shell.t("Create a new category for a specific file format or MIME type.")}</p>
        <div class="default-app-add-row">
          <input class="settings-input theme-input" id="new-cat-label" data-i18n-placeholder="Category Label (e.g. RSS Feed)" placeholder="${this.t("Category Label (e.g. RSS Feed)")}">
          <input class="settings-input theme-input" id="new-cat-mime" data-i18n-placeholder="MIME type (e.g. application/rss+xml)" placeholder="${this.t("MIME type (e.g. application/rss+xml)")}">
          <input class="settings-input theme-input default-app-icon-input" id="new-cat-icon" data-i18n-placeholder="Icon (e.g. rss)" placeholder="${this.t("Icon (e.g. rss)")}">
          <button type="button" class="settings-btn settings-btn-primary" id="btn-add-default-category" data-i18n="Add">${this.t("Add")}</button>
        </div>
      </div>

      <div class="settings-group glass default-apps-panel" style="margin-top: 16px;">
        <h3 class="group-title" data-i18n="Window & Tab Behavior">${shell.t("Window & Tab Behavior")}</h3>
        <p class="settings-help" data-i18n="Configure how applications are launched from the desktop and file manager.">${shell.t("Configure how applications are launched from the desktop and file manager.")}</p>
        <div class="settings-row default-app-row" style="display:flex; align-items:center; justify-content:space-between; padding:12px 16px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, var(--bs-border-color)); margin-top:12px;">
          <div class="default-app-copy" style="display:flex; align-items:center; gap:12px;">
            <div class="default-app-icon" style="width:36px; height:36px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-accent) 10%, transparent); display:flex; align-items:center; justify-content:center; color:var(--os-accent, var(--bs-primary)); font-size:var(--os-text-lg);">
              <i class="bi bi-window-stack"></i>
            </div>
            <div>
              <div class="default-app-title" style="font-size:var(--os-text-sm, 13px); font-weight:700;" data-i18n="Open Files & Folders in Tabs">${shell.t("Open Files & Folders in Tabs")}</div>
              <div class="default-app-mime" style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Open files/folders as tabs in existing application windows instead of spawning new windows.">${shell.t("Open files/folders as tabs in existing application windows instead of spawning new windows.")}</div>
            </div>
          </div>
          <label class="settings-switch" style="cursor:pointer;">
            <input type="checkbox" id="open-in-tabs-checkbox" ${shell.settings.behavior?.openInTabs !== false ? "checked" : ""} style="width:20px; height:20px; cursor:pointer;">
          </label>
        </div>
        <div class="settings-row default-app-row" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding:12px 16px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, var(--bs-border-color)); margin-top:12px;">
          <div class="default-app-copy" style="display:flex; align-items:center; gap:12px;">
            <div class="default-app-icon" style="width:36px; height:36px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-accent) 10%, transparent); display:flex; align-items:center; justify-content:center; color:var(--os-accent, var(--bs-primary)); font-size:var(--os-text-lg);">
              <i class="bi bi-pip"></i>
            </div>
            <div>
              <label for="mini-position-select" class="default-app-title" style="font-size:var(--os-text-sm, 13px); font-weight:700;" data-i18n="Mini window position">${shell.t("Mini window position")}</label>
              <div class="default-app-mime" style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Where an app goes in mini mode. Drag it anywhere; it remembers until you pick another place here.">${shell.t("Where an app goes in mini mode. Drag it anywhere; it remembers until you pick another place here.")}</div>
            </div>
          </div>
          <select id="mini-position-select" class="settings-select form-select" style="max-width:200px;">
            ${positionOptions(shell.settings.behavior?.miniPosition || "bottom-right", (k, p) => shell.t(k, p))}
          </select>
        </div>
        <div class="settings-row default-app-row" data-setting="desktop-behavior.showAssistantActions" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding:12px 16px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, var(--bs-border-color)); margin-top:12px;">
          <div class="default-app-copy" style="display:flex; align-items:center; gap:12px;">
            <div class="default-app-icon" style="width:36px; height:36px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-accent) 10%, transparent); display:flex; align-items:center; justify-content:center; color:var(--os-accent, var(--bs-primary)); font-size:var(--os-text-lg);">
              <i class="bi bi-bounding-box-circles"></i>
            </div>
            <div>
              <label for="show-assistant-actions" class="default-app-title" style="font-size:var(--os-text-sm, 13px); font-weight:700;" data-i18n="Show what the Assistant does">${shell.t("Show what the Assistant does")}</label>
              <div class="default-app-mime" style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Outline the window or setting the Assistant changes, and show each step with Undo.">${shell.t("Outline the window or setting the Assistant changes, and show each step with Undo.")}</div>
            </div>
          </div>
          <label class="settings-switch" style="cursor:pointer;">
            <input type="checkbox" id="show-assistant-actions" ${shell.settings.behavior?.showAssistantActions !== false ? "checked" : ""} style="width:20px; height:20px; cursor:pointer;">
          </label>
        </div>
        ${readyAppsSection(shell)}
      </div>`;
  }

  async load(shell) {
    const [allAppsData, associationsData, behaviorData, categoriesData] = await Promise.all([
      shell.rpc("DesktopAppRegistryRpc.listApps").catch(() => []),
      shell.rpc("OSConfigurationRpc.getSettings", { name: "desktop.associations" }).catch(() => ({})),
      shell.rpc("OSConfigurationRpc.getSettings", { name: "desktop-behavior" }).catch(() => ({})),
      shell.rpc("OSConfigurationRpc.getSettings", { name: "desktop.default-app-categories" }).catch(() => null)
    ]);

    shell.settings = {
      allApps: Array.isArray(allAppsData) ? allAppsData : [],
      associations: associationsData && typeof associationsData === "object" && !Array.isArray(associationsData) ? associationsData : {},
      behavior: behaviorData && typeof behaviorData === "object" && !Array.isArray(behaviorData) ? behaviorData : { openInTabs: true },
      categories: Array.isArray(categoriesData) && categoriesData.length > 0 ? categoriesData : DEFAULT_CATEGORIES
    };
  }

  async bindEvents(shell, container) {
    // Instant Auto-Save on select change
    container.querySelectorAll(".default-app-select").forEach(select => {
      select.addEventListener("change", async (e) => {
        const mime = e.target.dataset.mime;
        const selectedAppId = e.target.value;
        const cat = (shell.settings.categories || DEFAULT_CATEGORIES).find(c => c.mime === mime);

        shell.settings.associations = shell.settings.associations || {};
        if (selectedAppId) {
          shell.settings.associations[mime] = selectedAppId;
          if (cat?.schemes) {
            cat.schemes.forEach(s => { shell.settings.associations[s] = selectedAppId; });
          }
          if (cat?.secondaryMimes) {
            cat.secondaryMimes.forEach(m => { shell.settings.associations[m] = selectedAppId; });
          }
        } else {
          delete shell.settings.associations[mime];
          if (cat?.schemes) {
            cat.schemes.forEach(s => { delete shell.settings.associations[s]; });
          }
          if (cat?.secondaryMimes) {
            cat.secondaryMimes.forEach(m => { delete shell.settings.associations[m]; });
          }
        }

        try {
          await shell.rpc("OSConfigurationRpc.saveSettings", {
            name: "desktop.associations",
            settings: shell.settings.associations
          });
          if (selectedAppId) {
            await shell.rpc("DesktopAppRegistryRpc.setFileAssociation", {
              mimeType: mime,
              appId: selectedAppId
            }).catch(() => {});
          }
          if (shell.showStatus) shell.showStatus(shell.t("Default application updated."), "success");
        } catch (err) {
          if (shell.showStatus) shell.showStatus(err.message || shell.t("Failed to update default app"), "error");
        }
      });
    });

    // Apps kept ready (resident) -- the whole feature, and each app.
    const saveReady = async () => {
      const off = [...container.querySelectorAll("input[data-ready-app]")].filter((box) => !box.checked).map((box) => box.dataset.readyApp);
      const keepAppsReady = Boolean(container.querySelector("#keep-apps-ready")?.checked);
      shell.settings.behavior = { ...shell.settings.behavior, keepAppsReady, notReadyApps: off.join(",") };
      container.querySelectorAll("input[data-ready-app]").forEach((box) => { box.disabled = !keepAppsReady; });
      await shell.rpc("OSConfigurationRpc.saveSettings", { name: "desktop-behavior", settings: shell.settings.behavior }).catch(() => {});
    };
    container.querySelectorAll("#keep-apps-ready, input[data-ready-app]").forEach((box) => box.addEventListener("change", saveReady));

    container.querySelector("#mini-position-select")?.addEventListener("change", async (e) => {
      shell.settings.behavior = { ...shell.settings.behavior, miniPosition: e.target.value };
      await shell.rpc("OSConfigurationRpc.saveSettings", { name: "desktop-behavior", settings: shell.settings.behavior }).catch(() => {});
    });

    // The Assistant's on-screen outlines and action strip.
    container.querySelector("#show-assistant-actions")?.addEventListener("change", async (e) => {
      shell.settings.behavior = { ...shell.settings.behavior, showAssistantActions: Boolean(e.target.checked) };
      await shell.rpc("OSConfigurationRpc.saveSettings", { name: "desktop-behavior", settings: shell.settings.behavior }).catch(() => {});
    });

    // Tab behavior toggle
    container.querySelector("#open-in-tabs-checkbox")?.addEventListener("change", async (e) => {
      const openInTabs = Boolean(e.target.checked);
      shell.settings.behavior = { ...shell.settings.behavior, openInTabs };
      await shell.rpc("OSConfigurationRpc.saveSettings", {
        name: "desktop-behavior",
        settings: shell.settings.behavior
      }).catch(() => {});
    });

    container.querySelector("#btn-add-default-category")?.addEventListener("click", async event => {
      const label = container.querySelector("#new-cat-label")?.value.trim();
      const mime = container.querySelector("#new-cat-mime")?.value.trim();
      const icon = container.querySelector("#new-cat-icon")?.value.trim() || "app";
      if (!label || !mime) {
        if (shell.showStatus) shell.showStatus(shell.t("Category label and MIME type are required."), "error");
        return;
      }
      shell.settings.categories = Array.isArray(shell.settings.categories) ? shell.settings.categories : [];
      shell.settings.categories.push({ label, mime, icon });
      await shell.runPanelOperation({
        button: event.currentTarget,
        loadingText: shell.t("Adding category..."),
        successText: shell.t("Category added."),
        errorPrefix: shell.t("Add category failed")
      }, async () => {
        await shell.rpc("OSConfigurationRpc.saveSettings", {
          name: "desktop.default-app-categories",
          settings: shell.settings.categories
        });
        await this.render(shell, container);
        await this.bindEvents(shell, container);
      });
    });

    container.querySelectorAll(".btn-forget-assoc").forEach(button => {
      button.addEventListener("click", async event => {
        const mime = event.currentTarget.dataset.mime;
        const next = { ...(shell.settings.associations || {}) };
        delete next[mime];
        await shell.runPanelOperation({
          button: event.currentTarget,
          loadingText: shell.t("Forgetting..."),
          successText: shell.t("Choice forgotten."),
          errorPrefix: shell.t("Could not forget the choice")
        }, async () => {
          await shell.rpc("OSConfigurationRpc.saveSettings", { name: "desktop.associations", settings: next });
          shell.settings.associations = next;
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        });
      });
    });

    container.querySelectorAll(".btn-delete-cat").forEach(button => {
      button.addEventListener("click", async event => {
        const mime = event.currentTarget.dataset.mime;
        const confirmed = await shell.destructiveDialog(shell.t("Remove default category for MIME type \"{mime}\"?", { mime }), { title:shell.t("Default Applications"),labels:{primary:shell.t("Remove"),secondary:shell.t("Cancel")} });
        if (!confirmed) return;
        shell.settings.categories = (shell.settings.categories || []).filter(cat => cat.mime !== mime);
        delete shell.settings.associations[mime];
        await shell.runPanelOperation({
          button: event.currentTarget,
          loadingText: shell.t("Removing category..."),
          successText: shell.t("Category removed."),
          errorPrefix: shell.t("Remove category failed")
        }, async () => {
          await shell.rpc("OSConfigurationRpc.saveSettings", {
            name: "desktop.default-app-categories",
            settings: shell.settings.categories
          });
          await shell.rpc("OSConfigurationRpc.saveSettings", {
            name: "desktop.associations",
            settings: shell.settings.associations
          });
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        });
      });
    });
  }

  async save(shell) {
    const assocs = {};
    document.querySelectorAll(".settings-content select[data-mime]").forEach(select => {
      if (select.value) assocs[select.dataset.mime] = select.value;
    });
    shell.settings.associations = assocs;
    await shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "desktop.associations",
      settings: shell.settings.associations
    });
    await shell.rpc("OSConfigurationRpc.saveSettings", {
      name: "desktop-behavior",
      settings: { ...shell.settings.behavior, openInTabs: Boolean(document.querySelector("#open-in-tabs-checkbox")?.checked), miniPosition: document.querySelector("#mini-position-select")?.value || shell.settings.behavior?.miniPosition || "bottom-right" }
    });
  }
}
