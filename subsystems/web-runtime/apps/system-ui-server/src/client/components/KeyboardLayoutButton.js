import { DesktopComponentBase } from "./DesktopComponentBase.js";

export const KEYBOARD_LAYOUT_EVENT = "keyboard-layout-changed";
const MATCHES_SHOWN = 80;

/** The layouts whose name holds the WORDS. Enter takes the first: "russ" is Russian before Russian (Belarus). */
export function matchingLayouts(all, words) {
  const rank = ({ layout, variant, name }) => {
    const text = name.toLowerCase();
    if (text === words || layout === words) return variant ? 1 : 0;
    return text.startsWith(words) ? (variant ? 2 : 1) : 3;
  };
  const found = all.filter((entry) => !words || entry.name.toLowerCase().includes(words) || entry.layout === words);
  return (words ? found.map((entry) => [rank(entry), entry]).sort((a, b) => a[0] - b[0]).map(([, entry]) => entry) : found).slice(0, MATCHES_SHOWN);
}

/**
 * The active keyboard layout ("EN", "TA"), and a click to change it: in the panel, the login and lock
 * screens, and beside every password the shell asks for. Hidden with one layout, and when the
 * compositor cannot say. The compositor is the source: the switch key, another window and a click here
 * all show the same.
 *
 *   inField      drawn inside a field's start edge (its parent is positioned)
 *   addsLayouts  the login screen: a menu with the layouts and every other one of the system, for a
 *                person whose keyboard is not the computer's; shown with one layout too
 *   returnFocus  puts the typing position back after a click
 *   onChange     the keyboard ({ layouts, index }) each time it was read
 */
export class KeyboardLayoutButton extends DesktopComponentBase {
  static styles = `
.os-keyboard-layout { position: relative; display: inline-flex; }
.os-keyboard-layout[hidden], .os-keyboard-layout [hidden] { display: none !important; }
.os-keyboard-layout-button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-inline-size: 36px; min-block-size: 28px; padding: 4px 8px; border: var(--os-border-width, 1px) solid transparent; border-radius: var(--os-button-radius); background: color-mix(in srgb, currentColor 8%, transparent); color: inherit; font: inherit; font-size: var(--os-text-xs, 12px); font-weight: 700; text-transform: uppercase; cursor: pointer; transition: background var(--os-motion-duration-fast, .12s) var(--os-motion-easing-standard, ease), transform var(--os-motion-duration-fast, .12s) var(--os-motion-easing-standard, ease); }
.os-keyboard-layout-button:hover { background: color-mix(in srgb, currentColor 16%, transparent); }
.os-keyboard-layout-button:active { transform: scale(.95); }
.os-keyboard-layout-button:focus-visible { outline: 2px solid var(--os-accent, #6366f1); outline-offset: 1px; }
.os-keyboard-layout.in-field { position: absolute; inset-block-start: 50%; inset-inline-start: 8px; transform: translateY(-50%); z-index: 3; color: var(--os-text-secondary); }
.os-keyboard-layout-menu { position: absolute; inset-block-start: calc(100% + 12px); inset-inline-start: 0; z-index: 120; inline-size: min(300px, calc(100vw - 40px)); max-block-size: min(320px, 45vh); overflow-y: auto; display: flex; flex-direction: column; gap: 2px; padding: 6px; border-radius: var(--os-radius-md, 14px); background: var(--os-surface-2, #191923); color: var(--os-text-primary, #fff); border: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255,255,255,.15)); box-shadow: var(--os-shadow-lg); }
.os-keyboard-layout-menu button { display: flex; justify-content: space-between; gap: 12px; padding: 8px 12px; border: 0; border-radius: var(--os-radius-sm, 8px); background: transparent; color: inherit; font: inherit; font-size: var(--os-text-sm, 14px); text-align: start; cursor: pointer; }
.os-keyboard-layout-menu button:hover, .os-keyboard-layout-menu button:focus-visible { background: var(--os-hover-bg, rgba(255,255,255,.12)); outline: none; }
.os-keyboard-layout-menu button[aria-checked="true"] { background: color-mix(in srgb, var(--os-accent, #6366f1) 22%, transparent); font-weight: 600; }
.os-keyboard-layout-menu input { padding: 8px 12px; border-radius: var(--os-radius-sm, 8px); border: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255,255,255,.2)); background: var(--os-surface-3, transparent); color: inherit; font: inherit; }
.os-keyboard-layout-menu p { margin: 0; padding: 8px 12px; font-size: var(--os-text-sm, 14px); }`;

