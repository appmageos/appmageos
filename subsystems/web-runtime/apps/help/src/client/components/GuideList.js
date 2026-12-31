import { escapeHtml } from "@appmage/app-sdk";

/** The left side: the apps with their guides, or what a search found. */
export class GuideList {
  constructor({ element, t, onOpen, onRetry }) {
    Object.assign(this, { element, t, onOpen, onRetry });
    element.addEventListener("click", (event) => {
      const item = event.target?.closest?.("[data-open]");
      if (item) this.onOpen(item.dataset.open);
      else if (event.target?.closest?.("[data-retry]")) this.onRetry();
    });
    element.addEventListener("keydown", (event) => this.onKey(event));
    // A new window is filled before it has a size, so there was nothing to scroll then.
    if (typeof ResizeObserver === "function") new ResizeObserver(() => this.showCurrent()).observe(element);
  }

  items() { return [...this.element.querySelectorAll("[data-open]")]; }

  /** Up and Down go through the list, as in every list of the desktop. */
  onKey(event) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = this.items(), index = items.indexOf(event.target?.closest?.("[data-open]"));
    if (index < 0) return;
    event.preventDefault();
    items[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
  }

  focusFirst() { this.items()[0]?.focus(); }

  row({ open, title, icon = null, current = false, nested = false, translated = false }) {
    const picture = icon ? `<img src="/assets/icons?name=${encodeURIComponent(icon)}" alt="" width="20" height="20">` : "";
    return `<button type="button" class="os-sidebar-item help-open${nested ? " help-nested" : ""}" data-open="${escapeHtml(open)}"${current ? ' aria-current="page"' : ""}>
      ${picture}<span${translated ? "" : ' data-i18n-skip lang="en"'} title="${escapeHtml(title)}">${escapeHtml(title)}</span></button>`;
  }

  /** Every app; the one whose guide is shown has its other guides below it. */
  showApps(apps, reference) {
    // Our own apps are named in the person's language; the name of any other is its maker's.
    const named = (app) => (app.builtIn ? this.t(app.name) : app.name); // label-ok: only our own
    const rows = [...apps].sort((a, b) => named(a).localeCompare(named(b))).map((app) => {
      const here = reference?.startsWith(`${app.app}/`);
      const own = here && app.guides.length > 1 ? app.guides : [];
      const listed = own.some((guide) => guide.reference === reference);
      return this.row({ open: app.start, title: named(app), icon: app.icon || "application-x-executable", current: here && !listed, translated: app.builtIn })
        + own.map((guide) => this.row({ open: guide.reference, title: guide.title, current: guide.reference === reference, nested: true })).join("");
    });
    this.fill(`<h2 class="os-sidebar-heading">${escapeHtml(this.t("Guides"))}</h2>${rows.join("")}`);
  }

  showFound(found, query, { englishOnly = false } = {}) {
    const rows = found.map((hit) => `<button type="button" class="help-hit help-open" data-open="${escapeHtml(hit.section ? `${hit.reference}#${hit.section}` : hit.reference)}">
      <strong data-i18n-skip lang="en">${escapeHtml(hit.title)}${hit.heading ? ` › ${escapeHtml(hit.heading)}` : ""}</strong>
      <small>${escapeHtml(this.t(hit.appName))}</small>
      <span data-i18n-skip lang="en" dir="ltr">${escapeHtml(hit.snippet)}</span></button>`);
    const nothing = `<p class="help-nothing">${escapeHtml(this.t("No guide matches “{query}”.", { query }))}</p>`;
    const english = englishOnly ? `<p class="help-nothing">${escapeHtml(this.t("The guides are written in English. Search with English words."))}</p>` : "";
    this.fill(`<h2 class="os-sidebar-heading" role="status">${escapeHtml(this.t("Search results"))}</h2>${rows.length ? rows.join("") : nothing + english}`, `found ${query}`);
  }

  failed(text) {
    this.fill(`<div class="help-failed" role="alert"><p>${escapeHtml(this.t(text))}</p><button type="button" class="os-button" data-retry>${escapeHtml(this.t("Try again"))}</button></div>`);
  }

  /** Drawn again, the list keeps its place and the focus stays on the same guide. */
  fill(html, kind = "apps") {
    const top = this.kind === kind ? this.element.scrollTop : 0, focused = this.element.ownerDocument?.activeElement?.closest?.("[data-open]");
    const open = focused && this.element.contains(focused) ? focused.dataset.open : null;
    this.kind = kind;
    this.element.innerHTML = html;
    this.element.scrollTop = top;
    if (open) this.items().find((item) => item.dataset.open === open)?.focus({ preventScroll: true });
    this.showCurrent();
  }

  /** The guide shown is in sight in the list. */
  showCurrent() { this.element.querySelector?.('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" }); }
}
