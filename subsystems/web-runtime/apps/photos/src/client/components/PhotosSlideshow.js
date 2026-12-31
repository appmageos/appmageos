// The slideshow of Photos: one picture after another over the whole screen. Behaviour: docs/usage.md, "Slideshow".
// It shows the saved files and touches neither the tabs nor the files.
import { contractError, fieldOwnsKey } from "@appmage/app-sdk";
import { typeOfName } from "../PhotoFormats.js";

export const SLIDESHOW_STYLES = `
  .photos-show{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:#000;color:#fff;outline:0;cursor:none}
  .photos-show[hidden]{display:none}.photos-show[data-active="true"]{cursor:default}
  .photos-show img{position:absolute;inset:0;inline-size:100%;block-size:100%;object-fit:contain;animation:photos-show-in var(--os-motion-duration-slow) ease-out}
  @keyframes photos-show-in{from{opacity:0}to{opacity:1}}
  .photos-show-bar{position:absolute;inset-block-end:24px;inset-inline:0;margin-inline:auto;inline-size:fit-content;max-inline-size:calc(100% - 24px);padding:8px 12px;display:flex;align-items:center;gap:8px;border-radius:var(--os-radius-pill);background:rgba(20,22,27,.78);opacity:0;transition:opacity var(--os-motion-duration-base,.2s)}
  .photos-show[data-active="true"] .photos-show-bar,.photos-show-bar:focus-within{opacity:1}
  .photos-show-bar .photos-icon-button{color:#fff;border-color:rgba(255,255,255,.3)}.photos-show-place{min-inline-size:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.8rem;font-variant-numeric:tabular-nums}
  @media(prefers-reduced-motion:reduce){.photos-show img{animation:none}.photos-show-bar{transition:none}}
`;
export const SECONDS = 5;