  constructor(config = {}) {
    super(config);
    this.options = config;
    this.keyboard = { layouts: [], index: 0 };
    this._onKeyboard = () => this.refresh();
    this._onOutside = (event) => { if (!this.element?.contains(event.target)) this.closeMenu(); };
  }

  /** The person's language, for the layouts' names. */
  get language() {
    const code = String(this.appClient?.tx?.getCurrentLanguage?.() || globalThis.localStorage?.getItem?.("userLanguage") || "en");
    return /^[a-z]{2,3}([_-][A-Za-z]{2})?$/u.test(code) ? code : "en";
  }

  render() {
    this.applyStyles("KeyboardLayoutButton-style", KeyboardLayoutButton.styles);
    this.element = this.el("span", `os-keyboard-layout${this.options.inField ? " in-field" : ""}`);
    this.element.hidden = true;
    this.buttonEl = this.el("button", this.options.buttonClass || "os-keyboard-layout-button");
    this.buttonEl.type = "button";
    this.buttonEl.dataset.keyboardLayout = "";
    if (this.options.tabIndex) this.buttonEl.tabIndex = this.options.tabIndex;
    this.labelEl = this.el("span");
    this.buttonEl.append(this.labelEl);
    // The field being typed in keeps the typing position.
    this.element.addEventListener("mousedown", (event) => { if (event.target.tagName !== "INPUT") event.preventDefault(); });
    this.buttonEl.addEventListener("click", () => this.press());
    this.element.append(this.buttonEl);
    this.socket?.on?.(KEYBOARD_LAYOUT_EVENT, this._onKeyboard);
    this.socket?.on?.("connect", this._onKeyboard);
    this.refresh();
    return this.element;
  }

  onLanguageChanged() { if (this.element) this.refresh(); }

  async refresh() {
    // The last question asked is the one that counts.
    const turn = this._turn = (this._turn || 0) + 1;
    const keyboard = await this.rpc("OSConfigurationRpc.getActiveKeyboard", { language: this.language })
      .catch((error) => { this.log.debug?.("The keyboard layouts were not read", { code: error?.code }); return null; });
    if (turn === this._turn && this.element) this.show(keyboard);
  }

  show(keyboard) {
    this.keyboard = Array.isArray(keyboard?.layouts) ? keyboard : { layouts: [], index: 0 };
    const active = this.keyboard.layouts[this.keyboard.index];
    this.element.hidden = !active || (this.keyboard.layouts.length < 2 && !this.options.addsLayouts);
    if (active) {
      this.labelEl.textContent = active.short;
      const words = this.t("Keyboard layout: {name}. Click to change.", { name: active.name });
      this.buttonEl.title = words;
      this.buttonEl.setAttribute("aria-label", words);
      if (this.options.addsLayouts) this.buttonEl.setAttribute("aria-haspopup", "menu");
    }
    this.options.onChange?.(this.keyboard);
  }

  async press() {
    if (!this.options.addsLayouts) return this.change("OSConfigurationRpc.switchKeyboardLayout", { next: true });
    if (this.menuEl) this.closeMenu();
    else this.openMenu();
  }

  /** Asks for another layout and shows the answer; says so when it did not change. */
  async change(method, params) {
    this._turn = (this._turn || 0) + 1;
    try {
      this.show(await this.rpc(method, { ...params, language: this.language }));
      this.closeMenu();
      this.options.returnFocus?.();
      return true;
    } catch (error) {
      this.log.warn("The keyboard layout was not changed", { code: error?.code });
      const words = this.t("The keyboard layout could not be changed. Try again.");
      if (this.menuEl) this.menuEl.replaceChildren(this.note(words));
      else { this.buttonEl.title = words; this.buttonEl.setAttribute("aria-label", words); }
      return false;
    }
  }

