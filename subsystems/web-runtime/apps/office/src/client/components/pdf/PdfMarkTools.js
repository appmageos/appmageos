import { DesktopComponentBase } from "@appmage/app-sdk";
import { boxQuad, pageText, quadsOf, rectOf, textBetween } from "./PdfText.js";

const SMALL = 3;   // points: less is a click, not a drag

/** Highlighting, drawing and writing notes on the pages of the open PDF, by mouse, pen or keyboard. */
export class PdfMarkTools extends DesktopComponentBase {
  static styles = `
    .oof-pdf-annotation-canvas { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; pointer-events: none; }
    .oof-pdf-annotation-canvas.active-draw { pointer-events: auto; cursor: crosshair; touch-action: none; }
    .oof-pdf-note-pin { position: absolute; z-index: 20; display: flex; align-items: center; justify-content: center; inline-size: 26px; block-size: 26px; padding: 0; cursor: pointer;
      background: var(--os-warning); color: var(--os-on-color); border: 2px solid var(--os-on-color); border-radius: 50%; font-size: var(--os-text-sm); box-shadow: var(--os-shadow-sm); }
    .oof-pdf-note-pin:hover { filter: brightness(1.1); }
    .oof-pdf-note-pin:focus-visible, .oof-pdf-note-card button:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 2px; }
    .oof-pdf-note-card { position: absolute; z-index: 30; display: flex; flex-direction: column; gap: 6px; inline-size: 240px; box-sizing: border-box; padding: 10px; font-size: var(--os-text-sm);
      background: var(--os-surface-1); color: var(--os-text-primary); border: 1px solid var(--os-border-color); border-radius: var(--os-card-radius); box-shadow: var(--os-shadow-md); }
    .oof-pdf-note-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-weight: 600; }
    .oof-pdf-note-card textarea { min-block-size: 64px; resize: vertical; padding: 6px; font: inherit; color: inherit; background: var(--os-surface-0); border: 1px solid var(--os-border-color); border-radius: var(--os-radius-sm); }
    .oof-pdf-note-card button { display: inline-flex; align-items: center; justify-content: center; min-inline-size: 28px; min-block-size: 28px; padding: 0 6px; cursor: pointer; color: inherit; background: transparent; border: 0; border-radius: var(--os-radius-sm); }
    .oof-pdf-note-card button:hover { background: var(--os-hover-bg); }
  `;

  constructor(adapter) {
    super(adapter.shellApp);
    this.adapter = adapter;
    this.views = new Map();   // page -> { container, canvas, viewport }
    this.texts = new Map();
    this.applyStyles("PdfMarkTools-style", this.constructor.styles);
  }

  get marks() { return this.adapter.marks; }

  /** A page is on screen in this size. */
  show(page, container, viewport) {
    let view = this.views.get(page);
    if (view?.container !== container) {
      const canvas = this.el("canvas", "oof-pdf-annotation-canvas");
      container.append(canvas);
      this.views.set(page, view = { container, canvas });
      this._listen(page, view);
    }
    Object.assign(view, { viewport });
    Object.assign(view.canvas, { width: Math.floor(viewport.width), height: Math.floor(viewport.height) });
    this._showMode(view.canvas);
    void this.showPins(page);
  }

  setMode() { for (const { canvas } of this.views.values()) this._showMode(canvas); }
  _showMode(canvas) { canvas.classList.toggle("active-draw", ["draw", "highlight", "note"].includes(this.adapter.annotationMode)); }

  _point({ canvas, viewport }, event) {
    const box = canvas.getBoundingClientRect();
    return viewport.convertToPdfPoint((event.clientX - box.left) * viewport.width / box.width, (event.clientY - box.top) * viewport.height / box.height);
  }

  /** The words of a page, read once. */
  text(page) {
    if (!this.texts.has(page)) this.texts.set(page, this.adapter.pdfDoc.getPage(page).then(item => item.getTextContent()).then(content => pageText(content, (text, fonts) => this._width(text, fonts))));
    return this.texts.get(page);
  }

