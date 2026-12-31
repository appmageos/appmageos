// Pause on leaving the tab: when the preview's tab is hidden while it plays, playback pauses (no
// decoding, no audio, no fetches for a page nobody watches); coming back resumes it, only if it was playing when it
// paused. An option in the "more" menu, on by default, remembered in this browser. Framework-free; doc/storage injectable.
import { pageStorage } from "./PageStorage.js";
export const TAB_PAUSE_KEY = "studio-preview-tab-pause";

export class TabPause {
  constructor({ engine, doc = globalThis.document, storage = pageStorage(), onChange = () => {} }) {
    Object.assign(this, { engine, doc, storage, onChange, resume: false });
    this.handler = () => this.sync();
    doc?.addEventListener?.("visibilitychange", this.handler);
  }

  get enabled() {
    try { return this.storage?.getItem(TAB_PAUSE_KEY) !== "off"; } catch { return true; }
  }

  set(on) {
    try { this.storage?.setItem(TAB_PAUSE_KEY, on ? "on" : "off"); } catch { /* private mode: not remembered */ }
    if (!on) this.resume = false;
    this.onChange(this.enabled);
    return this.enabled;
  }

  sync() {
    if (this.doc.visibilityState === "hidden") {
      if (this.enabled && (this.engine.clock.playing || this.engine.starting)) { this.resume = true; this.engine.pause(); }
    } else if (this.resume) {
      this.resume = false;
      // the person paused or seeked elsewhere meanwhile (a key in another way): only a still-paused engine resumes
      if (!this.engine.clock.playing) this.engine.play();
    }
  }

  dispose() { this.doc?.removeEventListener?.("visibilitychange", this.handler); }
}