  note(words) {
    const note = this.el("p", "", words);
    note.setAttribute("role", "status");
    return note;
  }

  item(name, short, checked, onPick) {
    const item = this.el("button");
    item.type = "button";
    item.setAttribute("role", checked === null ? "menuitem" : "menuitemradio");
    if (checked !== null) item.setAttribute("aria-checked", String(checked));
    item.append(this.el("span", "", { name }), this.el("span", "", short));
    item.addEventListener("click", onPick);
    return item;
  }

  openMenu() {
    this.menuEl = this.el("div", "os-keyboard-layout-menu");
    this.menuEl.setAttribute("role", "menu");
    this.menuEl.setAttribute("aria-label", this.t("Keyboard layouts"));
    this.menuEl.append(
      ...this.keyboard.layouts.map((entry, index) => this.item(entry.name, entry.short.toUpperCase(), index === this.keyboard.index, () => this.change("OSConfigurationRpc.switchKeyboardLayout", { index }))),
      this.item(this.t("More keyboard layouts…"), "", null, () => this.showAll()));
    this.menuEl.addEventListener("keydown", (event) => this.onMenuKey(event));
    this.element.append(this.menuEl);
    this.buttonEl.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this._onOutside, true);
    (this.menuEl.querySelector('[aria-checked="true"]') || this.menuEl.querySelector("button"))?.focus();
  }

  onMenuKey(event) {
    event.stopPropagation();
    if (event.key === "Escape") { event.preventDefault(); this.closeMenu(); this.options.returnFocus?.(); return; }
    // Enter in the search field would send the form it is in.
    if (event.key === "Enter" && event.target.tagName === "INPUT") { event.preventDefault(); this.menuEl.querySelector("button")?.click(); return; }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const items = [...this.menuEl.querySelectorAll("input, button")];
    items[(items.indexOf(document.activeElement) + step + items.length) % items.length]?.focus();
  }

  /** Every layout of the system and its variants, found by name. */
  async showAll() {
    const menu = this.menuEl;
    menu.replaceChildren(this.note(this.t("Loading…")));
    const state = await this.rpc("OSConfigurationRpc.getKeyboardState", { language: this.language }).catch(() => null);
    if (this.menuEl !== menu) return;
    const all = (state?.layoutsList || []).flatMap((entry) => [{ layout: entry.code, variant: "", name: entry.name }, ...(entry.variants || []).map((variant) => ({ layout: entry.code, variant: variant.code, name: variant.name }))]);
    if (!all.length) { menu.replaceChildren(this.note(this.t("The keyboard layouts could not be read. Try again."))); return; }
    const search = this.el("input");
    search.type = "text";
    search.autocomplete = "off";
    search.placeholder = this.t("Search keyboard layouts…");
    search.setAttribute("aria-label", search.placeholder);
    const list = this.el("div");
    list.style.display = "contents";
    const draw = () => {
      const found = matchingLayouts(all, search.value.trim().toLowerCase());
      list.replaceChildren(...(found.length ? found.map(({ layout, variant, name }) => this.item(name, "", null, () => this.change("OSConfigurationRpc.useLoginKeyboard", { layout, variant })))
        : [this.note(this.t("No keyboard layout has this name."))]));
    };
    search.addEventListener("input", draw);
    draw();
    menu.replaceChildren(search, list);
    search.focus();
  }

  closeMenu() {
    document.removeEventListener("pointerdown", this._onOutside, true);
    this.menuEl?.remove();
    this.menuEl = null;
    if (this.options.addsLayouts) this.buttonEl?.setAttribute("aria-expanded", "false");
  }

  destroy() {
    this.closeMenu();
    this._turn = (this._turn || 0) + 1;
    this.socket?.off?.(KEYBOARD_LAYOUT_EVENT, this._onKeyboard);
    this.socket?.off?.("connect", this._onKeyboard);
    this.element?.remove();
    this.element = null;
    super.destroy();
  }
}
