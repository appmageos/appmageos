import { fieldOwnsKey } from "@appmage/app-sdk/component";

const UP = 0, RIGHT = 1, DOWN = 2, LEFT = 3;

/**
 * Typing in a cell. The sheet engine draws the grid but the editor for its cells is not part of the engine's free
 * packages, so this is Office's own: a text field over the selected cell. Enter, Tab and the arrows finish and move on,
 * Escape gives up, and leaving the field or saving keeps what was typed.
 */
export class CellEditor {
  constructor({ host, label, position, read, write, move, changed }) {
    Object.assign(this, { host, position, read, write, move, changed });
    this.field = host.ownerDocument.createElement("textarea");
    this.field.className = "oof-cell-editor";
    this.field.setAttribute("aria-label", label);
    this.field.rows = 1;
    this.field.hidden = true;
    this.field.addEventListener("keydown", event => this._onFieldKey(event));
    this.field.addEventListener("input", () => { this._fit(); this.changed?.(); });
    this.field.addEventListener("blur", () => this.commit());
    for (const name of ["pointerdown", "mousedown", "wheel", "copy", "cut", "paste", "keyup", "keypress"]) this.field.addEventListener(name, event => event.stopPropagation());
    this._onKey = (event) => this._onGridKey(event);
    host.addEventListener("keydown", this._onKey, true);
    // The engine's keys (arrows, Enter, Tab, Delete, copy, undo) work only while its own cell editor has the focus, which
    // it tells by this mark; here the grid itself has it.
    this._onFocus = (event) => { if (this._isGrid(event.target)) event.target.dataset.uComp = "editor"; };
    host.addEventListener("focusin", this._onFocus, true);
  }

  _isGrid(element) { return element instanceof this.host.ownerDocument.defaultView.HTMLCanvasElement; }

  get active() { return !this.field.hidden; }

  /** Something was typed that is not in the cell yet. */
  get pending() { return this.active && this.field.value !== this.before; }

  /** A letter typed while a cell is selected replaces the cell; F2 opens it with its content. */
  _onGridKey(event) {
    if (fieldOwnsKey(event)) return;
    if (this.active || event.defaultPrevented || !(event.target instanceof this.host.ownerDocument.defaultView.HTMLCanvasElement)) return;
    if (event.key === "F2") { event.preventDefault(); event.stopPropagation(); this.open(); return; }
    if (event.ctrlKey || event.metaKey || (event.altKey && !event.getModifierState?.("AltGraph"))) return;
    if (event.key.length !== 1 && event.key !== "Process" && event.key !== "Dead" && event.key !== "Unidentified") return;
    event.stopPropagation();
    this.open({ replace: true });   // the key itself, or the input method, now types into the field
  }

  open({ replace = false } = {}) {
    const place = this.position();
    if (this.active || !place) return false;
    this.target = place.target;
    this.replacing = replace;
    this.before = this.read(place.target);
    this.field.value = replace ? "" : this.before;
    Object.assign(this.field.style, { insetBlockStart: `${place.top}px`, left: `${place.left}px`, minWidth: `${place.width}px`, minHeight: `${place.height}px`, maxWidth: `${Math.max(place.width, this.host.clientWidth - place.left - 8)}px`, fontSize: `${place.fontSize}px` });
    this.place = place;
    if (!this.field.isConnected) this.host.append(this.field);   // the engine empties its container when it starts
    this.field.hidden = false;
    this._fit();
    this.field.focus();
    this.field.setSelectionRange(this.field.value.length, this.field.value.length);
    return true;
  }

  _fit() {
    this.field.style.width = `${this.place.width}px`;
    this.field.style.height = `${this.place.height}px`;
    this.field.style.width = `${Math.max(this.place.width, this.field.scrollWidth + 4)}px`;
    this.field.style.height = `${Math.max(this.place.height, this.field.scrollHeight)}px`;
  }

  _onFieldKey(event) {
    event.stopPropagation();
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && ["s", "S"].includes(event.key)) {
      this.commit();   // the window's own Save follows, with this cell in it
      this._focusGrid();
      this.host.dispatchEvent(new KeyboardEvent("keydown", { key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, bubbles: true, cancelable: true }));
      event.preventDefault();
      return;
    }
    const arrow = this.replacing ? { ArrowUp: UP, ArrowDown: DOWN, ArrowLeft: LEFT, ArrowRight: RIGHT }[event.key] : undefined;
    const direction = event.key === "Enter" ? (event.altKey ? undefined : event.shiftKey ? UP : DOWN) : event.key === "Tab" ? (event.shiftKey ? LEFT : RIGHT) : arrow;
    if (event.key === "Enter" && event.altKey) {
      event.preventDefault();
      this.field.setRangeText("\n", this.field.selectionStart, this.field.selectionEnd, "end");
      this._fit();
      return;
    }
    if (event.key !== "Escape" && direction === undefined) return;
    event.preventDefault();
    if (event.key === "Escape") this.cancel(); else this.commit();
    this._focusGrid();
    if (direction !== undefined) this.move(direction);
  }

  _focusGrid() { this.host.querySelector("canvas")?.focus(); }

  commit() {
    if (!this.active) return;
    const text = this.field.value;
    this.field.hidden = true;
    if (text !== this.before) this.write(this.target, text);
    this.changed?.();
  }

  cancel() { this.field.hidden = true; this.changed?.(); }

  destroy() {
    this.host.removeEventListener("keydown", this._onKey, true);
    this.host.removeEventListener("focusin", this._onFocus, true);
    this.field.remove();
  }
}
