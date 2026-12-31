import { escapeHtml } from "@appmage/app-sdk";
import { attempt } from "./panelProblems.js";
// Settings > AI Agent > Permissions: the user's Assistant permission profiles.
//
// Lists the built-in and own profiles; makes one the default for new conversations;
// duplicates any profile to edit it; edits an own profile's rules (allow / ask / deny globs
// over commands, files, RPCs, URLs and app commands) and what each kind of operation does by
// default; deletes own profiles. Changes save at once through AiAgentRpc; a conversation
// keeps its copy until the user accepts "Profile changed — update?" in its header.

const KINDS = [
  { id: "command", label: "Command", placeholder: "git status*" },
  { id: "fileRead", label: "Read file", placeholder: "~/Documents/**" },
  { id: "fileWrite", label: "Write file", placeholder: "~/Projects/**" },
  { id: "rpc", label: "OS operation", placeholder: "OSConfigurationRpc.get*" },
  { id: "url", label: "Web address", placeholder: "https://*.example.com/**" },
  { id: "app", label: "App command", placeholder: "org.appmage.Settings:*" },
  // May the Assistant use this keyring item (by name; it never sees the value)?
  { id: "secret", label: "Keyring secret", placeholder: "GitHub *" },
];
// Where a command or file rule applies, and what the sandbox may reach on the network.
// "privileged": whether the Assistant may ask to run the command as administrator.
const SCOPES = [{ id: "sandboxed", label: "In the sandbox" }, { id: "unsandboxed", label: "Outside the sandbox" }, { id: "privileged", label: "As administrator", commandOnly: true }];
const NETWORK = [
  { id: "none", label: "No network" },
  { id: "allowlist", label: "Package registries and listed hosts" },
  { id: "all", label: "Any host, through the logged proxy" },
];
const ACTIONS = [{ id: "allow", label: "Allow" }, { id: "ask", label: "Ask" }, { id: "deny", label: "Deny" }];
const RISKS = [
  { id: "read", label: "Looking at things", choices: ["allow", "ask", "deny"] },
  { id: "local-write", label: "Changes on this computer", choices: ["allow", "ask", "deny"] },
  { id: "outward", label: "Sending, calling, publishing", choices: ["ask", "deny"] },
  { id: "destructive", label: "Deleting or resetting", choices: ["ask", "deny"] },
  { id: "privileged", label: "Administrator work", choices: ["ask", "deny"] },
];

// What the page says when an action failed.
const FAILED = {
  default: "The profile could not be made the default. Try again in a moment.",
  duplicate: "The profile could not be duplicated. Try again in a moment.",
  delete: "The profile could not be deleted. Try again in a moment.",
  save: "The profile could not be saved. Your changes are still here: check the rules, then try again.",
};

// Seconds an optional request waits in auto mode (matches the server defaults).
const TIMEOUT_DEFAULTS = { read: 60, "local-write": 120, destructive: 300, outward: 600, privileged: 600 };

export class PermissionProfilesEditor {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  /** @param {{rpc:Function}} shell @param {(key:string, vars?:object)=>string} t */
  constructor(shell, t) {
    this.shell = shell;
    this.t = t;
    this.root = null;
    this.data = { defaultId: "default", profiles: [] };
    this.editing = null; // working copy of the profile being edited
  }

  async mount(root) {
    this.root = root;
    this.root.addEventListener("click", (event) => this._onClick(event));
    this.root.addEventListener("change", (event) => this._onChange(event));
    this.root.addEventListener("input", (event) => this._onInput(event));
    await this.reload();
  }

  async reload() {
    try {
      this.data = await this.shell.rpc("AiAgentRpc.listPermissionProfiles", {});
      this.error = null;
      this.unread = false;
    } catch (error) {
      this.log.warn("could not load permission profiles", { error: error?.message });
      this.error = this.t("Could not load permission profiles.");
      this.unread = true;
    }
    this.render();
  }

