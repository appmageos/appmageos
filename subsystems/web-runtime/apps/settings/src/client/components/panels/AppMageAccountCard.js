// The AppMage Account at the top of Online Accounts. "Add" opens the portal in the
// browser (the person signs in or signs up there, Google included, and allows AppMageOS); with
// "Join this computer" the computer joins the account in the same step, no joining key. While the
// browser is open this card checks back every two seconds. It never sees a token.
//
// Several logins (account model 2026-12-07): each AppMage login is a row. A login from this
// computer's own account says "This computer's account" and may leave (release) it; a login from
// another account says "Personal only" and has no machine actions. The Google button opens the
// portal's sign-in methods page to link Google to that login.
//
// Remote access (rule, 2026-12-07): when the person's sign-in joined this computer, they and
// the account admin may remote-login to it from the portal as the OS user who signed in. The card
// lists who may, as which user and why ("joined this computer", "account admin", "given access by
// the admin" for a member the admin added), and the owner (or the admin) turns each off or on again
// here; the portal keeps the record. An entry with no OS user yet says it is waiting for a user to
// sign in here, and the owner/admin may pick one of this computer's users for it.
//
// Long actions ("Leave my account, after confirmation, is static for a while"):
// every action runs through runWithProgress. The pressed button shows a spinner and the step
// ("Freeing this computer's seat in the portal…", "Signing this computer out here…", "Updating the
// account details…"; the leave steps come from the server's appmage-account-progress events), the
// card's other actions are disabled meanwhile, and the end says it worked or why it did not.
import { runWithProgress, progressLabelHtml, escapeHtml } from "@appmage/app-sdk/component";
// Machine-level actions (join, release, remote access) sit behind the Settings lock, like every
// other administrator setting; personal sign-in never does.
// Laid out as collapsible rows like Settings › AI Agent: "Account" (badge: the
// plan and computers used, or signed out) and "Remote access" (badge: on/off); the detail holds the
// actions. The Settings lock shows once per row that has administrator controls, not by each button.
import { accordionRowHtml, accordionBadgeHtml, bindAccordion, OpenRows } from "./helpers/settingsAccordion.js";
import { accountStateText, confirmLeave, leaveOutcomeText, machineAccountRpc, machineLock, machineLockHtml, personalOnlyNote, unlockSettings } from "./helpers/machineAccountAdmin.js";
import { cardProblemHtml } from "./helpers/panelProblems.js";
import { problemWords } from "./helpers/problemWords.js";

/** What each action says while it runs, and when it worked (none: the card itself shows it). */
const ACTIONS = {
  signin: { label: "Opening the sign-in…" },
  "sign-back-in": { label: "Opening the sign-in…" },
  "dismiss-sign-back-in": { label: "Working…" },
  join: { label: "Joining this computer…", done: "This computer joined the account." },
  device: { label: "Starting the sign-in on another device…" },
  "device-cancel": { label: "Cancelling the sign-in…" },
  signout: { label: "Signing out…", done: "Signed out." },
  release: { label: "Leaving the account…", done: "This computer left the account and its seat is free. Another account can now join it." },
  use: { label: "Switching the login…", done: "Store, sync and AI now use this login." },
  link: { label: "Opening the browser…" },
  "remote-off": { label: "Turning remote access off…", done: "Remote access turned off." },
  "remote-on": { label: "Turning remote access on…", done: "Remote access turned on." },
  "remote-user": { label: "Setting the user…", done: "The user on this computer is set." },
};
/** The server's steps while this computer leaves its account (AppMageAccountService.releaseMachine). */
const RELEASE_STEPS = {
  portal: "Freeing this computer's seat in the portal…",
  "leave-here": "Signing this computer out here…",
};

export default class AppMageAccountCard {
  constructor(panel) {
    this.panel = panel;
    this.status = null;
    this.timer = null;
    this.busy = false;
    this.progress = null;
    this.error = "";
    this.notice = "";
    this.openRows = new OpenRows();
  }

  get log() { return this.panel.log; }
  t(key, replacements) { return this.panel.t(key, replacements); }
  esc(value) { return escapeHtml(value); }
  rpc(method, params) { return this.panel.shell.rpc(`AppMageAccountRpc.${method}`, params); }

  async mount(host) {
    this.host = host;
    await this.refresh();
  }

