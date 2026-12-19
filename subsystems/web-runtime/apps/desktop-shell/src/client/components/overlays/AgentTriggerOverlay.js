import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { contractError } from "@appmage/app-sdk/component";
import { command, state } from "@appmage/app-sdk/component";
import { createTransientTargetGuard, transientTargetSchema } from "../../DesktopTransientTarget.js";
import { launchPopupApplication, verifyNativeApplication } from "../../DesktopApplicationLaunch.js";

export function eligibleAgentPhoneAccounts(accounts) {
  if (!Array.isArray(accounts)) throw contractError("READBACK_FAILED", "Phone account inventory is unavailable");
  const eligible = accounts.filter(account => account?.providerId === "sip-voip" && account.agentAccess?.enabled === true
    && Array.isArray(account.agentAccess?.services) && account.agentAccess.services.includes("voip"));
  if (eligible.length > 100) throw contractError("READBACK_FAILED", "Phone inventory exceeds the bounded popover contract");
  const ids = eligible.map(account => account.id);
  if (ids.some(id => typeof id !== "string" || !id || id.length > 256) || new Set(ids).size !== ids.length)
    throw contractError("READBACK_FAILED", "Phone account identities are invalid or ambiguous");
  return eligible.sort((a, b) => a.id.localeCompare(b.id));
}
const incomingAgentPolicy = account => account.config?.agentIncomingPolicy || (account.config?.agentReceiveCalls ? "agent-auto" : "human");
const enabledSchema = { type: "object", additionalProperties: false, required: ["target", "enabled"], properties: { target: transientTargetSchema, enabled: { type: "boolean" } } };

/**
 * AgentTriggerOverlay
 *
 * Streamlined popover content for the Assistant panel applet in the shared
 * "system_overlay" native window. Offers quick launch for the AI Assistant,
 * desktop avatar toggle, and direct navigation to Mascot & System settings.
 */
export class AgentTriggerOverlay extends DesktopComponentBase {
  _transient = createTransientTargetGuard(this, () => this.element, "Agent popover");

  agentState = state({
    id: "desktop.agent.state", description: "Confirmed popover flags and opted-in phone IDs only; no prompts, credentials or account labels."
  }, function () {
    return { active: this._transient.ready(), ready: this.isSettingsReady(), target: this._transient.current(),
      enabled: this.settingsReady ? this.agentEnabled : null, avatarEnabled: this.settingsReady ? this.avatarEnabled : null,
      wakeWordEnabled: this.settingsReady ? this.wakeWordEnabled : null,
      phoneAccountIds: this.settingsReady ? this.agentPhoneAccounts.map(account => account.id) : [],
      receiveCalls: this.settingsReady ? this.agentReceiveCalls : null, receiveCallsMixed: this.settingsReady ? this.agentReceiveCallsMixed : null };
  });

  setAgentEnabled = command({
    id: "desktop.agent.enabled.set", risk: "local-write", description: "Set the user Assistant master preference with a leaf patch and canonical readback; availability validation remains in the owning RPC.",
    inputSchema: enabledSchema, enabled() { return this.isSettingsReady(); },
    verify(input, _result, context) { return this.verifyPreference("settings", settings => settings?.enabled, input, context); }
  }, function (input, context) {
    return this.writePreference("settings", enabled => this.rpc("AiAgentRpc.saveAgentSettings", { settings: { enabled }, scope: "user" }), settings => settings?.enabled, input, context);
  });

  setAvatarEnabled = command({
    id: "desktop.agent.avatar.set", risk: "local-write", description: "Set only avatar.enabled and verify the saved preference, not renderer visibility.",
    inputSchema: enabledSchema, enabled() { return this.isSettingsReady(); },
    verify(input, _result, context) { return this.verifyPreference("settings", settings => settings?.avatar?.enabled, input, context); }
  }, function (input, context) {
    return this.writePreference("settings", enabled => this.rpc("AiAgentRpc.saveAgentSettings", { settings: { avatar: { enabled } }, scope: "user" }), settings => settings?.avatar?.enabled, input, context);
  });

  setWakewordEnabled = command({
    id: "desktop.agent.wakeword.set", risk: "local-write", description: "Set wakeword enabled through its owning RPC and verify configuration, not microphone health or keyword recognition.",
    inputSchema: enabledSchema, enabled() { return this.isSettingsReady(); },
    verify(input, _result, context) { return this.verifyPreference("wake", wake => wake?.config?.enabled, input, context); }
  }, function (input, context) {
    return this.writePreference("wake", enabled => this.rpc("WakeWordRpc.setEnabled", { enabled }), wake => wake?.config?.enabled ?? wake?.enabled, input, context);
  });

