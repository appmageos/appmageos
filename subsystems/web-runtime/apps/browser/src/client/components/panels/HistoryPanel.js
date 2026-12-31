import { sessionFormatsTag } from "@appmage/app-sdk/region-formats";

/** How many visits are drawn at once; "Show more" brings the next ones. */
export const HISTORY_PAGE = 200;

const formats = () => sessionFormatsTag() || globalThis.translationManager?.currentLanguage || [];

/** The day a visit belongs to, as a heading. */
function dayLabel(at, t) {
  const date = new Date(at), day = new Date();
  if (date.toDateString() === day.toDateString()) return t("Today");
  day.setDate(day.getDate() - 1);
  if (date.toDateString() === day.toDateString()) return t("Yesterday");
  return date.toLocaleDateString(formats(), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

/** Full History page: every visit, newest first and by day, with search over all of them (B-TAB-11). The
 *  app holds the history and answers each search with the first matches; only the list is drawn again then,
 *  so the search box keeps the focus. */
export class HistoryPanel {
  constructor(host) {
    this.host = host;
  }

  /** Called before every answer of the app too: only a new opening starts empty, or the answer to a search is taken for an old one. */
  resetTransientState(_props, generation) {
    if (generation === this.generation) return;
    this.generation = generation;
    this.text = "";
    this.limit = HISTORY_PAGE;
    this.asking = false;
  }

  _ask() { this.host.interact("query", { text: this.text, limit: this.limit }); }

  render(props) {
    const { host } = this;
    this.text ??= "";
    this.limit ??= HISTORY_PAGE;

    const header = host.el("div", "obtp-site-head");
    const title = host.el("div", "obtp-title");
    title.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--os-accent, #6366f1);"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg> <span>${host.t("Browsing History")}</span>`;
    this.clearAll = host.button("obtp-link", host.t("Clear all"), () => { this.asking = true; this._drawQuestion(); this.keep.focus(); });
    this.clearAll.style.color = "var(--bs-danger, #ef4444)";
    this.clearAll.style.fontSize = "var(--os-text-xs, 12px)";
    header.append(title, this.clearAll);

    this.question = host.el("div", "obtp-failed");
    this.question.setAttribute("role", "alert");

    const searchInput = this.input = host.el("input", "obtp-input");
    searchInput.placeholder = host.t("Search history…");
    searchInput.style.inlineSize = "100%";
    searchInput.style.borderRadius = "var(--os-radius-pill, 9999px)";
    searchInput.style.marginBlockEnd = "12px";
    searchInput.style.paddingInline = "14px";
    searchInput.value = this.text;
    searchInput.addEventListener("input", () => {
      this.text = searchInput.value;
      this.limit = HISTORY_PAGE;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this._ask(), 120);
    });

    this.list = host.el("div");
    this.list.style.display = "flex";
    this.list.style.flexDirection = "column";
    this.list.style.gap = "8px";
    host.container.append(header, this.question, searchInput, this.list);

    this._drawQuestion();
    this._drawList(props);
    requestAnimationFrame(() => searchInput.focus());
  }

  /** The app's answer to a search, "Show more" or a removal. */
  update(props) {
    if (!this.list) return false;
    // An answer to what was typed before; the one for the present text follows.
    if ((props.query || "") === this.text) this._drawList(props);
    return true;
  }

  _drawQuestion() {
    const { host } = this;
    this.question.hidden = !this.asking;
    this.question.replaceChildren();
    if (!this.asking) return;
    const actions = host.el("div", "obtp-actions");
    const close = () => { this.asking = false; this._drawQuestion(); };
    this.keep = host.button("obtp-btn", host.t("Cancel"), close);
    actions.append(this.keep, host.button("obtp-btn obtp-btn-danger", host.t("Delete history"), () => {
      close();
      this.text = this.input.value = "";
      host.interact("clear-all");
    }));
    this.question.append(host.el("div", "", host.t("Delete the whole browsing history of this profile? This cannot be undone.")), actions);
  }

  _drawList(props) {
    const { host, list } = this;
    const entries = props.entries || [];
    // Clearing is about all visits, not about the ones a search found.
    this.clearAll.hidden = !entries.length && !this.text;
    list.replaceChildren();
    if (!entries.length) {
      const emptyBox = host.el("div", "obtp-row-hint", this.text.trim() ? host.t("No matching history.") : host.t("No browsing history yet."));
      emptyBox.style.padding = "16px 8px";
      emptyBox.style.textAlign = "center";
      list.append(emptyBox);
      return;
    }
    let day = null;
    for (const entry of entries) {
      const label = entry.lastVisitTime ? dayLabel(entry.lastVisitTime, key => host.t(key)) : "";
      if (label && label !== day) {
        const heading = host.el("div", "obtp-site-origin", label);
        heading.setAttribute("role", "heading");
        heading.setAttribute("aria-level", "3");
        list.append(heading);
        day = label;
      }
      list.append(this._row(entry));
    }
    if (props.total > entries.length) {
      list.append(host.button("obtp-btn", host.t("Show more"), () => { this.limit += HISTORY_PAGE; this._ask(); }));
    }
  }

  _row(entry) {
    const { host } = this;
    const card = host.el("div");
    card.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.04))";
    card.style.border = "var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.08))";
    card.style.borderRadius = "var(--os-radius-sm, 8px)";
    card.style.padding = "8px 10px";

    const topRow = host.el("div");
    topRow.style.display = "flex";
    topRow.style.alignItems = "center";
    topRow.style.justifyContent = "space-between";
    topRow.style.gap = "8px";

    const main = host.el("div", "obtp-row-main", { name: entry.title || entry.url });
    main.style.fontWeight = "var(--os-weight-medium, 500)";

    const actions = host.el("div");
    actions.style.display = "flex";
    actions.style.alignItems = "center";
    actions.style.gap = "4px";

    const timeLabel = entry.lastVisitTime ? new Date(entry.lastVisitTime).toLocaleTimeString(formats(), { hour: "numeric", minute: "2-digit" }) : "";
    if (timeLabel) {
      const timeChip = host.el("span", "obtp-row-hint", timeLabel);
      timeChip.style.background = "var(--os-surface-3, rgba(255, 255, 255, 0.08))";
      timeChip.style.padding = "1px 6px";
      timeChip.style.borderRadius = "var(--os-radius-pill, 9999px)";
      timeChip.style.fontSize = "var(--os-text-2xs, 10.5px)";
      actions.append(timeChip);
    }

    const openBtn = host.button("obtp-link", host.t("Open"), () => host.interact("open", { url: entry.url }));
    const removeBtn = host.button("obtp-link", host.t("Remove"), () => host.interact("remove", { url: entry.url }));
    removeBtn.style.color = "var(--bs-danger, #ef4444)";

    actions.append(openBtn, removeBtn);
    topRow.append(main, actions);

    const urlHint = host.el("div", "obtp-row-hint", entry.url);
    urlHint.style.marginBlockStart = "2px";
    urlHint.style.fontSize = "var(--os-text-2xs, 11px)";

    card.append(topRow, urlHint);
    return card;
  }
}
