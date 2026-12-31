import { positionOptions } from "./windowPositions.js";
import { appName, appNameMark } from "@appmage/app-sdk/app-name";
import { attempt } from "./helpers/panelProblems.js";
import { fileTypes, escapeHtml } from "@appmage/app-sdk";

const DEFAULT_CATEGORIES = [
  { label: "Web Browser", mime: "text/html", icon: "globe", defaultApp: "org.appmage.Browser", schemes: ["x-scheme-handler/http", "x-scheme-handler/https"] },
  { label: "Mail Client", mime: "x-scheme-handler/mailto", icon: "envelope-fill", defaultApp: "org.appmage.Mail", secondaryMimes: ["message/rfc822"] },
  { label: "Messaging & Chat", mime: "x-scheme-handler/whatsapp", icon: "chat-dots-fill", defaultApp: "org.appmage.Chat", secondaryMimes: ["text/x-chat"] },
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

/** The stored group with the page's categories: { categories: [...] }. A group is always an object; a list can't be read again. */
const CATEGORIES = "default-app-categories";

/** A file or link type, written type/subtype. */
const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9.+_-]*\/[A-Za-z0-9][A-Za-z0-9.+_-]*$/u;

/** Link types that belonged to a category once. Chat opens no Telegram or Signal links; saved categories still name them. */
const DROPPED_SCHEMES = new Set(["x-scheme-handler/tg", "x-scheme-handler/signal"]);

/** Every type a category stands for: its own, its link types and its further file types. */
const categoryTypes = (cat) => [cat.mime, ...(cat.schemes || []), ...(cat.secondaryMimes || [])];
const opensType = (app, type) => fileTypes.handlerDistance(app.mimeTypes, type) >= 0;

/** The saved choices after APP is chosen for CAT ("" = none): for each of its types the app opens; the rest keep theirs. */
export function chooseFor(associations, cat, app) {
  const next = { ...associations };
  for (const type of categoryTypes(cat)) {
    if (!app) delete next[type];
    else if (opensType(app, type)) next[type] = app.id;
  }
  return next;
}

/** The categories to show: the saved ones without the link types that were dropped, else the built-in ones. */
export function shownCategories(saved) {
  if (!Array.isArray(saved) || !saved.length) return structuredClone(DEFAULT_CATEGORIES);
  return saved.map((cat) => (Array.isArray(cat?.schemes) ? { ...cat, schemes: cat.schemes.filter((s) => !DROPPED_SCHEMES.has(s)) } : cat));
}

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
        .filter((entry) => entry.distance >= 0)
        .sort((a, b) => a.distance - b.distance)
        .map((entry) => entry.app);
      // a choice whose app doesn't open the type any more is not used, so it is not shown as the one in use
      const outdated = apps.some((app) => app.id === appId) ? null : allApps.find((app) => app.id === appId)?.name || appId;
      return { mime, appId, exts, apps, outdated };
    })
    .sort((a, b) => (a.exts[0] || a.mime).localeCompare(b.exts[0] || b.mime));
}

/** The choices without the one for MIME. */
const without = (mime) => ({ [mime]: _gone, ...rest }) => rest;

