// The right-click menu of every text field: Undo, Cut, Copy, Paste, Select all; in a password field only Paste.
// The shell shows no menu of WebKit's in our own windows, so this is the one there is. ApplicationClient installs it
// once for a page, before any listener of the page, so a field needs nothing for it, however and whenever it is made.
// It opens with the right mouse button, a long touch, the Menu key and Shift+F10.
//
// The field keeps the keyboard focus and its selection while the menu is open: many fields save or close when they
// lose the focus. An app adds to the menu or replaces it by listening for EDIT_MENU_EVENT.
// Guideline: built-in-app-development-guidelines.md, "The menu of a text field". Gate: scripts/check-edit-menu.mjs.
import { textFieldOf } from "./TextFieldKeys.js";

/**
 * Sent from the field before its menu opens; it bubbles. `detail`: { field, items }, where `items` may be changed:
 * { id, label (a translation key), shortcut?, enabled?, run? } or { separator: true }. preventDefault() means that the
 * app shows a menu of its own, or that there is none here.
 */
export const EDIT_MENU_EVENT = "appmage:edit-menu";

const FLAG = "__appmageEditMenu";
const HOLD_MS = 500, HOLD_MOVE = 10, EDGE = 8, SAID_MS = 6000;
const PICKED = new Set(["date", "datetime-local", "month", "time", "week"]); // chosen, not typed
const isEditor = (field) => !/^(?:INPUT|TEXTAREA)$/u.test(field.tagName);

class EditMenu {
  // Private, because a field in a closed shadow root (a recovery key) must not be reachable from the page.
  #open = null;
  #closed = new WeakSet();
  #passwords = new WeakSet();

