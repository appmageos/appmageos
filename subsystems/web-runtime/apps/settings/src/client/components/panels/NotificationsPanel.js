// Settings > Notifications. "Group by app" is the setting notifications.groupByApp:
// "theme" follows the desktop style (its ux.notifications.group), "on" and "off" override it.
// The Assistant changes the same setting (OSConfigurationRpc.setSetting, settings-schema.json).
//
// Focus modes (which one is on, and each mode's allowed apps and people, schedule and
// automatic rules) and each app's priority (urgent, normal, quiet). All through NotificationRpc,
// the same calls the Assistant and the Quick Settings tile use.
import { escapeHtml as esc } from "@appmage/app-sdk";
import { appName, appNameMark } from "@appmage/app-sdk/app-name";
import { readTime, timeField } from "@appmage/app-sdk/time-field";
const STYLE_ID = "settings-notifications-style";
const STYLES = `
  .ntp { display: flex; flex-direction: column; gap: 14px; }
  .ntp-card { border: 1px solid var(--os-border-color, rgba(127,127,127,.25)); border-radius: var(--os-card-radius); padding: 14px 16px;
    background: var(--os-surface-1, transparent); display: flex; flex-direction: column; gap: 10px; }
  .ntp-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .ntp-row-info { display: flex; flex-direction: column; gap: 2px; min-inline-size: 0; flex: 1 1 260px; }
  .ntp-label { font-weight: var(--os-weight-semibold, 600); font-size: var(--os-text-sm); }
  .ntp-desc { font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .ntp-select { min-inline-size: 180px; }
  .ntp-card > .ntp-row-info { flex: none; }
  .ntp-title { font-size: var(--os-text-md, 1rem); font-weight: var(--os-weight-semibold, 600); margin: 0; }
  .ntp-modes { display: flex; flex-wrap: wrap; gap: 8px; }
  .ntp-mode { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: var(--os-radius-pill, 999px); cursor: pointer;
    border: 1px solid var(--os-border-color, rgba(127,127,127,.3)); background: transparent; color: inherit;
    transition: background var(--os-motion-duration-fast, .15s) ease, border-color var(--os-motion-duration-fast, .15s) ease, transform var(--os-motion-duration-fast, .1s) ease; }
  .ntp-mode:hover { background: var(--os-hover-bg, rgba(127,127,127,.12)); }
  .ntp-mode:active { transform: scale(.97); }
  .ntp-mode.editing { border-color: var(--os-accent, var(--bs-primary)); }
  .ntp-mode .ntp-on { font-size: var(--os-text-xs); color: var(--os-accent, var(--bs-primary)); }
  .ntp-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 6px 12px; max-block-size: 220px; overflow: auto; }
  .ntp-check { display: flex; align-items: center; gap: 6px; font-size: var(--os-text-sm); min-inline-size: 0; }
  .ntp-check span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ntp-days { display: flex; flex-wrap: wrap; gap: 8px; }
  .ntp-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
  .ntp-prio { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; align-items: center; max-block-size: 320px; overflow: auto; }
  .ntp-prio select { min-inline-size: 130px; }
`;

export const GROUP_CHOICES = Object.freeze(["theme", "on", "off"]);
export const PRIORITY_CHOICES = Object.freeze(["urgent", "normal", "quiet"]);
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];


export default class NotificationsPanel {
  static id = "notifications";
  static label = "Notifications";
  static icon = "bi bi-bell-fill";
  static position = 125;
  static adminOnly = false;
  static immediate = true;

