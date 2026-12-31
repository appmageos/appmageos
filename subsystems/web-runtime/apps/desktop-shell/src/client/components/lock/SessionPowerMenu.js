import { escapeHtml } from "@appmage/app-sdk/component";

/** What the menu offers, in this order, with the question asked before each; Suspend asks nothing. */
const CHOICES = [
  { action: "suspend", label: "Suspend" },
  { action: "logout", label: "Sign Out", question: "Sign out, so that someone else can sign in? Every open window closes.", ends: true },
  { action: "reboot", label: "Restart", question: "Are you sure you want to restart AppMageOS?", ends: true },
  { action: "poweroff", label: "Shut Down", question: "Are you sure you want to shut down AppMageOS?", ends: true },
];

/**
 * The power button of the lock screen, its menu and its question (lock-screen-app.md, "Leaving a locked screen").
 * It only asks: the session server decides what a locked screen may do and gives the words for a refusal.
 */
export class SessionPowerMenu {
  /** @param {{ t: Function, rpc: Function, log: object, say: (text: string) => void, back: () => void }} owner `say` shows a refusal, `back` gives the focus back */
  constructor(owner) { this.owner = owner; this.state = {}; }

  mount(host) {
    const { t } = this.owner;
    this.host = host;
    host.innerHTML = `
      <button type="button" class="os-lock-power" aria-haspopup="menu" aria-expanded="false" title="${escapeHtml(t("Power Options"))}" aria-label="${escapeHtml(t("Power Options"))}"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M13 3h-2v10h2V3zm4.83 2.17l-1.42 1.42C17.99 7.86 19 9.81 19 12c0 3.87-3.13 7-7 7s-7-3.13-7-7c0-2.19 1.01-4.14 2.58-5.42L6.17 5.17C4.23 6.82 3 9.26 3 12c0 4.97 4.03 9 9 9s9-4.03 9-9c0-2.74-1.23-5.18-3.17-6.83z"/></svg></button>
      <div class="os-lock-menu" role="menu" hidden></div>
      <div class="os-lock-question" role="alertdialog" aria-modal="true" aria-labelledby="os-lock-question-text" hidden>
        <p id="os-lock-question-text"></p>
        <div><button type="button" data-answer="no">${escapeHtml(t("Cancel"))}</button><button type="button" data-answer="yes"></button></div>
      </div>`;
    this.button = host.querySelector(".os-lock-power");
    this.menu = host.querySelector(".os-lock-menu");
    this.question = host.querySelector(".os-lock-question");
    this.button.addEventListener("click", () => this.toggle(this.menu.hidden));
    this.menu.addEventListener("click", (event) => { const item = event.target.closest("[data-action]"); if (item) this.choose(item.dataset.action); });
    this.question.addEventListener("click", (event) => {
      const answer = event.target.closest("[data-answer]")?.dataset.answer;
      if (answer === "yes") void this.perform(this.asked); else if (answer === "no") this.close();
    });
    host.addEventListener("keydown", (event) => this.key(event));
  }

  /** What can be done here now; nothing is offered while that isn't known. */
  offered() { return CHOICES.filter(({ ends }) => (ends ? this.state.lockScreenActions === true : this.state.canSuspend === true)); }

  async toggle(open) {
    if (!open) { this.close(); return; }
    this.state = await this.owner.rpc("DesktopSessionRpc.getSessionState").catch((error) => {
      this.owner.log.warn("What this computer can do was not read", { error: error?.message });
      return {};
    });
    const choices = this.offered();
    if (!choices.length) { this.owner.say(this.owner.t("Unlock first to sign out, restart or shut down.")); return; }
    this.menu.innerHTML = choices.map(({ action, label }) => `<button type="button" role="menuitem" data-action="${escapeHtml(action)}">${escapeHtml(this.owner.t(label))}</button>`).join("");
    this.menu.hidden = false;
    this.button.setAttribute("aria-expanded", "true");
    this.menu.querySelector("button")?.focus();
  }

  choose(action) {
    const choice = this.offered().find((item) => item.action === action);
    if (!choice) return;
    if (!choice.question) { void this.perform(action); return; }
    this.asked = action;
    this.menu.hidden = true;
    this.question.querySelector("p").textContent = this.owner.t(choice.question);
    this.question.querySelector('[data-answer="yes"]').textContent = this.owner.t(choice.label);
    this.question.hidden = false;
    this.question.querySelector('[data-answer="no"]').focus();
  }

  async perform(action) {
    this.close();
    if (this.busy) return;
    this.busy = true;
    try {
      const result = await this.owner.rpc("DesktopSessionRpc.requestAction", { action, atLockScreen: true });
      if (result?.accepted === false) this.owner.say(result.code === "LOCKED_WITH_WORK" ? result.error : this.owner.t("That didn't work. Try again."));
    } catch (error) {
      this.owner.log.warn("Not done from the lock screen", { action, error: error?.message });
      this.owner.say(this.owner.t("That didn't work. Try again."));
    } finally { this.busy = false; }
  }

  close() {
    this.menu.hidden = this.question.hidden = true;
    this.button.setAttribute("aria-expanded", "false");
    this.asked = null;
    this.owner.back();
  }

  key(event) {
    if (event.key === "Escape" && !(this.menu.hidden && this.question.hidden)) { event.preventDefault(); this.close(); return; }
    if (this.menu.hidden || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    event.preventDefault();
    const items = [...this.menu.querySelectorAll("button")];
    items[(items.indexOf(event.target) + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  }

  static styles = `
  .os-lock-person { display: flex; align-items: center; justify-content: center; gap: 0.75rem; font-weight: var(--os-weight-semibold, 600); }
  .os-lock-initial { width: 2.5rem; height: 2.5rem; border-radius: 50%; display: grid; place-items: center; background: var(--os-accent); color: var(--os-on-accent, var(--os-on-color)); }
  .os-lock-exit { position: fixed; inset-block-end: 24px; inset-inline-end: 24px; display: flex; flex-direction: column-reverse; align-items: flex-end; gap: 8px; }
  .os-lock-exit [hidden] { display: none; }
  .os-lock-exit button { border: 0; border-radius: var(--os-radius-sm); padding: 10px 16px; background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer; }
  .os-lock-exit button:hover, .os-lock-exit button:focus-visible { background: color-mix(in srgb, var(--os-text-primary) 14%, transparent); }
  .os-lock-exit button:active { transform: scale(0.97); }
  .os-lock-menu, .os-lock-question, .os-lock-exit .os-lock-power { background: var(--os-surface-overlay); color: var(--os-text-primary); border-radius: var(--os-radius-lg); box-shadow: var(--os-shadow-lg); }
  .os-lock-menu { display: grid; min-width: 180px; padding: 6px; }
  .os-lock-question { width: min(320px, calc(100vw - 48px)); padding: 16px; text-align: start; }
  .os-lock-question div { display: flex; justify-content: flex-end; gap: 8px; }`;
}
