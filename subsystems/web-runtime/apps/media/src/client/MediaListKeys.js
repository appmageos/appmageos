// The rows and cards of every Media view by keyboard (docs/usage.md, "By keyboard").
export const LIST_ITEMS = ".media-table-row, .media-song-row, .media-album-card, .media-artist-card, .media-video-card, .media-playlist-card, .media-radio-card, .media-genre-card";
const MENU_BUTTONS = ".media-btn-row-menu, .media-btn-video-menu";

/** The place in `items` a key leads to from `index`, or null when the key is not for the list. columns: 1 for rows. */
export function nextListIndex(key, index, count, columns = 1, rtl = false) {
  const step = { ArrowDown: columns, ArrowUp: -columns, ...(columns > 1 ? { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 } : {}) }[key];
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (step === undefined) return null;
  const next = index + step;
  // Down into a last line that is shorter goes to its last card.
  if (next >= count) return Math.floor(index / columns) < Math.floor((count - 1) / columns) ? count - 1 : index;
  return next < 0 ? index : next;
}

/**
 * Each list is one stop of the Tab key; the arrow keys go through it, Enter does what a click does and the Menu key
 * opens the item's menu. Views draw their lists anew, so items are prepared as they appear and the focus stays in place.
 */
export class MediaListKeys {
  constructor(root) {
    this.root = root;
    this.last = null; // { element, index } of the item that has the focus
    this._keydown = (event) => this.onKey(event);
    this._focusin = (event) => { const item = event.target.closest?.(LIST_ITEMS); this.last = item ? { element: item, index: this.itemsBeside(item).indexOf(item) } : null; if (item) this.choose(item); };
    this._focusout = () => { if (this.last?.element.isConnected) this.last = null; };
    root.addEventListener("keydown", this._keydown);
    root.addEventListener("focusin", this._focusin);
    root.addEventListener("focusout", this._focusout);
    this.observer = new MutationObserver((records) => this.changed(records));
    this.observer.observe(root, { childList: true, subtree: true });
  }

  destroy() {
    this.observer.disconnect();
    this.root.removeEventListener("keydown", this._keydown);
    this.root.removeEventListener("focusin", this._focusin);
    this.root.removeEventListener("focusout", this._focusout);
  }

  itemsBeside(item) { return [...(item.parentElement?.children || [])].filter((element) => element.matches(LIST_ITEMS)); }

  changed(records) {
    const lists = new Set();
    for (const { addedNodes } of records) for (const node of addedNodes) {
      if (node.nodeType !== 1) continue;
      for (const item of [...(node.matches(LIST_ITEMS) ? [node] : []), ...node.querySelectorAll(LIST_ITEMS)]) {
        if (item.hasAttribute("tabindex")) continue;
        this.rest(item);
        if (item.tagName !== "TR" && !item.hasAttribute("role")) {
          item.setAttribute("role", "group");
          const name = item.querySelector(".media-card-title, .media-song-title, .media-genre-name")?.textContent.trim();
          if (name) item.setAttribute("aria-label", name);
        }
        lists.add(item.parentElement);
      }
      // A button drawn anew inside an item that is not the chosen one.
      const inside = node.parentElement?.closest(LIST_ITEMS);
      if (inside?.getAttribute("tabindex") === "-1") this.rest(inside);
    }
    for (const list of lists) if (list && ![...list.children].some((item) => item.getAttribute("tabindex") === "0")) this.choose([...list.children].find((item) => item.matches(LIST_ITEMS)));
    this.keepPlace();
  }

  /** The item that had the focus was drawn anew or is gone: the focus goes to what is now in its place. */
  keepPlace() {
    if (!this.last || this.last.element.isConnected) return;
    const active = this.root.ownerDocument.activeElement;
    if (active && active !== this.root.ownerDocument.body) { this.last = null; return; }
    const items = [...this.root.querySelectorAll(LIST_ITEMS)];
    if (!items.length) return; // still loading
    const same = items[0].className.split(" ")[0] === this.last.element.className.split(" ")[0];
    items[same ? Math.min(Math.max(this.last.index, 0), items.length - 1) : 0].focus();
  }

  rest(item) {
    item.setAttribute("tabindex", "-1");
    for (const button of item.querySelectorAll("button")) button.setAttribute("tabindex", "-1");
  }

  choose(item) {
    for (const other of this.itemsBeside(item)) if (other !== item && other.getAttribute("tabindex") === "0") this.rest(other);
    item.setAttribute("tabindex", "0");
    for (const button of item.querySelectorAll("button")) button.removeAttribute("tabindex");
  }

  onKey(event) {
    const item = event.target.closest?.(LIST_ITEMS);
    if (!item || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      const menu = item.querySelector(MENU_BUTTONS);
      if (menu) { event.preventDefault(); menu.click(); }
      return;
    }
    if (event.shiftKey) return;
    if (event.key === "Enter") {
      if (event.target !== item) return; // a button inside does its own work
      event.preventDefault();
      if (!event.repeat) item.click();
      return;
    }
    const items = this.itemsBeside(item);
    const top = items[0].offsetTop;
    const columns = item.tagName === "TR" ? 1 : Math.max(1, items.filter((other) => other.offsetTop === top).length);
    const next = nextListIndex(event.key, items.indexOf(item), items.length, columns, getComputedStyle(item).direction === "rtl");
    if (next === null) return;
    event.preventDefault(); // the arrows are not the volume here
    this.choose(items[next]);
    items[next].focus();
    items[next].scrollIntoView({ block: "nearest" });
  }
}
