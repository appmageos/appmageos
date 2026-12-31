/** Renders the "Find in page" toolbar. */
export class FindPanel {
  constructor(host) {
    this.host = host;
  }

  // `generation` changes only on a real new open (a new transient request),
  // never on a props patch of the panel that is already open.
  resetTransientState(_props, generation) {
    if (generation !== this._lastGeneration) {
      this._lastGeneration = generation;
      this._openedOnce = false;
      this.open = null;
    }
  }

  /**
   * A result for the panel that is already open changes the count and nothing else. The field is never replaced or
   * rewritten: a replaced field loses the keyboard after the first letter, and an older answer would undo newer typing.
   */
  update(props) {
    if (!this.open || !this.host.container.contains(this.open.bar)) return false;
    this.open.count.textContent = props.count || "0 / 0";
    return true;
  }

  render(props) {
    const { host } = this;
    let caseSensitive = Boolean(props.caseSensitive);
    const bar = host.el("div", "obtp-toolbar");
    bar.style.padding = "2px 4px";
    bar.style.gap = "6px";

    const input = host.el("input", "obtp-input");
    input.value = props.query || "";
    input.placeholder = host.t("Find in page…");
    input.style.minInlineSize = "180px";
    input.style.blockSize = "30px";
    input.style.fontSize = "var(--os-text-sm, 12.5px)";

    const count = host.el("span", "obtp-row-hint", props.count || "0 / 0");
    count.style.background = "var(--os-surface-3, rgba(255, 255, 255, 0.08))";
    count.style.padding = "2px 8px";
    count.style.borderRadius = "var(--os-radius-pill, 9999px)";
    count.style.fontSize = "var(--os-text-2xs, 11px)";
    count.style.fontWeight = "var(--os-weight-semibold, 600)";
    count.style.whiteSpace = "nowrap";

    const payload = () => ({ query: input.value, caseSensitive });

    const prevBtn = host.button("obtp-btn", `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>`, () => host.interact("previous", payload()));
    prevBtn.title = host.t("Previous match (Shift+Enter)");

    const nextBtn = host.button("obtp-btn", `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>`, () => host.interact("next", payload()));
    nextBtn.title = host.t("Next match (Enter)");

    const matchCase = host.button("obtp-btn", "Aa", () => {
      caseSensitive = !caseSensitive;
      matchCase.setAttribute("aria-pressed", String(caseSensitive));
      matchCase.title = caseSensitive ? host.t("Match case: on") : host.t("Match case: off");
      host.interact("find", payload());
    });
    matchCase.setAttribute("aria-pressed", String(caseSensitive));
    matchCase.title = host.t("Match case");
    matchCase.style.fontSize = "calc(var(--os-text-base) * 0.821)";
    matchCase.style.fontWeight = "var(--os-weight-bold, 700)";
    matchCase.style.minInlineSize = "28px";

    input.addEventListener("input", () => host.interact("find", payload()));
    input.addEventListener("keydown", event => {
      if (event.key === "Enter") host.interact(event.shiftKey ? "previous" : "next", payload());
      if (event.key === "Escape") host.finish("close");
    });

    const close = host.button("obtp-btn", `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`, () => host.finish("close"));
    close.setAttribute("aria-label", host.t("Close find in page"));
    close.title = host.t("Close");

    bar.append(input, count, matchCase, prevBtn, nextBtn, close);
    host.container.append(bar);
    this.open = { bar, count };
    if (!this._openedOnce) {
      this._openedOnce = true;
      requestAnimationFrame(() => { input.focus(); input.select(); });
    }
  }
}