  async load() {
    try {
      this.status = await this.rpc("status");
    } catch (err) {
      this.log.warn("AppMage Account status failed:", err?.message || err);
      this.status = { ok: false, unread: true };
    }
  }

  async refresh({ reload = true } = {}) {
    if (reload) await this.load();
    this.paint();
    clearTimeout(this.timer);
    if (this.status?.pending && this.host?.isConnected) this.timer = setTimeout(() => this.refresh(), 2000);
  }

  paint() {
    if (!this.host) return;
    const s = this.status || {};
    // Not known is not "signed out": a signed-in person was offered to add their account again.
    if (s.unread) {
      this.host.innerHTML = cardProblemHtml(this.t("Couldn't read your AppMage Account."), this.t("Try again"));
      this.host.querySelector?.('[data-action="retry-card"]')?.addEventListener("click", () => this.refresh());
      return;
    }
    const logins = Array.isArray(s.logins) ? s.logins : [];
    const busy = this.busy ? "disabled" : "";
    const waiting = s.device
      ? this.t("Finish signing in on your other device. This updates by itself.")
      : s.pending ? this.t("Finish signing in in the browser window. This updates by itself.") : "";
    // One AppMage account per local login: once one is linked, linking a
    // different one starts with Sign out on its row; the server refuses a second one too.
    // The account used while trying AppMageOS from the USB drive, offered once installed.
    const back = !logins.length && !s.pending && s.signBackIn ? String(s.signBackIn.email || s.signBackIn.name || "") : "";
    const addButtons = back ? `
      <button class="settings-btn settings-btn-primary" data-act="sign-back-in" data-testid="appmage-sign-back-in" ${busy}>
        <i class="bi bi-box-arrow-in-right"></i> ${this.esc(this.t("Sign back in as {account}", { account: back }))}
      </button>
      <button class="settings-btn" data-act="dismiss-sign-back-in" ${busy}>${this.t("Not now")}</button>
      <button class="settings-btn" data-act="signin" ${busy}>${this.t("Use another account")}</button>`
      : logins.length && !s.pending ? "" : `
      <button class="settings-btn settings-btn-primary" data-act="signin" ${busy}>
        <i class="bi bi-box-arrow-in-right"></i> ${s.pending && !s.device ? this.t("Open the sign-in again") : this.t("Add AppMage Account")}
      </button>
      ${s.device ? "" : `<button class="settings-btn" data-act="device" ${busy}><i class="bi bi-phone"></i> ${this.t("Sign in on another device")}</button>`}`;
    // Joining is locked with the other administrator settings: locked, a sign-in is for personal use.
    const lock = this.lock();
    const joinRow = s.joined ? "" : `
      <label class="settings-row"><span class="aa-text"><span class="row-label">${this.t("Join this computer to my account")}</span></span><input type="checkbox" id="appmage-join" ${lock.locked ? "disabled" : "checked"}></label>`;
    // Joined or not, and signed in or out, in one sentence (reported 2026-12-08: signed out, this
    // card said only "signed out" while the computer stayed joined, and offered no way to leave).
    const stateLine = accountStateText(this.panel.shell, s.accountState);
    const state = logins.length
      ? (s.joined ? `${this.esc(stateLine || this.t("This computer is joined to an AppMage Account."))} ${this.t("Logins from other accounts are for your own store, sync and AI only.")}` : this.t("This computer isn't joined to an account yet."))
      : (s.joined ? this.esc(stateLine || this.t("This computer is joined to an AppMage Account; you're signed out.")) : waiting || this.t("Sign in or sign up to use the store, your AI allowance and cloud storage, and to reach this computer from anywhere."));
    const extra = [
      (logins.length || s.joined) && waiting ? waiting : "",
      s.last?.reason && !s.pending ? this.esc(s.last.message || this.t("Not signed in.")) : "",
    ].filter(Boolean).map((line) => `<span class="row-desc">${line}</span>`).join("");
    const stateRow = `
      <div class="settings-row">
        <span class="aa-text">
          <span class="row-label">${logins.length ? this.t("Status") : this.t("Sign in")}</span>
          <span class="row-desc" data-testid="appmage-account-state">${state}</span>
          ${extra}
        </span>
        ${addButtons.trim() ? `<span class="aa-controls">${addButtons}</span>` : ""}
      </div>`;
    const rows = logins.map((l) => this.loginRow(l, s, logins.length, busy)).join("");
    const leave = this.machineLeave(s, logins, busy);
    const remote = this.remoteAccess(s, busy);
    // The lock once, where the administrator controls are: joining, leaving (remote access has its own row).
    const machineHere = !s.joined || logins.some((l) => l.canRelease || (l.canJoin && !s.joined)) || Boolean(leave);
    const lockRow = machineHere && lock.locked ? `<div class="settings-row">${this.lockHtml(lock)}</div>` : "";
    const body = `
      ${stateRow}
      ${lockRow}
      ${joinRow}
      ${s.device ? this.devicePanel(s.device) : ""}
      ${rows}
      ${leave}
      ${this.progress?.shown ? `<p class="aa-status" data-testid="appmage-account-progress">${progressLabelHtml(this.progress.label, (v) => this.esc(v))}</p>` : ""}
      ${this.notice && !this.busy ? `<p class="aa-status ok" data-testid="appmage-account-notice"><i class="bi bi-check-circle" aria-hidden="true"></i> ${this.esc(this.notice)}</p>` : ""}
      ${this.error ? `<p class="aa-status err" role="alert">${this.esc(this.error)}</p>` : ""}`;
    // The header: who is signed in, and the plan with its computers (or signed out).
    const active = logins.find((l) => l.active) || logins[0];
    const plan = s.plan?.name ? `${s.plan.name}${s.plan.machines ? ` · ${this.t("{used} of {max} computers", { used: s.plan.machines.used, max: s.plan.machines.max })}` : ""}` : "";
    const badge = logins.length
      ? accordionBadgeHtml("connected", plan || this.t("Signed in"))
      : accordionBadgeHtml(s.pending || s.device ? "warning" : "disabled", s.pending || s.device ? this.t("Signing in…") : this.t("Not signed in"));
    // Open while there is something to do: not signed in yet, a sign-in under way, or a result to read.
    const todo = !logins.length || Boolean(s.pending || s.device || this.busy || this.notice || this.error);
    this.host.innerHTML = accordionRowHtml({
      section: "account",
      icon: "bi-person-circle",
      title: this.t("Account"),
      subtitle: active ? String(active.email || active.name || "") : stripTags(state),
      badges: badge,
      body,
      open: this.openRows.isOpen("account", todo),
      attrs: 'data-testid="appmage-account-card"',
    }) + remote;
    bindAccordion(this.host, this.openRows);
    this.host.querySelector?.('[data-testid="appmage-account-card"]')?.setAttribute?.("aria-busy", this.busy ? "true" : "false");
    this.host.querySelectorAll("[data-act]").forEach((btn) => {
      // The pressed control shows the step it is on (the others are disabled while it runs).
      const p = this.progress;
      if (p?.shown && btn.dataset.act === p.action && (btn.dataset.login || null) === p.loginId && (btn.dataset.remote || null) === p.remoteId) {
        btn.setAttribute("aria-busy", "true");
        btn.innerHTML = progressLabelHtml(p.label, (v) => this.esc(v));
      }
      btn.addEventListener("click", () => this.act(btn.dataset.act, btn.dataset.login || null, btn.dataset.remote || null));
    });
  }

