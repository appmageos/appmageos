// WindowLayout -- work-along (design §2a): the Assistant places itself and the app it is
// working in so the user can watch the changes and keep working. Named layouts, never raw pixels;
// a window the user moves is theirs again; "restore" puts back everything it moved.

import { glideSteps } from "./anchors.js";

export const ASSISTANT_APP_ID = "org.appmage.Agent";
export const LAYOUTS = Object.freeze(["side-by-side", "app-focus", "split", "restore"]);
const GAP = 8;
const SIDE_SHARE = 0.3;
const SIDE_MIN = 340;
const MOVED_BY_USER_PX = 8;

const fail = (message, code) => Object.assign(new Error(message), { code });

export class WindowLayout {
  /**
   * @param {{ compositor: () => Promise<object>, emit?: Function, log?: object, glideSteps?: number, sleep?: Function }} options
   * For app-focus the Assistant's window steps aside by minimizing (wm-actions/set-minimized): it has
   * no mini window any more; its compact surface is the voice overlay.
   */
  constructor({ compositor, emit = () => {}, log = null, glideSteps = 6, reducedMotion = async () => false, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.compositor = compositor;
    this.emit = emit;
    this.log = log;
    this.glideSteps = Math.max(1, glideSteps);
    this.reducedMotion = reducedMotion;
    this.sleep = sleep;
    this.byThread = new Map(); // threadId -> { saved: Map(viewId -> {appId, geom}), placed: Map(viewId -> geom), userMoved: Set, assistantAside: viewId|null }
  }

  _state(threadId) {
    let s = this.byThread.get(threadId);
    if (!s) this.byThread.set(threadId, (s = { saved: new Map(), placed: new Map(), userMoved: new Set(), assistantAside: null }));
    return s;
  }

  _find(views, appId) {
    const matches = views.filter((v) => typeof v.title === "string" && v.title.endsWith(`AppMageOS - ${appId}`));
    if (!matches.length) throw fail(`${appId} is not open.`, "WINDOW_NOT_FOUND");
    return matches.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
  }

  async _geom(c, id) {
    const g = await c.call("appmage/set-view-geometry", { id, query: true });
    if (!g || g.error) throw fail("The window could not be read.", "WINDOW_NOT_FOUND");
    return g;
  }

  /** Whether the user moved or resized a window since we placed it (then it is theirs). */
  _movedByUser(state, id, now) {
    const placed = state.placed.get(id);
    if (!placed) return false;
    return ["x", "y", "width", "height"].some((k) => Math.abs((now[k] ?? 0) - (placed[k] ?? 0)) > MOVED_BY_USER_PX);
  }

  async _glide(c, id, from, to) {
    // Settings > Appearance > Reduce Motion: jump instead of gliding.
    const steps = glideSteps(from, to, (await this.reducedMotion().catch(() => false)) ? 1 : this.glideSteps);
    for (let i = 0; i < steps.length; i++) {
      await c.call("appmage/set-view-geometry", { id, ...steps[i] });
      if (i < steps.length - 1) await this.sleep(30);
    }
  }

  async _setMinimized(c, id, minimized) {
    await c.call("wm-actions/set-minimized", { view_id: id, state: minimized })
      .catch((error) => this.log?.warn?.("WindowLayout: minimize failed", { id, minimized, error: error?.message }));
  }

  /** Moves one window, unless the user has taken it over. Returns false when left alone. */
  async _place(c, state, view, appId, rect) {
    const id = Number(view.id);
    const now = await this._geom(c, id);
    if (state.userMoved.has(id) || this._movedByUser(state, id, now)) { state.userMoved.add(id); return false; }
    if (!state.saved.has(id)) state.saved.set(id, { appId, geom: { x: now.x, y: now.y, width: now.width, height: now.height } });
    await this._glide(c, id, now, rect);
    state.placed.set(id, rect);
    return true;
  }

  async arrange(threadId, { layout, app = null, secondApp = null } = {}) {
    if (!LAYOUTS.includes(layout)) throw fail(`Unknown layout "${layout}"; one of ${LAYOUTS.join(", ")}.`, "INVALID_INPUT");
    const c = await this.compositor();
    const methods = new Set((await c.call("list-methods").catch(() => null))?.methods || []);
    if (!methods.has("appmage/set-view-geometry")) throw fail("Window placement is not available in this session yet (it needs a fresh login after an update).", "PLACEMENT_UNAVAILABLE");
    const state = this._state(threadId);
    const views = await c.listViews();
    const placed = [];
    const leftAlone = [];
    const track = (ok, appId) => (ok ? placed : leftAlone).push(appId);

    if (layout === "restore") {
      if (state.assistantAside !== null && views.some((v) => Number(v.id) === state.assistantAside)) {
        await this._setMinimized(c, state.assistantAside, false);
        placed.push(ASSISTANT_APP_ID);
      }
      for (const [id, { appId, geom }] of state.saved) {
        if (!views.some((v) => Number(v.id) === id)) continue;
        const now = await this._geom(c, id);
        // The Assistant's own window is always ours to put back.
        if (appId !== ASSISTANT_APP_ID && (state.userMoved.has(id) || this._movedByUser(state, id, now))) { leftAlone.push(appId); continue; }
        await this._glide(c, id, now, geom);
        if (!placed.includes(appId)) placed.push(appId);
      }
      this.byThread.delete(threadId);
      return this._done(threadId, layout, placed, leftAlone);
    }

    if (!app) throw fail("Name the app to arrange.", "INVALID_INPUT");
    const target = this._find(views, app);
    const area = (await this._geom(c, Number(target.id))).workarea;
    if (!area) throw fail("The screen's work area is unknown.", "PLACEMENT_UNAVAILABLE");
    const assistant = views.find((v) => typeof v.title === "string" && v.title.endsWith(`AppMageOS - ${ASSISTANT_APP_ID}`)) || null;
    // Remember the Assistant's own place before it is moved.
    if (assistant && !state.saved.has(Number(assistant.id))) {
      const g = await this._geom(c, Number(assistant.id));
      state.saved.set(Number(assistant.id), { appId: ASSISTANT_APP_ID, geom: { x: g.x, y: g.y, width: g.width, height: g.height } });
    }

    if (layout === "side-by-side") {
      const sideW = Math.min(area.width - 320, Math.max(SIDE_MIN, Math.round(area.width * SIDE_SHARE)));
      track(await this._place(c, state, target, app, { x: area.x, y: area.y, width: area.width - sideW - GAP, height: area.height }), app);
      if (assistant) {
        if (state.assistantAside === Number(assistant.id)) { await this._setMinimized(c, state.assistantAside, false); state.assistantAside = null; }
        state.placed.delete(Number(assistant.id));
        track(await this._place(c, state, assistant, ASSISTANT_APP_ID, { x: area.x + area.width - sideW, y: area.y, width: sideW, height: area.height }), ASSISTANT_APP_ID);
      }
    } else if (layout === "app-focus") {
      track(await this._place(c, state, target, app, { x: area.x, y: area.y, width: area.width, height: area.height }), app);
      // The app in focus is the one in front (2026-12-06: "switch to the window with my notes"
      // filled the screen with the editor but left Files active, and the reply said switched).
      await c.call("appmage/focus-view", { id: Number(target.id) }).catch((error) => this.log?.warn?.("WindowLayout: focus failed", { error: error?.message }));
      // The Assistant steps aside (minimized) so the app has the whole screen; restore brings it back.
      if (assistant && state.assistantAside === null) {
        await this._setMinimized(c, Number(assistant.id), true);
        state.assistantAside = Number(assistant.id);
      }
    } else {
      if (!secondApp) throw fail("split needs secondApp.", "INVALID_INPUT");
      const second = this._find(views, secondApp);
      const half = Math.floor((area.width - GAP) / 2);
      track(await this._place(c, state, target, app, { x: area.x, y: area.y, width: half, height: area.height }), app);
      track(await this._place(c, state, second, secondApp, { x: area.x + half + GAP, y: area.y, width: half, height: area.height }), secondApp);
    }
    return this._done(threadId, layout, placed, leftAlone);
  }

  _done(threadId, layout, placed, leftAlone) {
    this.log?.info?.("WindowLayout: arranged", { threadId, layout, placed, leftAlone });
    this.emit("desktop-window-layout-changed", { threadId, layout, placed, leftAlone });
    return {
      ok: true, layout, placed, leftAlone,
      ...(leftAlone.length ? { note: "The user moved these windows; they are left where the user put them for the rest of this task." } : {}),
    };
  }

  /** The task ended: forget what it moved (nothing is moved back unasked). */
  endTask(threadId) { this.byThread.delete(threadId); }
}
