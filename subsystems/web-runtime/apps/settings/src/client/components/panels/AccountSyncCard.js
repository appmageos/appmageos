// "Sync across your computers" under the AppMage Account in Online Accounts. A switch
// for sync, one per kind (bookmarks, open tabs, history, settings by category, copied text), when
// each last synced, other computers asking for the key (the person compares the check code and
// allows them here), and the sync code: shown here for the person to type on another computer, or
// typed here from another computer.
// Everything synced is encrypted on this computer first; the sync code is the key, so it is only
// ever shown on request, never to the Assistant.
// Long actions show their progress the same way as the AppMage Account card (runWithProgress):
// the pressed control shows a spinner and the step, the card's other controls are disabled, and
// the end says it worked or why it did not.
import { runWithProgress, progressLabelHtml, escapeHtml } from "@appmage/app-sdk/component";
/** Text fields whose typing survives a repaint (live bug 3). */
const TYPED_FIELDS = ["sync-code-input", "sync-code-password"];
// A collapsible row like Settings › AI Agent: the sync switch and an on/off
// badge in the header; what syncs, the other computers and the recovery code are its detail.
import { accordionRowHtml, accordionBadgeHtml, bindAccordion, OpenRows } from "./helpers/settingsAccordion.js";
import { choicesHtml, chosenInput, waitingHtml, usageHtml, guideLinkHtml, unlockHtml, recoveryHtml, passwordHtml, printRecoveryCode, computersHtml } from "./AccountSyncChoices.js";
import { problemWords } from "./helpers/problemWords.js";
import { cardProblemHtml } from "./helpers/panelProblems.js";

const ACTIONS = {
  "toggle-on": { label: "Turning sync on…", done: "Sync is on." },
  "toggle-off": { label: "Turning sync off…", done: "Sync is off." },
  kind: { label: "Saving…" },
  category: { label: "Saving…" },
  now: { label: "Syncing…", done: "Synced." },
  ask: { label: "Asking your other computer…" },
  allow: { label: "Allowing the computer…", done: "The other computer can sync now." },
  decline: { label: "Declining…" },
  "show-code": { label: "Getting the sync code…" },
  "use-code": { label: "Checking the sync code…", done: "Synced." },
  "start-over": { label: "Starting sync over…", done: "Sync started over. Your other computers need the new sync code." },
  "start-sync": { label: "Turning sync on…", done: "Sync is on." },
  "install-apps": { label: "Installing your apps…", done: "Your apps are installed." },
  "join-wifi": { label: "Joining the network…", done: "Joined." },
  auto: { label: "Saving…" },
  "recovery-saved": { label: "Saving…" },
  "wifi-auto": { label: "Saving…" },
  "reveal-code": { label: "Checking your password…" },
  "remove-computer": { label: "Removing the computer and sending a new key to the others…", done: "Removed. Your other computers get the new key; save your new recovery code." },
  "copy-recovery": { label: "Copying…", done: "Copied. It is not kept in clipboard history or synced." },
  clear: { label: "Clearing synced data…", done: "Synced data cleared. Your other computers need the new sync code." },
};

export default class AccountSyncCard {
  constructor(panel) {
    this.panel = panel;
    this.status = null;
    this.busy = false;
    this.progress = null;
    this.notice = "";
    this.error = "";
    this.code = "";
    this.entering = false;
    this.askingPassword = false;
    this.recoveryCode = "";
    this.requests = [];
    this.computers = [];
    this.timer = null;
    this.openRows = new OpenRows();
  }

  get log() { return this.panel.log; }
  t(key, replacements) { return this.panel.t(key, replacements); }
  esc(value) { return escapeHtml(value); }
  rpc(method, params) { return this.panel.shell.rpc(`AccountSyncRpc.${method}`, params); }

  async mount(host) {
    this.host = host;
    await this.refresh();
    // Another computer asking for the key, or this one waiting for it: look again every few seconds.
    this.timer = setInterval(() => this.poll().catch(() => {}), 5000);
  }