  setReceiveCalls = command({
    id: "desktop.agent.calls.set", risk: "local-write", description: "Set inbound policy only on the exact already-opted-in phone snapshot; partial failures stay failures. Never grants account access.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "enabled", "accountIds"], properties: {
      target: transientTargetSchema, enabled: { type: "boolean" }, accountIds: { type: "array", maxItems: 100, items: { type: "string", maxLength: 256 } }
    } },
    enabled() { return this.isSettingsReady() && this.agentPhoneAccounts.length > 0; },
    async verify({ target, enabled, accountIds }, _result, { signal } = {}) {
      const current = await this.readConfirmedSettings(target, signal);
      if (JSON.stringify([...accountIds].sort()) !== JSON.stringify(current.accounts.map(account => account.id)))
        throw contractError("STALE_TARGET", "Opted-in phone inventory changed during verification");
      return { passed: current.accounts.every(account => incomingAgentPolicy(account) === (enabled ? "agent-auto" : "human")), scope: "canonical-opted-in-phone-policy" };
    }
  }, function ({ target, enabled, accountIds }, { signal }) {
    return this.runPopoverOperation(target, signal, async () => {
      if (!accountIds.length || accountIds.some(id => !id) || new Set(accountIds).size !== accountIds.length)
        throw contractError("INVALID_COMMAND_INPUT", "A nonempty unique phone-ID snapshot is required");
      const current = await this.readConfirmedSettings(target, signal);
      if (JSON.stringify([...accountIds].sort()) !== JSON.stringify(current.accounts.map(account => account.id)))
        throw contractError("STALE_TARGET", "Opted-in phone inventory changed");
      try {
        for (const account of current.accounts) {
          this._transient.assert(target, signal);
          const result = await this.rpc("AccountRpc.updateAccount", { accountId: account.id,
            config: { agentIncomingPolicy: enabled ? "agent-auto" : "human", agentReceiveCalls: enabled } });
          this._transient.assert(target, signal);
          if (result?.id !== account.id || incomingAgentPolicy(result) !== (enabled ? "agent-auto" : "human"))
            throw contractError("VERIFICATION_FAILED", "Phone policy update was not acknowledged");
        }
      } finally { await this.readConfirmedSettings(target, signal); }
      return { accountIds: current.accounts.map(account => account.id) };
    });
  });

  openApplication = command({
    id: "desktop.agent.application.open", risk: "local-write", description: "Open Assistant or its actual Settings internal view, observe native window identity, then dismiss only the originating popup. App readiness/view verification is separate.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "destination"], properties: { target: transientTargetSchema,
      destination: { type: "string", enum: ["chat", "ai-agent", "avatar"] } } },
    enabled() { return this.isSettingsReady(); },
    verify(_input, result, { signal } = {}) { return verifyNativeApplication(this, result, signal); }
  }, function ({ target, destination }, { signal }) {
    return this.runPopoverOperation(target, signal, () => launchPopupApplication(this, this._transient, target, signal,
      destination === "chat" ? "org.appmage.Agent" : "org.appmage.Settings", destination === "chat" ? {} : { tab: destination }));
  });

  isSettingsReady() { return this._transient.ready() && this.settingsReady === true && !this.commandBusy; }

  async readConfirmedSettings(target, signal) {
    this._transient.assert(target, signal);
    let observed;
    try { observed = await this.readAgentSettings(); }
    catch (error) {
      this._transient.assert(target, signal); this.settingsReady = false;
      this._renderContent(); this.applicationContract?.notify("desktop.agent.state"); throw error;
    }
    this._transient.assert(target, signal); this.publishAgentSettings(observed); return observed;
  }

  async runPopoverOperation(target, signal, operation) {
    this._transient.assert(target, signal);
    if (this.commandBusy) throw contractError("CONTROL_NOT_ACTIONABLE", "An Agent popover operation is already running");
    this.commandBusy = true; this._settingsEpoch++; this.applicationContract?.notify("desktop.agent.state");
    try { return await operation(); }
    finally {
      this.commandBusy = false;
      const current = this._transient.current();
      if (current?.requestId === target.requestId && current.generation === target.generation) {
        this._renderContent(); this.applicationContract?.notify("desktop.agent.state");
      }
    }
  }

  writePreference(field, write, value, { target, enabled }, { signal }) {
    return this.runPopoverOperation(target, signal, async () => {
      await this.readConfirmedSettings(target, signal);
      const saved = await write(enabled);
      this._transient.assert(target, signal);
      if (saved?.success === false || saved?.ok === false || value(saved) !== enabled)
        throw contractError("VERIFICATION_FAILED", "Agent preference write was not acknowledged");
      await this.readConfirmedSettings(target, signal); return { field, enabled };
    });
  }

  async verifyPreference(field, value, { target, enabled }, { signal } = {}) {
    return { passed: value((await this.readConfirmedSettings(target, signal))[field]) === enabled, scope: "canonical-agent-preference" };
  }

  static styles = `
    .os-agent-overlay-host {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 6px 8px;
      color: var(--os-text-primary, var(--bs-body-color));
      width: 100%;
      box-sizing: border-box;
    }
    .os-agent-overlay-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 10px;
      border-radius: var(--os-radius-sm);
      font-size: calc(var(--os-text-base) * 0.893);
      user-select: none;
    }
    .os-agent-overlay-row.clickable {
      cursor: pointer;
      transition: background var(--os-motion-duration-fast);
    }
    .os-agent-overlay-row.clickable:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
    }
    .os-agent-overlay-switch {
      position: relative;
      display: inline-block;
      width: 36px;
      height: 20px;
      flex: none;
    }
    .os-agent-overlay-switch input {
      opacity: 0;
      width: 0;
      height: 0;
    }
    .os-agent-overlay-track {
      position: absolute;
      inset: 0;
      border-radius: var(--os-radius-pill);
      transition: background var(--os-motion-duration-fast);
    }
    .os-agent-overlay-knob {
      position: absolute;
      top: 2px;
      width: 16px;
      height: 16px;
      background: var(--os-on-color);
      border-radius: 50%;
      transition: left var(--os-motion-duration-fast);
    }
    .os-agent-overlay-divider {
      height: 1px;
      background: var(--os-border-color, rgba(255, 255, 255, 0.1));
      margin: 4px 0;
    }
  `;

  constructor(config = {}) {
    super(config);
    this.agentEnabled = false;
    this.avatarEnabled = false;
    this.wakeWordEnabled = false;
    this.agentPhoneAccounts = [];
    this.agentReceiveCalls = false;
    this.agentReceiveCallsMixed = false;
    this.settingsReady = false;
    this._settingsEpoch = 0;
    this.applyStyles("AgentTriggerOverlay-style", this.constructor.styles);
  }

  async initialize() {
    await super.initialize();
  }

  activate() {
    this.active = true;
    this._bindEvents();
    void this._loadSettings();
  }

  deactivate() {
    this.active = false;
    this.settingsReady = false;
    this._settingsEpoch++;
    this.applicationContract?.notify("desktop.agent.state");
  }

  _bindEvents() {
    if (this._eventsBound) return;
    this._eventsBound = true;
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._settingsSocket = socket;
      this._onSettingsReload = () => { if (this.active && !this.commandBusy) void this._loadSettings(); };
      this._onWakeStateChanged = this._onSettingsReload;
      socket.on("wake-word:state-changed", this._onWakeStateChanged);
      socket.on("SETTINGS_CHANGED", this._onSettingsReload);
      socket.on("agent:settings-changed", this._onSettingsReload);
      socket.on("ALL_SERVICES_READY", this._onSettingsReload);
    }
    if (!this._onAvatarSettingsChanged) {
      this._onAvatarSettingsChanged = this._onSettingsReload || (() => { if (this.active && !this.commandBusy) void this._loadSettings(); });
      window.addEventListener("ai-avatar-settings-changed", this._onAvatarSettingsChanged);
    }
  }

  async _loadSettings() {
    const epoch = ++this._settingsEpoch;
    this.settingsReady = false;
    this.applicationContract?.notify("desktop.agent.state");
    try {
      const observed = await this.readAgentSettings();
      if (epoch !== this._settingsEpoch) return;
      this.publishAgentSettings(observed);
    } catch (e) {
      if (epoch !== this._settingsEpoch) return;
      this.log.warn("Agent popover state unavailable", { operation: "loadSettings", code: e?.code || "READ_FAILED" });
      this._renderContent();
      this.applicationContract?.notify("desktop.agent.state");
    }
  }

  async readAgentSettings() {
    const [settings, wake, inventory] = await Promise.all([
      this.rpc("AiAgentRpc.getAgentSettings"), this.rpc("WakeWordRpc.getState"), this.rpc("AccountRpc.listAccounts")
    ]);
    if (typeof settings?.enabled !== "boolean" || typeof settings?.avatar?.enabled !== "boolean" || wake?.success !== true || typeof wake?.config?.enabled !== "boolean")
      throw contractError("READBACK_FAILED", "Agent settings are unavailable or malformed");
    return { settings, wake, accounts: eligibleAgentPhoneAccounts(inventory) };
  }

  publishAgentSettings({ settings, wake, accounts }) {
    this.agentEnabled = settings.enabled;
    this.avatarEnabled = settings.avatar.enabled;
    this.wakeWordEnabled = wake.config.enabled;
    this.agentPhoneAccounts = accounts;
    const policies = accounts.map(incomingAgentPolicy);
    this.agentReceiveCalls = policies.length > 0 && policies.every(policy => policy === "agent-auto");
    this.agentReceiveCallsMixed = new Set(policies).size > 1;
    this.settingsReady = true;
    this._renderContent();
    this.applicationContract?.notify("desktop.agent.state");
  }

  async render() {
    this.element = this.el("div", "os-agent-overlay-host");
    this._bindEvents();
    await this._loadSettings();
    return this.element;
  }

  onLanguageChanged() {
    this._renderContent();
  }

  _renderContent() {
    if (!this.element) return;
    this.releaseCommandBindings(this.element);
    const isAgentOn = this.agentEnabled;
    const isAvatarOn = this.avatarEnabled;
    const isWakeOn = this.wakeWordEnabled;

    this.element.innerHTML = `
      <!-- 1. Enable AI Assistant Master Switch -->
      <div class="os-agent-overlay-row">
        <span style="display:flex;align-items:center;gap:8px;">
          <i class="bi bi-stars" style="font-size:var(--os-text-base);color:var(--os-info);"></i>
          <span>${this.t("AI Assistant")}</span>
        </span>
        <label class="os-agent-overlay-switch">
          <input type="checkbox" data-role="agent-toggle" ${isAgentOn ? "checked" : ""}>
          <span class="os-agent-overlay-track" data-role="agent-track" style="background:${isAgentOn ? "#38bdf8" : "rgba(255,255,255,0.25)"};"></span>
          <span class="os-agent-overlay-knob" data-role="agent-knob" style="left:${isAgentOn ? "18px" : "2px"};"></span>
        </label>
      </div>

      <!-- 2. Open AI Assistant Chat -->
      <div class="os-agent-overlay-row clickable" data-role="open-chat">
        <span style="display:flex;align-items:center;gap:8px;">
          <i class="bi bi-chat-dots" style="color:var(--os-info);font-size:var(--os-text-base);"></i>
          <span>${this.t("Open AI Assistant")}</span>
        </span>
        <i class="bi bi-chevron-right" style="opacity:0.6;font-size:var(--os-text-2xs);"></i>
      </div>

      <div class="os-agent-overlay-divider"></div>

      <!-- 3. Wake-Word Detection ('Hey Assistant') -->
      <div class="os-agent-overlay-row">
        <span style="display:flex;align-items:center;gap:8px;">
          <i class="bi bi-mic-fill" style="font-size:var(--os-text-base);color:var(--os-warning);"></i>
          <span>${this.t("Wake-Word ('Hey Assistant')")}</span>
        </span>
        <label class="os-agent-overlay-switch">
          <input type="checkbox" data-role="wakeword-toggle" ${isWakeOn ? "checked" : ""}>
          <span class="os-agent-overlay-track" data-role="wakeword-track" style="background:${isWakeOn ? "#f59e0b" : "rgba(255,255,255,0.25)"};"></span>
          <span class="os-agent-overlay-knob" data-role="wakeword-knob" style="left:${isWakeOn ? "18px" : "2px"};"></span>
        </label>
      </div>

      <!-- 4. Show / Hide Mascot Avatar -->
      <div class="os-agent-overlay-row">
        <span style="display:flex;align-items:center;gap:8px;">
          <i class="bi bi-person-badge" style="font-size:var(--os-text-base);color:#a78bfa;"></i>
          <span>${this.t("Show Mascot Avatar")}</span>
        </span>
        <label class="os-agent-overlay-switch">
          <input type="checkbox" data-role="avatar-toggle" ${isAvatarOn ? "checked" : ""}>
          <span class="os-agent-overlay-track" data-role="track" style="background:${isAvatarOn ? "#38bdf8" : "rgba(255,255,255,0.25)"};"></span>
          <span class="os-agent-overlay-knob" data-role="knob" style="left:${isAvatarOn ? "18px" : "2px"};"></span>
        </label>
      </div>

      <div class="os-agent-overlay-divider"></div>

      <!-- 5. Agent answers incoming calls -->
      <div class="os-agent-overlay-row" style="${this.agentPhoneAccounts.length ? "" : "opacity:0.5;"}" title="${this.agentPhoneAccounts.length ? "" : this.t("Enable agent access for a phone line in Settings > Phone first.")}">
        <span style="display:flex;align-items:center;gap:8px;">
          <i class="bi bi-telephone" style="font-size:var(--os-text-base);color:var(--os-success);"></i>
          <span>${this.t("Agent Answers Calls")}${this.agentReceiveCallsMixed ? ` · ${this.t("Some lines")}` : ""}</span>
        </span>
        <label class="os-agent-overlay-switch">
          <input type="checkbox" data-role="calls-toggle" ${this.agentReceiveCalls ? "checked" : ""} ${this.agentPhoneAccounts.length ? "" : "disabled"}>
          <span class="os-agent-overlay-track" data-role="calls-track" style="background:${this.agentReceiveCalls ? "#34d399" : "rgba(255,255,255,0.25)"};"></span>
          <span class="os-agent-overlay-knob" data-role="calls-knob" style="left:${this.agentReceiveCalls ? "18px" : "2px"};"></span>
        </label>
      </div>

      <div class="os-agent-overlay-divider"></div>

      <!-- 6. Mascot & Studio Settings -->
      <div class="os-agent-overlay-row clickable" data-role="open-avatar-settings">
        <span style="display:flex;align-items:center;gap:8px;">
          <i class="bi bi-person-bounding-box" style="font-size:var(--os-text-base);color:#f472b6;"></i>
          <span>${this.t("Avatar & Studio Settings")}</span>
        </span>
        <i class="bi bi-chevron-right" style="opacity:0.6;font-size:var(--os-text-2xs);"></i>
      </div>

      <!-- 7. Agent System Settings -->
      <div class="os-agent-overlay-row clickable" data-role="open-settings">
        <span style="display:flex;align-items:center;gap:8px;">
          <i class="bi bi-gear" style="font-size:var(--os-text-base);opacity:0.8;"></i>
          <span>${this.t("Agent System Settings")}</span>
        </span>
        <i class="bi bi-chevron-right" style="opacity:0.6;font-size:var(--os-text-2xs);"></i>
      </div>
    `;

    for (const [role, commandId] of [["agent-toggle", "desktop.agent.enabled.set"], ["wakeword-toggle", "desktop.agent.wakeword.set"],
      ["avatar-toggle", "desktop.agent.avatar.set"], ["calls-toggle", "desktop.agent.calls.set"]]) {
      const control = this.element.querySelector(`[data-role="${role}"]`);
      if (!control || !this.applicationContract) { if (control) control.disabled = true; continue; }
      this.bindCommand(control, { commandId, event: "change", input: ({ element }) => ({ target: this.config.readTransientTarget(), enabled: element.checked,
        ...(role === "calls-toggle" ? { accountIds: this.agentPhoneAccounts.map(account => account.id) } : {}) }) });
    }
    for (const [role, destination] of [["open-chat", "chat"], ["open-settings", "ai-agent"], ["open-avatar-settings", "avatar"]]) {
      const control = this.element.querySelector(`[data-role="${role}"]`);
      if (!control || !this.applicationContract) continue;
      this.bindCommand(control, { commandId: "desktop.agent.application.open", input: () => ({ target: this.config.readTransientTarget(), destination }) });
    }
  }

  destroy() {
    this.deactivate();
    for (const [name, handler] of [["wake-word:state-changed", this._onWakeStateChanged], ["SETTINGS_CHANGED", this._onSettingsReload],
      ["agent:settings-changed", this._onSettingsReload], ["ALL_SERVICES_READY", this._onSettingsReload]]) {
      if (handler) this._settingsSocket?.off?.(name, handler);
    }
    if (this._onAvatarSettingsChanged) window.removeEventListener("ai-avatar-settings-changed", this._onAvatarSettingsChanged);
    this.releaseCommandBindings(this.element);
    super.destroy();
  }
}