  /** Machine-level controls are locked until Settings is unlocked (machineAccountAdmin.js). */
  lock() { return machineLock(this.panel.shell, this.status); }
  lockHtml(lock = this.lock()) { return machineLockHtml(this.panel.shell, lock, (v) => this.esc(v)); }
  /** `disabled` for a machine-level control: while busy or locked. */
  machineDisabled(busy, lock = this.lock()) { return busy || (lock.locked ? "disabled" : ""); }

  /**
   * One AppMage login (account model 2026-12-07). Its relation to this computer decides what it may
   * do here: "machine" (this computer's account: may leave/release it), "personal" (another account:
   * store, sync and AI only, never the computer), "unjoined" (the computer is in no account yet).
   */
  loginRow(l, s, count, busy) {
    const id = this.esc(l.loginId);
    const chips = [];
    if (l.relation === "machine") chips.push(`<span class="oa-chip active" data-testid="appmage-login-machine"><i class="bi bi-pc-display"></i> ${this.t("This computer's account")}</span>`);
    if (l.relation === "personal") chips.push(`<span class="oa-chip" data-testid="appmage-login-personal"><i class="bi bi-person"></i> ${this.t("Personal only")}</span>`);
    if (l.active && count > 1) chips.push(`<span class="oa-chip"><i class="bi bi-check2-circle"></i> ${this.t("Used for store, sync and AI")}</span>`);
    if (!s.joined && l.lastSignIn?.requested && l.lastSignIn?.message) chips.push(`<span class="oa-chip"><i class="bi bi-info-circle"></i> ${this.esc(l.lastSignIn.message)}</span>`);
    const note = l.relation === "personal"
      ? this.t("Personal only: your store, sync and AI with this login, billed to its account. It never joins or changes this computer.")
      : "";
    return `
      <div class="settings-row" data-testid="appmage-login" data-login="${id}" data-relation="${this.esc(l.relation)}">
        <span class="aa-text">
          <span class="row-label" data-i18n-skip>${this.esc(l.email || l.name)}</span>
          ${note ? `<span class="row-desc">${note}</span>` : ""}
          ${chips.length ? `<span class="aa-chips">${chips.join("")}</span>` : ""}
        </span>
        <span class="aa-controls">
          ${!l.active && count > 1 ? `<button class="settings-btn" data-act="use" data-login="${id}" ${busy}>${this.t("Use for store, sync and AI")}</button>` : ""}
          ${l.canJoin && !s.joined ? `<button class="settings-btn" data-act="join" data-login="${id}" ${this.machineDisabled(busy)}>${this.t("Join this computer")}</button>` : ""}
          ${l.canRelease ? `<button class="settings-btn" data-act="release" data-login="${id}" ${this.machineDisabled(busy)}>${this.t("Leave the account")}</button>` : ""}
          <button class="settings-btn" data-act="link" data-login="${id}" ${busy} title="${this.t("Link Google to this login")}"><i class="bi bi-google" aria-hidden="true"></i> ${this.t("Link Google")}</button>
          <button class="settings-btn" data-act="signout" data-login="${id}" ${busy}>${this.t("Sign out")}</button>
        </span>
      </div>`;
  }

