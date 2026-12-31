// AgentRunningStep -- the strip above the composer while a turn runs a tool.
//
// Shows which step is running and for how long, and what a message typed now does: it
// "applies after this step". An interruptible step (a command, a read, a wait) offers
// "Interrupt now"; a step that changes something says it finishes first, since it is never
// cut off halfway (AgentToolLoop.isInterruptibleTool).

const SHOW_AFTER_MS = 2000; // quick steps never flash the strip

export class AgentRunningStep {
  constructor(host, { onInterrupt } = {}) {
    this.host = host; // OsAgentApp: t(), log
    this.onInterrupt = onInterrupt;
    this.step = null;
    this.el = null;
    this._timer = null;
  }

  mount(parent, before = null) {
    this.el = document.createElement("div");
    this.el.className = "aga-running-step";
    this.el.hidden = true;
    this.el.setAttribute("role", "status");
    this.el.innerHTML = `<i class="bi bi-hourglass-split" aria-hidden="true"></i>
      <span class="aga-running-step-text"></span>
      <button type="button" class="aga-running-step-interrupt"></button>`;
    this.textEl = this.el.querySelector(".aga-running-step-text");
    this.button = this.el.querySelector(".aga-running-step-interrupt");
    this.button.textContent = this.host.t("Interrupt now");
    this.button.addEventListener("click", () => {
      this.button.disabled = true;
      Promise.resolve(this.onInterrupt?.()).catch((error) => {
          this.host.log?.warn?.("Interrupt failed", { error: error?.message });
          this.host.notify?.(this.host.t("That didn't work."));
        })
        .finally(() => { this.button.disabled = false; });
    });
    if (before) parent.insertBefore(this.el, before);
    else parent.appendChild(this.el);
  }

  /** A tool-activity event for the thread on screen. */
  onActivity({ phase, callId, description, toolName, interruptible }) {
    if (phase === "started") {
      this.step = { callId, label: description || toolName || "", interruptible: interruptible !== false, startedAt: Date.now() };
      this._tick();
      clearInterval(this._timer);
      this._timer = setInterval(() => this._tick(), 1000);
      return;
    }
    if (this.step && (!callId || callId === this.step.callId)) this.clear();
  }

  clear() {
    this.step = null;
    clearInterval(this._timer);
    this._timer = null;
    if (this.el) this.el.hidden = true;
  }

  destroy() {
    this.clear();
    this.el?.remove();
  }

  _tick() {
    if (!this.el || !this.step) return;
    const ms = Date.now() - this.step.startedAt;
    if (ms < SHOW_AFTER_MS) { this.el.hidden = true; return; }
    const seconds = Math.floor(ms / 1000);
    const t = (key, vars) => this.host.t(key, vars);
    const time = seconds < 60 ? t("{{s}} s", { s: seconds }) : t("{{m}} min {{s}} s", { m: Math.floor(seconds / 60), s: seconds % 60 });
    const tail = this.step.interruptible ? t("a message now applies after this step") : t("this step finishes before stopping");
    this.textEl.textContent = `${this.step.label} · ${time} · ${tail}`;
    this.button.hidden = !this.step.interruptible;
    this.el.hidden = false;
  }
}