  render() {
    if (!this.root) return;
    const t = this.t;
    const esc = escapeHtml;
    const cards = this.data.profiles.map((p) => {
      const isDefault = p.id === this.data.defaultId;
      return `<div class="aia-profile-card${isDefault ? " is-default" : ""}${this.editing?.id === p.id ? " is-editing" : ""}" data-profile="${esc(p.id)}">
        <div class="aia-profile-main">
          <div class="aia-profile-name"><span data-i18n-skip>${esc(p.name)}</span>${isDefault ? ` <span class="aia-profile-badge">${esc(t("Default"))}</span>` : ""}${p.builtIn ? ` <span class="aia-profile-badge muted">${esc(t("Built in"))}</span>` : ""}</div>
          <div class="aia-profile-desc" data-i18n-skip>${esc(p.description || "")}</div>
          <div class="aia-profile-meta">${esc(t("{{count}} rules", { count: p.rules.length }))}</div>
        </div>
        <div class="aia-profile-actions">
          ${isDefault ? "" : `<button type="button" class="settings-btn" data-act="default">${esc(t("Use for new conversations"))}</button>`}
          ${p.builtIn ? "" : `<button type="button" class="settings-btn" data-act="edit"><i class="bi bi-pencil"></i> ${esc(t("Edit"))}</button>`}
          <button type="button" class="settings-btn" data-act="duplicate"><i class="bi bi-copy"></i> ${esc(t("Duplicate"))}</button>
          ${p.builtIn ? "" : `<button type="button" class="settings-btn text-danger" data-act="delete" aria-label="${esc(t("Delete"))}"><i class="bi bi-trash"></i></button>`}
        </div>
      </div>`;
    }).join("");
    this.root.innerHTML = `
      ${this.error ? `<div class="aia-profile-error" role="alert">${esc(this.error)}${this.unread ? ` <button type="button" class="settings-btn" data-act="reload">${esc(t("Try again"))}</button>` : ""}</div>` : ""}
      <div class="aia-profile-list" data-human-only>${cards}</div>
      ${this.editing ? this._editorHtml(esc) : ""}`;
  }

  /** Whether an allow rule covers nothing: outside the sandbox and as administrator only the built-in rules do
   * (PermissionProfiles.hasEffect on the server). */
  _hasNoEffect(rule) {
    return rule.kind === "command" && rule.action === "allow" && ["unsandboxed", "privileged"].includes(rule.scope)
      && !this.data.profiles.some((p) => p.builtIn && p.rules.some((r) => r.kind === "command" && r.scope === rule.scope && r.pattern === rule.pattern));
  }