  /**
   * Leaving is the computer's, not the person's: a joined computer can always leave, signed in or
   * not, with an administrator's approval. A signed-in login from this computer's account has its own
   * Leave on its row; otherwise (signed out, or only another account's login) it is offered here.
   */
  machineLeave(s, logins, busy) {
    if (!s.joined || logins.some((l) => l.relation === "machine")) return "";
    return `
      <div class="settings-row" data-testid="appmage-machine-leave">
        <span class="aa-text">
          <span class="row-label">${this.t("This computer")}</span>
          <span class="row-desc">${this.t("Leaving needs no sign-in: an administrator of this computer approves it, and the computer tells the portal itself.")}</span>
        </span>
        <span class="aa-controls"><button class="settings-btn" data-act="release" ${this.machineDisabled(busy)}>${this.t("Leave the account")}</button></span>
      </div>`;
  }

  /**
   * Who may remote-login to this computer from the portal, why, and as which OS user; each can be
   * turned off. An entry with no OS user yet (pending) allows nothing until someone signs in here,
   * or the owner/admin picks one of this computer's users.
   */
  remoteAccess(s, busy) {
    const r = s.remoteAccess;
    if (!s.joined || !r?.available || !Array.isArray(r.logins) || !r.logins.length) return "";
    const osUsers = Array.isArray(r.osUsers) ? r.osUsers.filter((u) => typeof u === "string" && u) : [];
    const locked = this.machineDisabled(busy);
    const items = r.logins.map((e) => {
      const { who, why, icon } = this.remoteEntryText(e);
      const pending = e.pending || !e.osUser;
      const as = pending ? this.t("waiting for a user to sign in here") : this.t("as {user}", { user: this.esc(e.osUser) });
      const id = this.esc(e.id);
      const picker = !pending || !e.canPickUser ? ""
        : osUsers.length
          ? `<select class="settings-select" data-remote-user="${id}" aria-label="${this.esc(this.t("User on this computer"))}" ${locked}>${osUsers.map((u) => `<option value="${this.esc(u)}">${this.esc(u)}</option>`).join("")}</select>
             <button class="settings-btn" data-act="remote-user" data-remote="${id}" ${locked}>${this.t("Use this user")}</button>`
          : `<span data-testid="appmage-remote-pick-portal" style="font-size:var(--os-text-xs); color:var(--os-text-secondary);">${this.t("Choose the user on this computer's page in the AppMage portal.")}</span>`;
      return `
      <div class="settings-row" data-testid="appmage-remote-login" data-remote="${id}" data-enabled="${e.enabled ? "1" : "0"}" data-pending="${pending ? "1" : "0"}">
        <span class="aa-text">
          <span class="row-label"><i class="bi ${icon}" aria-hidden="true"></i> <strong>${this.esc(who)}</strong> · ${pending ? `<em>${as}</em>` : as}</span>
          <span class="row-desc">${this.esc(why)}${e.enabled ? "" : ` · ${this.t("off")}`}</span>
        </span>
        ${picker || e.canChange ? `<span class="aa-controls">
          ${picker}
          ${e.canChange ? `<button class="settings-btn" data-act="${e.enabled ? "remote-off" : "remote-on"}" data-remote="${id}" ${locked}>${e.enabled ? this.t("Turn off") : this.t("Turn on")}</button>` : ""}
        </span>` : ""}
      </div>`;
    }).join("");
    const lock = this.lock();
    const anyOn = r.logins.some((e) => e.enabled && !(e.pending || !e.osUser));
    return accordionRowHtml({
      section: "remote",
      icon: "bi-display",
      title: this.t("Remote access"),
      subtitle: this.t("Who may connect to this computer from the AppMage portal"),
      badges: accordionBadgeHtml(anyOn ? "connected" : "disabled", anyOn ? this.t("On") : this.t("Off")),
      body: `
        <p class="aa-intro">${this.t("Who may open a remote session on this computer from the AppMage portal. They still sign in at this computer's login screen, or see the desktop that is already open.")}</p>
        ${lock.locked ? `<div class="settings-row">${this.lockHtml(lock)}</div>` : ""}
        ${items}`,
      open: this.openRows.isOpen("remote", false),
      attrs: 'data-testid="appmage-remote-access"',
    });
  }

