/** Renders alert/confirm/prompt/beforeunload modal dialogs. */
export class ScriptDialogPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;
    const origin = (() => { try { return new URL(props.origin || "").host; } catch { return props.origin || ""; } })();

    // Header with origin chip
    const header = host.el("div", "obtp-title");
    header.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--os-accent, #6366f1);"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg> <span></span>`;
    // B-SEC-3: the origin comes from the page's address; text only.
    header.querySelector("span").textContent = origin || host.t("Page says");
    host.container.append(header);

    // Message body
    const messageEl = host.el("div");
    messageEl.style.fontSize = "var(--os-text-base, 14px)";
    messageEl.style.color = "var(--os-text-primary)";
    messageEl.style.lineHeight = "1.5";
    messageEl.style.maxBlockSize = "240px";
    messageEl.style.overflowY = "auto";
    messageEl.style.marginBlock = "4px 12px";
    messageEl.style.wordBreak = "break-word";
    messageEl.textContent = props.message || "";
    host.container.append(messageEl);

    let input = null;
    if (props.dialogKind === "prompt") {
      input = host.el("input", "obtp-input");
      input.value = props.defaultText || "";
      input.style.inlineSize = "100%";
      input.style.marginBlockEnd = "8px";
      host.container.append(input);
    }

    const submit = () => host.finish("ok", { text: input?.value });
    if (input) {
      input.addEventListener("keydown", e => { if (e.key === "Enter") submit(); });
    }

    const actions = host.el("div", "obtp-actions");
    if (props.dialogKind === "confirm" || props.dialogKind === "beforeunload" || props.dialogKind === "prompt") {
      actions.append(host.button("obtp-btn", host.t("Cancel"), () => host.finish("cancel", { text: input?.value })));
    }
    actions.append(host.button("obtp-btn obtp-btn-primary", host.t("OK"), submit));
    host.container.append(actions);
    if (input) requestAnimationFrame(() => { input.focus(); input.select(); });
  }
}