function savedChoicesSection(shell, held) {
  const rows = savedChoices(held.associations, held.categories || DEFAULT_CATEGORIES, held.allApps || []);
  if (!rows.length) return "";
  const esc = (v) => shell.escapeHtml(String(v ?? ""));
  const body = rows.map((row) => {
    const title = row.exts.length ? shell.t("{ext} files", { ext: row.exts.slice(0, 3).map((ext) => `.${ext}`).join(" ") }) : row.mime;
    const icon = fileTypes.fileType(`x.${row.exts[0] || ""}`).icon || "bi-file-earmark";
    const options = (row.outdated ? `<option value="" selected disabled>${esc(shell.t("{app} doesn't open these files", { app: row.outdated }))}</option>` : "") + row.apps.map((app) => `<option value="${esc(app.id)}" ${app.id === row.appId ? "selected" : ""} ${appNameMark(app)}>${esc(appName(app, (name) => shell.t(name)))}</option>`).join("");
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
export function readyAppsSection(shell, held) {
  const esc = escapeHtml;
  const apps = (held.allApps || []).filter((a) => a?.window?.resident);
  if (!apps.length) return "";
  const behavior = held.behavior || {};
  const on = behavior.keepAppsReady !== false;
  const off = new Set(String(behavior.notReadyApps || "").split(",").map((x) => x.trim()).filter(Boolean));
  return `<div class="os-card settings-ready-apps" style="margin-top:12px; padding:12px 16px;">
    <label class="settings-row" style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
      <span><span class="default-app-title" style="font-weight:700;" data-i18n="Keep apps ready">${esc(shell.t("Keep apps ready"))}</span>
        <span class="default-app-mime" style="display:block; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="These apps stay loaded in the background so they open instantly. Turn one off to save memory.">${esc(shell.t("These apps stay loaded in the background so they open instantly. Turn one off to save memory."))}</span></span>
      <input type="checkbox" id="keep-apps-ready" ${on ? "checked" : ""} style="width:20px; height:20px;">
    </label>
    ${apps.map((a) => `<label class="os-list-row" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding-block:6px;">
      <span data-i18n-skip>${esc(a.name || a.id)}</span>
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
    if (this.left) return;
    const allApps = Array.isArray(this.held.allApps) ? this.held.allApps : [];
    const associations = this.held.associations || {};
    const categories = Array.isArray(this.held.categories) ? this.held.categories : DEFAULT_CATEGORIES;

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

      // Only apps that open one of the category's types: the system ignores a choice of any other.
      const compatibleApps = allApps.filter((app) => app.id === currentAppId || categoryTypes(cat).some((type) => opensType(app, type)));

      const optionsHtml = [
        `<option value="">${shell.escapeHtml(shell.t(compatibleApps.length ? "Choose an application..." : "No installed app opens this"))}</option>`,
        ...compatibleApps.map(app => {
          const selected = app.id === currentAppId ? "selected" : "";
          return `<option value="${shell.escapeHtml(app.id)}" ${selected} ${appNameMark(app)}>${shell.escapeHtml(appName(app, (name) => shell.t(name)))}</option>`;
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
      ${savedChoicesSection(shell, this.held)}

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
        <h3 class="group-title" data-i18n="Window behavior">${shell.t("Window behavior")}</h3>
        <p class="settings-help" data-i18n="Configure how applications are launched from the desktop and file manager.">${shell.t("Configure how applications are launched from the desktop and file manager.")}</p>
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
            ${positionOptions(this.held.behavior?.miniPosition || "bottom-right", (k, p) => shell.t(k, p))}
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
            <input type="checkbox" id="show-assistant-actions" ${this.held.behavior?.showAssistantActions !== false ? "checked" : ""} style="width:20px; height:20px; cursor:pointer;">
          </label>
        </div>
        ${readyAppsSection(shell, this.held)}
      </div>`;
  }

  /**
   * What the page shows and saves: its own object, because shell.settings belongs to the page that is open, and a save may still
   * wait for its turn when this one was left.
   */
  held = { allApps: [], associations: {}, behavior: {}, categories: DEFAULT_CATEGORIES };
  /**
   * Saves and reads run one after another, so each starts from what the one before it stored. One row for every opening of the page:
   * after a failed save the frame opens it anew, and that reads after the saves that still wait.
   */
  static row = { end: Promise.resolve(), saves: 0, failures: 0 };

  /** For the frame (SettingsChangeSaver): the window and the way to another page wait for these saves. */
  get savesUnderWay() { return DefaultAppsPanel.row.saves; }
  get saving() { return DefaultAppsPanel.row.end; }
  /** How many saves of the row were not stored so far: one more while the window closes, and it stays open. */
  get failedSaves() { return DefaultAppsPanel.row.failures; }

  inTurn(work) {
    const { row } = DefaultAppsPanel, turn = row.end.then(work);
    row.end = turn.catch(() => {});
    return turn;
  }

  /** Reads what is stored, after the saves made so far. When a change is made meanwhile, it is read again after that one. */
  async load(shell) {
    do await this.inTurn(() => this.read(shell)); while (this.savesUnderWay && !this.left);
  }

  async read(shell) {
    // Not caught: a page of invented choices could be saved over the person's own.
    const [allApps, associations, behavior, categories] = await Promise.all([
      shell.rpc("DesktopAppRegistryRpc.listApps"),
      ...["desktop.associations", "desktop-behavior", CATEGORIES].map((name) => shell.rpc("OSConfigurationRpc.getSettings", { name }))
    ]);
    const plain = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
    this.held = { allApps: Array.isArray(allApps) ? allApps : [], associations: plain(associations), behavior: plain(behavior), categories: shownCategories(categories?.categories) };
  }

  /** Saves one group in its turn. NEXT makes the new value of FIELD from the present one; the page holds it once it is stored. Throws when it is refused. */
  async put(shell, name, field, next, stored = (value) => value) {
    DefaultAppsPanel.row.saves += 1;
    try {
      await this.inTurn(async () => {
        const value = next(this.held[field]);
        const result = await shell.rpc("OSConfigurationRpc.saveSettings", { name, settings: stored(value) });
        if (result?.ok === false || result?.success === false) throw new Error(result.error || "Refused");
        this.held[field] = value;
      });
    } catch (error) {
      DefaultAppsPanel.row.failures += 1;
      throw error;
    } finally {
      DefaultAppsPanel.row.saves -= 1;
    }
  }

  putCategories(shell, next) { return this.put(shell, CATEGORIES, "categories", next, (categories) => ({ categories })); }

  /** The same for a control that says itself what happened. True when it was stored. */
  async store(shell, name, field, next) {
    try {
      await this.put(shell, name, field, next);
      return true;
    } catch (error) {
      this.log.warn("Default apps not saved", { name, error: error?.message });
      shell.showStatus?.(shell.t("Could not save that change."), "error");
      return false;
    }
  }

  async redraw(shell, container) {
    if (this.left) return; // another page is there now
    await this.render(shell, container);
    if (!this.left) await this.bindEvents(shell, container);
  }

  /** The page was left. Its waiting saves are still made; it draws nothing any more. */
  destroy() { this.left = true; }

  async bindEvents(shell, container) {
    // Instant Auto-Save on select change
    container.querySelectorAll(".default-app-select").forEach(select => {
      select.addEventListener("change", async (e) => {
        const mime = e.target.dataset.mime;
        const cat = this.held.categories.find(c => c.mime === mime) || { mime };
        const app = this.held.allApps.find((entry) => entry.id === e.target.value) || null;
        if (await this.store(shell, "desktop.associations", "associations", (choices) => chooseFor(choices, cat, app))) shell.showStatus?.(shell.t("Default application updated."), "success");
        else await this.redraw(shell, container).catch(() => {});
      });
    });

    const saveBehavior = async (change) => {
      if (!(await this.store(shell, "desktop-behavior", "behavior", (behavior) => ({ ...behavior, ...change })))) await this.redraw(shell, container).catch(() => {});
    };
    // Apps kept ready (resident) -- the whole feature, and each app.
    const saveReady = async () => {
      const off = [...container.querySelectorAll("input[data-ready-app]")].filter((box) => !box.checked).map((box) => box.dataset.readyApp);
      const keepAppsReady = Boolean(container.querySelector("#keep-apps-ready")?.checked);
      container.querySelectorAll("input[data-ready-app]").forEach((box) => { box.disabled = !keepAppsReady; });
      await saveBehavior({ keepAppsReady, notReadyApps: off.join(",") });
    };
    container.querySelectorAll("#keep-apps-ready, input[data-ready-app]").forEach((box) => box.addEventListener("change", saveReady));

    container.querySelector("#mini-position-select")?.addEventListener("change", (e) => saveBehavior({ miniPosition: e.target.value }));
    // The Assistant's on-screen outlines and action strip.
    container.querySelector("#show-assistant-actions")?.addEventListener("change", (e) => saveBehavior({ showAssistantActions: Boolean(e.target.checked) }));

    // One of the page's buttons: said when it failed, and the page shows what is stored.
    const act = async (button, failure, done, operation) => {
      if (!(await attempt(shell, shell.t(failure), operation, { button }))) return;
      shell.showStatus?.(shell.t(done), "success");
      await this.redraw(shell, container);
    };
    container.querySelector("#btn-add-default-category")?.addEventListener("click", async event => {
      const label = container.querySelector("#new-cat-label")?.value.trim();
      const mime = container.querySelector("#new-cat-mime")?.value.trim();
      const icon = container.querySelector("#new-cat-icon")?.value.trim() || "app";
      if (!label || !mime) {
        if (shell.showStatus) shell.showStatus(shell.t("Category label and MIME type are required."), "error");
        return;
      }
      if (!MIME_TYPE.test(mime)) {
        shell.showStatus?.(shell.t("That is not a file type. It looks like application/rss+xml."), "error");
        return;
      }
      if (this.held.categories.some((cat) => cat.mime === mime)) {
        shell.showStatus?.(shell.t("This file type is in the list already."), "error");
        return;
      }
      await act(event.currentTarget, "The category was not added. Try again.", "Category added.",
        () => this.putCategories(shell, (categories) => [...categories, { label, mime, icon }]));
    });

    container.querySelectorAll(".btn-forget-assoc").forEach(button => {
      button.addEventListener("click", async event => {
        const mime = event.currentTarget.dataset.mime;
        await act(event.currentTarget, "The choice was not forgotten. Try again.", "Choice forgotten.", () => this.put(shell, "desktop.associations", "associations", without(mime)));
      });
    });

    container.querySelectorAll(".btn-delete-cat").forEach(button => {
      button.addEventListener("click", async event => {
        const mime = event.currentTarget.dataset.mime;
        const confirmed = await shell.destructiveDialog(shell.t("Remove default category for MIME type \"{mime}\"?", { mime }), { title:shell.t("Default Applications"),labels:{primary:shell.t("Remove"),secondary:shell.t("Cancel")} });
        if (!confirmed) return;
        await act(event.currentTarget, "The category was not removed. Try again.", "Category removed.", async () => {
          await this.putCategories(shell, (categories) => categories.filter((cat) => cat.mime !== mime));
          await this.put(shell, "desktop.associations", "associations", without(mime));
        });
      });
    });
  }
}
