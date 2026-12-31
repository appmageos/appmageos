import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk/component";
import { RecordingCamera } from "./RecordingCamera.js";

const STAY_MS = 6000;

/** Converting or trimming a long recording takes minutes; the server gives up after ten. */
const LONG_WORK_MS = 11 * 60 * 1000;

/**
 * The small passive card of the capture experience, hosted by the shared system overlay in its own
 * "ambient" lane, so a dock hover or a menu does not close it. It never grabs the keyboard and takes the pointer
 * only inside its own rectangle (`setRegion`), so the person keeps working while it shows. One component, four kinds
 * (request.props.kind):
 *
 * - "countdown"  { seconds }          3-2-1 in the middle of the screen before a timed screenshot or a recording.
 *                                     No pointer region: the whole screen stays usable during a timer.
 * - "frame"      { region, camera }   a thin frame just outside the recorded area (global logical coordinates), so
 *                                     the frame itself is never in the video; `camera` { name, corner } adds the
 *                                     camera's picture inside it, which stays until the recording ends.
 * - "screenshot" { path, pixel }      the floating thumbnail: Copy, Markup, Copy text, Show in Files, Delete.
 * - "recording"  { path, durationMs } the same for a finished recording: Open, Trim, GIF, WebM, Show in Files, Delete.
 *
 * The thumbnails sit where notification toasts do (the overlay's toast column, so they follow the panel's edge and
 * never cover a toast) and stay 6 s. Once the pointer has been on one it stays until it is dismissed: the close
 * button, Escape, or an action that finishes with it.
 */
