// The viewer's choices survive a refresh ("switch to 1080p, it switches to 540p on refresh"):
// picture quality, sound mode and speed, remembered per link in this browser and put back once the preview loaded.
// A choice the current plan cannot honour (no 1080p media yet, no exact mix) is skipped, not forced. Storage injectable.
import { pageStorage } from "./PageStorage.js";
export const PREFS = Object.freeze(["quality", "audio", "rate"]);

export class PreviewPrefs {
  constructor({ key = "", storage = pageStorage() } = {}) {
    Object.assign(this, { storageKey: `studio-preview-prefs:${key}`, storage });
  }

  load() {
    try { const v = JSON.parse(this.storage?.getItem(this.storageKey) ?? "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
  }

  save(patch) {
    const next = { ...this.load() };
    for (const k of PREFS) if (patch[k] !== undefined) next[k] = patch[k];
    try { this.storage?.setItem(this.storageKey, JSON.stringify(next)); } catch { /* private mode: not remembered */ }
    return next;
  }

  /** Puts the remembered choices back through the page's own actions (the buttons' path). */
  async restore(actions, { qualities = [], exactAvailable = false } = {}) {
    const p = this.load(), done = [];
    if (p.quality && qualities.includes(p.quality)) { await actions.quality({ quality: p.quality }); done.push("quality"); }
    if (p.audio === "live" || (p.audio === "exact" && exactAvailable)) { await actions.audio({ mode: p.audio }); done.push("audio"); }
    if ([0.5, 1, 1.5, 2].includes(p.rate)) { await actions.rate({ rate: p.rate }); done.push("rate"); }
    return done;
  }
}
