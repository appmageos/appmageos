import { DesktopComponentBase } from "@appmage/app-sdk";

/** What a presenter's keys do while a PDF is presented: a clicker, MageLink's Presenter or the keyboard. */
const KEYS = {
  PageDown: "next", ArrowRight: "next", ArrowDown: "next", Enter: "next", " ": "next",
  PageUp: "previous", ArrowLeft: "previous", ArrowUp: "previous", Backspace: "previous",
  Home: "first", End: "last", ".": "black", b: "black", F5: "stop", Escape: "stop",
};

/** A PDF as a slide show: one page on the whole screen, or over the window when the browser engine keeps the screen for a click or a key. */
export class PdfPresentation extends DesktopComponentBase {
  static styles = `
    .oof-pdf-show { position: fixed; inset: 0; z-index: 2000; background: #000; display: flex; align-items: center; justify-content: center; cursor: none; outline: none; }
    .oof-pdf-show.black > canvas { visibility: hidden; }
  `;

  constructor(adapter) {
    super(adapter.shellApp);
    this.adapter = adapter;
    this.root = null;
    this.page = 1;
    this.black = false;
    this._paint = 0;
  }

  get on() { return Boolean(this.root); }

  state() { return { presenting: this.on, page: this.on ? this.page : this.adapter.currentPage, pages: this.adapter.pdfDoc?.numPages || 0, black: this.black, wholeScreen: this.on && document.fullscreenElement === this.root }; }

  async start() {
    if (this.on) return this.state();
    this.page = this.adapter.currentPage;
    this.black = false;
    this.applyStyles("PdfPresentation-style", this.constructor.styles);
    this.root = this.el("div", "oof-pdf-show");
    this.root.tabIndex = -1;
    this.root.setAttribute("aria-label", this.t("Presentation"));
    this.root.addEventListener("click", () => this.act("next"));
    document.body.append(this.root);
    this.root.focus();
    // Escape on the whole screen is taken by the browser engine: leaving it ends the presentation.
    this._onFullscreen = () => { if (document.fullscreenElement === this.root) this._whole = true; else if (this._whole) this.stop(); };
    this._onResize = () => this.paint();
    document.addEventListener("fullscreenchange", this._onFullscreen);
    window.addEventListener("resize", this._onResize);
    try { await this.root.requestFullscreen?.(); }
    catch (error) { this.log.info("The presentation stays in the window", { reason: error?.message }); }
    if (this.on) await this.paint();
    return this.state();
  }

  stop() {
    if (!this.on) return this.state();
    const root = this.root;
    this.root = null;
    this.black = false;
    this._whole = false;
    this._paint += 1;
    document.removeEventListener("fullscreenchange", this._onFullscreen);
    window.removeEventListener("resize", this._onResize);
    if (document.fullscreenElement === root) Promise.resolve(document.exitFullscreen?.()).catch(() => {});
    root.remove();
    this.adapter.goToPage(this.page);
    return this.state();
  }

  async act(action) {
    if (action === "start") return this.start();
    if (action === "stop") return this.stop();
    if (!this.on) return this.state();
    if (action === "black") {
      this.black = !this.black;
      this.root.classList.toggle("black", this.black);
      return this.state();
    }
    const last = this.adapter.pdfDoc.numPages;
    const page = { next: this.page + 1, previous: this.page - 1, first: 1, last }[action];
    await this.show(page);
    return this.state();
  }

  async show(page) {
    const wanted = Math.max(1, Math.min(this.adapter.pdfDoc.numPages, page));
    this.black = false;
    this.root.classList.remove("black");
    if (wanted === this.page) return;
    this.page = wanted;
    await this.paint();
  }

  /** The page as large as the screen allows. A page asked for later wins over one still being drawn. */
  async paint() {
    const turn = ++this._paint;
    const pdfPage = await this.adapter.pdfDoc.getPage(this.page);
    if (!this.on || turn !== this._paint) return;
    const rotation = (pdfPage.rotate + (this.adapter.rotation || 0)) % 360;
    const plain = pdfPage.getViewport({ scale: 1, rotation });
    const width = this.root.clientWidth, height = this.root.clientHeight, ratio = window.devicePixelRatio || 1;
    const fit = Math.min(width / plain.width, height / plain.height);
    const viewport = pdfPage.getViewport({ scale: fit * ratio, rotation });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    canvas.style.width = `${Math.round(plain.width * fit)}px`;
    canvas.style.height = `${Math.round(plain.height * fit)}px`;
    await pdfPage.render({ canvasContext: canvas.getContext("2d"), viewport,
      annotationMode: this.adapter.vendor?.pdfjsLib?.AnnotationMode.ENABLE_STORAGE }).promise;   // with the marks that are not in the file yet
    if (this.on && turn === this._paint) this.root.replaceChildren(canvas);
  }

  /** True when the key was the presentation's. */
  key(event) {
    if (event.ctrlKey || event.altKey || event.metaKey) return false;
    const action = this.on ? KEYS[event.key] : event.key === "F5" ? "start" : null;
    if (!action) return false;
    this.act(action).catch((error) => this.log.warn("The presentation key failed", { action, error: error?.message }));
    return true;
  }
}
