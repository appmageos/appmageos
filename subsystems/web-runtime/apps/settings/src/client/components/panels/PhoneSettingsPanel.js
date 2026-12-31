import { escapeHtml } from "@appmage/app-sdk";
import { attempt } from "./helpers/panelProblems.js";

// The line's state in words, the same as in Phone; its reason is the network's own text and stays in the log.
const LINE_STATES = { REGISTERED: "Ready", STARTING: "Connecting", REGISTERING: "Connecting", RETRYING: "Connecting", OFFLINE: "Offline", DISABLED: "Turned off", PAUSED: "Paused",
  AUTH_REQUIRED: "Sign-in needed", SERVER_UNREACHABLE: "Server not reachable", DNS_ERROR: "Server not reachable", TLS_ERROR: "No secure connection", DEGRADED: "Limited", ERROR: "Not working" };

export default class PhoneSettingsPanel {
  get log() {
    if (this.shell?.log) return this.shell.log;
    if (typeof window !== "undefined" && window.Logger) return new window.Logger("PhoneSettingsPanel");
    return { debug() {}, info() {}, warn() {}, error() {} };
  }

  static id = "phone";
  static label = "Phone";
  static icon = "bi bi-telephone-fill";
  static position = 106;
  static adminOnly = false;
  static immediate = true;

