// AgentPresence -- tells the server which conversation this window shows and whether the person
// can see it. The notification router sends nothing elsewhere while they look at a
// conversation; when they switch away, hide or close the window, an unanswered approval follows
// them out. Event-driven: one small RPC per real change, never polled.

export class AgentPresence {
  constructor(host) {
    this.host = host; // OsAgentApp: rpc(), threadId
    this.last = null;
    this._onChange = () => this.update();
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  start() {
    window.addEventListener("focus", this._onChange);
    window.addEventListener("blur", this._onChange);
    document.addEventListener("visibilitychange", this._onChange);
    this.update();
  }

  /** Call after the shown conversation changes. */
  update() {
    const state = {
      threadId: this.host.threadId || null,
      visible: document.visibilityState !== "hidden",
      focused: document.hasFocus(),
    };
    const key = `${state.threadId}|${state.visible}|${state.focused}`;
    if (key === this.last) return;
    this.last = key;
    this.host.rpc("AiAgentRpc.reportViewing", state).catch((error) => {
      this.last = null; // try again on the next change
      this.log.debug("Presence report failed", { error: error?.message });
    });
  }

  stop() {
    window.removeEventListener("focus", this._onChange);
    window.removeEventListener("blur", this._onChange);
    document.removeEventListener("visibilitychange", this._onChange);
    this.host.rpc("AiAgentRpc.reportViewing", { threadId: null, visible: false, focused: false }).catch(() => {});
  }
}
