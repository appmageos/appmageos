import { textFieldOf } from "./TextFieldKeys.js";

// The tool buttons of an app: a click on one is done when it is done. Fields, sliders, lists, checkboxes and links keep the focus.
const TOOLS = 'button, summary, input[type="button"], input[type="submit"], input[type="image"], [role="button"], [role="tab"], [role="switch"], [role="radio"]';
// In these the focus belongs to what is open, and Escape and Tab start from there.
const KEEPS_FOCUS = 'dialog, form, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"]';

/**
 * In an app where Space or Enter does something of its own (play, pan, take a photo), a mouse click on a tool button gives
 * the focus back to where it was: the canvas, the timeline, or the page. Otherwise the next Space would press the button
 * again (it cut a second time in Studio). A button that was reached with Tab keeps both keys (controlOwnsKey).
 * HotkeyManager owns the one instance of a page; `wanted` says whether the app has such a key.
 */
export class ClickedControls {
  constructor(page, wanted) {
    Object.assign(this, { page, wanted, before: null });
    this.onDown = () => { this.before = this.page.activeElement; };
    this.onClick = (event) => this.clicked(event);
    page.addEventListener("pointerdown", this.onDown, true);
    page.addEventListener("click", this.onClick, true);
  }

  clicked(event) {
    // detail 0: the click came from a key or from a program.
    if (!event.detail || !this.wanted()) return;
    const control = event.target?.closest?.(TOOLS), before = this.before;
    if (!control || control.closest(KEEPS_FOCUS)) return;
    // After the button's own handlers: they may open something that takes the focus.
    setTimeout(() => this.giveBack(control, before), 0);
  }

  giveBack(control, before) {
    const { page } = this, now = page.activeElement;
    if (now && now !== page.body && now !== control) return;
    if (control.getAttribute("aria-expanded") === "true") return;
    const place = before && before !== page.body && before !== control && before.isConnected
      && !textFieldOf({ target: before }) && !before.matches(`${TOOLS}, input, select, a`);
    if (place) before.focus({ preventScroll: true });
    if (page.activeElement === control) control.blur();
  }

  destroy() {
    this.page.removeEventListener("pointerdown", this.onDown, true);
    this.page.removeEventListener("click", this.onClick, true);
  }
}
