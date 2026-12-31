import { appName, appNameMark } from "@appmage/app-sdk/app-name";
import { escapeHtml } from "@appmage/app-sdk";
export default class StartupPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("StartupPanel") : (window.Logger ? new window.Logger("StartupPanel") : console));
  }

  static id = "startup";
  static label = "Startup Applications";
  static icon = "bi bi-play-circle-fill";
  static position = 130;
  static adminOnly = false;
  static immediate = true;

  constructor() {
    this.appsList = [];
    this.activeAddForm = false;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    try {
      // The entries themselves (~/.config/autostart), the same list Task Manager shows.
      this.appsList = await shell.rpc("SystemRpc.listStartupApps") || [];
      this.listFailed = false;
    } catch (err) {
      this.log.warn("Failed to query startup apps:", err);
      this.appsList = [];
      this.listFailed = true;
    }
    // Web apps and installed apps: start at login, tray icon, close/minimize to the tray.
    // Not caught: the shell offers to read the page again, instead of a page without them.
    this.windowApps = (await shell.rpc("AppWindowOptionsRpc.list", {}))?.apps || [];

    container.innerHTML = `
      <div class="settings-group glass">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div>
            <h3 class="group-title" data-i18n="Autostart Applications">${shell.t("Autostart Applications")}</h3>
            <span data-i18n="Manage applications that launch automatically when logging into the system." style="color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-sm);">${shell.t("Manage applications that launch automatically when logging into the system.")}</span>
          </div>
          <button class="settings-btn settings-btn-primary" id="btn-show-add-startup" data-i18n="Add Application" style="height: 32px; font-size: var(--os-text-sm);">
            <i class="bi bi-plus-circle-fill"></i> ${shell.t("Add Application")}
          </button>
        </div>

        <div id="add-startup-form-container" class="${this.activeAddForm ? '' : 'hidden'}" style="display: ${this.activeAddForm ? 'flex' : 'none'}; flex-direction: column; gap: 12px; margin-top: 16px; padding: 16px; border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-sm); background: var(--os-surface-2, var(--bs-tertiary-bg));">
          <h4 data-i18n="Add Startup Application" style="margin: 0; font-size: var(--os-text-base); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color));">${shell.t("Add Startup Application")}</h4>
          <div style="display: grid; grid-template-columns: 1fr 1.5fr; gap: 12px;">
            <div>
              <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Application Name *">${shell.t("Application Name *")}</label>
              <input class="settings-input theme-input" id="startup-name" type="text" data-i18n-placeholder="e.g. My App" placeholder="${shell.t("e.g. My App")}" style="width: 100%;">
            </div>
            <div>
              <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Command to Execute *">${shell.t("Command to Execute *")}</label>
              <input class="settings-input theme-input" id="startup-exec" type="text" data-i18n-placeholder="e.g. python3 /path/to/script.py" placeholder="${shell.t("e.g. python3 /path/to/script.py")}" style="width: 100%;">
            </div>
          </div>
          <div>
            <label style="font-size: var(--os-text-xs); font-weight: 600; color: var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Description / Comment (Optional)">${shell.t("Description / Comment (Optional)")}</label>
            <input class="settings-input theme-input" id="startup-comment" type="text" data-i18n-placeholder="Description/Comment (optional)" placeholder="${shell.t("Description/Comment (optional)")}" style="width: 100%;">
          </div>
          <div style="display: flex; gap: 10px; justify-content: flex-end; margin-top: 4px;">
            <button class="settings-btn" id="btn-cancel-add-startup" data-i18n="Cancel" style="height: 32px;">${shell.t("Cancel")}</button>
            <button class="settings-btn settings-btn-primary" id="btn-submit-add-startup" data-i18n="Add" style="height: 32px;">${shell.t("Add")}</button>
          </div>
          <div id="startup-error" style="color: var(--bs-danger); font-size: var(--os-text-xs); font-weight: 600;"></div>
        </div>

        <div style="display: flex; flex-direction: column; gap: 10px; margin-top: 14px;" id="startup-apps-list">
          ${this.listFailed ? `
            <div role="alert" style="padding: 20px; text-align: center; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-sm);">
              <span data-i18n="Startup applications could not be read.">${shell.t("Startup applications could not be read.")}</span>
              <button type="button" class="settings-btn" id="btn-retry-startup" data-i18n="Try again">${shell.t("Try again")}</button>
            </div>
          ` : this.appsList.length === 0 ? `
            <div style="padding: 20px; text-align: center; color: var(--os-text-secondary, var(--bs-secondary-color)); font-style: italic; font-size: var(--os-text-sm);" data-i18n="No applications configured to launch on startup.">
              ${shell.t("No applications configured to launch on startup.")}
            </div>
          ` : this.appsList.map(app => `
            <div class="settings-row" style="padding: 12px 20px;">
              <div style="text-align: start; display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
                <div style="font-size: calc(var(--os-text-base) * 1.571); color: var(--os-accent, var(--bs-primary));"><i class="bi bi-play-circle-fill"></i></div>
                <div style="min-width: 0; flex: 1;">
                  <div style="font-weight: 700; font-size: var(--os-text-base); color: var(--os-text-primary, var(--bs-heading-color));" ${appNameMark(app)}>${shell.escapeHtml(appName(app, (text) => shell.t(text)))}</div>
                  <div style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); font-family: var(--app-font-terminal); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${shell.escapeHtml(app.exec)}</div>
                  ${app.comment ? `<div style="font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-top: 2px;">${shell.escapeHtml(app.comment)}</div>` : ""}
                </div>
              </div>
              <button type="button" class="settings-btn btn-delete-startup" data-id="${shell.escapeHtml(app.id)}" data-i18n="Don't start at login" style="height: 32px; padding: 0 10px;">${shell.t("Don't start at login")}</button>
            </div>
          `).join("")}
        </div>
      </div>
      ${StartupPanel.renderWindowApps(shell, this.windowApps)}
    `;
  }

  /** The options each web app and installed app has, in the order of the window menu. */
  static WINDOW_OPTIONS = Object.freeze([
    ["autostart", "Start at login"],
    ["startMinimized", "Start minimized"],
    ["tray", "Show in tray"],
    ["closeToTray", "Close to tray"],
    ["minimizeToTray", "Minimize to tray"],
  ]);

  static renderWindowApps(shell, apps = []) {
    if (!apps.length) return "";
    const esc = (value) => shell.escapeHtml(String(value ?? ""));
    const rows = apps.map((app) => `
      <div class="settings-row startup-window-app" data-app-id="${esc(app.appId)}" style="padding: 12px 20px; flex-wrap: wrap; gap: 10px;">
        <div style="font-weight: 700; font-size: var(--os-text-base); color: var(--os-text-primary, var(--bs-heading-color)); min-width: 160px;" data-i18n-skip>${esc(app.name)}</div>
        <div style="display: flex; flex-wrap: wrap; gap: 14px; align-items: center;">
          ${StartupPanel.WINDOW_OPTIONS.map(([name, label]) => {
            const needsTray = name === "closeToTray" || name === "minimizeToTray";
            const disabled = needsTray && !app.options?.tray;
            return `<label style="display: flex; align-items: center; gap: 6px; font-size: var(--os-text-sm); ${disabled ? "opacity: .55;" : ""}">
              <input type="checkbox" role="switch" class="startup-window-option" data-app-id="${esc(app.appId)}" data-option="${escapeHtml(name)}" ${app.options?.[name] ? "checked" : ""} ${disabled ? "disabled" : ""}>
              <span data-i18n="${escapeHtml(label)}">${escapeHtml(shell.t(label))}</span>
            </label>`;
          }).join("")}
        </div>
      </div>`).join("");
    return `
      <div class="settings-group glass" id="startup-window-apps">
        <h3 class="group-title" data-i18n="Web and installed apps">${shell.t("Web and installed apps")}</h3>
        <span data-i18n="Start them at login, keep an icon in the panel's tray, and close or minimize them to the tray. Each app's window menu has the same options." style="color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-sm);">${shell.t("Start them at login, keep an icon in the panel's tray, and close or minimize them to the tray. Each app's window menu has the same options.")}</span>
        <div style="display: flex; flex-direction: column; gap: 10px; margin-top: 14px;">${rows}</div>
      </div>`;
  }

  /** Draws the page again with its controls bound. render() only draws: the shell binds what it draws. */
  async redraw(shell, container) {
    await this.render(shell, container);
    await this.bindEvents(shell, container);
  }

  async bindEvents(shell, container) {
    const showAddBtn = container.querySelector("#btn-show-add-startup");
    const cancelAddBtn = container.querySelector("#btn-cancel-add-startup");
    const submitAddBtn = container.querySelector("#btn-submit-add-startup");
    const formContainer = container.querySelector("#add-startup-form-container");
    const errorDiv = container.querySelector("#startup-error");

    container.querySelector("#btn-retry-startup")?.addEventListener("click", () => this.redraw(shell, container));

    if (showAddBtn) {
      showAddBtn.addEventListener("click", () => {
        this.activeAddForm = true;
        formContainer.classList.remove("hidden");
        formContainer.style.display = "flex";
        showAddBtn.style.display = "none";
      });
    }

    if (cancelAddBtn) {
      cancelAddBtn.addEventListener("click", () => {
        this.activeAddForm = false;
        formContainer.classList.add("hidden");
        formContainer.style.display = "none";
        if (showAddBtn) showAddBtn.style.display = "block";
        if (errorDiv) errorDiv.textContent = "";
      });
    }

    if (submitAddBtn) {
      submitAddBtn.addEventListener("click", async () => {
        if (errorDiv) errorDiv.textContent = "";
        const name = container.querySelector("#startup-name")?.value.trim();
        const execCmd = container.querySelector("#startup-exec")?.value.trim();
        const comment = container.querySelector("#startup-comment")?.value.trim();

        if (!name || !execCmd) {
          if (errorDiv) errorDiv.textContent = shell.t("Application name and command are required.");
          return;
        }

        try {
          await shell.rpc("SystemRpc.addStartupApp", { name, exec: execCmd, comment });
          this.activeAddForm = false;
          await this.redraw(shell, container);
        } catch (err) {
          this.log.warn("Startup application not added", { error: err?.message });
          if (errorDiv) errorDiv.textContent = shell.t(err?.code === "INVALID_COMMAND_INPUT" ? "This command can't be started at login. Write it on one line." : "The application was not added. Try again.");
        }
      });
    }

    container.querySelectorAll(".startup-window-option").forEach(input => {
      input.addEventListener("change", async () => {
        const appId = input.getAttribute("data-app-id");
        const option = input.getAttribute("data-option");
        try {
          const result = await shell.rpc("AppWindowOptionsRpc.set", { appId, options: { [option]: input.checked } });
          if (result?.ok === false) throw new Error(result.error || "Refused");
          await this.redraw(shell, container);
        } catch (err) {
          input.checked = !input.checked;
          this.log.warn("App window option not changed", { appId, option, error: err?.message });
          shell.showStatus?.(shell.t("Could not save that change."), "error");
        }
      });
    });

    container.querySelectorAll(".btn-delete-startup").forEach(btn => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-id");
        try {
          await shell.rpc("SystemRpc.removeStartupApp", { id });
          await this.redraw(shell, container);
        } catch (err) {
          this.log.warn("Startup application not removed", { id, error: err?.message });
          shell.showStatus?.(shell.t("The application still starts at login. Try again."), "error");
        }
      });
    });
  }

  async save(shell) {
    return { success: true };
  }
}
