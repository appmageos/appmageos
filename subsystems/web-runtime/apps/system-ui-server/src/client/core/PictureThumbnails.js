// PictureThumbnails -- puts small previews of pictures and videos into a grid or list of files. Shared by
// Files and Photos; exported by the app SDK. Rules: project/docs/architecture/specs/picture-previews.md.
//
//   this.previews = new PictureThumbnails({ rpc: (name, input) => this.rpc(name, input), root: scroller });
//   this.previews.clear();               // before the grid is built anew
//   this.previews.watch(holder, item);   // item: { path, name, mtime, size }; the holder shows the ordinary icon
//   this.previews.forget(path);          // the file changed
//   this.previews.destroy();
//
// Only what is on screen is asked for. When the preview is there, the holder gets an <img class="os-file-preview">
// and data-preview="true"; the app's styles hide the icon then. Without a preview nothing changes.
import { previewKind } from "./FileTypes.js";

const KEPT = 600;
const PASSING = new Set(["busy", "ended", "time", "unavailable", "RPC_TIMEOUT"]); // may be another answer later; the last one is this page giving up first
const MOST_TRIES = 4;

export class PictureThumbnails {
  constructor({ rpc, root = null, atOnce = 4, pauseMs = 60, againMs = 65_000, Observer = globalThis.IntersectionObserver }) {
    Object.assign(this, { rpc, atOnce, pauseMs, againMs });
    this.kept = new Map();     // key -> data: address, or null for a file that has no preview
    this.holders = new Map();  // holder -> item, still without a preview
    this.waiting = new Set();  // holders on screen, in the order they came
    this.later = new Map();    // holder -> how often it was asked for in vain, while the computer was busy
    this.running = 0;
    this.observer = Observer ? new Observer((entries) => this._seen(entries), { root, rootMargin: "200px 0px" }) : null;
  }

  _key(item) { return `${item.path}\0${item.mtime}\0${item.size}`; }

  watch(holder, item) {
    if (!this.observer || !previewKind(item.name || item.path)) return;
    const known = this.kept.get(this._key(item));
    if (known) return this._place(holder, known); // shown before: it can be
    if (known === null) return;
    this.holders.set(holder, item);
    this.observer.observe(holder);
  }

  _seen(entries) {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) this.waiting.delete(target);
      else if (this.holders.has(target)) this.waiting.add(target);
    }
    // A short pause, so that what only flies by is never asked for.
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._ask(), this.pauseMs);
  }

  _ask() {
    while (this.running < this.atOnce && this.waiting.size) {
      const [holder] = this.waiting, item = this.holders.get(holder);
      this.waiting.delete(holder);
      if (item) void this._load(holder, item);
    }
  }

  async _load(holder, item) {
    this.running += 1;
    const key = this._key(item);
    try {
      let picture = this.kept.get(key);
      if (picture === undefined) {
        const answer = await this.rpc("ThumbnailRpc.get", { filePath: item.path }).catch((error) => ({ picture: null, reason: error?.code || "failed" }));
        picture = answer?.picture || null;
        if (this.destroyed) return;
        if (picture || !PASSING.has(answer?.reason)) this._keep(key, picture);
      }
      if (this.holders.get(holder) !== item) return; // the grid was built anew
      if (!picture && this.kept.get(key) !== null && this._askLater(holder)) return;
      this._release(holder);
      if (picture) await this._put(holder, picture);
    } finally {
      this.running -= 1;
      if (!this.destroyed) this._ask();
    }
  }

  /** The computer was too busy: asked again after a while, if it is on screen then. */
  _askLater(holder) {
    const tries = (this.later.get(holder) || 0) + 1;
    this.later.set(holder, tries);
    if (tries >= MOST_TRIES) return false;
    this._again ||= setTimeout(() => {
      this._again = null;
      for (const known of this.later.keys()) if (this.holders.has(known)) { this.observer.unobserve(known); this.observer.observe(known); } // it tells anew what is on screen
    }, this.againMs);
    return true;
  }

  _keep(key, picture) {
    this.kept.delete(key);
    this.kept.set(key, picture);
    if (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value);
  }

  /** The icon stays until the picture can really be shown. */
  async _put(holder, picture) {
    const image = this._image(picture);
    try { await image.decode?.(); } catch { return; }
    this._place(holder, picture, image);
  }

  _image(picture) { return Object.assign(document.createElement("img"), { className: "os-file-preview", alt: "", draggable: false, src: picture }); }

  _place(holder, picture, image = this._image(picture)) {
    holder.append(image);
    holder.dataset.preview = "true";
  }

  _release(holder) { this.holders.delete(holder); this.waiting.delete(holder); this.later.delete(holder); this.observer?.unobserve(holder); }

  forget(path) { for (const key of this.kept.keys()) if (key.startsWith(`${path}\0`)) this.kept.delete(key); }

  clear() {
    clearTimeout(this._timer);
    clearTimeout(this._again); this._again = null;
    this.later.clear();
    this.observer?.disconnect();
    this.holders.clear();
    this.waiting.clear();
  }

  destroy() { this.destroyed = true; this.clear(); this.kept.clear(); }
}
