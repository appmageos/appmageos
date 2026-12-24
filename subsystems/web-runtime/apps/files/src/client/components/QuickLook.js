import { DesktopComponentBase, command, state, contractError, textFieldOf } from "@appmage/app-sdk/component";
import { FilePreviewPanel } from "./FilePreviewPanel.js";
import { quickLookRequest } from "../QuickLookOpen.js";

const IMAGE = /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i;
const MAX_ITEMS = 2000;

/**
 * Quick Look: Space previews a file anywhere (Files, desktop icons, file pickers), like macOS. It is the
 * Files app's own preview (FilePreviewPanel: text, code, Markdown, images, audio, video, PDF, archives, folders) in a
 * large card in the shared system overlay. Space or Esc closes it, the arrow keys go to the previous/next file of the
 * list it was opened from, Enter opens the file. For an image, Copy text reads the text in it on this computer
 * (OcrRpc) and shows it beside the picture, ready to select.
 *
 * Opened with DesktopWindowRpc.openTransientSurface { component: "quick_look", props: { items: [{ path, name, isDir,
 * size }], index } } (see openQuickLook in QuickLookOpen.js).
 */
export class QuickLook extends DesktopComponentBase {
  readQuickLook = state({
    id: "files.quicklook.state",
    description: "Quick Look: whether it is open, the file shown, its position in the list and any text read from it.",
    inputSchema: { type: "object", additionalProperties: false }
  }, () => this.snapshot());

  goTo = command({
    id: "files.quicklook.go", risk: "local-write",
    description: "In the open Quick Look, show the next or previous file of its list, or the one at index.",
    intents: ["show me the next one", "next file", "previous file", "go back one in quick look"],
    inputSchema: { type: "object", additionalProperties: false, properties: { direction: { type: "string", enum: ["next", "previous"] }, index: { type: "integer", minimum: 0, maximum: MAX_ITEMS } } },
    verify: (input, result) => ({ passed: this.snapshot().index === result?.index, index: this.snapshot().index, path: this.snapshot().path })
  }, async ({ direction, index } = {}) => {
    if (!this.items.length) throw contractError("CONTROL_NOT_ACTIONABLE", "Quick Look is not open");
    const next = Number.isInteger(index) ? index : this.index + (direction === "previous" ? -1 : 1);
    await this.show(next);
    return this.snapshot();
  });

  closeLook = command({
    id: "files.quicklook.close", risk: "local-write",
    description: "Close the Quick Look preview (what Space or Esc does). Nothing else closes.",
    intents: ["close the preview", "close quick look", "stop previewing", "put the preview away"],
    inputSchema: { type: "object", additionalProperties: false },
    verify: () => ({ passed: !this.snapshot().open, open: this.snapshot().open })
  }, async () => this.closePreview());

  copyText = command({
    id: "files.quicklook.text.copy", risk: "local-write",
    description: "Read the text in the image shown in Quick Look (on-device OCR) and copy it to the clipboard.",
    intents: ["copy the text from this picture", "copy the text in the screenshot", "grab the text from the image"],
    inputSchema: { type: "object", additionalProperties: false },
    verify: (_input, result) => ({ passed: Boolean(result?.copied || result?.empty), lines: result?.lines ?? 0 })
  }, async () => this.copyImageText());

  openFiles = command({
    id: "files.quicklook.open", risk: "local-write", paths: { "paths[]": "read" },
    description: "Quick Look: preview files in a large card over the desktop, without opening an app (Space closes, arrows move between them). paths are absolute files in the home folder; index picks the first one shown. Use it for \"quick look\", \"preview\" or \"peek at\" a file; reading it out is not previewing it.",
    intents: ["quick look notes.txt", "preview this file without opening it", "peek at the budget file", "show me a preview of the photo", "quick look at these files", "give me a quick look at a file"],
    inputSchema: { type: "object", additionalProperties: false, required: ["paths"], properties: { paths: { type: "array", maxItems: MAX_ITEMS, items: { type: "string", maxLength: 4096 } }, index: { type: "integer", minimum: 0, maximum: MAX_ITEMS } } },
    verify: (input) => ({ passed: this.snapshot().open && this.snapshot().path === input.paths[Math.min(input.index || 0, input.paths.length - 1)], path: this.snapshot().path })
  }, async ({ paths, index = 0 }) => {
    const items = QuickLook.normalizeItems(paths.map(path => ({ path })));
    if (!items.length) throw contractError("INVALID_INPUT", "No absolute file paths to preview");
    const at = Math.min(index, items.length - 1);
    const opened = await this.rpc("DesktopWindowRpc.openTransientSurface", quickLookRequest(items, at));
    // the overlay activates this same component; wait until it shows the file
    for (let i = 0; i < 40 && this.snapshot().path !== items[at].path; i++) await new Promise(r => setTimeout(r, 50));
    return { ...this.snapshot(), requestId: opened?.requestId };
  });