  get log() {
    return this.shell?.log || (this._log ||= new window.Logger("NotificationsPanel"));
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    return window.translationManager?.t ? window.translationManager.t(key, replacements) : key;
  }

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    if (typeof document !== "undefined" && !document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = STYLES;
      document.head.appendChild(style);
    }
    const [settings, focus, apps] = await Promise.all([
      // Read each time the page is drawn: it is drawn again after a change. Not caught: an empty list of focus modes or
      // apps would say that there are none.
      shell.rpc("OSConfigurationRpc.getSettings", { name: "notifications" }),
      shell.rpc("NotificationRpc.getFocus"),
      shell.rpc("DesktopAppRegistryRpc.listApps"),
    ]);
    this.focus = { active: null, appPriority: {}, ...focus, modes: Array.isArray(focus?.modes) ? focus.modes : [] };
    // Background helpers (visible: false in the registry, such as baresip) are not apps people know.
    this.apps = (Array.isArray(apps) ? apps : []).filter((a) => a?.id && a.hidden !== true && a.noDisplay !== true && a.visible !== false)
      .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
    this.editingId ||= this.focus.active?.id || this.focus.modes[0]?.id || null;
    const current = GROUP_CHOICES.includes(settings?.groupByApp) ? settings.groupByApp : "theme";
    const names = { theme: this.t("Desktop style default"), on: this.t("On"), off: this.t("Off") };
    container.innerHTML = `
      <div class="ntp" data-notifications-panel>
        ${this.renderFocus()}
        <section class="ntp-card">
          <div class="ntp-row">
            <div class="ntp-row-info">
              <span class="ntp-label">${this.t("Group by app")}</span>
              <span class="ntp-desc">${this.t("Show one heading per app in the notification centre, newest app first. Each group folds and clears on its own.")}</span>
            </div>
            <select class="settings-select form-select ntp-select" id="notifications-group-by-app" aria-label="${this.t("Group by app")}">
              ${GROUP_CHOICES.map((value) => `<option value="${esc(value)}" ${value === current ? "selected" : ""}>${names[value]}</option>`).join("")}
            </select>
          </div>
          <div class="ntp-row">
            <div class="ntp-row-info">
              <span class="ntp-label">${this.t("On ultrawide displays")}</span>
              <span class="ntp-desc">${this.t("Where notifications pop up on a display that is much wider than it is high.")}</span>
            </div>
            <select class="settings-select form-select ntp-select" id="notifications-wide-screens" aria-label="${this.t("On ultrawide displays")}">
              <option value="edge" ${settings?.wideScreens === "middle" ? "" : "selected"}>${this.t("At the edge")}</option>
              <option value="middle" ${settings?.wideScreens === "middle" ? "selected" : ""}>${this.t("Near the middle")}</option>
            </select>
          </div>
        </section>
        ${this.renderPriorities()}
        ${this.renderSummaries(settings)}
      </div>`;
  }

  /** One-line summaries of busy stacks, and the apps never sent to a model. */
  renderSummaries(settings) {
    const on = settings?.aiSummaries !== false;
    const excluded = new Set(Array.isArray(settings?.summaryExcludedApps) ? settings.summaryExcludedApps : []);
    const rows = this.apps.map((a) => `<label class="ntp-check"><input type="checkbox" class="form-check-input" data-summary-exclude="${esc(a.id)}" ${excluded.has(a.id) ? "checked" : ""} ${on ? "" : "disabled"}><span ${appNameMark(a)}>${esc(appName(a, (name) => this.t(name)))}</span></label>`).join("");
    return `
      <section class="ntp-card" data-summaries-card>
        <h3 class="ntp-title">${this.t("Summaries")}</h3>
        <div class="ntp-row">
          <div class="ntp-row-info">
            <span class="ntp-label">${this.t("Summarize busy notifications")}</span>
            <span class="ntp-desc">${this.t("When four or more notifications are waiting, the notification centre shows one line about them, written by the Assistant's background model. Notifications an app marks private are never sent.")}</span>
          </div>
          <input type="checkbox" class="form-check-input" role="switch" id="notifications-ai-summaries" aria-label="${this.t("Summarize busy notifications")}" ${on ? "checked" : ""}>
        </div>
        <span class="ntp-desc">${this.t("Leave these apps out of summaries:")}</span>
        <div class="ntp-grid">${rows || `<span class="ntp-desc">${this.t("No apps found")}</span>`}</div>
      </section>`;
  }

  modeName(mode) {
    return mode?.builtin ? this.t(mode.name) : (mode?.name || "");
  }

  renderFocus() {
    const { active, modes, source, until } = this.focus;
    const activeId = active?.id || "off";
    const sourceText = !active ? this.t("Every notification pops up as usual.")
      : source === "schedule" ? this.t("On by schedule.")
      : source === "auto" ? this.t("On automatically (full screen or screen sharing).")
      : until ? this.t("On until {time}.", { time: new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) })
      : this.t("On until you turn it off.");
    return `
      <section class="ntp-card" data-focus-card>
        <h3 class="ntp-title">${this.t("Focus")}</h3>
        <div class="ntp-row">
          <div class="ntp-row-info">
            <span class="ntp-label">${this.t("Focus mode")}</span>
            <span class="ntp-desc" id="focus-mode-status">${esc(sourceText)} ${this.t("Held notifications still wait in the notification centre.")}</span>
          </div>
          <select class="settings-select form-select ntp-select" id="focus-mode-select" aria-label="${this.t("Focus mode")}">
            <option value="off" ${activeId === "off" ? "selected" : ""}>${this.t("Off")}</option>
            ${modes.map((m) => `<option value="${esc(m.id)}" ${m.id === activeId ? "selected" : ""}>${esc(this.modeName(m))}</option>`).join("")}
          </select>
        </div>
        <div class="ntp-row-info"><span class="ntp-label">${this.t("Edit a focus mode")}</span></div>
        <div class="ntp-modes" role="list">
          ${modes.map((m) => `<button type="button" class="ntp-mode ${m.id === this.editingId ? "editing" : ""}" data-edit-mode="${esc(m.id)}" role="listitem">
            <i class="bi ${esc(m.icon || "bi-bullseye")}"></i>${esc(this.modeName(m))}${m.id === active?.id ? `<span class="ntp-on">${this.t("On")}</span>` : ""}</button>`).join("")}
          <button type="button" class="ntp-mode" id="focus-mode-new"><i class="bi bi-plus-lg"></i>${this.t("New focus mode")}</button>
        </div>
        <div id="focus-mode-editor">${this.renderEditor()}</div>
      </section>`;
  }

  renderEditor() {
    const mode = this.draft || this.focus.modes.find((m) => m.id === this.editingId);
    if (!mode) return "";
    const days = mode.schedule?.days || [1, 2, 3, 4, 5];
    const appChecks = this.apps.map((a) => `<label class="ntp-check"><input type="checkbox" class="form-check-input" data-allow-app="${esc(a.id)}" ${mode.allowApps.includes(a.id) ? "checked" : ""}><span ${appNameMark(a)}>${esc(appName(a, (name) => this.t(name)))}</span></label>`).join("");
    return `
      <div class="ntp-card" data-mode-editor="${esc(mode.id)}">
        <div class="ntp-row">
          <div class="ntp-row-info"><span class="ntp-label">${this.t("Name")}</span></div>
          <input class="form-control ntp-select" id="focus-edit-name" maxlength="60" value="${esc(this.modeName(mode))}" ${mode.builtin ? "readonly" : ""}>
        </div>
        <div class="ntp-row-info">
          <span class="ntp-label">${this.t("Apps that get through")}</span>
          <span class="ntp-desc">${this.t("Their notifications pop up and sound while this mode is on.")}</span>
        </div>
        <div class="ntp-grid">${appChecks || `<span class="ntp-desc">${this.t("No apps found")}</span>`}</div>
        <div class="ntp-row">
          <div class="ntp-row-info">
            <span class="ntp-label">${this.t("People who get through")}</span>
            <span class="ntp-desc">${this.t("Names, emails or phone numbers from Contacts, separated by commas. Applies to chat, mail and calls.")}</span>
          </div>
          <input class="form-control" style="flex:1 1 260px" id="focus-edit-people" list="focus-people-list" value="${esc(mode.allowPeople.join(", "))}">
          <datalist id="focus-people-list"></datalist>
        </div>
        <label class="ntp-check"><input type="checkbox" class="form-check-input" id="focus-edit-urgent" ${mode.allowUrgent ? "checked" : ""}><span>${this.t("Let urgent apps through")}</span></label>
        <label class="ntp-check"><input type="checkbox" class="form-check-input" id="focus-edit-schedule" ${mode.schedule ? "checked" : ""}><span>${this.t("Turn on by schedule")}</span></label>
        <div class="ntp-row">
          <div class="ntp-days">${DAY_NAMES.map((d, i) => `<label class="ntp-check"><input type="checkbox" class="form-check-input" data-day="${i}" ${days.includes(i) ? "checked" : ""}><span>${this.t(d)}</span></label>`).join("")}</div>
          <span class="ntp-check">${this.t("From")} <input type="text" size="8" class="form-control" aria-label="${this.t("From")}" id="focus-edit-start" value="${esc(mode.schedule?.start || "22:00")}"> ${this.t("to")} <input type="text" size="8" class="form-control" aria-label="${this.t("to")}" id="focus-edit-end" value="${esc(mode.schedule?.end || "07:00")}"></span>
        </div>
        <label class="ntp-check"><input type="checkbox" class="form-check-input" id="focus-edit-fullscreen" ${mode.auto?.fullscreen ? "checked" : ""}><span>${this.t("Turn on when a game or app is full screen")}</span></label>
        <label class="ntp-check"><input type="checkbox" class="form-check-input" id="focus-edit-share" ${mode.auto?.screenShare ? "checked" : ""}><span>${this.t("Turn on while the screen is shared or recorded")}</span></label>
        <div class="ntp-actions">
          ${this.draft ? "" : `<button type="button" class="btn btn-outline-secondary btn-sm" id="focus-edit-delete">${mode.builtin ? this.t("Reset") : this.t("Delete")}</button>`}
          <button type="button" class="btn btn-primary btn-sm" id="focus-edit-save">${this.t("Save")}</button>
        </div>
      </div>`;
  }

  renderPriorities() {
    const prio = this.focus.appPriority || {};
    const names = { urgent: this.t("Urgent"), normal: this.t("Normal"), quiet: this.t("Quiet") };
    const rows = this.apps.map((a) => {
      const value = PRIORITY_CHOICES.includes(prio[a.id]) ? prio[a.id] : "normal";
      return `<span class="ntp-check"><span ${appNameMark(a)}>${esc(appName(a, (name) => this.t(name)))}</span></span>
        <select class="settings-select form-select form-select-sm" data-app-priority="${esc(a.id)}" aria-label="${esc(appName(a, (name) => this.t(name)))}">
          ${PRIORITY_CHOICES.map((v) => `<option value="${esc(v)}" ${v === value ? "selected" : ""}>${names[v]}</option>`).join("")}
        </select>`;
    }).join("");
    return `
      <section class="ntp-card" data-priority-card>
        <h3 class="ntp-title">${this.t("App priority")}</h3>
        <span class="ntp-desc">${this.t("Urgent apps get through focus modes that allow them. Quiet apps never pop up or sound; they wait in the notification centre.")}</span>
        <div class="ntp-prio">${rows || `<span class="ntp-desc">${this.t("No apps found")}</span>`}</div>
      </section>`;
  }

  /** The mode as the editor shows it now. */
  readEditor(container) {
    const base = this.draft || this.focus.modes.find((m) => m.id === this.editingId);
    if (!base) return null;
    const q = (sel) => container.querySelector(sel);
    const name = (q("#focus-edit-name")?.value || "").trim();
    const days = [...container.querySelectorAll("[data-day]")].filter((el) => el.checked).map((el) => Number(el.dataset.day));
    const id = this.draft
      ? (name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40) || `focus-${Date.now().toString(36)}`)
      : base.id;
    return {
      id,
      name: base.builtin ? base.name : (name || base.name),
      icon: base.icon,
      allowApps: [...container.querySelectorAll("[data-allow-app]")].filter((el) => el.checked).map((el) => el.dataset.allowApp),
      allowPeople: (q("#focus-edit-people")?.value || "").split(",").map((s) => s.trim()).filter(Boolean),
      allowUrgent: Boolean(q("#focus-edit-urgent")?.checked),
      schedule: q("#focus-edit-schedule")?.checked ? { days, start: readTime(q("#focus-edit-start")?.value), end: readTime(q("#focus-edit-end")?.value) } : null,
      auto: { fullscreen: Boolean(q("#focus-edit-fullscreen")?.checked), screenShare: Boolean(q("#focus-edit-share")?.checked) },
    };
  }

  async call(shell, method, input) {
    try {
      const result = await shell.rpc(method, input);
      if (result?.ok === false || result?.success === false) throw new Error(result.error || "Refused");
      shell.showStatus?.(this.t("Saved"), "success");
      return result;
    } catch (err) {
      this.log.warn("Notification setting failed", { method, error: err?.message });
      shell.showStatus?.(this.t("Could not save that change."), "error");
      return null;
    }
  }

  async rerender(shell, container) {
    await this.render(shell, container);
    await this.bindEvents(shell, container);
  }

  async bindEvents(shell, container) {
    container.querySelector("#notifications-group-by-app")?.addEventListener("change", async (e) => {
      if (!await this.call(shell, "OSConfigurationRpc.setSetting", { group: "notifications", key: "groupByApp", value: e.target.value })) await this.rerender(shell, container);
    });
    container.querySelector("#focus-mode-select")?.addEventListener("change", async (e) => {
      await this.call(shell, "NotificationRpc.setFocusMode", { mode: e.target.value });
      await this.rerender(shell, container); // also when refused: the mode that is on
    });
    container.querySelectorAll?.("[data-edit-mode]")?.forEach((btn) => btn.addEventListener("click", async () => {
      this.draft = null;
      this.editingId = btn.dataset.editMode;
      await this.rerender(shell, container);
    }));
    container.querySelector("#focus-mode-new")?.addEventListener("click", async () => {
      this.draft = { id: "new", name: "", icon: "bi-bullseye", builtin: false, allowApps: [], allowPeople: [], allowUrgent: true, schedule: null, auto: { fullscreen: false, screenShare: false } };
      const editor = container.querySelector("#focus-mode-editor");
      if (editor) { editor.innerHTML = this.renderEditor(); this.bindEditor(shell, container); }
    });
    container.querySelector("#notifications-wide-screens")?.addEventListener("change", (e) => this.call(shell, "OSConfigurationRpc.setSetting", { group: "notifications", key: "wideScreens", value: e.target.value }));
    container.querySelector("#notifications-ai-summaries")?.addEventListener("change", async (e) => {
      if (await this.call(shell, "OSConfigurationRpc.setSetting", { group: "notifications", key: "aiSummaries", value: e.target.checked })) {
        container.querySelectorAll("[data-summary-exclude]").forEach((box) => { box.disabled = !e.target.checked; });
      } else e.target.checked = !e.target.checked;
    });
    container.querySelectorAll?.("[data-summary-exclude]")?.forEach((box) => box.addEventListener("change", async () => {
      if (!await this.call(shell, "NotificationRpc.setSummaryExcluded", { appId: box.dataset.summaryExclude, excluded: box.checked })) box.checked = !box.checked;
    }));
    container.querySelectorAll?.("[data-app-priority]")?.forEach((select) => select.addEventListener("change", async () => {
      const appId = select.dataset.appPriority, priority = select.value;
      if (await this.call(shell, "NotificationRpc.setAppPriority", { appId, priority })) this.focus.appPriority = { ...this.focus.appPriority, [appId]: priority };
      else select.value = this.focus.appPriority?.[appId] || "normal";
    }));
    this.bindEditor(shell, container);
  }

  bindEditor(shell, container) {
    const times = ["#focus-edit-start", "#focus-edit-end"].map((id) => container.querySelector(id)).filter(Boolean).map((input) => timeField(input, { rpc: (...call) => shell.rpc(...call) }));
    container.querySelector("#focus-edit-save")?.addEventListener("click", async () => {
      const mode = this.readEditor(container);
      if (!mode) return;
      if (!mode.name) { shell.showStatus?.(this.t("Give the focus mode a name"), "error"); return; }
      // A new mode's id comes from its name: one that exists would be replaced.
      if (this.draft && this.focus.modes.some((m) => m.id === mode.id || this.modeName(m).toLowerCase() === mode.name.toLowerCase())) {
        shell.showStatus?.(this.t("There is a focus mode with this name already."), "error");
        return;
      }
      if (mode.schedule && !(mode.schedule.start && mode.schedule.end)) {
        shell.showStatus?.(this.t("Enter a time, for example {example}.", { example: times[0].example() }), "error");
        times.find((field) => !field.value)?.refuse();
        return;
      }
      const saved = await this.call(shell, "NotificationRpc.saveFocusMode", mode);
      if (saved) { this.draft = null; this.editingId = saved.mode?.id || mode.id; await this.rerender(shell, container); }
    });
    container.querySelector("#focus-edit-delete")?.addEventListener("click", async () => {
      const mode = this.focus.modes.find((m) => m.id === this.editingId);
      if (!mode) return;
      const question = mode.builtin ? "Reset “{name}” to how it was at first? Your changes to it are lost." : "Delete the focus mode “{name}”?";
      if (!await shell.destructiveDialog(this.t(question, { name: this.modeName(mode) }), { title: this.t("Focus"), labels: { primary: this.t(mode.builtin ? "Reset" : "Delete"), secondary: this.t("Cancel") } })) return;
      if (await this.call(shell, "NotificationRpc.deleteFocusMode", { id: mode.id })) {
        if (!mode.builtin) this.editingId = null;
        await this.rerender(shell, container);
      }
    });
    const people = container.querySelector("#focus-edit-people");
    people?.addEventListener("focus", async () => {
      if (this._peopleLoaded) return;
      this._peopleLoaded = true;
      const contacts = await shell.rpc("ContactsRpc.listContacts", {}).catch((error) => { this.log.warn("Contacts not read for suggestions", { error: error?.message }); return []; });
      const list = container.querySelector("#focus-people-list");
      const items = Array.isArray(contacts) ? contacts : (contacts?.contacts || contacts?.items || []);
      if (list) list.innerHTML = items.slice(0, 500).map((c) => `<option value="${esc(c.name || c.displayName || c.emails?.[0]?.value || "")}"></option>`).join("");
    }, { once: true });
  }

  /** Changes apply immediately (immediate panel); nothing is held back for Apply. */
  async save() {
    return true;
  }
}