  /** The width of a text in parts of the font size, in the page's own font, which the PDF engine has loaded under its name. */
  _width(text, fonts) {
    const paint = this._paint ||= document.createElement("canvas").getContext("2d");
    paint.font = `100px ${fonts.map((name, index) => (index ? name : JSON.stringify(name))).join(", ") || "sans-serif"}`;
    return paint.measureText(text).width / 100;
  }

  _listen(page, view) {
    const { canvas, container } = view;
    let drag = null;
    const isLong = ({ points }) => { const [left, low, right, high] = rectOf(points); return Math.max(right - left, high - low) >= SMALL; };
    const quads = () => {
      const from = drag.points.slice(0, 2), to = drag.points.slice(-2), range = drag.text && textBetween(drag.text, from, to);
      return range ? { quads: quadsOf(drag.text, ...range), text: drag.text.text.slice(...range) } : { quads: [boxQuad(from, to)], text: "" };   // a scanned page has no words: the area itself
    };
    const preview = () => {
      const paint = canvas.getContext("2d");
      paint.clearRect(0, 0, canvas.width, canvas.height);
      if (!drag) return;
      const line = points => { for (let index = 0; index < points.length; index += 2) paint[index ? "lineTo" : "moveTo"](...view.viewport.convertToViewportPoint(points[index], points[index + 1])); };
      paint.beginPath();
      if (drag.mode === "draw") { line(drag.points); Object.assign(paint, { strokeStyle: "rgb(239 68 68)", lineWidth: 2 * view.viewport.scale, lineCap: "round", lineJoin: "round" }); paint.stroke(); return; }
      if (!isLong(drag)) return;
      paint.fillStyle = "rgb(253 224 71 / 45%)";
      for (const [ax, ay, bx, by, cx, cy, dx, dy] of quads().quads) { line([ax, ay, bx, by, dx, dy, cx, cy]); paint.closePath(); }
      paint.fill();
    };
    canvas.addEventListener("pointerdown", event => {
      const mode = this.adapter.annotationMode;
      if (event.button !== 0 || !["draw", "highlight"].includes(mode)) return;
      event.preventDefault();
      this.commit();
      canvas.setPointerCapture(event.pointerId);
      drag = { mode, points: this._point(view, event), text: null };
      if (mode === "highlight") this.text(page).then(text => { if (drag) { drag.text = text.pieces.length ? text : null; preview(); } }, error => this.log.warn("The words of a page could not be read", { page, message: error?.message }));
    });
    canvas.addEventListener("pointermove", event => {
      if (!drag) return;
      const point = this._point(view, event);
      if (drag.mode === "draw") drag.points.push(...point); else drag.points.splice(2, 2, ...point);
      preview();
    });
    const finish = isKept => {
      const done = drag;
      if (!done) return;
      const found = isKept && isLong(done) && done.mode === "highlight" ? quads() : null;
      drag = null;
      preview();
      if (found?.quads.length) this.marks.highlight([{ page, ...found }]);
      else if (isKept && done.mode === "draw" && isLong(done)) this.marks.draw(page, done.points);
    };
    canvas.addEventListener("pointerup", () => finish(true));
    canvas.addEventListener("pointercancel", () => finish(false));
    container.addEventListener("click", event => {
      if (event.target.closest(".oof-pdf-note-pin, .oof-pdf-note-card, .oof-pdf-match-rect")) return;
      const point = this._point(view, event), mode = this.adapter.annotationMode;
      if (mode === "note") { this.adapter.setAnnotationMode("none"); this.openCard(page, { point }); return; }
      this.commit();
      if (mode === "none") void this._openAt(page, point);
    });
  }

  /** A click on a highlight or drawing shows whose it is, and a way to delete it. */
  async _openAt(page, [x, y]) {
    const isIn = ([left, low, right, high]) => x >= left - 2 && x <= right + 2 && y >= low - 2 && y <= high + 2;
    const mark = (await this.marks.on(page)).findLast(item => item.kind !== "note" && (item.quads ? item.quads.some(quad => isIn(rectOf(quad))) : isIn(item.rect)));
    if (mark) this.openCard(page, { mark, point: [x, y] });
  }