  constructor(config = {}) {
    super(config);
    this.requestClose = config.requestClose || (() => window.dispatchEvent(new CustomEvent("desktop-close-overlays")));
    this.items = [];
    this.index = 0;
    this.text = null;
    this.preview = null;
  }

  snapshot() {
    const item = this.items[this.index];
    return { open: Boolean(item), index: this.index, count: this.items.length, path: item?.path || null, name: item?.name || null, text: this.text ? { lines: this.text.lineCount, empty: this.text.empty } : null };
  }

  async render() {
    this.applyStyles("QuickLook-style", QuickLook.styles);
    this.element = this.el("div", "oql-backdrop");
    this.element.addEventListener("pointerdown", (event) => { if (event.target === this.element) this.close(); });
    this._onKey = (event) => this.onKey(event);
    return this.element;
  }

  /** The list it was opened from (files only, folders too) and which one to show. */
  static normalizeItems(raw = []) {
    return (Array.isArray(raw) ? raw : []).slice(0, MAX_ITEMS).filter(item => typeof item?.path === "string" && item.path.startsWith("/")).map(item => ({
      path: item.path,
      name: typeof item.name === "string" && item.name ? item.name : item.path.split("/").pop(),
      isDir: Boolean(item.isDir),
      size: Number.isFinite(item.size) ? item.size : 0,
      isSymlink: Boolean(item.isSymlink)
    }));
  }

  async activate(request) {
    const props = request?.props || {};
    this.items = QuickLook.normalizeItems(props.items);
    if (!this.items.length) return this.close();
    window.removeEventListener("keydown", this._onKey, true);
    window.addEventListener("keydown", this._onKey, true);
    this.renderFrame();
    // Keyboard and screen readers start in the preview; whoever opened it gets focus back on close.
    this.element.querySelector(".oql-card")?.focus({ preventScroll: true });
    await this.show(Math.max(0, Math.min(this.items.length - 1, Number(props.index) || 0)));
  }

  deactivate() {
    window.removeEventListener("keydown", this._onKey, true);
    this.preview?.destroy?.();
    this.preview = null;
    this.items = [];
    this.text = null;
    if (this.element) this.element.replaceChildren();
  }

  /** The close command: closes an open preview; a closed one is already what was asked. */
  closePreview() {
    if (!this.items.length) return { ...this.snapshot(), alreadyClosed: true };
    this.close();
    return this.snapshot();
  }

  close() {
    this.deactivate();
    this.requestClose();
  }

