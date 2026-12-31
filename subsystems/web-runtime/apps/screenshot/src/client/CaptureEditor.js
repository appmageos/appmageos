import { escapeHtml, contractError, writeWholeFile, UnsavedWorkGuard, documentReference } from "@appmage/app-sdk";
import { MarkupStore } from "./MarkupStore.js";
import { AnnotationStack, drawAnnotations, normalizeAnnotation, MARKUP_COLORS } from "./Annotations.js";

const TOOLS = [
  ["arrow", "bi-arrow-up-right", "Arrow"],
  ["box", "bi-square", "Box"],
  ["highlight", "bi-highlighter", "Highlight"],
  ["text", "bi-fonts", "Text"],
  ["step", "bi-1-circle", "Numbered step"],
  ["pen", "bi-pencil", "Pen"],
  ["blur", "bi-droplet-half", "Blur"],
  ["pixelate", "bi-grid-3x3", "Pixelate"],
  ["crop", "bi-crop", "Crop"]
];

const moved = (item, dx, dy) => ({ ...item,
  ...("x" in item ? { x: item.x + dx, y: item.y + dy } : {}), ...("x2" in item ? { x2: item.x2 + dx, y2: item.y2 + dy } : {}),
  ...(item.points ? { points: item.points.map(([x, y]) => [x + dx, y + dy]) } : {}) });

/**
 * The screenshot editor, shown in the screenshot overlay: the capture on a canvas with markup tools,
 * undo/redo, recognised text to select and copy, and Copy / Save / Save as copy. Every action is also a method the
 * Screenshot component exposes as an app command, so the Assistant edits through the same path as a person.
 *
 * Markup is never dropped unasked: mayLeave() asks the question every app asks (UnsavedWorkGuard), and
 * unsaved markup is also kept in this browser's storage, so it is back after a crash or a logout.
 */
export class CaptureEditor {
  constructor({ host, rpc, t = (s) => s, log = null, onClose = () => {}, store = new MarkupStore() }) {
    this.host = host;
    this.rpc = rpc;
    this.t = t;
    this.log = log;
    this.onClose = onClose;
    this.tool = "arrow";
    this.color = MARKUP_COLORS[0];
    this.path = null;
    this.image = null;
    this.stack = null;
    this.draft = null;
    this.textLayer = null;
    this.store = store;
    this.saved = [];
    this.guard = new UnsavedWorkGuard({
      config: {}, log, rpc, t: (text, vars = {}) => Object.entries(vars).reduce((line, [key, value]) => line.replaceAll(`{${key}}`, String(value)), t(text)),
      unsavedWork: () => (this.dirty ? [{ id: this.path, title: this.name }] : []),
      unsavedWorkVersion: () => (this.shown ? documentReference(this, this.shown).version : 0),
      saveUnsavedWork: async () => { await this.save(); return !this.dirty; },
      askUnsaved: (question) => this.ask(question),
      _alert: async (text) => this.status(text, "error")
    });
  }

  // The open screenshot as the one document of the editor (app SDK, DocumentQuestion.js).
  get documentTabs() { return this.shown ? [this.shown] : []; }
  documentMark(tab) { return `${tab.edits} ${this.typed}`; }

  /** Words in the text field on the picture that are not markup yet. They are the person's work too. */
  get typed() { return this.textAt && !this.textInput.hidden && this.textInput.value.trim() ? this.textInput.value : ""; }

  get name() { return String(this.path || "").split("/").pop(); }

  /** The markup, or what is being typed, differs from what is in the file. */
  get dirty() {
    const items = this.stack?.items || [];
    return Boolean(this.typed) || items.length !== this.saved.length || items.some((item, index) => item !== this.saved[index]);
  }

  get state() {
    return {
      open: Boolean(this.path), path: this.path, tool: this.tool, color: this.color, dirty: this.dirty,
      image: this.image ? { width: this.stack.image.width, height: this.stack.image.height } : null,
      annotations: this.stack ? this.stack.summary() : null,
      document: this.shown ? documentReference(this, this.shown) : null,
      text: this.textLayer ? { lines: this.textLayer.lines.length } : null,
      asking: Boolean(this.answer), message: this.host?.querySelector?.(".ce-status")?.textContent || null
    };
  }