  constructor(win) {
    Object.assign(this, { win, doc: win.document, hold: null, swallow: false });
    this.watch(win);
    this.watchTypes(this.doc);
    this.watchOpenRoots();
    const on = (type, handler, target = win) => target.addEventListener(type, handler, { capture: true, passive: false });
    on("keydown", (event) => this.onKey(event));
    on("pointerdown", (event) => this.onPress(event));
    for (const type of ["pointermove", "pointerup", "pointercancel"]) on(type, (event) => this.onHoldMove(event));
    for (const type of ["mousedown", "mouseup", "pointerup", "dblclick"]) on(type, (event) => { if (this.inMenu(event)) this.take(event); });
    on("click", (event) => this.onClick(event));
    on("focusout", (event) => { if (this.#open && event.composedPath?.().includes(this.#open.focused)) this.close(); });
    on("scroll", (event) => { if (this.#open && event.target !== this.#open.menu) this.close(); });
    for (const type of ["blur", "resize"]) win.addEventListener(type, (event) => { if (event.target === win) this.close(); });
  }

  get log() { return this._log || (this._log = new this.win.Logger("EditMenu")); }

  t(key) { return this.win.translationManager?.t(key) ?? key; }

  take(event) { event.preventDefault(); event.stopImmediatePropagation(); }

  inMenu(event) { return Boolean(this.#open && event.composedPath?.().includes(this.#open.menu)); }

  /** Also for a closed shadow root, whose fields a page can't see from outside. */
  watch(root) {
    if (root !== this.win) { this.#closed.add(root); this.watchTypes(root); }
    root.addEventListener("contextmenu", (event) => this.onContextMenu(event), { capture: true });
    root.addEventListener("focusin", (event) => this.isPassword(textFieldOf(event)), { capture: true });
  }

  /** A password can be shown before its field ever had the focus. */
  watchTypes(root) {
    const { MutationObserver } = this.win;
    if (!MutationObserver) return;
    new MutationObserver((changes) => { for (const { target, oldValue } of changes) if (/^password$/iu.test(oldValue || "")) this.#passwords.add(target); })
      .observe(root, { subtree: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });
  }

  /** What changes inside a shadow root isn't told to an observer outside it, so each open one is watched from its beginning. */
  watchOpenRoots() {
    const { prototype } = this.win.Element || {}, attach = prototype?.attachShadow, menu = this;
    if (!attach) return;
    prototype.attachShadow = function attachShadow(...options) {
      const root = attach.apply(this, options);
      if (root.mode === "open") menu.watchTypes(root);
      return root;
    };
  }

  /** The shadow roots around a field, from the inside out: one that is open may stand in one that is closed. */
  rootsOf(field) {
    const roots = [];
    for (let root = field.getRootNode?.(); root?.host; root = root.host.getRootNode()) roots.push(root);
    return roots;
  }

  /** Also while "show password" makes it a plain text field: the menu then still has no Copy. */
  isPassword(field) {
    if (field?.type === "password") this.#passwords.add(field);
    return Boolean(field && (this.#passwords.has(field) || /password/iu.test(field.getAttribute?.("autocomplete") || "")));
  }

  onContextMenu(event) {
    if (this.inMenu(event)) { this.take(event); return; }
    const field = this.fieldOf(event);
    if (!field) { this.close(); return; }
    // A long touch or the Menu key can also arrive as this event: the menu is open already.
    if (this.#open?.field === field && this.win.performance.now() - this.#open.at < 1000) { this.take(event); return; }
    if (this.show(field, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null) !== null) this.take(event);
  }

  fieldOf(event) {
    const field = textFieldOf(event);
    if (!field || field.disabled || PICKED.has(field.type)) return null;
    return isEditor(field) ? field.closest('[contenteditable]:not([contenteditable="false"])') || field : field;
  }

  onPress(event) {
    if (this.inMenu(event)) { this.take(event); this.swallow = false; return; }
    this.close();
    this.swallow = false;
    this.endHold();
    const field = event.pointerType === "touch" && event.isPrimary !== false ? this.fieldOf(event) : null;
    if (!field) return;
    const at = { x: event.clientX, y: event.clientY };
    this.hold = { at, timer: this.win.setTimeout(() => {
      this.hold = null;
      // The finger is still down: lifting it presses nothing, not even the menu that is now under it.
      if (this.show(field, at)) this.swallow = true;
    }, HOLD_MS) };
  }

  onHoldMove(event) {
    if (this.hold && (event.type !== "pointermove" || Math.hypot(event.clientX - this.hold.at.x, event.clientY - this.hold.at.y) > HOLD_MOVE)) this.endHold();
  }

  endHold() { this.win.clearTimeout(this.hold?.timer); this.hold = null; }

  onClick(event) {
    if (this.swallow) { this.swallow = false; this.take(event); return; }
    if (!this.inMenu(event)) return;
    this.take(event);
    const row = event.composedPath().find((node) => node.dataset?.editItem);
    if (row) this.choose(Number(row.dataset.editItem));
  }

  onKey(event) {
    if (!event.isTrusted && event.appmageEditMenu) return;
    if (this.#open) {
      const { rows, active } = this.#open, on = rows.filter((row) => !row.disabled), last = on.length - 1, at = on.indexOf(rows[active]);
      const to = { ArrowDown: at < last ? at + 1 : 0, ArrowUp: at > 0 ? at - 1 : last, Home: 0, End: last }[event.key];
      if (to !== undefined) { this.take(event); if (on[to]) this.point(rows.indexOf(on[to])); }
      else if (event.key === "Escape") { this.take(event); this.close(); }
      else if ((event.key === "Enter" || event.key === " ") && active >= 0) { this.take(event); this.choose(active); }
      else if (event.key === "ContextMenu") { this.take(event); this.close(); }
      else if (!/^(?:Shift|Control|Alt|Meta|AltGraph)$/u.test(event.key)) this.close(); // typed on: it is for the field
      return;
    }
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey && !event.ctrlKey && !event.altKey)) return;
    const field = this.fieldOf(event);
    if (field && !(event.key === "F10" && field.closest?.(".xterm")) && this.show(field, null, { first: true }) !== null) this.take(event);
  }

  /** What the menu of this field has; `items` come from an app's own surface (the Terminal). */
  itemsFor(field) {
    if (this.isPassword(field)) return [{ id: "paste", label: "Paste", shortcut: "Ctrl+V", enabled: !field.readOnly }];
    const editor = isEditor(field), text = editor ? field.textContent : field.value;
    const { start, end } = this.selectionOf(field), chosen = start === null ? Boolean(text) : start !== end;
    const all = { id: "selectAll", label: "Select all", shortcut: "Ctrl+A", enabled: Boolean(text) };
    const copy = { id: "copy", label: "Copy", shortcut: "Ctrl+C", enabled: chosen };
    if (field.readOnly) return [copy, { separator: true }, all];
    // An editor keeps its own history, which the page can't ask for.
    const undo = editor || this.doc.queryCommandEnabled("undo");
    return [
      { id: "undo", label: "Undo", shortcut: "Ctrl+Z", enabled: undo }, { separator: true },
      { id: "cut", label: "Cut", shortcut: "Ctrl+X", enabled: chosen }, copy,
      { id: "paste", label: "Paste", shortcut: "Ctrl+V", enabled: true }, { separator: true }, all
    ];
  }

  /** Null where a field has a selection that can't be read (an e-mail or number field). */
  selectionOf(field) {
    if (!isEditor(field)) return { start: field.selectionStart, end: field.selectionEnd };
    const selection = field.getRootNode().getSelection?.() || this.win.getSelection();
    return { start: 0, end: selection && !selection.isCollapsed ? 1 : 0 };
  }

  /**
   * Opens the menu of `field` at a point of the window, or below the field when there is none.
   * @returns {boolean | null} true when it is open, false when the app does without, null when there is nothing to show
   */
  show(field, point, { items = null, first = false } = {}) {
    this.close();
    if (!this.focusedIn(field)) field.focus?.({ preventScroll: true });
    const detail = { field, items: items || this.itemsFor(field) };
    const EventClass = this.win.CustomEvent, roots = this.rootsOf(field), closed = roots.some((root) => this.#closed.has(root));
    // The event would carry a field out of its closed root; no app changes that menu.
    if (!closed && !field.dispatchEvent(new EventClass(EDIT_MENU_EVENT, { bubbles: true, composed: true, cancelable: true, detail }))) return false;
    const list = detail.items.filter(Boolean);
    if (!list.some((item) => !item.separator)) return null;
    const menu = this.doc.createElement("div");
    menu.className = "os-edit-menu";
    menu.id = "os-edit-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", this.t("Edit"));
    menu.setAttribute("data-i18n-skip", "");
    // The menu hangs outside its field's form: what only a person may answer there, only a person may press here.
    if ([field, ...roots.map((root) => root.host)].some((node) => node.closest?.("[data-human-only]"))) menu.setAttribute("data-human-only", "");
    const rows = [], entries = [];
    for (const item of list) {
      if (item.separator) { const line = this.doc.createElement("div"); line.className = "os-edit-menu-line"; line.setAttribute("role", "separator"); menu.append(line); continue; }
      const row = this.doc.createElement("button"), name = this.doc.createElement("span");
      Object.assign(row, { type: "button", id: `os-edit-menu-${entries.length}`, disabled: item.enabled === false, tabIndex: -1 });
      row.dataset.editItem = String(entries.length);
      row.dataset.edit = item.id;
      row.setAttribute("role", "menuitem");
      name.textContent = this.t(item.label);
      row.append(name);
      if (item.shortcut) { const keys = this.doc.createElement("kbd"); keys.textContent = item.shortcut; keys.setAttribute("aria-hidden", "true"); row.append(keys); }
      row.addEventListener("pointerenter", () => { if (!row.disabled) this.point(rows.indexOf(row)); });
      rows.push(row); entries.push(item); menu.append(row);
    }
    this.#open = { field, menu, rows, entries, active: -1, at: this.win.performance.now(), focused: this.doc.activeElement, described: this.doc.activeElement?.getAttribute?.("aria-activedescendant") ?? null };
    this.place(menu, field, point);
    if (first) this.point(rows.findIndex((row) => !row.disabled));
    return true;
  }

  focusedIn(field) {
    const root = field.getRootNode?.() || this.doc, now = root.activeElement;
    return Boolean(now && (now === field || now.contains(field)));
  }

  place(menu, field, point) {
    // Inside an open <dialog>, everything outside it takes no press.
    (field.closest?.("dialog[open]") || this.doc.body).append(menu);
    menu.setAttribute("popover", "manual");
    menu.showPopover?.();
    const box = field.getBoundingClientRect(), size = menu.getBoundingClientRect(), { innerWidth: width, innerHeight: height } = this.win;
    const rtl = this.win.getComputedStyle(this.doc.documentElement).direction === "rtl";
    const at = point || { x: rtl ? box.right : box.left, y: Math.min(box.bottom, height / 2) };
    const fit = (value, length, room) => Math.max(EDGE, Math.min(value, room - length - EDGE));
    menu.style.left = `${fit(rtl ? at.x - size.width : at.x, size.width, width)}px`;
    menu.style.top = `${fit(at.y + size.height + EDGE > height && at.y - size.height > EDGE ? at.y - size.height : at.y, size.height, height)}px`;
  }

  point(index) {
    const { rows, focused } = this.#open;
    rows.forEach((row, i) => row.toggleAttribute("data-active", i === index));
    this.#open.active = index;
    // The focus stays in the field; this is how a screen reader follows.
    if (rows[index]) focused?.setAttribute?.("aria-activedescendant", rows[index].id);
    rows[index]?.scrollIntoView?.({ block: "nearest" });
  }

  close() {
    const was = this.#open;
    if (!was) return;
    this.#open = null;
    this.win.clearTimeout(was.timer);
    if (was.described === null) was.focused?.removeAttribute?.("aria-activedescendant");
    else was.focused.setAttribute("aria-activedescendant", was.described);
    was.menu.remove();
  }

  choose(index) {
    const { entries, rows, field } = this.#open, item = entries[index];
    if (!item || rows[index].disabled) return;
    this.close();
    if (!this.focusedIn(field)) field.focus?.({ preventScroll: true });
    // Started here, inside the press: WebKit gives the clipboard only to something a person just did.
    this.run(item, field).then((done) => { if (done === false) this.say(field, item.id); })
      .catch((error) => { this.log.warn("An entry of the edit menu failed", { entry: item.id, error: error?.message }); this.say(field, item.id); });
  }

  async run(item, field) {
    if (item.run) return item.run(field);
    return this[item.id](field);
  }

  undo(field) { return this.keyed(field, "z", "undo"); }

  selectAll(field) { return this.keyed(field, "a", "selectAll"); }

  /** An editor with its own history or selection answers to the key; everything else is WebKit's. */
  keyed(field, key, command) {
    if (isEditor(field)) {
      const { KeyboardEvent } = this.win;
      const press = Object.assign(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), ctrlKey: true, bubbles: true, cancelable: true, composed: true }), { appmageEditMenu: true });
      if (!(this.doc.activeElement || field).dispatchEvent(press)) return true;
    }
    this.doc.execCommand(command);
    return true; // nothing left to undo is no failure
  }

  async cut(field) {
    if (this.doc.execCommand("cut")) return true;
    return (await this.copy(field)) && this.doc.execCommand("delete");
  }

  async copy(field) {
    if (this.doc.execCommand("copy")) return true;
    const { start, end } = this.selectionOf(field);
    const text = isEditor(field) ? String(this.win.getSelection()) : field.value.slice(start ?? 0, end ?? undefined);
    await this.win.navigator.clipboard.writeText(text);
    return true;
  }

  async paste() {
    if (this.doc.execCommand("paste")) return true;
    const text = await this.win.navigator.clipboard.readText();
    return !text || this.doc.execCommand("insertText", false, text);
  }

  /** What could not be done is said where the menu was. */
  say(field, entry) {
    const text = { paste: "Could not paste. Press Ctrl+V instead.", copy: "Could not copy. Press Ctrl+C instead.", cut: "Could not cut. Press Ctrl+X instead." }[entry] || "That did not work.";
    if (!field.isConnected) return;
    this.close();
    const menu = this.doc.createElement("div");
    menu.className = "os-edit-menu os-edit-menu-said";
    menu.setAttribute("role", "alert");
    menu.textContent = this.t(text);
    this.#open = { field, menu, rows: [], entries: [], active: -1, at: this.win.performance.now(), focused: this.doc.activeElement, described: this.doc.activeElement?.getAttribute?.("aria-activedescendant") ?? null };
    this.place(menu, field, null);
    this.#open.timer = this.win.setTimeout(() => this.close(), SAID_MS);
  }
}

/** Once for a page, before the page's own listeners. */
export function installEditMenu(win = globalThis.window) {
  if (!win?.document?.addEventListener || !win.addEventListener) return null;
  if (!win[FLAG]) {
    const menu = new EditMenu(win);
    // What hangs on the window leads to no field.
    win[FLAG] = Object.freeze({ watch: (root) => menu.watch(root), show: (field, point, options) => menu.show(field, point, options) });
  }
  return win[FLAG];
}

/** Text fields inside a closed shadow root have the menu too. */
export function watchEditMenu(root, win = globalThis.window) { installEditMenu(win)?.watch(root); }

/** The same menu with other entries, for a surface that is no text field itself: { x, y } is the place in the window. */
export function openEditMenu(field, point, items, win = globalThis.window) { return installEditMenu(win)?.show(field, point, { items }) ?? null; }