  async showPins(page) {
    const view = this.views.get(page);
    if (!view) return;
    const marks = await this.marks.on(page).catch(error => { this.log.warn("The notes of a page could not be read", { page, message: error?.message }); return []; });
    if (this.views.get(page) !== view) return;
    for (const pin of view.container.querySelectorAll(".oof-pdf-note-pin")) pin.remove();
    for (const mark of marks.filter(({ kind }) => kind === "note")) {
      const pin = this.el("button", "oof-pdf-note-pin"), icon = this.el("i", "bi bi-chat-left-text-fill");
      pin.type = "button";
      icon.setAttribute("aria-hidden", "true");
      pin.append(icon);
      pin.title = mark.text;
      pin.setAttribute("aria-label", mark.text ? this.t("Note: {text}", { text: mark.text }) : this.t("Empty note"));
      this._place(pin, view, [mark.rect[0], mark.rect[3]]);
      pin.addEventListener("click", () => { if (this.card?.mark?.id === mark.id) this.commit(); else this.openCard(page, { mark, point: [mark.rect[0], mark.rect[3]] }); });
      view.container.append(pin);
    }
  }

  _place(element, { viewport }, [x, y]) {
    const [left, top] = viewport.convertToViewportPoint(x, y);
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  }

  /** The card of a mark, or of a new note at `point`. */
  openCard(page, { mark = null, point }) {
    this.commit();
    const view = this.views.get(page);
    if (!view) return;
    const isNote = !mark || mark.kind === "note", card = this.el("div", "oof-pdf-note-card"), header = this.el("div", "oof-pdf-note-header"), box = isNote ? this.el("textarea") : null;
    const name = { note: () => this.t("Note"), highlight: () => this.t("Highlight"), drawing: () => this.t("Drawing") }[mark?.kind || "note"]();
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", name);
    const button = (icon, label, run) => {
      const item = this.el("button"), picture = this.el("i", `bi ${icon}`);
      item.type = "button";
      item.title = label;
      item.setAttribute("aria-label", label);
      picture.setAttribute("aria-hidden", "true");
      item.append(picture);
      item.addEventListener("click", run);
      return item;
    };
    const actions = this.el("span");
    if (mark && this.adapter.lock !== "protected") actions.append(button("bi-trash3", this.t("Delete"), () => { this.close(); this.marks.remove([mark]); }));
    actions.append(button("bi-x-lg", this.t("Close"), () => this.commit()));
    header.append(this.el("span", "", mark?.author ? `${name} · ${mark.author}` : name), actions);
    card.append(header);
    if (box) {
      box.value = mark?.text || "";
      box.placeholder = this.t("Write a note…");
      box.setAttribute("aria-label", this.t("Text of the note"));
      box.readOnly = this.adapter.lock === "protected";
      box.addEventListener("input", () => this.shellApp.unsavedWorkChanged?.());
      card.append(box);
    }
    card.addEventListener("keydown", event => {
      event.stopPropagation();   // the app's own keys: Ctrl+Z belongs to the text here
      if (event.key === "Escape") this.close();
      if (event.key === "Enter" && (event.ctrlKey || !box)) this.commit();
    });
    view.container.append(card);
    this.card = { page, mark, point, card, box };
    this._place(card, view, point);
    const outer = view.container.getBoundingClientRect(), inner = card.getBoundingClientRect(), scale = outer.width / view.container.offsetWidth || 1;
    if (inner.right > outer.right) card.style.left = `${Math.max(0, parseFloat(card.style.left) - (inner.right - outer.right) / scale)}px`;
    if (inner.bottom > outer.bottom) card.style.top = `${Math.max(0, parseFloat(card.style.top) - (inner.bottom - outer.bottom) / scale)}px`;
    (box || card.querySelector("button")).focus({ preventScroll: true });
  }

  get hasPending() { return Boolean(this.card?.box && this.card.box.value.trim() !== (this.card.mark?.text || "").trim()); }

  /** What is written in the open card becomes the note. A new note without words is none. */
  commit() {
    if (!this.card) return;
    const { page, mark, point, box } = this.card, isChanged = this.hasPending, text = box?.value.trim();
    this.close();
    if (!isChanged) return;
    if (mark) this.marks.setText(mark, text); else this.marks.note(page, point, text);
  }

  close() { this.card?.card.remove(); this.card = null; }

  forget() { this.close(); this.views.clear(); }
}