  async save() { return null; }
  esc(value) { return escapeHtml(value); }

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    const [descriptors, runtimeAccounts, defaults] = await Promise.all([
      shell.rpc("AccountRpc.listAccounts"),
      shell.rpc("VoipRpc.listAccounts").catch(error => { this.log.warn("The state of the phone lines was not read", { code: error?.code }); return null; }),
      shell.rpc("AccountRpc.getDefaults")
    ]);
    const runtimeById = new Map((runtimeAccounts || []).map(account => [account.accountId, account]));
    this.linesUnread = !runtimeAccounts;
    this.defaultAccountId = defaults.voip || null;
    this.accounts = descriptors.filter(account => account.providerId === "sip-voip").map(account => ({ ...account, runtime: runtimeById.get(account.id) || null }));
    container.innerHTML = `<style>
      .phone-settings{display:grid;gap:18px;max-width:900px}.phone-settings header h2{margin:0 0 5px}.phone-settings header p,.phone-help{color:var(--os-text-secondary);font-size:var(--os-text-xs);margin:0}.phone-settings-card{padding:18px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-1);display:grid;gap:14px}.phone-settings-card h3{margin:0}.phone-settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.phone-settings label{display:grid;gap:5px;font-size:var(--os-text-xs);font-weight:650}.phone-settings input,.phone-settings select,.phone-settings textarea{width:100%;box-sizing:border-box;padding:9px;border-radius:var(--os-radius-sm);border:1px solid var(--os-border-color);background:var(--os-surface-2);color:inherit;font:inherit;resize:vertical}.phone-switch{display:flex!important;grid-column:1/-1;align-items:center;justify-content:space-between;padding:10px;border-radius:var(--os-radius-sm);background:var(--os-surface-2)}.phone-switch input{width:18px}.phone-save{justify-self:end;border:0;border-radius:var(--os-radius-sm);padding:9px 18px;background:var(--os-accent);color:var(--os-on-color);font-weight:700;cursor:pointer}@media(max-width:650px){.phone-settings-grid{grid-template-columns:1fr}}
    </style><section class="phone-settings"><header><h2>${this.shell.t("Phone")}</h2><p>${this.shell.t("Calling, voicemail, and per-line behavior. SIP credentials remain managed by Online Accounts.")}</p></header>${this.accounts.length ? this.accounts.map(account => this.card(account)).join("") : `<div class="phone-settings-card"><h3>${this.shell.t("No phone accounts")}</h3><p class="phone-help">${this.shell.t("Connect a SIP account in Online Accounts to configure calling.")}</p></div>`}</section>`;
    container.querySelectorAll("[data-phone-save]").forEach(button => button.onclick = () => this.saveAccount(button.dataset.phoneSave));
    container.querySelectorAll('[name="defaultVoipAccount"]').forEach(input => input.onchange = async () => {
      if (!input.checked) return;
      if (await attempt(this.shell, this.shell.t("The default line was not changed. Try again."), () => this.shell.rpc("AccountRpc.setDefault", { service: "voip", accountId: input.value }))) this.shell.showStatus?.(this.shell.t("Saved"), "success");
      await this.render(this.shell, this.container);
    });
  }

  lineState(runtime) {
    if (this.linesUnread) return this.shell.t("Its state couldn't be read");
    return this.shell.t(LINE_STATES[runtime?.state] || "Not running");
  }

  card(account) {
    const cfg = { ...(account.runtime?.effectiveConfig || {}), ...(account.config || {}) };
    return `<article class="phone-settings-card" data-account="${this.esc(account.id)}"><div><h3><span data-i18n-skip>${this.esc(account.label || account.displayName)}</span> ${account.id === this.defaultAccountId ? `<small>· ${this.shell.t("Default line")}</small>` : ""}</h3><p class="phone-help"><span data-i18n-skip>${this.esc(account.runtime?.aor || account.username || "")}</span> · ${this.lineState(account.runtime)}</p></div><div class="phone-settings-grid">
      <label class="phone-switch"><span>${this.shell.t("Use as default calling line")}</span><input name="defaultVoipAccount" type="radio" value="${this.esc(account.id)}" ${account.id === this.defaultAccountId ? "checked" : ""}></label>
      <label>${this.shell.t("Outbound caller ID")}<input name="callerIdNumber" type="tel" value="${this.esc(cfg.callerIdNumber || "")}" placeholder="+12125551234" data-i18n-placeholder="+12125551234"></label>
      <label>${this.shell.t("Caller ID name")}<input name="callerIdDisplayName" value="${this.esc(cfg.callerIdDisplayName || "")}"></label>
      <label class="phone-switch"><span>${this.shell.t("Enable voicemail for this line")}</span><input name="voicemailEnabled" type="checkbox" ${cfg.voicemailEnabled ? "checked" : ""}></label>
      <label>${this.shell.t("Mailbox number or SIP address")}<input name="voicemailTarget" value="${this.esc(cfg.voicemailTarget || "")}" placeholder="*97 or sip:voicemail@example.com"></label>
      <label>${this.shell.t("Ring timeout (seconds)")}<input name="ringTimeoutSeconds" type="number" min="10" max="120" value="${this.esc(cfg.ringTimeoutSeconds || 30)}"></label>
      <label>${this.shell.t("Incoming ringtone")}<select name="ringtone"><option value="theme" ${!cfg.ringtone || cfg.ringtone === "theme" ? "selected" : ""}>${this.shell.t("The style's ringtone")}</option><option value="classic" ${cfg.ringtone === "classic" ? "selected" : ""}>${this.shell.t("Classic")}</option><option value="pulse" ${cfg.ringtone === "pulse" ? "selected" : ""}>${this.shell.t("Pulse")}</option><option value="chime" ${cfg.ringtone === "chime" ? "selected" : ""}>${this.shell.t("Chime")}</option></select></label>
      <label>${this.shell.t("Call waiting")}<select name="callWaiting"><option value="enabled" ${cfg.callWaiting !== false ? "selected" : ""}>${this.shell.t("Enabled")}</option><option value="disabled" ${cfg.callWaiting === false ? "selected" : ""}>${this.shell.t("Disabled")}</option></select></label>
      <label class="phone-switch"><span>${this.shell.t("Let the AI agent make calls with this line")}</span><input name="agentAccess" type="checkbox" data-human-only ${account.agentAccess?.enabled === true && (account.agentAccess.services || []).includes("voip") ? "checked" : ""}></label>
      <label>${this.shell.t("Incoming call owner")}<select name="agentIncomingPolicy" data-human-only><option value="human" ${!cfg.agentIncomingPolicy && !cfg.agentReceiveCalls || cfg.agentIncomingPolicy === "human" ? "selected" : ""}>${this.shell.t("Ring me")}</option><option value="manual-agent" ${cfg.agentIncomingPolicy === "manual-agent" ? "selected" : ""}>${this.shell.t("Ask before agent answers")}</option><option value="agent-if-unanswered" ${cfg.agentIncomingPolicy === "agent-if-unanswered" ? "selected" : ""}>${this.shell.t("Agent if unanswered")}</option><option value="agent-auto" ${cfg.agentIncomingPolicy === "agent-auto" || cfg.agentReceiveCalls ? "selected" : ""}>${this.shell.t("Agent answers immediately")}</option></select></label>
      <label style="grid-column:1/-1;">${this.shell.t("Incoming call instructions (what the agent should do when it answers)")}<textarea name="agentIncomingInstructions" rows="3" placeholder="${this.shell.t("e.g. Greet the caller, find out what they need, and take a message if you can't resolve it yourself.")}">${this.esc(cfg.agentIncomingInstructions || "")}</textarea></label>
    </div><button class="phone-save" data-phone-save="${this.esc(account.id)}">${this.shell.t("Save")}</button></article>`;
  }

  async saveAccount(accountId) {
    const card = this.container.querySelector(`[data-account="${CSS.escape(accountId)}"]`);
    const value = name => card.querySelector(`[name="${name}"]`)?.value.trim() || "";
    const callerIdNumber = value("callerIdNumber");
    if (callerIdNumber && !/^\+[1-9]\d{6,14}$/.test(callerIdNumber)) return this.shell.alertDialog(this.shell.t("Write the caller ID with + and the country code, for example +12125551234."), { title: this.shell.t("Phone"), severity: "error" });
    const agentEnabled = card.querySelector('[name="agentAccess"]').checked;
    const account = this.accounts.find(item => item.id === accountId);
    // Only calls change here: the account's other services stay, and those of a switched-off access don't come back.
    const services = new Set(account?.agentAccess?.enabled === true ? account.agentAccess.services || [] : []);
    if (agentEnabled) services.add("voip"); else services.delete("voip");
    const saved = await attempt(this.shell, this.shell.t("The line's settings were not saved. Try again."), () => this.shell.rpc("AccountRpc.updateAccount", { accountId, agentAccess: { enabled: services.size > 0, services: Array.from(services) }, config: {
      callerIdNumber, callerIdDisplayName: value("callerIdDisplayName"),
      voicemailEnabled: card.querySelector('[name="voicemailEnabled"]').checked,
      voicemailTarget: value("voicemailTarget"),
      ringTimeoutSeconds: Number(value("ringTimeoutSeconds")) || 30,
      ringtone: value("ringtone") || "theme",
      callWaiting: value("callWaiting") !== "disabled",
      agentIncomingPolicy: value("agentIncomingPolicy") || "human",
      agentReceiveCalls: value("agentIncomingPolicy") === "agent-auto",
      agentIncomingInstructions: value("agentIncomingInstructions")
    }}), { button: card.querySelector("[data-phone-save]") });
    if (!saved) return; // What was typed stays in the fields.
    this.shell.showStatus?.(this.shell.t("Saved"), "success");
    await this.render(this.shell, this.container);
  }
}