export class CaptureCard extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.request = null;
    this.readViewportGeometry = config.readViewportGeometry || (() => ({ insets: { top: 0, bottom: 0, left: 0, right: 0 } }));
    this.readViewportScale = typeof config.readViewportScale === "function" ? config.readViewportScale : null;
    this.readOverlayOutput = typeof config.readOverlayOutput === "function" ? config.readOverlayOutput : null;
    this.requestClose = config.requestClose || (() => {});
    this.setRegion = config.setRegion || (() => {});
    // The overlay's toast column (OsSystemOverlay): thumbnails go there, so they sit with the notification
    // toasts and the toast region sync gives them their pointer region. Without one they float bottom right.
    this.toastSlot = config.toastSlot || null;
    this.setKeyboard = config.setKeyboard || (() => {});
    this.timers = new Set();
    this.hover = false;
    // Hovered once: the card waits for the person to dismiss it.
    this.pinned = false;
    this.busy = false;
  }

  async render() {
    this.applyStyles();
    this.element = this.el("div", "os-capture-card-host");
    this.content = this.el("div", "os-capture-card-content");
    this.element.appendChild(this.content);
    return this.element;
  }

  /** While true the overlay keeps this card's place on the screen, whatever card comes and goes. */
  showsCamera() { return Boolean(this.camera?.shown); }

  /** It ended: the card that is shown again (another monitor) must not open it a second time. */
  cameraEnded() {
    if (!this.request) return this.requestClose(null);
    if (this.request.props?.camera) this.request.props.camera = null;
  }

  /**
   * The overlay is on another monitor, whatever card it shows. The camera's picture belongs to the recorded one: anywhere
   * else nobody sees it and the video doesn't have it, so the camera goes off. A frame card decides for itself (showFrame).
   */
  overlayMoved() {
    if (this.showsCamera() && (!this.cameraOutput || this.readOverlayOutput?.() !== this.cameraOutput)) this.camera.end();
  }

  showCamera({ camera, cameraWasAway, region, origin, output }) {
    this.cameraOutput = output || null;
    this.camera ||= new RecordingCamera({ host: this.element, rpc: (...args) => this.rpc(...args), t: words => this.t(words), onEnd: () => this.cameraEnded() });
    const k = this.cssPerLogical(), from = origin || this.origin();
    const area = region ? { x: (region.x - from.x) * k, y: (region.y - from.y) * k, width: region.width * k, height: region.height * k }
      : { x: 0, y: 0, width: globalThis.innerWidth || 0, height: globalThis.innerHeight || 0 };
    void this.camera.show(camera, area, { during: cameraWasAway });
  }

  /** Where the thumbnail and message cards go: the toast column when the overlay has one. */
  thumbHost() {
    return this.toastSlot || this.content;
  }

  /** Clears whatever card is showing, in the toast column and in the full-screen host. */
  clearContent() {
    if (this.content) this.content.innerHTML = "";
    if (this.toastSlot) this.toastSlot.innerHTML = "";
  }

  /** Hover keeps the card, Escape closes it; the keyboard comes only when the card is clicked. */
  bindCard(card) {
    if (!card) return;
    card.tabIndex = -1;
    card.addEventListener("pointerenter", () => { this.hover = true; this.pinned = true; this.clearStay(); });
    card.addEventListener("pointerleave", () => { this.hover = false; this.scheduleStay(); });
    card.addEventListener("pointerdown", () => this.setKeyboard("on-demand"));
    card.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      this.close();
    });
  }

  origin() {
    const insets = this.readViewportGeometry()?.insets || {};
    return { x: Number(insets.left) || 0, y: Number(insets.top) || 0 };
  }

  activate(request) {
    if (!this.element || !request) return;
    const same = this.request?.requestId === request.requestId && this.request?.generation === request.generation;
    this.request = request;
    const props = request.props || {};
    if (same && props.kind === "countdown" && this.kind === "countdown") return this.setCount(props.seconds);
    this.kind = props.kind;
    this.clearTimers();
    this.hover = false;
    this.pinned = false;
    this.busy = false;
    this.clearContent();
    if (props.kind === "countdown") return this.showCountdown(props);
    if (props.kind === "frame") return this.showFrame(props);
    if (props.kind === "recording") this.camera?.end();   // what is shown when a recording has ended
    if (props.kind === "screenshot" || props.kind === "recording") return this.showThumbnail(props);
    if (props.kind === "message") return this.showMessage(props);
  }

  deactivate() {
    this.clearTimers();
    this.setRegion(null);
    this.setKeyboard("none");
    this.request = null;
    this.kind = null;
    this.hover = false;
    this.pinned = false;
    this.clearContent();
  }

  close() {
    const target = this.request ? { requestId: this.request.requestId, generation: this.request.generation } : null;
    this.requestClose(target);
  }

  later(fn, ms) {
    const id = setTimeout(() => { this.timers.delete(id); fn(); }, ms);
    this.timers.add(id);
    return id;
  }

  clearTimers() {
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    this.stayTimer = null;
  }

  clearStay() {
    if (this.stayTimer) clearTimeout(this.stayTimer);
    this.timers.delete(this.stayTimer);
    this.stayTimer = null;
  }

  scheduleStay() {
    this.clearStay();
    if (this.hover || this.pinned || this.busy || !["screenshot", "recording"].includes(this.kind)) return;
    this.stayTimer = this.later(() => this.close(), STAY_MS);
  }

  /** A short notice where the thumbnail would be, e.g. why a timed capture failed after the toolbar closed. */
  showMessage({ text = "", tone = "" }) {
    const host = this.thumbHost();
    host.innerHTML = `<div class="os-capture-card cc-thumb cc-message" role="alert" data-tone="${this.escape(tone)}"><i class="bi ${tone === "error" ? "bi-exclamation-triangle-fill" : "bi-info-circle-fill"}"></i><span>${this.escape(text)}</span><button type="button" class="cc-close" data-action="close" aria-label="${this.escape(this.t("Close"))}" title="${this.escape(this.t("Close"))}"><i class="bi bi-x-lg"></i></button></div>`;
    host.querySelector("[data-action=close]")?.addEventListener("click", event => { event.stopPropagation(); this.close(); });
    const card = host.querySelector(".cc-thumb");
    this.bindCard(card);
    this.placeThumbnail(card);
    requestAnimationFrame(() => card.classList.add("shown"));
    this.kind = "screenshot"; // same stay/hover rules as a thumbnail
    this.scheduleStay();
  }

  // ---- countdown -------------------------------------------------------------------------------------------------

  showCountdown({ seconds = 3 }) {
    this.setRegion(null);
    this.content.innerHTML = `<div class="os-capture-card cc-countdown" role="timer" aria-live="assertive"><span class="cc-count"></span></div>`;
    let left = Math.max(1, Math.round(Number(seconds) || 3));
    const tick = () => {
      if (this.kind !== "countdown") return;
      this.setCount(left);
      left -= 1;
      if (left > 0) this.later(tick, 1000);
    };
    tick();
  }

  setCount(n) {
    const node = this.element?.querySelector(".cc-count");
    if (!node) return;
    node.textContent = String(n);
    node.classList.remove("pop");
    void node.offsetWidth;
    node.classList.add("pop");
  }

  // ---- recording frame -------------------------------------------------------------------------------------------

  /** CSS pixels of this overlay per logical pixel (1.18 at 125%): the recorded region is in logical pixels. */
  cssPerLogical() {
    const fromHost = Number(this.readViewportScale?.()?.cssPerLogical);
    if (fromHost > 0 && fromHost <= 16) return fromHost;
    if (typeof window === "undefined") return 1;
    const insets = this.readViewportGeometry()?.insets || {};
    const logicalWidth = (Number(globalThis.screen?.width) || 0) - (Number(insets.left) || 0) - (Number(insets.right) || 0);
    const k = window.innerWidth > 0 && logicalWidth > 0 ? window.innerWidth / logicalWidth : 1;
    return k > 0 && k <= 16 && Math.abs(k - 1) > 0.01 ? k : 1;
  }

  /** The frame sits 3 px outside the recorded rectangle (logical px, converted to this page's CSS px with `k`):
   * visible to the person, never in the video. */
  static frameRect(region, origin, k = 1) {
    const gap = 3;
    return { x: (region.x - origin.x) * k - gap, y: (region.y - origin.y) * k - gap, width: region.width * k + gap * 2, height: region.height * k + gap * 2 };
  }

  /** `origin` is where the overlay's page starts in the layout, on monitor `output`: on another one there is no frame. */
  showFrame({ region, origin, output, frame = true, camera = null, cameraWasAway = false }) {
    this.setRegion(null);
    const here = this.readOverlayOutput?.() || null, elsewhere = Boolean(output && here && output !== here);
    // On another monitor nobody sees the picture and the video doesn't have it: the camera is off until the overlay is back.
    if (camera && elsewhere) { this.camera?.end(); Object.assign(this.request.props, { camera, cameraWasAway: true }); }
    else if (camera) this.showCamera({ camera, cameraWasAway, region, origin, output });
    if (camera === false) { this.camera?.end(); this.close(); return; }   // the recording did not begin
    if (!region || !frame || elsewhere) { this.content.innerHTML = ""; return; }
    const r = CaptureCard.frameRect(region, origin || this.origin(), this.cssPerLogical());
    this.content.innerHTML = `<div class="cc-frame" aria-hidden="true" style="left:${r.x}px;inset-block-start:${r.y}px;inline-size:${r.width}px;block-size:${r.height}px"></div>`;
  }

  // ---- thumbnails ------------------------------------------------------------------------------------------------

  static actionsFor(kind) {
    return kind === "recording"
      ? [["open", "bi-play-fill", "Open"], ["trim", "bi-scissors", "Trim"], ["gif", "bi-filetype-gif", "Save as GIF"], ["webm", "bi-film", "Save as WebM"], ["folder", "bi-folder2-open", "Show in Files"], ["delete", "bi-trash3", "Delete"]]
      : [["copy", "bi-clipboard", "Copy"], ["markup", "bi-pencil-square", "Markup"], ["text", "bi-fonts", "Copy text"], ["folder", "bi-folder2-open", "Show in Files"], ["delete", "bi-trash3", "Delete"]];
  }

  showThumbnail(props) {
    const src = `/api/files/stream?path=${encodeURIComponent(props.path || "")}`;
    const name = String(props.path || "").split("/").pop();
    const media = props.kind === "recording"
      ? `<video class="cc-media" src="${src}#t=0.1" muted preload="metadata" playsinline></video><span class="cc-badge">${this.escape(CaptureCard.duration(props.durationMs))}</span>`
      : `<img class="cc-media" src="${src}" alt="">`;
    const host = this.thumbHost();
    host.innerHTML = `
      <div class="os-capture-card cc-thumb" role="dialog" aria-label="${this.escape(this.t(props.kind === "recording" ? "Screen recording saved" : "Screenshot saved"))}">
        <button type="button" class="cc-close" data-action="close" aria-label="${this.escape(this.t("Close"))}" title="${this.escape(this.t("Close"))}"><i class="bi bi-x-lg"></i></button>
        <div class="cc-preview" data-action="${props.kind === "recording" ? "open" : "markup"}" title="${this.escape(name)}">${media}</div>
        <div class="cc-name" data-i18n-skip>${this.escape(name)}</div>
        <div class="cc-actions">${CaptureCard.actionsFor(props.kind).map(([id, icon, label]) =>
          `<button type="button" class="cc-btn${id === "delete" ? " danger" : ""}" data-action="${id}" title="${this.escape(this.t(label))}" aria-label="${this.escape(this.t(label))}"><i class="bi ${icon}"></i></button>`).join("")}</div>
        ${props.kind === "recording" ? `<div class="cc-trim" hidden>
          <label><span>${this.escape(this.t("Start"))}</span><input type="range" class="cc-start" min="0" max="1" step="0.1" value="0"></label>
          <label><span>${this.escape(this.t("End"))}</span><input type="range" class="cc-end" min="0" max="1" step="0.1" value="1"></label>
          <div class="cc-trim-row"><span class="cc-trim-range"></span><button type="button" class="cc-btn wide" data-action="trim-save">${this.escape(this.t("Save trimmed copy"))}</button></div>
        </div>` : ""}
        <div class="cc-status" role="status" aria-live="polite"></div>
      </div>`;
    host.querySelectorAll("[data-action]").forEach(node => node.addEventListener("click", event => {
      event.stopPropagation();
      void this.act(node.dataset.action);
    }));
    const card = host.querySelector(".cc-thumb");
    this.bindCard(card);
    const media$ = host.querySelector(".cc-media");
    const placeOnce = () => this.placeThumbnail(card);
    media$?.addEventListener(props.kind === "recording" ? "loadedmetadata" : "load", placeOnce, { once: true });
    this.placeThumbnail(card);
    requestAnimationFrame(() => card.classList.add("shown"));
    this.scheduleStay();
  }

  /**
   * In the toast column the toast region sync registers the card's pointer region (it re-measures as toasts come and
   * go and once the card's entry motion settles). Floating on its own, the card registers its layout box, measured
   * without the entry transform so the region is never a few pixels off the buttons.
   */
  placeThumbnail(card) {
    if (!card) return;
    if (this.toastSlot?.contains(card)) { this.setRegion(null); return; }
    requestAnimationFrame(() => {
      if (!card.isConnected) return;
      const r = CaptureCard.layoutRect(card);
      if (r.width > 0 && r.height > 0) this.setRegion(r);
    });
  }

  /**
   * The card's box as laid out, without the entry transform (it slides up and scales in). A fixed card has no
   * offsetParent, so offsetLeft/Top are viewport coordinates that ignore transforms (CSSOM View).
   */
  static layoutRect(card) {
    const r = card.getBoundingClientRect();
    const width = card.offsetWidth || r.width;
    const height = card.offsetHeight || r.height;
    const x = Number.isFinite(card.offsetLeft) && !card.offsetParent ? card.offsetLeft : r.left;
    const y = Number.isFinite(card.offsetTop) && !card.offsetParent ? card.offsetTop : r.top;
    return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(width), height: Math.ceil(height) };
  }

  card() {
    return this.thumbHost()?.querySelector(".cc-thumb") || null;
  }

  status(text, tone = "") {
    const node = this.thumbHost()?.querySelector(".cc-status");
    if (!node) return;
    node.textContent = text || "";
    node.dataset.tone = tone;
    this.placeThumbnail(this.card());
  }

  async act(action) {
    const props = this.request?.props || {};
    const path = props.path;
    if (!path || this.busy && action !== "close") return;
    // Work that ends after another capture's card took this place must not write on that card, nor close it.
    const mine = this.request, here = () => this.request === mine;
    const say = (text, tone) => { if (here()) this.status(text, tone); }, leave = () => { if (here()) this.close(); };
    const run = async (label, fn) => {
      this.busy = true;
      this.clearStay();
      this.status(label);
      try {
        await fn();
      } catch (error) {
        say(error?.message || this.t("That did not work"), "error");
      } finally {
        if (here()) { this.busy = false; this.scheduleStay(); }
      }
    };
    const refused = (result) => { if (result?.success === false || result?.ok === false) throw new Error(this.t("That did not work")); };
    const ok = (result, fallback) => {
      if (result && (result.success === true || result.ok === true)) return result;
      throw new Error(result?.error || fallback);
    };
    switch (action) {
      case "close": return this.close();
      case "copy":
        return run(this.t("Copying…"), async () => { ok(await this.rpc("ClipboardRpc.write", { imagePath: path }), this.t("Could not copy")); say(this.t("Copied"), "ok"); });
      case "text":
        return run(this.t("Reading text…"), async () => {
          const read = ok(await this.rpc("OcrRpc.recognize", { path }), this.t("Could not read text"));
          if (read.empty) return say(this.t("No text found"), "error");
          ok(await this.rpc("ClipboardRpc.write", { text: read.text }), this.t("Could not copy"));
          say(this.t("Text copied ({n} lines)").replace("{n}", String(read.lineCount)), "ok");
        });
      case "markup":
        return run("", async () => {
          ok(await this.rpc("DesktopWindowRpc.openTransientSurface", {
            component: "screenshot", lane: "interactive",
            behavior: { keyboard: "exclusive", dismissOnEscape: false, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
            props: { edit: path }
          }), this.t("Could not open the editor"));
          leave();
        });
      case "folder":
        return run("", async () => {
          refused(await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: path.slice(0, path.lastIndexOf("/")) }));
          leave();
        });
      case "open":
        return run("", async () => { refused(await this.rpc("DesktopAppRegistryRpc.openFile", { filePath: path })); leave(); });
      case "delete":
        return run(this.t("Deleting…"), async () => { ok(await this.rpc("CaptureRpc.deleteCapture", { path }), this.t("Could not delete")); leave(); });
      case "gif":
      case "webm":
        return run(action === "gif" ? this.t("Making a GIF…") : this.t("Making a WebM…"), async () => {
          const made = ok(await this.rpc("CaptureRpc.convertRecording", { path, format: action }, { timeoutMs: LONG_WORK_MS }), this.t("Could not convert"));
          say(this.t(action === "gif" ? "Saved {name} (at most the first 30 seconds)" : "Saved {name}").replace("{name}", made.filepath.split("/").pop()), "ok");
        });
      case "trim": return this.openTrim();
      case "trim-save": {
        const start = Number(this.thumbHost().querySelector(".cc-start")?.value || 0);
        const end = Number(this.thumbHost().querySelector(".cc-end")?.value || 0);
        return run(this.t("Trimming…"), async () => {
          const made = ok(await this.rpc("CaptureRpc.trimRecording", { path, startSeconds: start, endSeconds: end }, { timeoutMs: LONG_WORK_MS }), this.t("Could not trim"));
          say(this.t("Saved {name}").replace("{name}", made.filepath.split("/").pop()), "ok");
        });
      }
      default: return undefined;
    }
  }

  /** Trim with two sliders and a live preview of the frame under each: pointer only (the card has no keyboard). */
  openTrim() {
    const panel = this.thumbHost().querySelector(".cc-trim");
    const video = this.thumbHost().querySelector("video.cc-media");
    if (!panel || !video) return;
    panel.hidden = !panel.hidden;
    const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Math.max(1, (Number(this.request?.props?.durationMs) || 1000) / 1000);
    const start = panel.querySelector(".cc-start");
    const end = panel.querySelector(".cc-end");
    const label = panel.querySelector(".cc-trim-range");
    for (const input of [start, end]) input.max = String(Math.round(total * 10) / 10);
    if (Number(end.value) <= 1) end.value = end.max;
    const sync = (moved) => {
      if (Number(start.value) >= Number(end.value) - 0.2) {
        if (moved === start) start.value = String(Math.max(0, Number(end.value) - 0.2));
        else end.value = String(Math.min(total, Number(start.value) + 0.2));
      }
      label.textContent = `${CaptureCard.duration(Number(start.value) * 1000)} – ${CaptureCard.duration(Number(end.value) * 1000)}`;
      try { video.currentTime = Number(moved.value); } catch {}
    };
    start.oninput = () => sync(start);
    end.oninput = () => sync(end);
    sync(end);
    this.clearStay();
    this.placeThumbnail(this.card());
  }

  static duration(ms) {
    const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }

  escape(value) { return escapeHtml(value); }

  destroy() {
    this.clearTimers();
    this.setRegion(null);
    this.setKeyboard("none");
    this.camera?.end();
    this.clearContent();
    super.destroy();
  }

  static styles = `${RecordingCamera.styles}
  .container-capture-card{inset:0!important;inline-size:auto!important;block-size:auto!important;transform:none!important;opacity:1!important;visibility:visible!important;pointer-events:none;z-index:20600}
  .os-capture-card-host{position:fixed;inset:0;pointer-events:none}
  .os-capture-card{pointer-events:auto;color:var(--os-text-primary);font-family:inherit}
  .cc-countdown{position:fixed;left:50%;inset-block-start:50%;transform:translate(-50%,-50%);inline-size:132px;block-size:132px;border-radius:50%;display:grid;place-items:center;
    background:color-mix(in srgb,var(--os-surface-1) 72%,transparent);backdrop-filter:blur(18px);border:1px solid var(--os-border-color);box-shadow:var(--os-shadow-xl);pointer-events:none}
  .cc-count{font-size:calc(var(--os-text-base) * 4.2);font-weight:700;font-variant-numeric:tabular-nums;color:var(--os-text-primary)}
  .cc-count.pop{animation:cc-pop .9s var(--os-motion-easing-standard)}
  @keyframes cc-pop{0%{transform:scale(1.35);opacity:0}25%{transform:scale(1);opacity:1}85%{opacity:1}100%{opacity:.35}}
  .cc-frame{position:fixed;box-sizing:border-box;border:2px dashed var(--os-danger);border-radius:2px;pointer-events:none;box-shadow:0 0 0 1px color-mix(in srgb,var(--os-surface-1) 60%,transparent)}
  .cc-thumb{position:fixed;inset-inline-end:16px;inset-block-end:16px;inline-size:min(300px,calc(100vw - 32px));padding:10px;box-sizing:border-box;pointer-events:auto;border-radius:var(--os-card-radius);
    background:color-mix(in srgb,var(--os-surface-1) 92%,transparent);backdrop-filter:blur(22px);border:1px solid var(--os-border-color);
    box-shadow:var(--os-shadow-xl);display:grid;gap:8px;
    opacity:0;transform:translateY(12px) scale(.97);transition:opacity var(--os-motion-duration-base) var(--os-motion-easing-standard),transform var(--os-motion-duration-base) var(--os-motion-easing-standard)}
  .cc-thumb.shown{opacity:1;transform:none}
  .cc-thumb:focus{outline:none}
  .os-capture-card-slot .cc-thumb{position:relative;inset:auto;inline-size:100%}
  .cc-preview{position:relative;border-radius:var(--os-radius-sm);overflow:hidden;cursor:pointer;background:color-mix(in srgb,var(--os-scrim-color) 25%,transparent);display:grid;place-items:center;max-block-size:180px}
  .cc-preview:hover .cc-media{transform:scale(1.02)}
  .cc-media{display:block;max-inline-size:100%;max-block-size:180px;object-fit:contain;transition:transform var(--os-motion-duration-base) var(--os-motion-easing-standard)}
  .cc-badge{position:absolute;inset-inline-end:6px;inset-block-end:6px;padding:2px 6px;border-radius:var(--os-radius-pill);font-size:var(--os-text-2xs);background:color-mix(in srgb,var(--os-scrim-color) 70%,transparent);color:var(--os-on-color);font-variant-numeric:tabular-nums}
  .cc-name{font-size:var(--os-text-2xs);color:var(--os-text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .cc-actions{display:flex;gap:4px;justify-content:space-between}
  .cc-btn{flex:1;min-block-size:var(--os-button-height);border:0;border-radius:var(--os-button-radius);background:color-mix(in srgb,var(--os-text-primary) 7%,transparent);color:var(--os-text-primary);cursor:pointer;display:grid;place-items:center;font-size:var(--os-button-size);
    transition:background var(--os-motion-duration-fast),transform var(--os-motion-duration-fast)}
  .cc-btn:hover{background:color-mix(in srgb,var(--os-accent) 22%,transparent)}
  .cc-btn:active{transform:scale(.94)}
  .cc-btn:focus-visible,.cc-close:focus-visible{outline:2px solid var(--os-accent);outline-offset:2px}
  .cc-btn.danger:hover{background:color-mix(in srgb,var(--os-danger) 25%,transparent);color:var(--os-danger)}
  .cc-btn.wide{flex:0 0 auto;padding-inline:10px;font-size:var(--os-text-xs)}
  .cc-close{position:absolute;inset-inline-end:6px;inset-block-start:6px;inline-size:28px;block-size:28px;border-radius:50%;border:1px solid var(--os-border-color);background:color-mix(in srgb,var(--os-surface-2) 92%,transparent);color:var(--os-text-primary);cursor:pointer;display:grid;place-items:center;font-size:var(--os-text-2xs);z-index:1;
    transition:background var(--os-motion-duration-fast),transform var(--os-motion-duration-fast)}
  .cc-close:hover{background:var(--os-surface-3)}
  .cc-close:active{transform:scale(.92)}
  .cc-message .cc-close{position:static;flex:0 0 auto;margin-inline-start:auto}
  .cc-message{display:flex;align-items:center;gap:10px;font-size:var(--os-text-sm)}
  .cc-message[data-tone="error"] i.bi-exclamation-triangle-fill{color:var(--os-danger)}
  .cc-status{font-size:var(--os-text-xs);color:var(--os-text-secondary);min-block-size:0}
  .cc-status:empty{display:none}
  .cc-status[data-tone="ok"]{color:var(--os-success)}
  .cc-status[data-tone="error"]{color:var(--os-danger)}
  .cc-trim{display:grid;gap:6px;font-size:var(--os-text-xs)}
  .cc-trim[hidden]{display:none}
  .cc-trim label{display:grid;grid-template-columns:44px 1fr;align-items:center;gap:6px;color:var(--os-text-secondary)}
  .cc-trim input{accent-color:var(--os-accent);inline-size:100%}
  .cc-trim-row{display:flex;justify-content:space-between;align-items:center;gap:8px;font-variant-numeric:tabular-nums}
  @media (prefers-reduced-motion: reduce){.cc-thumb,.cc-media,.cc-count.pop{transition:none;animation:none}}
  `;
}