  async poll() {
    if (this.secretShown) this.reportSecret();
    if (!this.host || this.busy || !this.status?.on) return;
    if (this.status.waitingForKey) {
      const r = await this.rpc("checkKeyGrant", {}).catch(() => null);
      if (r?.received) { await this.rpc("syncNow", {}).catch(() => {}); await this.refresh(); return; }
      // Follow status too (live item 4): the check code as soon as it exists, and synced as soon as
      // the grant is taken, here or by the background sync.
      const status = await this.rpc("status").catch(() => null);
      if (!status?.ok) return;
      if (!status.waitingForKey) { await this.refresh(); return; }
      if (JSON.stringify(status.waitingForKey) !== JSON.stringify(this.status.waitingForKey)) { this.status = status; this.paint(); }
      return;
    }
    if (!this.status.hasKey) return;
    const before = JSON.stringify([this.requests, this.status.clipboardFrom || null]);
    this.requests = (await this.rpc("keyRequests", {}))?.requests || [];
    const status = await this.rpc("status").catch(() => null);
    if (status?.ok) this.status = status;
    if (JSON.stringify([this.requests, this.status.clipboardFrom || null]) !== before) this.paint();
  }

  async load() {
    try {
      this.status = await this.rpc("status");
      if (this.status?.ok === false) throw Object.assign(new Error(this.status.error || "Refused"), { code: this.status.code });
      this.requests = this.status?.on && this.status.hasKey ? ((await this.rpc("keyRequests", {}).catch(() => null))?.requests || []) : [];
      this.computers = this.status?.on && this.status.hasKey ? ((await this.rpc("computers", {}).catch(() => null))?.computers || []) : [];
      // First sync: the recovery code is shown once, until the person says they saved it.
      if (this.status?.on && this.status.hasKey && !this.status.recoverySaved && !this.recoveryCode) {
        this.recoveryCode = (await this.rpc("syncCode", {}).catch(() => null))?.code || "";
      }
      if (this.status?.recoverySaved) this.recoveryCode = "";
    } catch (err) {
      this.log.warn("Sync status failed:", err?.message || err);
      this.status = { unread: true };
    }
  }

  async refresh({ reload = true } = {}) {
    if (reload) await this.load();
    this.paint();
  }

  when(iso) {
    if (!iso) return this.t("Not yet");
    try { return new Date(iso).toLocaleString(); } catch { return iso; }
  }

  /** A secret field used once: emptied now and not carried over by the next repaint. */
  forgetInput(id) {
    (this.forgotten ||= new Set()).add(id);
    const el = this.host?.querySelector?.(`#${id}`);
    if (el) el.value = "";
  }

  /** What is typed in the card's text fields (and which has focus), kept across a repaint. */
  typedFields() {
    const active = (this.host?.ownerDocument || globalThis.document)?.activeElement;
    const kept = [];
    for (const id of TYPED_FIELDS) {
      const el = this.host?.querySelector?.(`#${id}`);
      if (!el || this.forgotten?.has(id) || !el.value) continue;
      kept.push({ id, value: el.value, focused: active === el, start: el.selectionStart, end: el.selectionEnd });
    }
    this.forgotten = null;
    return kept;
  }

  restoreFields(kept) {
    for (const k of kept) {
      const el = this.host?.querySelector?.(`#${k.id}`);
      if (!el) continue;
      el.value = k.value;
      if (k.focused) { el.focus?.(); try { el.setSelectionRange?.(k.start, k.end); } catch { /* not a text field */ } }
    }
  }

  /** While the code is shown, the Assistant takes no picture of the screen (KeyringService.reportSecretOnScreen). */
  reportSecret() {
    const open = Boolean(this.host && (this.code || this.recoveryCode));
    if (!open && !this.secretShown) return;
    this.secretShown = open;
    this.panel.shell.rpc?.("KeyringRpc.reportSecretOnScreen", { open, source: "sync-code" })?.catch?.(() => {});
  }

