// What every preview host wires around its PreviewEngine and PreviewChrome, once, for the link page (PreviewPage.js)
// and Studio's own preview pane (OsStudioApp.js) alike ("part of the Studio app and not just the
// preview page, since they share common code"):
// - following the document (PlanFollower): each newer revision applied in place at once, playing or paused, keeping
//   the playhead, play state and unchanged files; a toast naming the scenes that changed; another format (the
//   stage's size) or a failed swap goes through the host's reload instead;
// - a newer edit that failed: the chrome's corner dot with the reason, cleared once a later revision compiles;
// - pausing while hidden (TabPause: a hidden tab, or a hidden or minimised Studio window), a "more" menu option;
// - the viewer's quality, sound and speed remembered per key (PreviewPrefs) and put back through the host's own
//   actions (the buttons' path; in Studio its app commands).
// The host keeps what is its own: its actions, keys, reload and what else follows a new revision (onApplied).
// Framework-free; fetch, EventSource, timers, document and storage are injectable for tests.
import { pageStorage } from "./PageStorage.js";
import { PlanFollower, updateNote } from "./PlanFollower.js";
import { TabPause } from "./TabPause.js";
import { PreviewPrefs } from "./PreviewPrefs.js";
import { describePlanError } from "./PreviewEngine.js";

/** The corner dot's text: the reason in plain words, then up to five more problems. */
export function planErrorText(error, revision) {
  if (!error) return null;
  return `${describePlanError(error, revision)}${error.problems?.length > 1 ? `\n${error.problems.slice(1, 6).join("\n")}` : ""}`;
}

export class PreviewHost {
  /**
   * @param {object} o
   * @param {object} o.engine     the PreviewEngine (loaded before start)
   * @param {object} o.chrome     its PreviewChrome
   * @param {string} o.base       the preview link's folder (plan.json and events live there)
   * @param {string} o.prefsKey   where the viewer's choices are kept (the link page: its path; Studio: the project)
   * @param {(t: number) => any} o.reload   show a revision that cannot be swapped in place, at t
   * @param {(r: object, before: object) => any} [o.onApplied]  the host's own follow-up after a swap
   * @param {(text: string|null, error: object|null) => void} [o.onError]  the host's own record of the error
   */
  constructor({ engine, chrome, base, prefsKey, reload, onApplied = () => {}, onError = () => {}, log = null,
    doc = globalThis.document, storage = pageStorage(), fetch, EventSource, timers, location = globalThis.location }) {
    Object.assign(this, { engine, chrome, reload, onApplied, onError, log });
    const at = new URL(base, location?.href);
    this.planUrl = new URL("plan.json", at).href;
    this.eventsUrl = new URL("events", at).href;
    this.followerOptions = { ...(fetch ? { fetch } : {}), ...(EventSource !== undefined ? { EventSource } : {}), ...(timers ? { timers } : {}) };
    this.prefs = new PreviewPrefs({ key: prefsKey, storage });
    this.tabPause = new TabPause({ engine, doc, storage, onChange: on => chrome.setStatus({ tabPause: on }) });
    chrome.setStatus({ tabPause: this.tabPause.enabled });
    this.follower = null;
    this.errorText = null;
  }

  /**
   * Follow the document from the loaded plan, and put the viewer's choices back through `actions`
   * ({quality, audio, rate}, each taking the same input as the chrome's act). Resolves with the choices restored.
   */
  start(actions) {
    const engine = this.engine;
    this.follower = new PlanFollower({ planUrl: this.planUrl, eventsUrl: this.eventsUrl, apply: next => this.apply(next),
      onError: error => this.showError(error), log: this.log, ...this.followerOptions });
    this.follower.start(engine.manifest);
    return this.prefs.restore(actions, { qualities: ["540p", ...Object.keys(engine.manifest?.qualities ?? {})], exactAvailable: Boolean(engine.exactAvailable) })
      .catch(err => { this.log?.warn?.(`Restoring the viewer's choices failed: ${err.message}`); return []; });
  }

  /**
   * The picture this viewer chose last time (or null), read before the engine loads: engine.load({quality}) then
   * preloads that quality from the start, instead of 540p first and 1080p only once restore() switches.
   */
  static rememberedQuality(prefsKey, storage = pageStorage()) {
    const q = new PreviewPrefs({ key: prefsKey, storage }).load().quality;
    return q === "1080p" || q === "540p" ? q : null;
  }

  /** A viewer's choice (quality, audio, rate) to put back next time. */
  remember(patch) { return this.prefs.save(patch); }

  /** Pause while hidden on or off (remembered); the chrome's menu follows. */
  setTabPause(on) { return this.tabPause.set(on); }

  /** Look for a newer revision now (the follower also does by itself). */
  check() { return this.follower?.check() ?? Promise.resolve(null); }

  /** A newer revision, applied in place, playing or not. Another format (the stage's size) reloads, at the same time. */
  async apply(next) {
    const { engine, chrome } = this;
    const before = engine.manifest;
    const t = engine.clock.time();
    if (next.plan.format.id !== before.plan.format.id) { this.reloadAt(t); return null; }
    // the files the new revision plays near the playhead come in first, while this one keeps playing; the switch is
    // then one step (files whose ids did not change are in already). Not in after 20 s: it switches anyway, and the
    // preview waits cleanly where a file is missing, saying "Loading the update"
    let prepared = { ready: true, ms: 0, missing: 0 };
    if (engine.prepareFor) {
      const slow = setTimeout(() => chrome.toast("Update coming · loading its files"), 1500);
      try { prepared = await engine.prepareFor(next); } catch (err) { this.log?.warn?.(`Preparing the update failed: ${err.message}`); } finally { clearTimeout(slow); }
    }
    let r;
    try { r = await engine.swapPlan(next, { late: !prepared.ready }); } catch (err) { this.log?.warn?.(`Applying the update failed, reloading: ${err.message}`); this.reloadAt(t); return null; }
    r = { ...r, prepared };
    chrome.range = engine.range;  // the scrubber, marks and strip follow a new length
    chrome.renderScenes();        // scene times may move
    chrome.update(engine.state());
    await this.onApplied(r, before);
    this.showError(this.follower?.error ?? null); // the wording depends on the revision shown
    chrome.toast(prepared.ready ? updateNote(before, engine.manifest) : `${updateNote(before, engine.manifest)} · still loading`);
    return r;
  }

  reloadAt(t) {
    // not awaited: the host's reload may replace this host (and its follower) altogether
    Promise.resolve().then(() => this.reload(t)).catch(err => this.log?.warn?.(`Reloading the preview failed: ${err.message}`));
  }

  /** A newer edit that failed keeps the last good plan: the chrome's corner dot, gone once a later one compiles. */
  showError(error) {
    const text = planErrorText(error, this.engine.manifest?.revision);
    this.errorText = text;
    this.chrome.setStatus({ error: text });
    this.onError(text, error ?? null);
  }

  state() {
    const f = this.follower?.state() ?? { mode: "poll", applied: 0, waiting: false };
    return { mode: f.mode, applied: f.applied, waiting: f.waiting, pauseWhenHidden: this.tabPause.enabled };
  }

  stop() {
    this.follower?.stop();
    this.tabPause.dispose();
  }
}