  _editorHtml(esc) {
    const t = this.t;
    const p = this.editing;
    const risks = RISKS.map((r) => `<label class="aia-risk-row"><span>${esc(t(r.label))}</span>
      <select class="settings-select form-select" data-risk="${r.id}">${r.choices.map((c) => `<option value="${c}"${(p.riskDefaults?.[r.id] || (r.id === "read" ? "allow" : "ask")) === c ? " selected" : ""}>${esc(t(ACTIONS.find((a) => a.id === c).label))}</option>`).join("")}</select></label>`).join("");
    const rows = p.rules.map((rule, i) => `<div class="aia-rule-row" data-rule="${i}">
        <select class="settings-select form-select" data-field="kind" aria-label="${esc(t("Kind"))}">${KINDS.map((k) => `<option value="${k.id}"${rule.kind === k.id ? " selected" : ""}>${esc(t(k.label))}</option>`).join("")}</select>
        <input class="settings-input" data-field="pattern" value="${esc(rule.pattern)}" placeholder="${esc(KINDS.find((k) => k.id === rule.kind)?.placeholder || "")}" aria-label="${esc(t("Pattern"))}" spellcheck="false">
        ${["command", "fileRead", "fileWrite"].includes(rule.kind)
          ? `<select class="settings-select form-select aia-rule-scope" data-field="scope" data-value="${escapeHtml(rule.scope || "sandboxed")}" aria-label="${esc(t("Where it applies"))}">${SCOPES.filter((sc) => !sc.commandOnly || rule.kind === "command").map((sc) => `<option value="${sc.id}"${(rule.scope || "sandboxed") === sc.id ? " selected" : ""}>${esc(t(sc.label))}</option>`).join("")}</select>`
          : `<span></span>`}
        <select class="settings-select form-select aia-rule-action" data-field="action" data-value="${escapeHtml(rule.action)}" aria-label="${esc(t("Action"))}">${ACTIONS.map((a) => `<option value="${a.id}"${rule.action === a.id ? " selected" : ""}>${esc(t(a.label))}</option>`).join("")}</select>
        <button type="button" class="settings-btn aia-rule-remove" data-act="remove-rule" aria-label="${esc(t("Remove rule"))}"><i class="bi bi-x-lg"></i></button>
        <p class="aia-rule-idle"${this._hasNoEffect(rule) ? "" : " hidden"}>${esc(t("This rule has no effect. Outside the sandbox and as administrator, a saved rule cannot allow a command."))}</p>
      </div>`).join("");
    return `<div class="aia-profile-editor" data-human-only role="region" aria-label="${esc(t("Edit profile"))}">
      <div class="aia-editor-head">
        <input class="settings-input aia-editor-name" data-field="name" value="${esc(p.name)}" aria-label="${esc(t("Profile name"))}" maxlength="80">
        <input class="settings-input" data-field="description" value="${esc(p.description || "")}" placeholder="${esc(t("What this profile is for"))}" aria-label="${esc(t("Description"))}" maxlength="300">
      </div>
      <h5 class="aia-editor-title">${esc(t("When no rule matches"))}</h5>
      <div class="aia-risk-grid">${risks}</div>
      <h5 class="aia-editor-title">${esc(t("Optional requests in auto mode"))} <span class="aia-editor-hint">${esc(t("Seconds to wait for you before skipping the action (it is never approved by waiting). 0 means always wait."))}</span></h5>
      <div class="aia-risk-grid">${RISKS.map((r) => `<label class="aia-risk-row"><span>${esc(t(r.label))}</span>
        <input class="settings-input aia-timeout-input" type="number" min="0" max="86400" step="1" inputmode="numeric" data-timeout="${r.id}" value="${Number(p.approvalTimeouts?.[r.id] ?? TIMEOUT_DEFAULTS[r.id])}" aria-label="${esc(t("Seconds to wait"))}"></label>`).join("")}</div>
      <h5 class="aia-editor-title">${esc(t("Commands run in a sandbox"))} <span class="aia-editor-hint">${esc(t("They can write only in ~/Assistant and the folders your file rules allow, and never see credentials. Commands set to run outside the sandbox use your full access."))}</span></h5>
      <div class="aia-net-row">
        <label class="aia-risk-row"><span>${esc(t("Network"))}</span>
          <select class="settings-select form-select" data-sandbox="network">${NETWORK.map((n) => `<option value="${n.id}"${(p.sandbox?.network || "allowlist") === n.id ? " selected" : ""}>${esc(t(n.label))}</option>`).join("")}</select></label>
        <input class="settings-input" data-sandbox="hosts" value="${esc((p.sandbox?.hosts || []).join(", "))}" placeholder="${esc(t("More hosts, e.g. docs.example.com, *.example.org"))}" aria-label="${esc(t("Allowed hosts"))}" spellcheck="false"${(p.sandbox?.network || "allowlist") === "allowlist" ? "" : " disabled"}>
      </div>
      <label class="aia-risk-row"><span>${esc(t("Use saved passwords"))}</span>
        <input type="checkbox" data-saved-passwords="enabled"${p.useSavedPasswords === true ? " checked" : ""}></label>
      <p class="aia-editor-hint">${esc(t("In Auto mode, allow the Assistant to fill or generate passwords for the active site without asking each time."))}</p>
      <button type="button" class="settings-btn" data-act="password-activity">${esc(t("View activity in the Assistant"))}</button>
      <label class="aia-risk-row aia-web-row"><span>${esc(t("Web search and page reading"))}</span>
        <input type="checkbox" data-web="enabled"${p.web?.enabled === false ? "" : " checked"} aria-label="${esc(t("Web search and page reading"))}"></label>
      <label class="aia-risk-row aia-web-row"><span>${esc(t("Recall other conversations"))}</span>
        <select class="settings-select form-select" data-memory="crossConversation" aria-label="${esc(t("Recall other conversations"))}">${[["inherit", "As in Agent settings"], ["on", "On"], ["off", "Off"]].map(([v, l]) => `<option value="${v}"${(p.memory?.crossConversation || "inherit") === v ? " selected" : ""}>${esc(t(l))}</option>`).join("")}</select></label>
      <h5 class="aia-editor-title">${esc(t("Rules"))} <span class="aia-editor-hint">${esc(t("Deny wins over ask, ask over allow. * matches anything; in paths, ** crosses folders."))}</span></h5>
      <div class="aia-rule-list">${rows || `<div class="aia-profile-desc">${esc(t("No rules yet."))}</div>`}</div>
      <button type="button" class="settings-btn" data-act="add-rule"><i class="bi bi-plus-lg"></i> ${esc(t("Add rule"))}</button>
      ${this.editError ? `<div class="aia-profile-error" role="alert">${esc(this.editError)}</div>` : ""}
      <div class="aia-editor-foot">
        <button type="button" class="settings-btn" data-act="cancel">${esc(t("Cancel"))}</button>
        <button type="button" class="settings-btn settings-btn-primary" data-act="save">${esc(t("Save profile"))}</button>
      </div>
    </div>`;
  }

