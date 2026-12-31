import { attempt } from "./helpers/panelProblems.js";
// What each installed app may do (Settings > Apps > App permissions).
// Lists the permissions each installed app asked for, which you granted, and lets you take one
// back (it applies to the app's next call) or grant one it asked for. Files and folders you
// picked for an app in the file picker are listed too, each with Remove. Built-in apps are not
// listed: they are part of the OS. App names come from the apps themselves, so they are only
// ever set as text, never as markup.
export default class AppPermissionsPanel {
  get log() {
    return this._log || (this._log = window.Logger ? new window.Logger("AppPermissionsPanel") : { warn() {}, info() {} });
  }

  static id = "app-permissions";
  static label = "App Permissions";
  static icon = "bi bi-shield-lock-fill";
  static position = 125;
  static adminOnly = false;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    const apps = (await shell.rpc("AppPermissionsRpc.listApps", {}))?.apps || [];
    const t = (key, values) => shell.t(key, values);
    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      const written = text && typeof text === "object"; // { name }: an app's own words, never translated
      if (written) node.setAttribute("data-i18n-skip", "");
      if (text !== undefined) node.textContent = written ? text.name ?? "" : text;
      return node;
    };
    const group = el("div", "settings-group glass");
    group.append(el("h3", "group-title", t("App Permissions")));
    group.append(el("p", "settings-hint", t("What the apps you installed may do. Built-in apps are part of the system and are not listed.")));
    if (!apps.length) group.append(el("p", "settings-hint app-permissions-empty", t("No installed apps have asked for permissions.")));
    for (const app of apps) {
      const card = el("section", "app-permissions-app");
      card.dataset.appId = app.appId;
      card.append(el("h4", "app-permissions-name", { name: app.name || app.appId }));
      card.append(el("small", "app-permissions-id", app.appId));
      if (!app.permissions.length) card.append(el("p", "settings-hint", t("Asks for nothing.")));
      for (const permission of app.permissions) {
        const row = el("div", "setting-row app-permissions-row");
        const label = permission.scope ? `${t(permission.label)} (${permission.scope})` : t(permission.label);
        row.append(el("span", "setting-label", label));
        const button = el("button", `settings-btn ${permission.granted ? "settings-btn-danger" : ""}`.trim(), permission.granted ? t("Revoke") : t("Allow"));
        button.type = "button";
        button.dataset.permission = permission.key;
        button.dataset.action = permission.granted ? "revoke" : "grant";
        button.setAttribute("data-human-only", ""); // granting is the person's decision, never the Assistant's
        button.setAttribute("aria-label", `${permission.granted ? t("Revoke") : t("Allow")}: ${label}`);
        button.addEventListener("click", () => this.change(app.appId, permission.key, button.dataset.action));
        row.append(button);
        card.append(row);
      }
      // Files and folders you picked for it in the file picker (kept, or for this session).
      const files = Array.isArray(app.files) ? app.files : [];
      if (files.length) card.append(el("h5", "app-permissions-files", t("Files you picked")));
      for (const file of files) {
        const row = el("div", "setting-row app-permissions-row app-permissions-file");
        const what = file.folder ? t("Folder") : t("File");
        const how = [file.writable ? t("can change") : t("can read"), file.remembered ? t("remembered") : t("until you sign out")].join(", ");
        row.append(el("span", "setting-label", `${what}: ${file.path} (${how})`));
        const button = el("button", "settings-btn settings-btn-danger", t("Remove"));
        button.type = "button";
        button.dataset.action = "forget-file";
        button.setAttribute("data-human-only", "");
        button.setAttribute("aria-label", `${t("Remove")}: ${file.path}`);
        button.addEventListener("click", () => this.forgetFile(app.appId, file.path));
        row.append(button);
        card.append(row);
      }
      group.append(card);
    }
    container.replaceChildren(group, await this.renderSites(shell, t, el));
  }

  // What websites may use: the pages in web app and installed app windows (remembered "Always
  // allow" answers, SitePermissionsRpc) and the Browser's sites (its own per-site decisions,
  // kept on this same origin). Remove takes a decision back; the site asks again next time.
  async renderSites(shell, t, el) {
    const group = el("div", "settings-group glass site-permissions");
    group.append(el("h3", "group-title", t("Websites")));
    group.append(el("p", "settings-hint", t("What websites may use, in app windows and in the Browser. Remove an answer and the site asks again.")));
    const entries = (await shell.rpc("SitePermissionsRpc.list", {}))?.entries || [];
    const place = await shell.rpc("SitePermissionsRpc.location", {}).catch((error) => {
      this.log.warn("Could not read which place sites get", { error: error?.message });
      return null;
    });
    if (place?.ok && place.source === "timezone") {
      group.append(el("p", "settings-hint site-permissions-location", t("Sites you allow to know your location get the place of your time zone ({place}), not your exact position.", { place: place.label })));
    }
    const kindLabel = (kind) => t(AppPermissionsPanel.SITE_KIND_LABELS[kind] || kind);
    const row = (text, allow, onRemove) => {
      const line = el("div", "setting-row app-permissions-row site-permissions-row");
      line.append(el("span", "setting-label", `${text}: ${allow ? t("Allowed") : t("Blocked")}`));
      const button = el("button", "settings-btn settings-btn-danger", t("Remove"));
      button.type = "button";
      button.dataset.action = "forget-site-permission";
      button.setAttribute("data-human-only", "");
      button.setAttribute("aria-label", `${t("Remove")}: ${text}`);
      button.addEventListener("click", onRemove);
      line.append(button);
      return line;
    };
    group.append(el("h4", "app-permissions-name", t("Websites in app windows")));
    if (!entries.length) group.append(el("p", "settings-hint site-permissions-empty", t("No website in an app window has been allowed anything.")));
    for (const entry of entries) {
      const text = `${entry.appName} · ${AppPermissionsPanel.host(entry.origin)} · ${kindLabel(entry.kind)}`;
      const line = row(text, entry.allow, () => this.forgetSite(entry));
      line.dataset.appId = entry.appId;
      line.dataset.origin = entry.origin;
      line.dataset.kind = entry.kind;
      group.append(line);
    }
    group.append(el("h4", "app-permissions-name", t("Websites in the Browser")));
    const browser = AppPermissionsPanel.browserDecisions();
    if (!browser.length) group.append(el("p", "settings-hint site-permissions-empty", t("No site in the Browser has an answer saved.")));
    for (const { origin, kind, allow } of browser) {
      const line = row(`${AppPermissionsPanel.host(origin)} · ${kindLabel(kind)}`, allow, () => this.forgetBrowserSite(origin, kind));
      line.dataset.origin = origin;
      line.dataset.kind = kind;
      group.append(line);
    }
    return group;
  }

  static SITE_KIND_LABELS = {
    camera: "Camera", microphone: "Microphone", "camera-microphone": "Camera and microphone",
    screen: "Screen sharing", "screen-share": "Screen sharing", location: "Location", geolocation: "Location",
    notifications: "Notifications", clipboard: "Clipboard", "pointer-lock": "Pointer lock",
    "website-data": "Cookies from other sites", "media-keys": "Protected content",
  };

  static host(origin) {
    try { return new URL(origin).host || origin; } catch { return String(origin || ""); }
  }

  static BROWSER_KEY = "appmage.browser.permissions";

  /** The Browser's saved answers: [{ origin, kind, allow }]. */
  static browserDecisions(storage = globalThis.localStorage) {
    let store = {};
    try { store = JSON.parse(storage?.getItem(AppPermissionsPanel.BROWSER_KEY) || "{}") || {}; } catch { store = {}; }
    const out = [];
    for (const [origin, kinds] of Object.entries(store)) {
      for (const [kind, allow] of Object.entries(kinds || {})) if (typeof allow === "boolean") out.push({ origin, kind, allow });
    }
    return out.sort((a, b) => a.origin.localeCompare(b.origin) || a.kind.localeCompare(b.kind));
  }

  static forgetBrowserDecision(origin, kind, storage = globalThis.localStorage) {
    let store = {};
    try { store = JSON.parse(storage?.getItem(AppPermissionsPanel.BROWSER_KEY) || "{}") || {}; } catch { return; }
    if (!store[origin]) return;
    delete store[origin][kind];
    if (!Object.keys(store[origin]).length) delete store[origin];
    storage.setItem(AppPermissionsPanel.BROWSER_KEY, JSON.stringify(store));
  }

  async forgetSite(entry) {
    await attempt(this.shell, this.shell.t("The answer was not removed. The site may still use it. Try again."),
      () => this.shell.rpc("SitePermissionsRpc.forget", { appId: entry.appId, origin: entry.origin, kind: entry.kind }));
    await this.render(this.shell, this.container);
  }

  async forgetBrowserSite(origin, kind) {
    await attempt(this.shell, this.shell.t("The answer was not removed. The site may still use it. Try again."),
      async () => AppPermissionsPanel.forgetBrowserDecision(origin, kind));
    await this.render(this.shell, this.container);
  }

  // Every change applies when it is pressed (static immediate); nothing waits for Save.
  async save() {}

  async forgetFile(appId, filePath) {
    await attempt(this.shell, this.shell.t("The file was not removed. The app may still open it. Try again."),
      () => this.shell.rpc("AppPermissionsRpc.forgetFile", { appId, path: filePath }));
    await this.render(this.shell, this.container);
  }

  async change(appId, permission, action) {
    const revoke = action === "revoke";
    await attempt(this.shell, this.shell.t(revoke ? "The permission was not taken away. The app still has it. Try again." : "The permission was not given. Try again."),
      () => this.shell.rpc(revoke ? "AppPermissionsRpc.revoke" : "AppPermissionsRpc.grant", { appId, permission }));
    await this.render(this.shell, this.container);
  }
}