export class PhotosSlideshow {
  /** read(filePath) gives the file's bytes. */
  constructor(app, read) {
    Object.assign(this, { app, read, listeners: new Set(), running: false, paused: false, pictures: [], index: 0, seconds: SECONDS });
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of this.listeners) listener(); }
  state() { return { running: this.running, paused: this.paused, seconds: this.seconds, filePath: this.running ? this.pictures[this.index] : null, position: this.running ? this.index + 1 : 0, total: this.pictures.length }; }

  build(host) {
    const { app } = this;
    this.root = app.el("section", "photos-show");
    this.root.hidden = true;
    this.root.tabIndex = -1;
    this.root.setAttribute("role", "dialog");
    this.root.setAttribute("aria-label", app.t("Slideshow"));
    this.frame = app.el("div");
    const icon = (name, picture, run) => app.named(app.button("photos-icon-button", `<i class="bi bi-${picture}"></i>`, run), name);
    const [back, on] = app.rightToLeft ? ["right", "left"] : ["left", "right"];
    this.place = app.el("span", "photos-show-place");
    this.pauseButton = icon("Pause", "pause-fill", () => this.pause(!this.paused));
    const bar = app.el("div", "photos-show-bar");
    bar.append(icon("Previous picture", `chevron-${back}`, () => this.step(-1)), this.pauseButton, icon("Next picture", `chevron-${on}`, () => this.step(1)), this.place, icon("End slideshow", "x-lg", () => this.stop()));
    this.root.append(this.frame, bar);
    this.root.addEventListener("keydown", (event) => this.key(event));
    this.root.addEventListener("pointermove", () => this.wake());
    host.append(this.root);
    // Escape in full screen belongs to the browser: it only says that the full screen has ended.
    this._onScreen = () => { if (this._full && !this.doc.fullscreenElement) this.stop(); };
    this.doc = globalThis.document;
    this.doc.addEventListener("fullscreenchange", this._onScreen);
  }

  async start({ pictures, from, seconds = SECONDS }) {
    if (!pictures.length) throw contractError("TARGET_NOT_FOUND", "There are no pictures to show");
    Object.assign(this, { pictures, index: Math.max(0, pictures.indexOf(from)), seconds, running: true, paused: false, _to: null });
    this.root.hidden = false;
    this.root.focus?.();
    this.wake();
    // Refused without a click or a key: then it fills the window.
    try { await this.root.requestFullscreen?.(); this._full = Boolean(this.doc.fullscreenElement); } catch (error) { this.log.debug("No full screen", { message: error?.message }); }
    if (!(await this._show(this.index, 1))) throw contractError("DOCUMENT_READ_FAILED", "None of the pictures could be shown");
    return this.state();
  }

  /** The next picture that can be read, from `index` on in the direction `by`. False when there is none. */
  async _show(index, by) {
    const run = (this._run = {}), total = this.pictures.length;
    clearTimeout(this._timer);
    for (let tried = 0; tried < total; tried += 1) {
      const at = (((index + by * tried) % total) + total) % total;
      const image = await this._load(this.pictures[at]);
      if (this._run !== run || !this.running) { this._drop(image); return true; } // a newer step, or the end
      if (!image) continue;
      const before = this.image;
      this.image = image;
      this.index = at;
      this._to = null;
      this.frame.replaceChildren(image);
      this._drop(before);
      this._label();
      this._wait();
      this.notify();
      return true;
    }
    this.stop();
    return false;
  }

  async _load(filePath) {
    let address;
    try {
      address = URL.createObjectURL(new Blob([await this.read(filePath)], { type: typeOfName(filePath) }));
      const image = Object.assign(this.app.el("img"), { alt: filePath.split("/").at(-1), src: address });
      await image.decode();
      return image;
    } catch (error) {
      this.log.warn("A picture was passed over in the slideshow", { code: error?.code, message: error?.message });
      if (address) URL.revokeObjectURL(address);
      return null;
    }
  }

  _drop(image) { if (image?.src) URL.revokeObjectURL(image.src); }

  _label() {
    const { app } = this;
    this.place.textContent = `${this.image?.alt || ""} · ${app.t("{index} of {total}", { index: this.index + 1, total: this.pictures.length })}`;
    this.pauseButton.innerHTML = `<i class="bi bi-${this.paused ? "play-fill" : "pause-fill"}"></i>`;
    app.named(this.pauseButton, this.paused ? "Play" : "Pause");
  }

  _wait() {
    clearTimeout(this._timer);
    if (this.running && !this.paused) this._timer = setTimeout(() => this.step(1).catch((error) => this.log.warn("The slideshow stopped", { code: error?.code })), this.seconds * 1000);
  }

  async step(by) {
    if (!this.running) throw contractError("CONTROL_NOT_ACTIONABLE", "No slideshow is running");
    // Asked again while a picture is being read, the steps add up.
    this._to = (this._to ?? this.index) + by;
    if (!(await this._show(this._to, by))) this.app.appClient?.notifier?.toast?.(this.app.t("The pictures could not be shown."), { type: "warning" });
    return this.state();
  }

  pause(paused) {
    if (!this.running) throw contractError("CONTROL_NOT_ACTIONABLE", "No slideshow is running");
    this.paused = paused;
    this._label();
    this._wait();
    this.notify();
    return this.state();
  }

  stop() {
    if (!this.running) return this.state();
    Object.assign(this, { running: false, paused: false, _run: null });
    clearTimeout(this._timer);
    clearTimeout(this._sleep);
    this.root.hidden = true;
    this.frame.replaceChildren();
    this._drop(this.image);
    this.image = null;
    if (this._full) { this._full = false; Promise.resolve(this.doc.exitFullscreen?.()).catch(() => {}); }
    this.notify();
    this.app.afterSlideshow(this.pictures[this.index]);
    return this.state();
  }

  /** The buttons and the pointer are there while it moves. */
  wake() {
    this.root.dataset.active = "true";
    clearTimeout(this._sleep);
    this._sleep = setTimeout(() => { this.root.dataset.active = "false"; }, 2500);
  }

  key(event) {
    if (fieldOwnsKey(event)) return;
    event.stopPropagation(); // nothing below may take a key now
    const on = this.app.rightToLeft ? -1 : 1, onButton = event.target !== this.root;
    const step = (by) => () => void this.step(by);
    const run = { ArrowRight: step(on), ArrowLeft: step(-on), PageDown: step(1), PageUp: step(-1), Escape: () => this.stop(), ...(onButton ? {} : { " ": () => this.pause(!this.paused) }) }[event.key];
    if (!run || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    run();
  }

  destroy() {
    this.doc?.removeEventListener?.("fullscreenchange", this._onScreen);
    this.running = false;
    clearTimeout(this._timer);
    clearTimeout(this._sleep);
    this._drop(this.image);
    this.listeners.clear();
  }
}