  paint() {
    if (!this.host) return;
    this.reportSecret();
    const kept = this.typedFields();
    const s = this.status;
    if (s?.unread) {
      this.host.innerHTML = cardProblemHtml(this.t("Couldn't read what syncs."), this.t("Try again"));
      this.host.querySelector?.('[data-action="retry-card"]')?.addEventListener("click", () => this.refresh());
      return;
    }
    if (!s?.signedIn) { this.host.innerHTML = ""; return; }
    const kinds = [
      ["bookmarks", this.t("Bookmarks")],
      ["tabs", this.t("Open tabs")],
      ["history", this.t("History")],
      ["settings", this.t("Settings")],
      ["apps", this.t("Apps")],
      ["wifi", this.t("Wi-Fi networks")],
      ["accounts", this.t("Online accounts")],
      ["clipboard", this.t("Copied text")],
    ];
    const categoryNames = {
      appearance: this.t("Appearance"), keyboard: this.t("Keyboard shortcuts"), desktop: this.t("Desktop behaviour"),
      accessibility: this.t("Accessibility"), notifications: this.t("Notifications"), language: this.t("Language and region"),
    };
    const problem = s.lastError?.code;
    // No key yet, or a stale one (the account's key changed): both ways in are offered.
    const needsCode = (problem === "SYNC_NEEDS_CODE" || problem === "SYNC_KEY_MISMATCH") && (!s.hasKey || s.keyStale);
    const small = "font-size:var(--os-text-xs); color:var(--os-text-secondary);";
    const notice = !s.allowed
      ? `<div class="oa-chip"><i class="bi bi-info-circle"></i> ${this.t("Sign in to your AppMage Account again to allow sync.")}</div>`
      : !s.on && s.offReason === "account" ? `<div class="oa-chip" role="status" data-testid="sync-off-for-account"><i class="bi bi-info-circle" aria-hidden="true"></i> ${this.t("You signed in with another AppMage Account. Sync is off, so that your things don't go there unasked. Turn it on if you want them in this account.")}</div>`
      : (s.on && s.offline) || problem === "SYNC_OFFLINE" ? `<p class="aa-status" role="status" data-sync-offline><i class="bi bi-wifi-off"></i> ${this.t("Offline, will sync when connected")}</p>`
      : problem === "SYNC_UNREACHABLE" ? `<p class="aa-status" role="status">${this.t("Couldn't reach the sync service. Sync tries again shortly.")}</p>`
      : problem ? `<p class="aa-status" role="status">${this.esc(problemWords(this, s.lastError, "The last sync didn't work. Sync tries again shortly."))}</p>` : "";
    const rows = s.on ? kinds.map(([kind, label]) => `
      <label class="settings-row">
        <span class="aa-text"><span class="row-label">${label}</span><span class="row-desc">${this.t("Last synced: {when}", { when: this.esc(this.when(s.lastSync?.[kind])) })}</span></span>
        <input type="checkbox" data-kind="${kind}" ${s.kinds?.[kind] ? "checked" : ""} ${this.busy ? "disabled" : ""} aria-label="${this.t("Sync {kind}", { kind: label })}">
      </label>
      ${kind === "settings" && s.kinds?.settings ? `<div class="aa-sub">${Object.entries(s.categories || {}).map(([c, on]) => `
        <label><input type="checkbox" data-category="${this.esc(c)}" ${on ? "checked" : ""} ${this.busy ? "disabled" : ""}> ${this.esc(categoryNames[c] || c)}</label>`).join("")}
        <div style="flex-basis:100%;">${this.t("Display, sound, network, power and passwords stay on this computer.")}</div></div>` : ""}
      ${kind === "clipboard" && s.kinds?.clipboard ? `<div class="aa-sub">${this.t("Text only, kept for a few minutes. Passwords and Wallet copies are never sent.")}${s.clipboardFrom ? ` <span data-testid="clipboard-from"><i class="bi bi-clipboard-check"></i> ${this.t("The clipboard now holds text copied on {computer}.", { computer: this.esc(s.clipboardFrom.computer) })}</span>` : ""}</div>` : ""}`).join("") : "";
    // data-human-only: allowing a computer, its code and starting over are the person's own
    // (AccountSyncRpc agent: false); the Assistant cannot press them through the UI either.
    const asking = s.on && this.requests.length ? this.requests.map((r) => `
      <div class="oa-chip" data-testid="sync-request" data-human-only style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:8px;">
        <i class="bi ${r.kind === "phone" ? "bi-phone" : "bi-pc-display"}" aria-hidden="true"></i>
        <span style="flex:1; min-width:12rem;">${this.t("Allow {computer} to sync?", { computer: `<strong>${this.esc(r.computer)}</strong>` })}
          <span style="${small} display:block;">${this.t("Allow it only if it shows the code {code}.", { code: `<strong style="font-family:var(--os-font-mono, monospace);">${this.esc(r.checkCode)}</strong>` })}</span></span>
        <button class="settings-btn settings-btn-primary" data-req="allow" data-computer="${this.esc(r.computerId)}" data-request="${this.esc(r.requestId)}" ${this.busy ? "disabled" : ""}>${this.t("Allow")}</button>
        <button class="settings-btn" data-req="decline" data-computer="${this.esc(r.computerId)}" ${this.busy ? "disabled" : ""}>${this.t("Don't allow")}</button>
      </div>`).join("") : "";
    const waiting = s.on && s.waitingForKey ? `
      <div class="oa-chip" data-testid="sync-waiting" style="margin-top:8px; display:block;">
        <i class="bi bi-hourglass-split"></i> ${s.waitingForKey.checkCode
          ? (s.waitingForKey.approver === "phone"
            ? this.t("Waiting for your phone. Allow this computer in the AppMage Link app when it shows the code {code}.", { code: `<strong style="font-family:var(--os-font-mono, monospace);">${this.esc(s.waitingForKey.checkCode)}</strong>` })
            : this.t("Waiting for your other computer. Allow this computer there when it asks; it shows the code {code}.", { code: `<strong style="font-family:var(--os-font-mono, monospace);">${this.esc(s.waitingForKey.checkCode)}</strong>` }))
          : this.t("Waiting for your other computer to answer. A check code appears here in a moment.")}
      </div>` : "";
    const codeArea = this.code
      ? `<div style="margin-top:8px; font-size:var(--os-text-sm);">${this.t("Your recovery code. Type it on a new computer to unlock sync there:")}<div data-testid="sync-code" data-secret style="font-family:var(--os-font-mono, monospace); font-size:var(--os-text-base); margin-top:4px; user-select:all;">${this.esc(this.code)}</div></div>`
      : "";
    const enterArea = this.entering
      ? `<div style="display:flex; gap:8px; margin-top:8px; flex-wrap:wrap;">
           <input type="text" id="sync-code-input" data-secret class="settings-input" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-…" aria-label="${this.t("Sync code from your other computer")}" style="flex:1; min-width:16rem;"><!-- i18n-ignore: code format, not words -->
           <button class="settings-btn settings-btn-primary" data-act="use-code" data-human-only ${this.busy ? "disabled" : ""}>${this.t("Use code")}</button>
           <button class="settings-btn" data-act="start-over" data-human-only ${this.busy ? "disabled" : ""}>${this.t("Start over")}</button>
         </div>`
      : "";
    const body = `
      <p class="aa-intro">${this.t("Your bookmarks, open tabs and settings, and history and copied text if you choose, on every computer signed in to this account. Encrypted on this computer first.")}</p>
      ${waiting || notice}
      ${asking}
      ${!s.on && !s.chosen && s.allowed ? choicesHtml(this, s) : ""}
      ${needsCode ? unlockHtml(this, s) : ""}
      ${s.rotation?.pending ? `<div class="oa-chip" data-testid="sync-rotation" role="status" style="display:block;">
        <i class="bi bi-arrow-repeat" aria-hidden="true"></i> ${s.rotation.removed
          ? this.t("Switching your computers to a new sync key after removing {computer} didn't finish. It will try again, or press Sync now.", { computer: this.esc(s.rotation.removed) })
          : this.t("Switching your computers to a new sync key didn't finish. It will try again, or press Sync now.")}</div>` : ""}
      ${recoveryHtml(this, s)}
      ${rows}
      ${s.on ? waitingHtml(this, s) : ""}
      ${computersHtml(this, s)}
      ${s.on ? `<div class="aa-actions">
        <button class="settings-btn" data-act="now" ${this.busy ? "disabled" : ""}>${this.t("Sync now")}</button>
        ${s.hasKey && s.recoverySaved ? `<button class="settings-btn" data-act="show-code" data-human-only ${this.busy ? "disabled" : ""}>${this.code ? this.t("Hide recovery code") : this.t("Show recovery code")}</button>` : ""}
        ${needsCode || s.hasKey ? "" : `<button class="settings-btn" data-act="enter-code" ${this.busy ? "disabled" : ""}>${this.t("Use your recovery code")}</button>`}
        ${s.hasKey && !s.keyStale ? `<button class="settings-btn" data-act="clear" data-human-only ${this.busy ? "disabled" : ""}>${this.t("Clear synced data")}</button>` : ""}
        ${guideLinkHtml(this, s)}
      </div>${usageHtml(this, s)}` : ""}
      ${passwordHtml(this)}
      ${codeArea}
      ${enterArea}
      ${this.progress?.shown ? `<p class="aa-status" data-testid="sync-progress">${progressLabelHtml(this.progress.label, (v) => this.esc(v))}</p>` : ""}
      ${this.notice && !this.busy ? `<p class="aa-status ok" data-testid="sync-notice"><i class="bi bi-check-circle" aria-hidden="true"></i> ${this.esc(this.notice)}</p>` : ""}
      ${this.error ? `<p class="aa-status err" role="alert">${this.esc(this.error)}</p>` : ""}`;
    // Open while sync needs the person: a first choice, a key to bring, a code to save, a computer
    // asking, a step under way or its result.
    const todo = (!s.on && !s.chosen && s.allowed) || needsCode || Boolean(this.requests.length || s.waitingForKey || this.recoveryCode
      || this.busy || this.notice || this.error || this.code || this.entering || this.askingPassword || s.rotation?.pending);
    this.host.innerHTML = accordionRowHtml({
      section: "sync",
      icon: "bi-arrow-repeat",
      title: this.t("Sync across your computers"),
      subtitle: this.t("Bookmarks, open tabs and settings on every computer you sign in to"),
      badges: accordionBadgeHtml(s.on ? ((s.on && s.offline) || problem ? "warning" : "connected") : "disabled", s.on ? this.t("On") : this.t("Off")),
      control: `<label class="settings-switch" title="${this.t("Sync across your computers")}"><input type="checkbox" data-act="toggle" ${s.on ? "checked" : ""} ${this.busy || !s.allowed ? "disabled" : ""} aria-label="${this.t("Sync across your computers")}"><span></span></label>`,
      body,
      open: this.openRows.isOpen("sync", todo),
      attrs: 'data-testid="account-sync-card" data-requires="feature:sync"',
    });
    bindAccordion(this.host, this.openRows);
    this.restoreFields(kept);
    this.host.querySelector?.('[data-testid="account-sync-card"]')?.setAttribute?.("aria-busy", this.busy ? "true" : "false");
    const pressed = this.progress?.shown && this.progress.selector ? this.host.querySelector?.(this.progress.selector) : null;
    if (pressed && pressed.tagName === "BUTTON") { pressed.setAttribute("aria-busy", "true"); pressed.innerHTML = progressLabelHtml(this.progress.label, (v) => this.esc(v)); }
    this.host.querySelectorAll("[data-act]").forEach((el) => el.addEventListener(el.tagName === "INPUT" ? "change" : "click", () => this.act(el.dataset.act, el)));
    this.host.querySelectorAll("[data-kind]").forEach((el) => el.addEventListener("change", () => this.act("kind", el)));
    this.host.querySelectorAll("[data-category]").forEach((el) => el.addEventListener("change", () => this.act("category", el)));
    this.host.querySelectorAll("[data-req]").forEach((el) => el.addEventListener("click", () => this.act(el.dataset.req, el)));
    this.host.querySelectorAll("[data-sync-auto]").forEach((el) => el.addEventListener("change", () => this.act("auto", el)));
  }

