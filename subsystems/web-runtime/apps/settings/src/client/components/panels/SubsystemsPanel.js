import { PersonError } from "../OperationError.js";

export default class SubsystemsPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("SubsystemsPanel") : (window.Logger ? new window.Logger("SubsystemsPanel") : console));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  static id = "subsystems";
  // Does not apply everywhere (the availability resolver; Settings greys it with the reason).
  static requires = ["feature:subsystems"];
  static label = "Subsystems";
  static icon = "bi bi-layers-fill";
  static position = 180;
  static adminOnly = true;
  static immediate = true;

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    await this.load(shell);
    const entries = Array.isArray(shell.settings.subsystems) ? shell.settings.subsystems : [];
    const tasks = Array.isArray(shell.activeTasks) ? shell.activeTasks : [];

    container.innerHTML = `
      <div class="settings-group glass subsystem-settings-group">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div>
            <h3 class="group-title" data-i18n="Optional Subsystems">${shell.t("Optional Subsystems")}</h3>
            <p class="settings-help" data-i18n="Manage optional system extensions here. Manage Boxes in Machines.">${shell.t("Manage optional system extensions here. Manage Boxes in Machines.")}</p>
          </div>
          <button id="open-app-center" class="settings-btn settings-btn-primary" data-i18n="Open App Center" style="height: 32px;">
            <i class="bi bi-grid-fill"></i> ${shell.t("Open App Center")}
          </button>
        </div>
        <div class="subsystem-list" style="display: flex; flex-direction: column; gap: 12px; margin-top: 14px;">
          ${entries.length ? entries.map(item => this.renderCard(shell, item, tasks)).join("") : `<p class="settings-empty" data-i18n="No subsystems are currently available from your AppMage Account service.">${shell.t("No subsystems are currently available from your AppMage Account service.")}</p>`}
        </div>
      </div>`;
  }

  async load(shell) {
    const [subsystems, tasks] = await Promise.all([
      shell.rpc("SubsystemRpc.list"),
      shell.rpc("TaskRunnerRpc.listTasks").catch(() => [])
    ]);
    shell.settings = { subsystems: Array.isArray(subsystems) ? subsystems : [] };
    shell.activeTasks = Array.isArray(tasks) ? tasks : [];
  }

  renderCard(shell, item, tasks) {
    const meta = {
      name: item.name || item.id,
      description: "",
      icon: "layers",
      downloadSize: this.sizeText(item.artifacts?.payload?.size)
    };
    const installed = !!item.installed;
    const available = item.available !== false;
    const lastTask = tasks.find(task =>
      (task.type === "subsystem-install" || task.type === "subsystem-update") &&
      (task.providerId === item.id || task.appId === `subsystem:${item.id}`)
    );
    const isRunning = lastTask?.status === "running";
    const progress = Math.max(0, Math.min(100, Number(lastTask?.progress) || 0));
    const statusLabel = this.statusLabel(item, installed, available);

    let actionHtml = "";
    if (isRunning) {
      actionHtml = `
        <div style="display: flex; flex-direction: column; gap: 6px; width: 160px;">
          <div class="progress-label" id="subsystem-progress-text-${shell.escapeHtml(item.id)}" style="font-size: var(--os-text-2xs);">${shell.escapeHtml(this.taskText(lastTask, meta.name))}</div>
          <div style="height: 6px; background: var(--os-surface-3, var(--bs-tertiary-bg)); border-radius: 3px; overflow: hidden;"><div id="subsystem-progress-bar-${shell.escapeHtml(item.id)}" style="height: 100%; width:${progress}%; background: var(--os-accent, var(--bs-primary));"></div></div>
        </div>`;
    } else if (installed) {
      actionHtml = `
        <div style="display: flex; align-items: center; gap: 12px;">
          <label class="settings-switch">
            <input type="checkbox" data-subsystem-toggle="${shell.escapeHtml(item.id)}" ${item.enabled ? "checked" : ""}>
            <span></span>
          </label>
          <button class="settings-btn btn-update-subsystem" data-subsystem="${shell.escapeHtml(item.id)}" data-i18n="Update" style="height: 32px;">
            <i class="bi bi-arrow-clockwise"></i> ${shell.t("Update")}
          </button>
        </div>`;
    } else {
      actionHtml = `
        <div>
          <button class="settings-btn settings-btn-primary btn-install-subsystem" data-subsystem="${shell.escapeHtml(item.id)}" ${available ? "" : "disabled"} data-i18n="Download & Install" style="height: 32px;">
            <i class="bi bi-download"></i> ${shell.t("Download & Install")}
          </button>
        </div>`;
    }

    return `
      <div class="settings-row" style="padding: 16px; align-items: flex-start;">
        <div style="font-size: calc(var(--os-text-base) * 1.714); color: var(--os-accent, var(--bs-primary)); width: 40px; text-align: center;">
          <i class="bi bi-${shell.escapeHtml(meta.icon)}"></i>
        </div>
        <div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px;">
          <div style="display: flex; align-items: center; gap: 8px;">
            <strong style="font-size: var(--os-text-base); color: var(--os-text-primary, var(--bs-heading-color));" data-i18n="${shell.escapeHtml(meta.name)}">${shell.escapeHtml(shell.t(meta.name))}</strong>
            <span class="pa-badge ${item.runtimeReady ? 'pa-badge-connected' : installed ? 'pa-badge-warning' : 'pa-badge-disabled'}">
              <span></span>${shell.escapeHtml(shell.t(statusLabel))}
            </span>
          </div>
          <p class="settings-help" style="margin: 0;" data-i18n="${shell.escapeHtml(meta.description)}">${shell.escapeHtml(shell.t(meta.description))}</p>
          ${meta.downloadSize ? `<div style="font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-top: 4px;"><i class="bi bi-cloud-arrow-down"></i> ${shell.t("Download:")} ${shell.escapeHtml(meta.downloadSize)}</div>` : ""}
          ${lastTask?.status === "failed" ? `<div style="color: var(--bs-danger); font-size: var(--os-text-xs); margin-top: 4px;"><i class="bi bi-exclamation-triangle-fill"></i> ${shell.escapeHtml(this.taskText(lastTask, meta.name))}</div>` : ""}
        </div>
        <div>${actionHtml}</div>
      </div>`;
  }

  /** What a task is doing or how it ended, in the page's words; its own message has ids and programs' text. */
  taskText(task, name) {
    const update = task.type === "subsystem-update", failed = task.status === "failed";
    return this.t(failed ? (update ? "{name} was not updated. Try again in a moment." : "{name} was not installed. Try again in a moment.")
      : update ? "Updating {name}…" : "Installing {name}…", { name });
  }

  sizeText(bytes) {
    const size = Number(bytes);
    return Number.isFinite(size) && size > 0 ? `${(size / 1024 ** 2).toFixed(size < 10 * 1024 ** 2 ? 1 : 0)} MB` : "";
  }

  /** The shell passes on every task: this one's bar moves, and nothing else is drawn. */
  onTaskProgress(task = {}) {
    if (!["subsystem-install", "subsystem-update"].includes(task.type)) return;
    const bar = this.container?.querySelector?.(`#subsystem-progress-bar-${this.shell.escapeSelector(String(task.appId || "").replace(/^subsystem:/u, ""))}`);
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, Number(task.progress) || 0))}%`;
  }

  statusLabel(item, installed, available) {
    if (!installed) return available ? "Available" : "Unavailable";
    if (item.enabled && item.runtimeReady) return "Ready";
    if (item.enabled && !item.runtimeReady) return "Setup failed";
    return "Installed";
  }

  async bindEvents(shell, container) {
    container.querySelector("#open-app-center")?.addEventListener("click", () => {
      shell.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.AppCenter" });
    });

    container.querySelectorAll(".btn-install-subsystem").forEach(button => {
      button.addEventListener("click", async event => {
        const id = event.currentTarget.dataset.subsystem;
        await shell.runPanelOperation({
          button: event.currentTarget,
          loadingText: "Starting the installation…",
          successText: shell.t("Installation started in the background."),
          errorPrefix: shell.t("Subsystem install failed")
        }, async () => {
          const token = await shell.ensureElevated();
          const result = await shell.rpc("SubsystemRpc.install", { id }, { elevationToken: token });
          shell.activeTasks = shell.activeTasks || [];
          shell.activeTasks.push({
            id: result.taskId,
            appId: `subsystem:${id}`,
            providerId: id,
            type: "subsystem-install",
            status: "running",
            progress: 5
          });
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        });
      });
    });

    container.querySelectorAll(".btn-update-subsystem").forEach(button => {
      button.addEventListener("click", async event => {
        const id = event.currentTarget.dataset.subsystem;
        await shell.runPanelOperation({
          button: event.currentTarget,
          loadingText: "Starting the update…",
          successText: shell.t("Update started in the background."),
          errorPrefix: shell.t("Subsystem update failed")
        }, async () => {
          const token = await shell.ensureElevated();
          const result = await shell.rpc("SubsystemRpc.update", { id }, { elevationToken: token });
          shell.activeTasks = shell.activeTasks || [];
          shell.activeTasks.push({
            id: result.taskId,
            appId: `subsystem:${id}`,
            providerId: id,
            type: "subsystem-update",
            status: "running",
            progress: 5
          });
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        });
      });
    });

    container.querySelectorAll("[data-subsystem-toggle]").forEach(toggle => {
      toggle.addEventListener("change", async event => {
        const input = event.currentTarget;
        const id = input.dataset.subsystemToggle;
        const enabled = input.checked;
        await shell.runPanelOperation({
          button: input,
          loadingText: enabled ? shell.t("Enabling subsystem...") : shell.t("Disabling subsystem..."),
          successText: enabled ? shell.t("Subsystem enabled.") : shell.t("Subsystem disabled."),
          errorPrefix: shell.t("Subsystem state change failed")
        }, async () => {
          const token = await shell.ensureElevated();
          await shell.rpc("SubsystemRpc.setEnabled", { id, enabled }, { elevationToken: token }).catch((error) => {
            if (error?.code === "SYSTEM_PART_USE_UNKNOWN") throw new PersonError(shell.t("This computer could not check whether something still uses this part of the system. Restart the computer and try again."));
            if (error?.code !== "SYSTEM_PART_IN_USE") throw error;
            throw new PersonError(shell.t("This part of the system is still used by: {programs}. Close them and try again.", { programs: error.details?.programs || "?" }));
          });
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        }).catch(() => {
          input.checked = !enabled;
        });
      });
    });
  }

  async save() {}
}
