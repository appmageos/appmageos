// Modeled directly on the Chrome "Delete browsing data" dialog screenshot
// the user provided: a time-range selector plus separate checkboxes per
// data type, instead of the previous single "Clear" button that always
// wiped a hardcoded fixed set with no choice at all.
//
// "Delete data" no longer closes the dialog on click: it sends `clear`
// via interact() (which keeps the panel open) and this panel swaps to a
// spinner/"Clearing…" state; the app only calls handle.close() once the
// native WebsiteDataManager::clear() round trip actually finishes.
// Confirmed live 2026-08-26 ("no progress when clearing") that closing
// immediately on click gave no feedback at all, indistinguishable from a
// dialog that silently did nothing.
/** Said by this panel, or by the app when the panel is gone. */
export const CLEAR_FAILED = "Some of this data could not be deleted and may still be on this computer. Try again.";

export class ClearDataPanel {
  constructor(host) {
    this.host = host;
    this.clearing = false;
  }

  // Called by the host on every activate() so a *fresh* open of this panel
  // (as opposed to the host pushing a `done` props update onto an already-
  // open one) starts clean rather than replaying a stale spinner state.
  resetTransientState(props) {
    if (!props?.done) this.clearing = false;
  }

  render(props = {}) {
    const { host } = this;

    // Header with trash/clear icon
    const renderHeader = () => {
      const header = host.el("div", "obtp-title");
      header.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--bs-danger, #ef4444);"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg> <span>${host.t("Delete browsing data")}</span>`;
      return header;
    };

    if (props.done) {
      host.container.append(renderHeader());
      const done = host.el("div", "obtp-clearing");
      done.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="color: var(--bs-success, #10b981);"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg> <span style="font-weight: var(--os-weight-semibold, 600);">${host.t("Browsing data cleared")}</span>`;
      host.container.append(done);
      return;
    }
    if (this.clearing) {
      host.container.append(renderHeader());
      const clearing = host.el("div", "obtp-clearing");
      clearing.innerHTML = `<svg class="obtp-spinner" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="2" x2="12" y2="6"></line><line x1="12" y1="18" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"></line><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="6" y2="12"></line><line x1="18" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"></line><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"></line></svg> <span>${host.t("Clearing browsing data…")}</span>`;
      host.container.append(clearing);
      return;
    }

    host.container.append(renderHeader());
    const failed = props.failed;
    if (failed) {
      const message = host.el("div", "obtp-failed", host.t(CLEAR_FAILED));
      message.setAttribute("role", "alert");
      host.container.append(message);
    }

    const rangeRow = host.el("div", "obtp-row");
    rangeRow.style.padding = "4px 8px 10px";
    rangeRow.append(host.el("span", "obtp-row-main", host.t("Time range")));
    const rangeSelect = host.el("select", "obtp-select");
    for (const [value, label] of [
      ["hour", host.t("Last hour")],
      ["day", host.t("Last 24 hours")],
      ["week", host.t("Last 7 days")],
      ["all", host.t("All time")]
    ]) {
      const opt = host.el("option", "", label);
      opt.value = value;
      if (value === (failed?.timeRange || "all")) opt.selected = true;
      rangeSelect.append(opt);
    }
    rangeRow.append(rangeSelect);
    host.container.append(rangeRow);

    const checks = [
      { type: "history", label: host.t("Browsing history"), checked: true },
      { type: "cookies", label: host.t("Cookies and other site data"), checked: true },
      { type: "cache", label: host.t("Cached images and files"), checked: true },
      { type: "storage", label: host.t("Local and session storage") }
    ];
    if (failed?.types) for (const check of checks) check.checked = failed.types.includes(check.type);
    const inputs = [];
    for (const check of checks) {
      const row = host.el("label", "obtp-check-row");
      if (check.disabled) row.dataset.disabled = "true";
      const input = host.el("input", "obtp-checkbox");
      input.type = "checkbox";
      input.checked = Boolean(check.checked);
      input.disabled = Boolean(check.disabled);
      const text = host.el("span", "obtp-check-text");
      text.append(host.el("span", "obtp-row-main", check.label));
      if (check.hint) text.append(host.el("span", "obtp-row-hint", check.hint));
      row.append(input, text);
      host.container.append(row);
      inputs.push({ type: check.type, input });
    }

    const actions = host.el("div", "obtp-actions");
    const cancelBtn = host.button("obtp-btn", host.t("Cancel"), () => host.finish("cancel"));
    const chosen = () => inputs.filter(i => i.input.checked && !i.input.disabled).map(i => i.type);
    const deleteBtn = host.button("obtp-btn obtp-btn-primary", host.t("Delete data"), () => {
      const types = chosen();
      this.clearing = true;
      host._renderProps({ kind: "clear-data" });
      requestAnimationFrame(() => host._place(host.request));
      host.interact("clear", { timeRange: rangeSelect.value, types });
    });
    // Nothing chosen: nothing would be deleted, so it can't say it was.
    const sync = () => { deleteBtn.disabled = !chosen().length; };
    for (const { input } of inputs) input.addEventListener("change", sync);
    sync();
    deleteBtn.style.background = "var(--bs-danger, #ef4444) !important";
    deleteBtn.style.borderColor = "var(--bs-danger, #ef4444) !important";

    actions.append(cancelBtn, deleteBtn);
    host.container.append(actions);
  }
}
