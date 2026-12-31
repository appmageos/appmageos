import { DesktopComponentBase } from "@appmage/app-sdk/component";

/**
 * Foldable Bookmarks Bar component for AppMageOS Web Browser.
 */
export class OsBrowserBookmarksBar extends DesktopComponentBase {
  static styles = `
    .oba-bookmarks-bar { display: flex; align-items: center; gap: 4px; padding: 2px 10px; block-size: 28px; border-block-end: var(--os-border-width, 1px) solid var(--os-border-color, var(--bs-border-color-translucent)); background: var(--os-surface-1, var(--bs-secondary-bg)); font-size: var(--os-text-xs, 12px); overflow-x: auto; flex-shrink: 0; box-sizing: border-box; }
    .oba-bookmarks-bar[hidden] { display: none !important; }
    .oba-bookmark-item { display: flex; align-items: center; gap: 5px; padding: 2px 6px; border: 0; border-radius: var(--os-radius-sm, 4px); background: transparent; color: var(--os-text-primary, var(--bs-body-color)); cursor: pointer; white-space: nowrap; font-size: var(--os-text-xs, 11.5px); text-decoration: none; }
    @media (hover: hover) { .oba-bookmark-item:hover { background: var(--os-hover-bg); } }
    .oba-bookmark-favicon { inline-size: 13px; block-size: 13px; object-fit: contain; flex-shrink: 0; }
  `;

  constructor(config = {}) {
    super(config);
    this.bus = config.bus;
    this.bookmarks = config.bookmarks || [];
    this.activeTabId = config.activeTabId || null;
    this.hidden = false;
    this.applyStyles("OsBrowserBookmarksBar-style", this.constructor.styles);
  }

  async render() {
    this.container = this.el("div", "oba-bookmarks-bar");
    this.renderBookmarks();
    return this.container;
  }

  renderBookmarks() {
    this.container.innerHTML = "";
    // Many more fit in the Bookmark Manager; an import can bring thousands.
    for (const bm of this.bookmarks.slice(0, 60)) {
      const btn = this.el("button", "oba-bookmark-item");
      btn.title = bm.url;

      if (bm.favicon) {
        const img = this.el("img", "oba-bookmark-favicon");
        img.src = bm.favicon;
        img.alt = "";
        img.onerror = () => img.replaceWith(this.el("i", `bi bi-${bm.icon || 'globe'}`));
        btn.appendChild(img);
      } else {
        const icon = this.el("i", `bi bi-${bm.icon || 'globe'}`);
        btn.appendChild(icon);
      }

      const text = this.el("span", "", { name: bm.title });
      btn.appendChild(text);

      btn.addEventListener("click", () => {
        this.bus?.navigate(this.activeTabId, bm.url);
        this.emit("navigate", { url: bm.url });
      });

      this.container.appendChild(btn);
    }
  }

  setActiveTab(tabId) {
    this.activeTabId = tabId;
  }

  setBookmarks(bookmarks) {
    this.bookmarks = bookmarks;
    if (this.container) this.renderBookmarks();
  }

  toggle(force) {
    const shouldHide = force !== undefined ? !force : !this.container.hidden;
    this.container.hidden = shouldHide;
    this.emit("toggled", { hidden: shouldHide });
  }
}