  /** Starting over forgets what was synced at the account: the OS dialog, destructive, awaited. */
  confirmStartOver() {
    const shell = this.panel.shell;
    const message = this.t("Start sync over? What was synced is forgotten at your account, and your other computers will need the new sync code.");
    const options = { title: this.t("Start sync over"), labels: { primary: this.t("Start over"), secondary: this.t("Cancel") } };
    if (typeof shell?.destructiveDialog === "function") return shell.destructiveDialog(message, options);
    if (typeof shell?.confirmDialog === "function") return shell.confirmDialog(message, { ...options, isDestructive: true });
    this.log.warn("No OS dialog to confirm starting sync over; not starting over.");
    return Promise.resolve(false);
  }

  /** Removing a computer from sync: the OS dialog, destructive, awaited. */
  confirmRemove(name) {
    const shell = this.panel.shell;
    const message = this.t("Remove {computer} from sync? Your other computers get a new key, and {computer} can no longer read what syncs. Its own files and settings stay on it.", { computer: name });
    const options = { title: this.t("Remove computer"), labels: { primary: this.t("Remove"), secondary: this.t("Cancel") } };
    if (typeof shell?.destructiveDialog === "function") return shell.destructiveDialog(message, options);
    if (typeof shell?.confirmDialog === "function") return shell.confirmDialog(message, { ...options, isDestructive: true });
    return Promise.resolve(false);
  }