  async _onClick(event) {
    const button = event.target.closest("button[data-act]");
    if (!button || !this.root.contains(button)) return;
    const act = button.dataset.act;
    if (act === "reload") return this.reload();
    if (act === "password-activity") {
      if (event.isTrusted) await attempt(this.shell, this.t("The Assistant could not be opened. Try again in a moment."), () => this.shell.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Agent" }), { button });
      return;
    }
    const id = button.closest("[data-profile]")?.dataset.profile;
    const ruleIndex = Number(button.closest("[data-rule]")?.dataset.rule);
    this.error = null;
    try {
      if (act === "default") { await this.shell.rpc("AiAgentRpc.setDefaultPermissionProfile", { id }); await this.reload(); }
      else if (act === "duplicate") {
        const copy = await this.shell.rpc("AiAgentRpc.duplicatePermissionProfile", { id });
        await this.reload();
        this._startEdit(copy);
      } else if (act === "edit") this._startEdit(this.data.profiles.find((p) => p.id === id));
      else if (act === "delete") {
        const profile = this.data.profiles.find((p) => p.id === id);
        const message = this.t("Delete the profile “{{name}}”? Conversations using it keep their copy.", { name: profile?.name || id });
        const confirmed = this.shell.confirmDialog ? await this.shell.confirmDialog(message, { title: this.t("Delete") }) : false;
        if (!confirmed) return;
        await this.shell.rpc("AiAgentRpc.deletePermissionProfile", { id });
        if (this.editing?.id === id) this.editing = null;
        await this.reload();
      } else if (act === "add-rule") { this.editing.rules.push({ kind: "command", pattern: "", action: "allow" }); this.render(); this._focusLastRule(); }
      else if (act === "remove-rule") { this.editing.rules.splice(ruleIndex, 1); this.render(); }
      else if (act === "cancel") { this.editing = null; this.editError = null; this.render(); }
      else if (act === "save") await this._save(button);
    } catch (error) {
      this.log.warn("permission profile action failed", { act, error: error?.message });
      // The server's reason is for the log: it is in English and names internal fields.
      const words = this.t(FAILED[act] || "That didn't work");
      if (act === "save" && this.editing) this.editError = words; else this.error = words;
      this.render();
    }
  }

  _onChange(event) {
    if (!this.editing) return;
    const risk = event.target.dataset.risk;
    if (risk) { this.editing.riskDefaults = { ...this.editing.riskDefaults, [risk]: event.target.value }; return; }
    this._onInput(event);
    if (event.target.dataset.field === "kind") this.render();
  }

  _onInput(event) {
    if (!this.editing) return;
    const timeoutRisk = event.target.dataset.timeout;
    if (timeoutRisk) {
      const value = Math.max(0, Math.min(86400, Math.round(Number(event.target.value) || 0)));
      this.editing.approvalTimeouts = { ...TIMEOUT_DEFAULTS, ...this.editing.approvalTimeouts, [timeoutRisk]: value };
      return;
    }
    if (event.target.dataset.savedPasswords === "enabled") {
      if (event.isTrusted) this.editing.useSavedPasswords = event.target.checked === true;
      else event.target.checked = this.editing.useSavedPasswords === true;
      return;
    }
    if (event.target.dataset.web) {
      this.editing.web = { enabled: event.target.checked };
      return;
    }
    if (event.target.dataset.memory) {
      this.editing.memory = { crossConversation: event.target.value };
      return;
    }
    const sandboxField = event.target.dataset.sandbox;
    if (sandboxField) {
      const sandbox = { network: "allowlist", hosts: [], ...this.editing.sandbox };
      if (sandboxField === "network") sandbox.network = event.target.value;
      else sandbox.hosts = event.target.value.split(/[\s,]+/u).map((h) => h.trim()).filter(Boolean);
      this.editing.sandbox = sandbox;
      if (sandboxField === "network") this.render();
      return;
    }
    const field = event.target.dataset.field;
    if (!field) return;
    const ruleIndex = event.target.closest("[data-rule]")?.dataset.rule;
    if (ruleIndex != null) {
      const rule = this.editing.rules[Number(ruleIndex)];
      rule[field] = event.target.value;
      const note = event.target.closest("[data-rule]").querySelector(".aia-rule-idle");
      if (note) note.hidden = !this._hasNoEffect(rule);
      if (field === "action" || field === "scope") event.target.dataset.value = event.target.value;
    } else {
      this.editing[field] = event.target.value;
    }
  }

  _startEdit(profile) {
    if (!profile) return;
    const { builtIn, ...rest } = structuredClone(profile);
    this.editing = rest;
    this.editError = null;
    this.render();
    this.root.querySelector(".aia-profile-editor")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  _focusLastRule() {
    const inputs = this.root.querySelectorAll(".aia-rule-row [data-field=pattern]");
    inputs[inputs.length - 1]?.focus();
  }

  async _save(button) {
    if (!String(this.editing.name || "").trim()) {
      this.editError = this.t("Give the profile a name.");
      this.render();
      return;
    }
    const profile = { ...this.editing, rules: this.editing.rules.filter((r) => String(r.pattern || "").trim()) };
    button.disabled = true;
    try {
      await this.shell.rpc("AiAgentRpc.savePermissionProfile", { profile });
      this.editing = null;
      this.editError = null;
      await this.reload();
    } finally {
      button.disabled = false;
    }
  }
}

export const PERMISSION_EDITOR_CSS = `
  .aia-profile-list { display: flex; flex-direction: column; gap: 8px; }
  .aia-profile-card { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-card-radius); background: color-mix(in srgb, var(--bs-body-color) 3%, transparent); transition: border-color var(--os-motion-duration-fast), background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); flex-wrap: wrap; }
  .aia-profile-card:hover { border-color: var(--bs-border-color); background: color-mix(in srgb, var(--bs-body-color) 6%, transparent); }
  .aia-profile-card.is-default { border-color: color-mix(in srgb, var(--bs-primary) 50%, transparent); }
  .aia-profile-card.is-editing { box-shadow: 0 0 0 2px color-mix(in srgb, var(--bs-primary) 35%, transparent); }
  .aia-profile-main { flex: 1 1 240px; min-inline-size: 0; }
  .aia-profile-name { font-weight: 600; font-size: calc(var(--os-text-base) * 0.964); }
  .aia-profile-badge { font-size: calc(var(--os-text-base) * 0.75); font-weight: 600; padding: 1px 7px; border-radius: var(--os-radius-pill); background: color-mix(in srgb, var(--bs-primary) 16%, transparent); color: var(--bs-primary); margin-inline-start: 4px; }
  .aia-profile-badge.muted { background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); color: var(--bs-secondary-color); }
  .aia-profile-desc, .aia-profile-meta { font-size: var(--os-text-xs); color: var(--bs-secondary-color); }
  .aia-profile-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .aia-profile-error { color: var(--bs-danger); font-size: calc(var(--os-text-base) * 0.893); margin: 6px 0; }
  .aia-profile-editor { margin-block-start: 12px; padding: 14px; border-radius: var(--os-radius-md); border: 1px solid var(--bs-border-color); background: color-mix(in srgb, var(--bs-body-color) 4%, transparent); display: flex; flex-direction: column; gap: 10px; animation: aia-editor-in var(--os-motion-duration-base) var(--os-motion-easing-standard); }
  @keyframes aia-editor-in { from { opacity: 0; transform: translateY(-4px); } }
  .aia-editor-head { display: grid; grid-template-columns: minmax(140px, 1fr) minmax(180px, 2fr); gap: 8px; }
  .aia-editor-name { font-weight: 600; }
  .aia-editor-title { font-size: calc(var(--os-text-base) * 0.893); font-weight: 600; margin: 6px 0 0; }
  .aia-editor-hint { font-weight: 400; color: var(--bs-secondary-color); margin-inline-start: 6px; }
  .aia-timeout-input { max-width: 110px; justify-self: end; }
  .aia-risk-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 6px 14px; }
  .aia-risk-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: calc(var(--os-text-base) * 0.893); }
  .aia-risk-row select { max-inline-size: 110px; }
  .aia-rule-list { display: flex; flex-direction: column; gap: 6px; }
  .aia-rule-row { display: grid; grid-template-columns: 130px minmax(120px, 1fr) 150px 96px 34px; gap: 6px; align-items: center; }
  .aia-rule-idle { grid-column: 1 / -1; margin: 0; font-size: var(--os-text-xs); color: var(--bs-secondary-color); }
  .aia-rule-scope[data-value="unsandboxed"] { color: var(--bs-warning-text-emphasis, var(--bs-warning)); }
  .aia-rule-scope[data-value="privileged"] { color: var(--bs-danger-text-emphasis, var(--bs-danger)); }
  .aia-net-row { display: grid; grid-template-columns: minmax(240px, 1fr) minmax(200px, 1.4fr); gap: 8px 14px; align-items: center; }
  .aia-rule-row .settings-input { font-family: var(--bs-font-monospace); font-size: var(--os-text-xs); }
  .aia-rule-action[data-value="deny"] { color: var(--bs-danger); }
  .aia-rule-action[data-value="allow"] { color: var(--bs-success); }
  .aia-rule-remove { padding-inline: 8px; }
  .aia-editor-foot { display: flex; justify-content: flex-end; gap: 8px; }
  @media (max-width: 640px) { .aia-editor-head, .aia-rule-row, .aia-net-row { grid-template-columns: 1fr; } }
`;
