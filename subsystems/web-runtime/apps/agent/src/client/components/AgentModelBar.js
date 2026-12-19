// AgentModelBar -- the thread's context meter and Compact action, in the composer row
// beside the one control box (AgentControlBox: profile, model, thinking, mode).
// The meter shows how much of the model's context the thread uses (the provider's own count
// after a turn, "about" when estimated) and fills toward the point where it is summarized
// automatically; Compact summarizes all but the last few messages now. It stays its own button,
// outside the box.
//
// SHARED: MageLink Chat carries a byte-identical copy of this file (and of agentControls.js),
// checked by MageLink's test/agent-controls-parity.test.js. Change it here first, then copy it
// there. The host is { rpc, t, threadId, log, notify }. See assistant-chat-parity.md.

/** 1234 -> "1.2k", 1000000 -> "1M". */
function shortTokens(n) {
  if (!Number.isFinite(n)) return "?";
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export class AgentModelBar {
  constructor(host) {
    this.host = host; // OsAgentApp instance (rpc, t, threadId, log)
    this.container = null;
    this.usage = null;
    this.meter = null;
    this.compactButton = null;
    this._loadSeq = 0;
  }

  /** The meter and Compact, appended to parentEl (the composer's action row). */
  mount(parentEl) {
    this.container = parentEl;
    const t = (text) => this.host.t(text);

    this.meter = document.createElement("div");
    this.meter.className = "aga-context-meter";
    this.meter.setAttribute("role", "meter");
    this.meter.setAttribute("aria-label", t("Context used"));
    this.meter.innerHTML = `<span class="aga-context-track"><span class="aga-context-fill"></span></span><span class="aga-context-text"></span>`;
    this.meter.hidden = true;

    this.compactButton = document.createElement("button");
    this.compactButton.type = "button";
    this.compactButton.className = "aga-compact-btn";
    this.compactButton.innerHTML = `<i class="bi bi-arrows-collapse"></i><span></span>`;
    this.compactButton.querySelector("span").textContent = t("Compact");
    this.compactButton.title = t("Summarize earlier messages so the conversation uses less context");
    this.compactButton.addEventListener("click", () => this.compact());
    this.compactButton.hidden = true;

    parentEl.append(this.meter, this.compactButton);
  }

  destroy() {
    this.meter?.remove();
    this.compactButton?.remove();
  }

  /** Reloads the thread's context use (thread switch, new thread). */
  async refresh() {
    if (!this.container) return;
    const seq = ++this._loadSeq;
    const usage = await this.host.rpc("AiAgentRpc.getContextUsage", { threadId: this.host.threadId }).catch((error) => {
      this.host.log.warn("Could not load the thread's context use", error);
      return null;
    });
    if (seq !== this._loadSeq) return; // a newer refresh superseded this one
    this.usage = usage;
    this._renderMeter();
  }

  /** agent:context-changed -- after every turn and every compaction. */
  applyContextChange(usage) {
    if (!usage || usage.threadId !== this.host.threadId) return;
    this.usage = usage;
    this._renderMeter();
  }

  _renderMeter() {
    if (!this.meter) return;
    const usage = this.usage;
    const known = Boolean(usage && Number.isFinite(usage.usedTokens) && usage.messageCount > 0);
    this.meter.hidden = !known;
    this.compactButton.hidden = !known || usage.messageCount <= 6;
    if (!known) return;
    const limit = usage.compactAtTokens || usage.contextWindow || 1;
    const fraction = Math.max(0, Math.min(1, usage.usedTokens / limit));
    const fill = this.meter.querySelector(".aga-context-fill");
    fill.style.inlineSize = `${Math.max(2, Math.round(fraction * 100))}%`;
    this.meter.dataset.level = fraction >= 0.9 ? "high" : fraction >= 0.6 ? "medium" : "low";
    this.meter.setAttribute("aria-valuenow", String(Math.round(fraction * 100)));
    this.meter.setAttribute("aria-valuemin", "0");
    this.meter.setAttribute("aria-valuemax", "100");
    const used = `${usage.estimated ? "~" : ""}${shortTokens(usage.usedTokens)}`;
    // The text matches the bar: used against where earlier messages get summarized;
    // the model's full window is in the tooltip.
    const shownLimit = usage.compactAtTokens || usage.contextWindow;
    this.meter.querySelector(".aga-context-text").textContent = shownLimit ? `${used} / ${shortTokens(shownLimit)}` : used;
    const lines = [
      usage.compactAtTokens
        ? this.host.t("{{used}} tokens used; earlier messages are summarized automatically at {{limit}}", { used: shortTokens(usage.usedTokens), limit: shortTokens(usage.compactAtTokens) })
        : this.host.t("{{used}} tokens of context", { used: shortTokens(usage.usedTokens) }),
    ];
    if (usage.contextWindow) lines.push(this.host.t("The model can hold {{window}} tokens", { window: shortTokens(usage.contextWindow) }));
    if (usage.estimated) lines.push(this.host.t("Estimated until the next reply"));
    if (usage.compacted) lines.push(this.host.t("Earlier messages are already summarized"));
    this.meter.title = lines.join("\n");
  }

  /** The Compact action: summarize all but the last few messages now. */
  async compact() {
    if (!this.compactButton || this.compactButton.disabled) return;
    this.compactButton.disabled = true;
    this.compactButton.classList.add("busy");
    try {
      const result = await this.host.rpc("AiAgentRpc.compactThread", { threadId: this.host.threadId });
      if (result?.usage) this.applyContextChange(result.usage);
      this.host.notify?.(result?.compacted
        ? this.host.t("Summarized {{count}} earlier messages", { count: result.summarizedCount })
        : this.host.t("Nothing to summarize yet"));
    } catch (error) {
      this.host.log.warn("Could not compact the thread", error);
      this.host.notify?.(error?.message || this.host.t("Could not compact the conversation"));
    } finally {
      this.compactButton.disabled = false;
      this.compactButton.classList.remove("busy");
    }
  }
}