  onKey(event) {
    if (!this.items.length) return;
    if (textFieldOf(event) || event.target?.closest?.("input")) return;
    const keys = { " ": "close", Escape: "close", ArrowRight: "next", ArrowDown: "next", ArrowLeft: "previous", ArrowUp: "previous", Enter: "open" };
    const action = keys[event.key];
    if (!action) return;
    // a video or audio player keeps its own arrow keys (seek)
    if ((action === "next" || action === "previous") && event.target?.closest?.("video, audio")) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === "close") this.close();
    else if (action === "open") void this.openFile();
    else void this.show(this.index + (action === "next" ? 1 : -1));
  }

  renderFrame() {
    const t = (s) => this.t(s);
    this.element.innerHTML = `
      <section class="oql-card" role="dialog" aria-modal="true" tabindex="-1" aria-label="${t("Quick Look")}">
        <header class="oql-head">
          <button type="button" class="oql-btn icon" data-act="previous" title="${t("Previous")} (←)" aria-label="${t("Previous")}"><i class="bi bi-chevron-left"></i></button>
          <button type="button" class="oql-btn icon" data-act="next" title="${t("Next")} (→)" aria-label="${t("Next")}"><i class="bi bi-chevron-right"></i></button>
          <div class="oql-title"><strong class="oql-name" data-i18n-skip></strong><span class="oql-count"></span></div>
          <button type="button" class="oql-btn" data-act="text" hidden><i class="bi bi-fonts"></i><span>${t("Copy text")}</span></button>
          <button type="button" class="oql-btn primary" data-act="open"><i class="bi bi-box-arrow-up-right"></i><span>${t("Open")}</span></button>
          <button type="button" class="oql-btn icon" data-act="close" title="${t("Close")} (Space)" aria-label="${t("Close")}"><i class="bi bi-x-lg"></i></button>
        </header>
        <div class="oql-body"><div class="oql-preview"></div><aside class="oql-text" hidden><div class="oql-text-head"><span>${t("Text in the image")}</span><button type="button" class="oql-btn icon" data-act="text-close" aria-label="${t("Close")}"><i class="bi bi-x"></i></button></div><pre class="oql-text-body" tabindex="0"></pre></aside></div>
        <div class="oql-status" role="status" aria-live="polite"></div>
      </section>`;
    this.element.querySelectorAll("[data-act]").forEach(button => button.addEventListener("click", (event) => {
      event.stopPropagation();
      const act = button.dataset.act;
      if (act === "close") this.close();
      else if (act === "next" || act === "previous") void this.show(this.index + (act === "next" ? 1 : -1));
      else if (act === "open") void this.openFile();
      else if (act === "text") void this.copyImageText().catch(error => this.status(error.message, "error"));
      else if (act === "text-close") this.element.querySelector(".oql-text").hidden = true;
    }));
  }

  /** The Files preview panel, reused as it is, with a read-only stand-in for the Files window it normally sits in. */
  previewHost(item) {
    const dir = item.path.slice(0, item.path.lastIndexOf("/")) || "/";
    const formatBytes = (bytes) => {
      if (!bytes) return "0 B";
      const i = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
      return `${parseFloat((bytes / 1024 ** i).toFixed(1))} ${["B", "KB", "MB", "GB", "TB"][i]}`;
    };
    return {
      currentTab: { readOnly: true, path: dir },
      currentPath: dir,
      previewWide: false,
      toggleWidePreview() {},
      browser: { formatBytes },
      // a folder's "open" in the preview opens it in Files
      navigateTo: (target) => void this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: target }).then(() => this.close())
    };
  }

  async show(index) {
    if (!this.items.length) return;
    this.index = (index + this.items.length) % this.items.length;
    const item = this.items[this.index];
    this.text = null;
    this.element.querySelector(".oql-name").textContent = item.name;
    this.element.querySelector(".oql-count").textContent = this.items.length > 1 ? `${this.index + 1} / ${this.items.length}` : "";
    this.element.querySelectorAll("[data-act=next],[data-act=previous]").forEach(b => { b.hidden = this.items.length < 2; });
    this.element.querySelector("[data-act=text]").hidden = !IMAGE.test(item.name);
    this.element.querySelector(".oql-text").hidden = true;
    this.status("");
    const host = this.element.querySelector(".oql-preview");
    if (!this.preview) {
      this.preview = new FilePreviewPanel({ app: this.previewHost(item), appClient: this.appClient, name: "quicklook-preview" });
      await this.preview.initialize();
      host.replaceChildren(this.preview.container);
    }
    this.preview.app = this.previewHost(item);
    await this.preview.previewFile(item);
  }

  async openFile() {
    const item = this.items[this.index];
    if (!item) return;
    await this.rpc(item.isDir ? "DesktopAppRegistryRpc.launchApp" : "DesktopAppRegistryRpc.openFile", item.isDir ? { id: "org.appmage.Files", filePath: item.path } : { filePath: item.path });
    this.close();
  }

  async copyImageText() {
    const item = this.items[this.index];
    if (!item || !IMAGE.test(item.name)) throw contractError("CONTROL_NOT_ACTIONABLE", "Quick Look is not showing an image");
    this.status(this.t("Reading text…"));
    const read = await this.rpc("OcrRpc.recognize", { path: item.path });
    if (read?.success !== true) throw contractError(read?.code || "OCR_FAILED", read?.error || this.t("Could not read text"));
    this.text = read;
    if (read.empty) {
      this.status(this.t("No text found"), "error");
      return { empty: true, lines: 0 };
    }
    const panel = this.element.querySelector(".oql-text");
    panel.querySelector(".oql-text-body").textContent = read.text;
    panel.hidden = false;
    const wrote = await this.rpc("ClipboardRpc.write", { text: read.text });
    if (wrote?.success === false || wrote?.ok === false) throw contractError("CLIPBOARD_FAILED", wrote?.error || this.t("Could not copy"));
    this.status(this.t("Text copied ({n} lines)").replace("{n}", String(read.lineCount)), "ok");
    return { copied: true, lines: read.lineCount, text: read.text };
  }

  status(text, tone = "") {
    const node = this.element?.querySelector(".oql-status");
    if (!node) return;
    node.textContent = text || "";
    node.dataset.tone = tone;
  }

  destroy() {
    this.deactivate();
    super.destroy();
  }

  static styles = `
  .container-quick-look{inset:0!important;inline-size:auto!important;block-size:auto!important;transform:none!important}
  .oql-backdrop{position:fixed;inset:0;display:grid;place-items:center;background:color-mix(in srgb,var(--os-scrim-color) 45%,transparent);backdrop-filter:blur(4px);pointer-events:auto;
    --fm-text:var(--os-text-primary);--fm-text-muted:var(--os-text-secondary);--fm-border:var(--os-border-color);--fm-primary:var(--os-accent);--fm-primary-hover:color-mix(in srgb,var(--os-accent) 85%,var(--os-text-primary))}
  .oql-card{inline-size:min(1100px,94vw);block-size:min(820px,90vh);display:grid;grid-template-rows:auto 1fr auto;border-radius:var(--os-card-radius);overflow:hidden;
    background:color-mix(in srgb,var(--os-surface-1) 94%,transparent);border:1px solid var(--os-border-color);box-shadow:0 28px 80px color-mix(in srgb,var(--os-shadow-color) 55%,transparent);color:var(--os-text-primary);
    animation:oql-in var(--os-motion-duration-base) var(--os-motion-easing-standard)}
  @keyframes oql-in{from{opacity:0;transform:scale(.96)}}
  .oql-head{display:flex;align-items:center;gap:6px;padding:8px 10px;border-block-end:1px solid var(--os-border-color)}
  .oql-title{flex:1;min-inline-size:0;display:flex;align-items:baseline;gap:10px;padding-inline:6px}
  .oql-name{font-size:var(--os-text-sm);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .oql-count{font-size:var(--os-text-xs);color:var(--os-text-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
  .oql-btn{border:0;border-radius:var(--os-button-radius);background:color-mix(in srgb,var(--os-text-primary) 7%,transparent);color:var(--os-text-primary);cursor:pointer;min-block-size:32px;padding-inline:12px;
    display:inline-flex;align-items:center;gap:6px;font-size:var(--os-text-xs);transition:background var(--os-motion-duration-fast),transform var(--os-motion-duration-fast)}
  .oql-btn.icon{padding:0;inline-size:32px;justify-content:center;background:transparent}
  .oql-btn:hover{background:color-mix(in srgb,var(--os-accent) 20%,transparent)}
  .oql-btn:active{transform:scale(.94)}
  .oql-btn:focus-visible{outline:2px solid var(--os-accent);outline-offset:2px}
  .oql-btn.primary{background:var(--os-accent);color:var(--os-on-color)}
  .oql-btn[hidden]{display:none}
  .oql-body{min-block-size:0;display:grid;grid-template-columns:1fr auto}
  .oql-preview{min-block-size:0;min-inline-size:0;display:grid}
  .oql-preview .ofm-preview{padding:0;gap:0}
  .oql-preview .ofm-preview-toolbar{display:none}
  .oql-preview .ofm-preview-content{border-radius:0;background:transparent}
  .oql-preview .ofm-preview-image{max-inline-size:96%;max-block-size:96%}
  .oql-text{inline-size:min(340px,38vw);border-inline-start:1px solid var(--os-border-color);display:grid;grid-template-rows:auto 1fr;min-block-size:0}
  .oql-text[hidden]{display:none}
  .oql-text-head{display:flex;align-items:center;justify-content:space-between;padding:6px 6px 6px 12px;font-size:var(--os-text-xs);color:var(--os-text-secondary)}
  .oql-text-body{margin:0;padding:10px 12px;overflow:auto;white-space:pre-wrap;font-size:var(--os-text-sm);user-select:text;font-family:inherit}
  .oql-status{font-size:var(--os-text-xs);color:var(--os-text-secondary);padding:4px 12px}
  .oql-status:empty{display:none}
  .oql-status[data-tone="ok"]{color:var(--os-success)}
  .oql-status[data-tone="error"]{color:var(--os-danger)}
  @media (max-width: 720px){.oql-body{grid-template-columns:1fr;grid-template-rows:1fr auto}.oql-text{inline-size:auto;max-block-size:40vh;border-inline-start:0;border-block-start:1px solid var(--os-border-color)}.oql-btn span{display:none}}
  .oql-card:focus{outline:none}
  @media (prefers-reduced-motion: reduce){.oql-card{animation:none}}
  `;
}