  /** The RPCs behind one action; `step` names the next one while it runs. */
  /**
   * `inputs`: the typed values, read in act() before the first progress repaint replaces the inputs
   * (live bug 3: Use code sent "" and Show recovery code no password). Never logged.
   */
  async run(action, el, step, inputs = {}) {
    if (action === "toggle") return this.rpc("set", { on: Boolean(el?.checked) });
    if (action === "kind") return this.rpc("set", { kinds: { [el.dataset.kind]: Boolean(el.checked) } });
    if (action === "category") return this.rpc("set", { categories: { [el.dataset.category]: Boolean(el.checked) } });
    if (action === "now") return this.rpc("syncNow", {});
    if (action === "start-sync") return this.rpc("set", inputs.chosen || chosenInput(this.host));
    if (action === "auto") return this.rpc("set", { auto: { [el.dataset.syncAuto]: Boolean(el.checked) } });
    if (action === "install-apps") return this.rpc("installSyncedApps", {});
    if (action === "join-wifi") return this.rpc("joinSyncedWifi", { ssid: el.dataset.ssid });
    if (action === "clear") {
      const result = await this.rpc("startOver", {});
      if (result?.ok === false) return result;
      step(this.t("Syncing…"));
      return this.rpc("syncNow", {});
    }
    if (action === "ask") return this.rpc("requestKey", {});
    if (action === "remove-computer") return this.rpc("removeComputer", { computerId: el.dataset.computer });
    if (action === "allow") return this.rpc("approveKeyRequest", { computerId: el.dataset.computer, requestId: el.dataset.request });
    if (action === "decline") return this.rpc("declineKeyRequest", { computerId: el.dataset.computer });
    if (action === "reveal-code") {
      let result;
      try { result = await this.rpc("syncCode", { password: inputs.password || "" }); } finally { this.forgetInput("sync-code-password"); }
      if (result?.ok) {
        this.code = result.code;
        this.askingPassword = false;
        // Dismissed by itself after two minutes, as well as by Hide and when Settings closes.
        clearTimeout(this.codeTimer);
        this.codeTimer = setTimeout(() => { this.code = ""; if (this.host) this.paint(); }, 120_000);
      }
      return result;
    }
    if (action === "copy-recovery") return this.panel.shell.rpc("ClipboardRpc.write", { text: this.recoveryCode, secret: true });
    if (action === "recovery-saved") { const result = await this.rpc("acknowledgeRecoveryCode", {}); if (result?.ok !== false) this.recoveryCode = ""; return result; }
    if (action === "wifi-auto") return this.rpc("setWifiAutoJoin", { on: Boolean(el?.checked) });
    if (action === "use-code") {
      let result;
      try { result = await this.rpc("useSyncCode", { code: inputs.code || "" }); } finally { this.forgetInput("sync-code-input"); }
      if (result?.ok === false) return result;
      this.entering = false;
      step(this.t("Syncing…"));
      return this.rpc("syncNow", {});
    }
    if (action === "start-over") {
      const result = await this.rpc("startOver", {});
      if (result?.ok === false) return result;
      this.entering = false;
      step(this.t("Syncing…"));
      return this.rpc("syncNow", {});
    }
    return undefined;
  }

