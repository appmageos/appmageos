import { DesktopComponentBase, loadPdfEngine } from "@appmage/app-sdk";

const MAX_PIXELS = 4_000_000; // of one drawn page; a poster is drawn smaller instead of filling the memory

/** The pages of a PDF below each other, each drawn when it comes near the visible part. */
export class PdfPreview extends DesktopComponentBase {
  static styles = `
    .ofm-pdf { flex: 1 1 auto; min-block-size: 0; overflow: auto; display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 12px; }
    .ofm-pdf-page { position: relative; flex: none; inline-size: 100%; max-inline-size: 900px; background: var(--os-surface-2); box-shadow: var(--os-shadow-sm); }
    .ofm-pdf-page canvas { display: block; inline-size: 100%; block-size: 100%; }
    .ofm-pdf-message { margin: auto; padding: 16px; text-align: center; color: var(--fm-text); font-size: var(--os-text-sm); }
  `;

  constructor(config = {}) {
    super(config);
    this.loadEngine = config.loadEngine || loadPdfEngine;
    this.drawn = new Map(); // page number -> its running drawing
    this.applyStyles("PdfPreview-style", this.constructor.styles);
  }

  /** Shows the file at `url` in `host`. Resolves when its first page is laid out, or with a message in its place. */
  async show(host, url) {
    this.root = this.el("div", "ofm-pdf");
    this.root.tabIndex = 0;
    this._say(this.t("Loading…"));
    host.replaceChildren(this.root);
    try {
      const engine = await this.loadEngine();
      if (this.closed) return;
      // Only the parts of the file that the shown pages need are read.
      this.loading = engine.getDocument({ url, disableAutoFetch: true, disableStream: true, isEvalSupported: false, enableXfa: false, verbosity: 0 });
      this.pdf = await this.loading.promise;
      const first = await this.pdf.getPage(1);
      if (this.closed) return;
      this._layOut(first.getViewport({ scale: 1 }));
    } catch (error) {
      if (this.closed) return;
      this.log.warn("A PDF has no preview", { name: error?.name });
      this._say(error?.name === "PasswordException" ? this.t("This PDF is protected with a password and cannot be shown here.") : this.t("This PDF cannot be shown. It may be damaged."));
    }
  }

  _say(text) { this.root.replaceChildren(this.el("div", "ofm-pdf-message", text)); }

  _layOut({ width, height }) {
    const pages = Array.from({ length: this.pdf.numPages }, (_, index) => {
      const page = this.el("div", "ofm-pdf-page");
      page.dataset.page = String(index + 1);
      page.style.aspectRatio = `${width} / ${height}`; // corrected when the page itself is read
      page.setAttribute("role", "img");
      page.setAttribute("aria-label", this.t("Page {page} of {count}", { page: index + 1, count: this.pdf.numPages }));
      return page;
    });
    this.root.replaceChildren(...pages);
    this.watcher = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) if (isIntersecting) void this._draw(target); else this._clear(target);
    }, { root: this.root, rootMargin: "100% 0px" });
    for (const page of pages) this.watcher.observe(page);
  }

  async _draw(element) {
    const number = Number(element.dataset.page);
    if (this.drawn.has(number)) return;
    const drawing = { task: null };
    this.drawn.set(number, drawing);
    try {
      const page = await this.pdf.getPage(number);
      if (this.closed || this.drawn.get(number) !== drawing) return;
      const size = page.getViewport({ scale: 1 });
      element.style.aspectRatio = `${size.width} / ${size.height}`;
      const wanted = (element.clientWidth || size.width) * (globalThis.devicePixelRatio || 1) / size.width;
      const viewport = page.getViewport({ scale: Math.min(wanted, Math.sqrt(MAX_PIXELS / (size.width * size.height))) });
      const canvas = this.el("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      drawing.task = page.render({ canvasContext: canvas.getContext("2d"), viewport });
      await drawing.task.promise;
      if (!this.closed && this.drawn.get(number) === drawing) element.replaceChildren(canvas);
    } catch (error) {
      if (this.closed || this.drawn.get(number) !== drawing) return; // scrolled away meanwhile
      this.log.warn("A page of a PDF was not drawn", { page: number, name: error?.name });
      element.replaceChildren(this.el("div", "ofm-pdf-message", this.t("This page cannot be shown.")));
    }
  }

  /** A page far from the visible part gives its picture back. */
  _clear(element) {
    const number = Number(element.dataset.page), drawing = this.drawn.get(number);
    if (!drawing) return;
    this.drawn.delete(number);
    drawing.task?.cancel();
    element.replaceChildren();
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.watcher?.disconnect();
    for (const { task } of this.drawn.values()) task?.cancel();
    this.drawn.clear();
    void this.loading?.destroy(); // also ends the engine's worker
    super.destroy();
  }
}