  async open(path) {
    this.answer?.("cancel");
    this.path = path;
    this.shown = { id: path, title: this.name, path, edits: 0 };
    this.image = null;
    this.stack = null;
    this.saved = [];
    this.start = null;
    this.draft = null;
    this.textLayer = null;
    this.textAt = null;
    this.render();
    const image = new Image();
    image.decoding = "async";
    image.src = `/api/files/stream?path=${encodeURIComponent(path)}&v=${Date.now()}`;
    await image.decode().catch(() => new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error(this.t("Could not open the screenshot"))); }));
    if (this.path !== path) return this.state;
    this.image = image;
    this.stack = new AnnotationStack({ width: image.naturalWidth, height: image.naturalHeight });
    this.canvas.width = image.naturalWidth;
    this.canvas.height = image.naturalHeight;
    const kept = this.store.read(path, this.stack.image);
    for (const item of kept) this.stack.add(item);
    if (kept.length) this.shown.edits += 1;   // it is no longer the picture that was named while it loaded
    this.redraw();
    this.status(kept.length ? this.t("Your unsaved markup is back.") : "");
    return this.state;
  }

  /** May the editor go away or open another picture? Asks when there is unsaved markup. */
  async mayLeave() {
    this.commitText();
    if (!this.dirty) return true;
    const { path } = this;
    if (!(await this.guard.confirmClose()) || this.path !== path) return false;
    this.store.drop(path);
    return true;
  }

  /** Gives the unsaved markup up, here and in the kept copy. */
  discard() {
    this.store.drop(this.path);
    this.close();
  }

  /** The question, inside the editor: it covers the whole screen, so a dialog of its own would lie under it. */
  ask({ title, message, saveLabel }) {
    const esc = escapeHtml, before = this.host.ownerDocument?.activeElement;
    const panel = this.host.querySelector(".ce-ask");
    panel.innerHTML = `<div class="ce-ask-card" role="alertdialog" aria-modal="true" aria-label="${esc(title)}"><strong>${esc(title)}</strong><p>${esc(message)}</p><div class="ce-ask-row">
      <button type="button" class="ce-btn" data-answer="cancel">${esc(this.t("Cancel"))}</button>
      <button type="button" class="ce-btn danger" data-answer="discard">${esc(this.t("Don't Save"))}</button>
      <button type="button" class="ce-btn primary" data-answer="save">${esc(saveLabel)}</button></div></div>`;
    panel.hidden = false;
    const behind = [...this.host.querySelectorAll(".ce-bar, .ce-stage")];
    for (const node of behind) node.inert = true;
    return new Promise((resolve) => {
      this.answer = (value) => {
        this.answer = null;
        panel.hidden = true;
        panel.innerHTML = "";
        for (const node of behind) node.inert = false;
        before?.focus?.();
        resolve(value);
      };
      panel.querySelectorAll("[data-answer]").forEach((button) => button.addEventListener("click", () => this.answer?.(button.dataset.answer)));
      panel.querySelector('[data-answer="save"]')?.focus?.();
    });
  }

  /** After every change of the markup. */
  changed() {
    this.shown.edits += 1;
    this.redraw();
    // The file already holds what was saved, cut to its crop: only what came after is kept, from the file's own corner.
    const items = this.dirty ? this.stack.items.filter((item) => !this.saved.includes(item)) : [];
    const { x, y, ...size } = AnnotationStack.prototype.bounds.call({ items: this.saved, image: this.stack.image });
    if (!items.length) return this.store.drop(this.path);
    if (this.store.keep(this.path, size, items.map((item) => moved(item, -x, -y))) || this.keepWarned) return;
    this.keepWarned = true;
    this.log?.warn?.("Unsaved markup was not kept");
    this.status(this.t("Your unsaved changes can't be kept safe right now; the disk may be full. Save your work, or a crash could lose it."), "error");
  }

  close() {
    this.answer?.("cancel");
    this.textAt = null;
    this.path = null;
    this.shown = null;
    this.image = null;
    this.stack = null;
    this.saved = [];   // a closed editor holds nothing: marks left here kept the tool from opening again
    this.host.replaceChildren();
    this.host.hidden = true;
  }

  // ---- rendering ---------------------------------------------------------------------------------------------------

  render() {
    const t = this.t;
    const esc = escapeHtml;
    this.host.hidden = false;
    this.host.innerHTML = `
      <div class="ce-root" role="dialog" aria-label="${esc(t("Edit screenshot"))}">
        <div class="ce-bar glass" role="toolbar" aria-label="${esc(t("Markup tools"))}">
          <div class="ce-group">${TOOLS.map(([id, icon, label]) => `<button type="button" class="ce-tool${id === this.tool ? " active" : ""}" data-tool="${id}" title="${esc(t(label))}" aria-label="${esc(t(label))}" aria-pressed="${id === this.tool}"><i class="bi ${icon}"></i></button>`).join("")}</div>
          <div class="ce-sep"></div>
          <div class="ce-group ce-colors">${MARKUP_COLORS.map(c => `<button type="button" class="ce-color${c === this.color ? " active" : ""}" data-color="${c}" style="--c:${c}" title="${esc(c)}" aria-label="${esc(t("Colour"))} ${esc(c)}"></button>`).join("")}</div>
          <div class="ce-sep"></div>
          <div class="ce-group">
            <button type="button" class="ce-tool" data-act="undo" title="${esc(t("Undo"))} (Ctrl+Z)" aria-label="${esc(t("Undo"))}"><i class="bi bi-arrow-counterclockwise"></i></button>
            <button type="button" class="ce-tool" data-act="redo" title="${esc(t("Redo"))} (Ctrl+Shift+Z)" aria-label="${esc(t("Redo"))}"><i class="bi bi-arrow-clockwise"></i></button>
            <button type="button" class="ce-tool" data-act="text" title="${esc(t("Select text in the image"))}" aria-label="${esc(t("Select text"))}"><i class="bi bi-textarea-t"></i></button>
          </div>
          <div class="ce-spacer"></div>
          <div class="ce-group">
            <button type="button" class="ce-btn" data-act="copy"><i class="bi bi-clipboard"></i><span>${esc(t("Copy"))}</span></button>
            <button type="button" class="ce-btn" data-act="save-copy"><i class="bi bi-files"></i><span>${esc(t("Save copy"))}</span></button>
            <button type="button" class="ce-btn primary" data-act="save"><i class="bi bi-check2"></i><span>${esc(t("Save"))}</span></button>
            <button type="button" class="ce-tool" data-act="close" title="${esc(t("Close"))} (Esc)" aria-label="${esc(t("Close"))}"><i class="bi bi-x-lg"></i></button>
          </div>
        </div>
        <div class="ce-stage">
          <div class="ce-canvas-wrap"><canvas class="ce-canvas"></canvas><div class="ce-text-layer" hidden></div><textarea class="ce-text-input" hidden rows="1" spellcheck="false"></textarea></div>
        </div>
        <div class="ce-status" role="status" aria-live="polite"></div>
        <div class="ce-ask" hidden></div>
      </div>`;
    this.canvas = this.host.querySelector(".ce-canvas");
    this.ctx = this.canvas.getContext("2d");
    this.textLayerNode = this.host.querySelector(".ce-text-layer");
    this.textInput = this.host.querySelector(".ce-text-input");
    this.host.querySelectorAll("[data-tool]").forEach(b => b.addEventListener("click", () => this.setTool(b.dataset.tool)));
    this.host.querySelectorAll("[data-color]").forEach(b => b.addEventListener("click", () => this.setColor(b.dataset.color)));
    this.host.querySelectorAll("[data-act]").forEach(b => b.addEventListener("click", () => void this.act(b.dataset.act)));
    this.canvas.addEventListener("pointerdown", e => this.onDown(e));
    this.canvas.addEventListener("pointermove", e => this.onMove(e));
    this.canvas.addEventListener("pointerup", e => this.onUp(e));
    this.textInput.addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); this.commitText(); }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.cancelText(); }
    });
    this.textInput.addEventListener("blur", () => this.commitText());
  }

  async act(action) {
    try {
      switch (action) {
        case "undo": this.undo(); break;
        case "redo": this.redo(); break;
        case "text": await this.toggleTextLayer(); break;
        case "copy": await this.copy(); break;
        case "save": await this.save({ asCopy: false }); break;
        case "save-copy": await this.save({ asCopy: true }); break;
        case "close": await this.onClose(); break;
        default: break;
      }
    } catch (error) {
      this.log?.warn?.("Editor action failed", { action, code: error?.code, error: error?.message });
      this.status(error?.shown ? error.message : this.t("That did not work"), "error");
    }
  }

  onKey(event) {
    if (this.answer) {
      // The question is open: only it has the keyboard (Tab and Enter work its buttons).
      if (event.key === "Escape") { event.preventDefault(); this.answer("cancel"); }
      return true;
    }
    if (!this.path || event.target === this.textInput) return false;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.key.toLowerCase() === "z") { event.preventDefault(); event.shiftKey ? this.redo() : this.undo(); return true; }
    if (mod && event.key.toLowerCase() === "y") { event.preventDefault(); this.redo(); return true; }
    if (mod && event.key.toLowerCase() === "c" && !window.getSelection?.()?.toString()) { event.preventDefault(); void this.act("copy"); return true; }
    if (mod && event.key.toLowerCase() === "s") { event.preventDefault(); void this.act(event.shiftKey ? "save-copy" : "save"); return true; }
    if (event.key === "Escape") {
      event.preventDefault();
      // Escape first gives up the shape being drawn; without one it closes.
      if (this.start) { this.start = null; this.draft = null; this.redraw(); return true; }
      void this.act("close");
      return true;
    }
    const shortcut = { a: "arrow", r: "box", h: "highlight", t: "text", n: "step", p: "pen", b: "blur", x: "pixelate", c: "crop" }[event.key.toLowerCase()];
    if (!mod && shortcut) { this.setTool(shortcut); return true; }
    return false;
  }

  setTool(tool) {
    if (!TOOLS.some(([id]) => id === tool)) throw Object.assign(new Error(`Unknown tool ${tool}`), { code: "INVALID_COMMAND_INPUT" });
    this.tool = tool;
    this.host.querySelectorAll("[data-tool]").forEach(b => { b.classList.toggle("active", b.dataset.tool === tool); b.setAttribute("aria-pressed", String(b.dataset.tool === tool)); });
    return this.state;
  }

  setColor(color) {
    this.color = color;
    this.host.querySelectorAll("[data-color]").forEach(b => b.classList.toggle("active", b.dataset.color === color));
    return this.state;
  }

  redraw() {
    if (!this.image || !this.ctx) return;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const preview = this.draft ? { ...this.stack, items: [...this.stack.items, this.draft], image: this.stack.image, bounds: this.stack.bounds, stepNumbers: AnnotationStack.prototype.stepNumbers } : this.stack;
    drawAnnotations(this.ctx, this.image, preview);
  }

  status(text, tone = "") {
    const node = this.host.querySelector(".ce-status");
    if (!node) return;
    node.textContent = text || "";
    node.dataset.tone = tone;
  }

  // ---- drawing with the pointer ------------------------------------------------------------------------------------

  toImage(event) {
    const r = this.canvas.getBoundingClientRect();
    return { x: (event.clientX - r.left) * (this.canvas.width / r.width), y: (event.clientY - r.top) * (this.canvas.height / r.height) };
  }

  onDown(event) {
    if (!this.stack || event.button !== 0) return;
    const p = this.toImage(event);
    if (this.tool === "text") return this.beginText(p, event);
    if (this.tool === "step") return this.add({ kind: "step", x: p.x, y: p.y, color: this.color });
    this.canvas.setPointerCapture?.(event.pointerId);
    this.start = p;
    this.draft = this.tool === "pen" ? { kind: "pen", color: this.color, points: [[p.x, p.y]] } : null;
  }

  onMove(event) {
    if (!this.start) return;
    const p = this.toImage(event);
    if (this.tool === "pen") this.draft.points.push([p.x, p.y]);
    else if (this.tool === "arrow") this.draft = { kind: "arrow", color: this.color, x: this.start.x, y: this.start.y, x2: p.x, y2: p.y };
    else this.draft = { kind: this.tool, color: this.color, x: Math.min(this.start.x, p.x), y: Math.min(this.start.y, p.y), width: Math.abs(p.x - this.start.x), height: Math.abs(p.y - this.start.y) };
    this.redraw();
  }

  onUp() {
    if (!this.start) return;
    const draft = this.draft;
    this.start = null;
    this.draft = null;
    // A press with hardly any movement is no shape: nothing is added, and nothing went wrong.
    if (draft && normalizeAnnotation(draft, this.stack.image)) {
      const item = this.add(draft);
      // a person rarely wants two crops: after cropping, go back to the arrow
      if (item?.kind === "crop") this.setTool("arrow");
    } else this.redraw();
  }

  beginText(p, event) {
    event.preventDefault();
    const r = this.canvas.getBoundingClientRect();
    const scale = r.width / this.canvas.width;
    this.textAt = p;
    Object.assign(this.textInput.style, { left: `${p.x * scale}px`, insetBlockStart: `${p.y * scale}px`, color: this.color, fontSize: `${Math.max(12, 28 * Math.max(1, Math.min(this.canvas.width, this.canvas.height) / 900) * scale)}px` });
    this.textInput.value = "";
    this.textInput.hidden = false;
    setTimeout(() => this.textInput.focus(), 0);
  }

  commitText() {
    if (this.textInput.hidden || !this.textAt) return;
    const text = this.textInput.value;
    const at = this.textAt;
    this.textAt = null;
    this.textInput.hidden = true;
    if (text.trim()) this.add({ kind: "text", x: at.x, y: at.y, text, color: this.color });
  }

  cancelText() {
    this.textAt = null;
    this.textInput.hidden = true;
  }

  // ---- the operations commands use too ----------------------------------------------------------------------------

  add(annotation) {
    if (!this.stack) throw Object.assign(new Error("No screenshot is open in the editor"), { code: "CONTROL_NOT_ACTIONABLE" });
    const item = this.stack.add({ color: this.color, ...annotation });
    if (!item) throw Object.assign(new Error(`That ${annotation.kind} has no size, or is outside the image`), { code: "INVALID_COMMAND_INPUT" });
    this.changed();
    return item;
  }

  undo() {
    const item = this.stack?.undo();
    if (item) this.changed();
    return item;
  }

  redo() {
    const item = this.stack?.redo();
    if (item) this.changed();
    return item;
  }

  /** The edited image (crop applied, crop frame not drawn) as the bytes of a PNG file. */
  async exportPng() {
    if (!this.stack) throw contractError("CONTROL_NOT_ACTIONABLE", "No screenshot is open in the editor");
    const b = this.stack.bounds();
    const out = document.createElement("canvas");
    out.width = b.width;
    out.height = b.height;
    drawAnnotations(out.getContext("2d"), this.image, this.stack, { offset: { x: b.x, y: b.y }, showCrop: false });
    const blob = await new Promise((resolve) => { out.toBlob(resolve, "image/png"); });
    if (!blob?.size || blob.type !== "image/png") throw contractError("PICTURE_NOT_MADE", "The edited picture could not be made");
    return { bytes: new Uint8Array(await blob.arrayBuffer()), pixel: { width: b.width, height: b.height } };
  }

  /** Writes the edited picture over the screenshot, or as a new file next to it. On a failure the markup stays and the reason is shown. */
  async save({ asCopy = false } = {}) {
    this.commitText();
    this.status(this.t("Saving…"));
    const { path, name } = this;
    try {
      const items = [...(this.stack?.items || [])];
      const { bytes, pixel } = await this.exportPng();
      const { filePath, written } = await this.write(path, bytes, asCopy);
      if (!asCopy && this.path === path) {
        this.saved = items;
        this.changed();
      }
      this.status(asCopy ? this.t("Saved {name}").replace("{name}", filePath.split("/").pop()) : this.t("Saved"), "ok");
      return { success: true, filepath: filePath, bytes: written.bytes, sha256: written.sha256, pixel };
    } catch (error) {
      this.log?.warn?.("Saving the edited screenshot failed", { code: error?.code, error: error?.message });
      throw Object.assign(new Error(this.guard.problemText(name, error)), { code: error?.code || "SAVE_FAILED", shown: true });
    }
  }

  async write(path, bytes, asCopy) {
    const write = async (filePath, createOnly) => ({ filePath, written: await writeWholeFile({ rpc: this.rpc, filePath, bytes, createOnly }) });
    if (!asCopy) return write(path, false);
    const stem = path.replace(/\.png$/iu, "");
    for (let copy = 1; copy < 1000; copy += 1) {
      try { return await write(`${stem}-edited${copy > 1 ? `-${copy}` : ""}.png`, true); }
      catch (error) { if (error?.code !== "FILE_EXISTS") throw error; }
    }
    throw contractError("FILE_EXISTS", "Every name for a copy is taken");
  }

  /** Copies the edited image: saved first (over the original only when it has no unsaved edits; else as a copy). */
  async copy() {
    let file = this.path;
    if (this.dirty) file = (await this.save({ asCopy: true })).filepath;
    const copied = await this.rpc("ClipboardRpc.write", { imagePath: file });
    if (copied?.success === false || copied?.ok === false) throw Object.assign(new Error(this.t("Could not copy")), { shown: true, cause: copied });
    this.status(this.t("Copied"), "ok");
    return { copied: true, path: file };
  }

  /** Recognised text over the image: select it with the pointer and Ctrl+C, or Copy all. */
  async toggleTextLayer() {
    if (!this.textLayerNode) return null;
    if (!this.textLayerNode.hidden) { this.textLayerNode.hidden = true; return null; }
    this.status(this.t("Reading text…"));
    const read = await this.readText();
    if (read.empty) { this.status(this.t("No text found"), "error"); return read; }
    const W = this.canvas.width, H = this.canvas.height;
    this.textLayerNode.innerHTML = read.lines.map(line => `<span class="ce-line" style="left:${(line.x / W) * 100}%;top:${(line.y / H) * 100}%;width:${(line.width / W) * 100}%;height:${(line.height / H) * 100}%;--h:${line.height / H}"></span>`).join("")
      + `<button type="button" class="ce-btn ce-copy-all"><i class="bi bi-clipboard"></i><span>${this.t("Copy all text")}</span></button>`;
    this.textLayerNode.querySelectorAll(".ce-line").forEach((node, i) => { node.textContent = read.lines[i].text; node.dataset.i18nSkip = ""; });
    this.fitTextLayer();
    this.textLayerNode.querySelector(".ce-copy-all").addEventListener("click", () => void this.copyText().catch(() => this.status(this.t("Could not copy"), "error")));
    this.textLayerNode.hidden = false;
    this.status(this.t("{n} lines of text: select to copy").replace("{n}", String(read.lines.length)), "ok");
    return read;
  }

  fitTextLayer() {
    const r = this.canvas.getBoundingClientRect();
    this.textLayerNode.querySelectorAll(".ce-line").forEach(node => { node.style.fontSize = `${Math.max(8, Number(node.style.getPropertyValue("--h")) * r.height * 0.82)}px`; });
  }

  async readText() {
    if (this.textLayer?.path === this.path) return this.textLayer;
    const read = await this.rpc("OcrRpc.recognize", { path: this.path });
    if (read?.success !== true) throw Object.assign(new Error(this.t("Could not read text")), { shown: true, cause: read });
    this.textLayer = { ...read, path: this.path };
    return this.textLayer;
  }

  async copyText() {
    const read = await this.readText();
    if (read.empty) throw Object.assign(new Error(this.t("No text found")), { code: "NO_TEXT" });
    const copied = await this.rpc("ClipboardRpc.write", { text: read.text });
    if (copied?.success === false || copied?.ok === false) throw Object.assign(new Error(this.t("Could not copy")), { shown: true, cause: copied });
    this.status(this.t("Text copied"), "ok");
    return { copied: true, lines: read.lines.length, text: read.text };
  }

  static styles = `
  .ce-host{position:fixed;inset:0;z-index:200;pointer-events:auto;background:color-mix(in srgb,var(--os-scrim-color) 62%,transparent);backdrop-filter:blur(6px)}
  .ce-host[hidden]{display:none}
  .ce-root{position:absolute;inset:0;display:grid;grid-template-rows:auto 1fr auto;gap:10px;padding:clamp(8px,2vw,20px)}
  .ce-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-self:center;max-inline-size:100%;padding:6px 8px;border-radius:var(--os-radius-lg,16px);
    background:color-mix(in srgb,var(--os-surface-1) 88%,transparent);border:1px solid var(--os-border-color);box-shadow:var(--os-shadow-xl)}
  .ce-group{display:flex;align-items:center;gap:2px}
  .ce-sep{inline-size:1px;align-self:stretch;margin:4px 2px;background:var(--os-border-color)}
  .ce-spacer{flex:1 1 12px}
  .ce-tool,.ce-btn{border:0;background:transparent;color:var(--os-text-primary);border-radius:var(--os-button-radius);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;
    min-block-size:34px;min-inline-size:34px;font-size:var(--os-text-sm);transition:background var(--os-motion-duration-fast),transform var(--os-motion-duration-fast)}
  .ce-btn{padding-inline:12px;background:color-mix(in srgb,var(--os-text-primary) 7%,transparent);font-size:var(--os-text-xs)}
  .ce-tool:hover,.ce-btn:hover{background:color-mix(in srgb,var(--os-accent) 20%,transparent)}
  .ce-tool:active,.ce-btn:active{transform:scale(.94)}
  .ce-tool:focus-visible,.ce-btn:focus-visible,.ce-color:focus-visible{outline:2px solid var(--os-accent);outline-offset:2px}
  .ce-tool.active{background:var(--os-accent);color:var(--os-on-color)}
  .ce-btn.primary{background:var(--os-accent);color:var(--os-on-color)}
  .ce-btn.primary:hover{filter:brightness(1.08)}
  .ce-color{inline-size:22px;block-size:22px;border-radius:50%;border:2px solid color-mix(in srgb,var(--os-text-primary) 25%,transparent);background:var(--c);cursor:pointer;margin:0 1px;transition:transform var(--os-motion-duration-fast)}
  .ce-color:hover{transform:scale(1.15)}
  .ce-color.active{box-shadow:0 0 0 2px var(--os-surface-1), 0 0 0 4px var(--os-accent)}
  .ce-stage{min-block-size:0;display:grid;place-items:center;overflow:hidden}
  .ce-canvas-wrap{position:relative;max-inline-size:100%;max-block-size:100%;display:grid}
  .ce-canvas{max-inline-size:min(100%,calc(100vw - 40px));max-block-size:calc(100vh - 140px);object-fit:contain;border-radius:var(--os-radius-sm);box-shadow:var(--os-shadow-xl);cursor:crosshair;touch-action:none;background:var(--os-surface-2)}
  .ce-text-layer{position:absolute;inset:0;pointer-events:none}
  .ce-text-layer[hidden]{display:none}
  .ce-line{position:absolute;color:transparent;white-space:pre;line-height:1;pointer-events:auto;user-select:text;cursor:text;border-radius:3px;background:color-mix(in srgb,var(--os-accent) 16%,transparent);overflow:hidden}
  .ce-line::selection{background:color-mix(in srgb,var(--os-accent) 55%,transparent);color:transparent}
  .ce-copy-all{position:absolute;inset-inline-end:8px;inset-block-end:8px;pointer-events:auto;background:var(--os-accent);color:var(--os-on-color)}
  .ce-text-input{position:absolute;min-inline-size:120px;background:color-mix(in srgb,var(--os-surface-1) 70%,transparent);border:1px dashed var(--os-accent);border-radius:var(--os-radius-xs, 4px);font-weight:600;font-family:system-ui,sans-serif;padding:2px 4px;resize:none;outline:none}
  .ce-status{justify-self:center;font-size:var(--os-text-xs);color:var(--os-text-secondary);min-block-size:1.2em;padding:2px 10px;border-radius:var(--os-radius-pill);background:color-mix(in srgb,var(--os-surface-1) 70%,transparent)}
  .ce-ask{position:absolute;inset:0;display:grid;place-items:center;background:color-mix(in srgb,var(--os-scrim-color) 50%,transparent)}
  .ce-ask[hidden]{display:none}
  .ce-ask-card{max-inline-size:min(420px,calc(100vw - 32px));padding:20px;border-radius:var(--os-card-radius);background:var(--os-surface-1);border:1px solid var(--os-border-color);color:var(--os-text-primary);box-shadow:var(--os-shadow-xl)}
  .ce-ask-card p{margin:8px 0 16px;overflow-wrap:anywhere}
  .ce-ask-row{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}
  .ce-btn.danger{color:var(--os-danger)}
  .ce-status:empty{visibility:hidden}
  .ce-status[data-tone="ok"]{color:var(--os-success)}
  .ce-status[data-tone="error"]{color:var(--os-danger)}
  @media (max-width: 720px){.ce-btn span{display:none}.ce-colors{display:none}}
  `;
}