  async act(action, el) {
    if (this.busy) return;
    if (action === "show-code") { if (this.code) this.code = ""; else this.askingPassword = !this.askingPassword; this.paint(); return; }
    if (action === "print-recovery") { printRecoveryCode(this, this.recoveryCode); return; }
    if (action === "enter-code") { this.entering = true; this.paint(); return; }
    if (action === "safety-guide") { await this.panel._openBrowserUrl?.(this.status?.guideUrl); return; }
    if (action === "finish-signin") { this.panel.finishSyncedSignIn?.({ providerId: el.dataset.provider }); return; }
    if ((action === "start-over" || action === "clear") && !(await this.confirmStartOver())) return;
    if (action === "remove-computer" && !(await this.confirmRemove(el.dataset.name))) return;
    if (this.busy) return;
    const key = action === "toggle" ? (el?.checked ? "toggle-on" : "toggle-off") : action;
    const spec = ACTIONS[key] || { label: "Working…" };
    // The pressed control, found again after each repaint.
    const q = (v) => String(v ?? "").replace(/["\\]/g, "\\$&");
    const selector = el?.dataset?.req ? `[data-req="${q(el.dataset.req)}"][data-computer="${q(el.dataset.computer)}"]`
      : el?.dataset?.computer ? `[data-act="${q(action)}"][data-computer="${q(el.dataset.computer)}"]` : `[data-act="${q(action)}"]`;
    this.error = "";
    this.notice = "";
    // Read every typed value now: the first progress repaint below replaces the inputs.
    const field = (id) => this.host?.querySelector?.(`#${id}`)?.value || "";
    const inputs = { code: field("sync-code-input"), password: field("sync-code-password"), chosen: action === "start-sync" ? chosenInput(this.host) : null };
    // The secret field this action uses is emptied now, before the first repaint, whatever happens next.
    const secretField = { "use-code": "sync-code-input", "reveal-code": "sync-code-password" }[action];
    if (secretField) this.forgetInput(secretField);
    const outcome = await runWithProgress(null, this.t(spec.label), async (step) => {
      const told = (problem) => {
        this.log.warn("Sync action refused", { action, code: problem?.code, error: problem?.message || problem?.error });
        return { ...problem, ok: false, code: problem?.code, error: problemWords(this, problem) };
      };
      const result = await this.run(action, el, step, inputs).catch((error) => ({ ok: false, code: error?.code, error: error?.message || String(error) }));
      if (result?.ok === false) return told(result);
      await this.load();
      return result;
    }, {
      log: this.log,
      failedText: this.t("That did not work."),
      onChange: (p) => { this.busy = p.busy; this.progress = p.busy ? { ...p, selector } : null; this.paint(); },
    });
    if (!outcome.ok) {
      this.error = outcome.error;
      this.log.warn("Sync action failed:", this.error);
    } else if (spec.done) {
      this.notice = this.t(spec.done);
    }
    await this.refresh({ reload: !outcome.ok });
  }

  destroy() { clearInterval(this.timer); clearTimeout(this.codeTimer); this.timer = null; this.code = ""; this.recoveryCode = ""; this.host = null; this.reportSecret(); }
}