  /**
   * One entry's who and why. Who: the member's name or email when the portal gives it, else "You",
   * "Account admin" or a plain "A member". Why: joined this computer / account admin / given access.
   */
  remoteEntryText(e) {
    const named = [e.name, e.memberName, e.email, e.memberEmail].find((v) => typeof v === "string" && v.trim());
    if (e.reason === "account-admin") return { who: named || this.t("Account admin"), why: this.t("account admin"), icon: "bi-shield-check" };
    if (e.reason === "granted") {
      return {
        who: e.mine ? this.t("You") : named || this.t("A member"),
        why: e.from === "joining-key" ? this.t("given access with the joining key") : this.t("given access by the admin"),
        icon: "bi-person-plus",
      };
    }
    return { who: e.mine ? this.t("You") : named || this.t("The member who joined it"), why: this.t("joined this computer"), icon: "bi-person-check" };
  }

  /** RFC 8628: the code and QR to approve this computer from a phone or another computer. */
  devicePanel(d) {
    // Only an SVG the session server drew from its own QR encoder (numbers and paths, no text).
    const qr = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^<]*><rect [^<]*\/><path d="[Mhvz0-9 .-]*" fill="#000"\/><\/svg>$/.test(String(d.qrSvg || "")) ? d.qrSvg : "";
    return `
      <div class="settings-row" data-testid="appmage-device-signin">
        ${qr ? `<div class="aa-qr">${qr}</div>` : ""}
        <span class="aa-text">
          <span class="row-desc">${this.t("Scan the code with your phone, or open this address on another device:")}</span>
          <span class="row-label">${this.esc(d.verificationUri)}</span>
          <span class="row-desc">${this.t("Then enter this code:")}</span>
          <span class="aa-code" aria-live="polite">${this.esc(d.userCode)}</span>
          <span class="row-desc">${this.t("This computer finishes signing in by itself.")}</span>
        </span>
        <span class="aa-controls"><button class="settings-btn" data-act="device-cancel" ${this.busy ? "disabled" : ""}>${this.t("Cancel")}</button></span>
      </div>`;
  }

  /** Leaving is destructive: the OS dialog, with the destructive style, and an answer awaited. */
  confirmLeave() { return confirmLeave(this.panel.shell, this.log); }

  /** The RPC behind one action. */
  async run(action, loginId, remoteId, joinTicked) {
    // Joining, releasing and remote access are machine-level: only while Settings is unlocked.
    const machine = (method, params) => machineAccountRpc(this.panel.shell, method, params);
    if (action === "signin") return joinTicked && !this.lock().locked ? machine("signIn", { join: true }) : this.rpc("signIn", { join: false });
    if (action === "join") return machine("signIn", { join: true });
    if (action === "sign-back-in") return this.rpc("signBackIn", {});
    if (action === "dismiss-sign-back-in") return this.rpc("dismissSignBackIn", {});
    if (action === "device") return joinTicked && !this.lock().locked ? machine("signInOnAnotherDevice", { join: true }) : this.rpc("signInOnAnotherDevice", { join: false });
    if (action === "device-cancel") return this.rpc("cancelDeviceSignIn", {});
    if (action === "signout") return this.rpc("signOut", loginId ? { loginId } : {});
    if (action === "release") return machine("releaseMachine", loginId ? { loginId } : {});
    if (action === "use") return this.rpc("useLogin", { loginId });
    if (action === "link") return this.rpc("openSignInMethods", {});
    if (action === "remote-off" || action === "remote-on") return machine("setRemoteLogin", { id: remoteId, enabled: action === "remote-on" });
    if (action === "remote-user") {
      const select = [...(this.host?.querySelectorAll?.("select[data-remote-user]") || [])].find((x) => x.dataset?.remoteUser === remoteId);
      if (select?.value) return machine("setRemoteLoginUser", { id: remoteId, osUser: select.value });
    }
    return undefined;
  }

  async act(action, loginId = null, remoteId = null) {
    if (this.busy) return;
    if (action === "unlock-settings") {
      // The usual unlock: one administrator prompt; the panel shows again unlocked.
      try { await unlockSettings(this.panel.shell); } catch (error) { this.log.warn("Unlocking Settings failed:", error?.message || error); }
      this.paint();
      return;
    }
    if (action === "release" && !(await this.confirmLeave())) return;
    if (this.busy) return; // another action started while the dialog was open
    const joinBox = this.host?.querySelector?.("#appmage-join");
    const joinTicked = Boolean(joinBox) ? joinBox.checked !== false && !joinBox.disabled : !this.lock().locked;
    const spec = ACTIONS[action] || { label: "Working…" };
    this.error = "";
    this.notice = "";
    const socket = this.panel.shell?.appClient?.socket || (typeof window !== "undefined" ? window.appClient?.socket : null);
    let onStep = null;
    const outcome = await runWithProgress(null, this.t(spec.label), async (step) => {
      if (action === "release" && socket?.on) {
        onStep = (e) => { if (e?.action === "release" && RELEASE_STEPS[e.step]) step(this.t(RELEASE_STEPS[e.step])); };
        socket.on("appmage-account-progress", onStep);
      }
      const result = await this.run(action, loginId, remoteId, joinTicked);
      // No administrator approval: nothing was done, which is not an error.
      if (result?.cancelled) return { cancelled: true };
      if (result?.ok === false) return result.code === "ADMIN_REQUIRED" ? { ...result, error: problemWords(this, result) } : result;
      // The new state is part of the action: the card shows it before it says it is done.
      step(this.t("Updating the account details…"));
      await this.load();
      return result;
    }, {
      log: this.log,
      failedText: this.t("That did not work."),
      onChange: (p) => {
        this.busy = p.busy;
        this.progress = p.busy ? { ...p, action, loginId, remoteId } : null;
        this.paint();
      },
    });
    if (onStep) socket.off?.("appmage-account-progress", onStep);
    if (!outcome.ok) {
      this.error = outcome.error;
      this.log.warn("AppMage Account action failed:", this.error);
    } else if (outcome.value?.cancelled) {
      // Nothing was done; nothing to report.
    } else if (action === "release") {
      this.notice = leaveOutcomeText(this.panel.shell, outcome.value);
      this.log.info?.("Left the AppMage Account", { portalNotified: outcome.value?.portalNotified !== false, portalPending: Boolean(outcome.value?.portalPending) });
    } else if (personalOnlyNote(this.panel.shell, outcome.value)) {
      this.notice = personalOnlyNote(this.panel.shell, outcome.value);
    } else if (spec.done) {
      this.notice = this.t(spec.done);
    }
    await this.refresh({ reload: !outcome.ok });
    void this.panel.accountChanged?.();
  }

  destroy() { clearTimeout(this.timer); this.host = null; }
}

/** A sentence's plain text, for a header line (the markup in it is only escaping and emphasis). */
function stripTags(html) {
  return String(html || "").replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}
