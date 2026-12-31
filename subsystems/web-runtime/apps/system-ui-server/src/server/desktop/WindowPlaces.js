// Remembered window places and saved layouts, for people and the Assistant.
//
// - remember: "Files always opens on the left": the app's next windows open there, placed by the
//   compositor as they map (appmage/place-next), so they never appear centred and then jump.
// - tile: several apps side by side, in columns or quarters (a grid past four).
// - layouts: save the windows as they are under a name, and bring that back later. Apps that are
//   not open are launched straight into their places.
//
// Places are stored relative to the work area (WindowSlots), in the user's settings
// (window-places.json), so they survive a screen-size change and a restart.
import { findAppWindow } from "./WindowActions.js";
import { viewFor, placeWindow, requestedWindow } from "./WindowPlacement.js";
import { slotName, placeOf, relativeRect, relativeOf } from "./WindowSlots.js";
import { onItsWorkspace } from "./WindowMemory.js";

const SETTINGS = "window-places";
const MAX_LAYOUTS = 50;
const fail = (error, code) => ({ ok: false, code, error });

/** The slots for n tiled windows: halves, thirds, quarters; a grid past four. */
export function tileRects(n) {
  if (n === 1) return [{ slot: "full" }];
  if (n === 2) return [{ slot: "left" }, { slot: "right" }];
  if (n === 3) return [{ slot: "left-third" }, { slot: "center-third" }, { slot: "right-third" }];
  if (n === 4) return [{ slot: "top-left" }, { slot: "top-right" }, { slot: "bottom-left" }, { slot: "bottom-right" }];
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  return Array.from({ length: n }, (_, i) => ({
    rect: { x: (i % cols) / cols, y: Math.floor(i / cols) / rows, width: 1 / cols, height: 1 / rows },
  }));
}

export default class WindowPlaces {
  /**
   * @param {object} deps
   * @param {() => Promise<object>} deps.compositor  call(method, data), listViews()
   * @param {object} deps.windows  listWindows(), performWindowAction()
   * @param {() => Promise<object>} deps.settings  getSettings(name), saveSettings(name, value)
   * @param {(appId: string) => Promise<object>} deps.launch  opens an app
   * @param {(name: string) => object|null} deps.appByName  the app a name means
   */
  constructor({ compositor, windows, settings, launch, appByName, log = null, emit = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), placeOptions = {} }) {
    Object.assign(this, { compositor, windows, settings, launch, appByName, log, emit, sleep, placeOptions });
    this.once = new Map(); // appId -> place for its next window only (a layout being restored)
  }

  async _load() {
    const stored = await (await this.settings()).getSettings(SETTINGS).catch(() => null);
    return { apps: { ...(stored?.apps || {}) }, layouts: { ...(stored?.layouts || {}) } };
  }

  async _save(state) {
    await (await this.settings()).saveSettings(SETTINGS, state);
    this.emit("desktop-window-places-changed", { apps: Object.keys(state.apps), layouts: Object.keys(state.layouts) });
  }

  _appId(app) {
    return this.appByName?.(app)?.id || app;
  }

  /** The open window of an app (or exactly the one of `exact`: windowId, expectedIncarnation) with its geometry and work area, or null. */
  async _geometry(c, app, exact = {}) {
    const win = requestedWindow(await this.windows.listWindows(), { app, ...exact });
    if (!win) return null;
    const view = viewFor(await c.listViews(), win);
    if (!view) return null;
    const g = await c.call("appmage/set-view-geometry", { id: Number(view.id), query: true });
    if (!g || g.error || !g.workarea) return null;
    return { win, view, rect: { x: g.x, y: g.y, width: g.width, height: g.height }, workarea: g.workarea };
  }

  /** Puts an open window in a place (a slot or a relative rect); confirmed. */
  /**
   * Open an app that has no window straight into a place (a slot, or a rect as shares of the work
   * area; null: where the desktop puts it), and wait for its window. The caller then confirms
   * (and corrects) the place with _put or placeWindow.
   */
  async openInto(app, place = null) {
    const appId = this._appId(app);
    if (place && (place.slot || place.rect)) this.once.set(appId, place);
    try {
      await this.launch(appId);
    } catch (error) {
      this.once.delete(appId);
      return fail(`Could not open ${app}: ${error.message}`, "LAUNCH_FAILED");
    }
    for (let waited = 0; waited < 6000; waited += 200) {
      if (findAppWindow(await this.windows.listWindows(), appId)) return { ok: true, app: appId, opened: true };
      await this.sleep(200);
    }
    this.once.delete(appId);
    return fail(`${app}'s window did not open.`, "NOT_CONFIRMED");
  }

  /**
   * Place an app's window (WindowPlacement.placeWindow). An app with no window is opened there
   * first: "put settings on the right half" with Settings closed failed with "has no open
   * window", the launch and the second try then ran past a voice turn's two actions (2026-12-07).
   */
  async place(request) {
    const first = await placeWindow(this.windows, await this.compositor(), request, this.placeOptions);
    if (first.code !== "NO_WINDOW" || !request?.app || request.windowId) return first;
    const slot = request.slot ?? request.side;
    const where = slot !== undefined && slotName(slot) ? { slot: slotName(slot) } : request.rect?.relative ? { rect: request.rect } : null;
    const opened = await this.openInto(request.app, where);
    if (!opened.ok) return { ...first, error: `${first.error} ${opened.error}` };
    const placed = await placeWindow(this.windows, await this.compositor(), request, this.placeOptions);
    return placed.ok ? { ...placed, opened: true } : placed;
  }

  async _put(app, place) {
    return placeWindow(this.windows, await this.compositor(), {
      app, ...(place.slot ? { slot: place.slot } : { rect: { ...place.rect, relative: true } }),
    }, this.placeOptions);
  }

  /**
   * Remember where an app's windows go: a slot or rect given, or (neither) where its window is now.
   * Its next windows open there. Placing it now as well when it is open and a place was given.
   */
  async remember({ app, windowId, expectedIncarnation, slot, rect }) {
    if (!app) return fail("Name the app.", "INVALID_INPUT");
    const appId = this._appId(app);
    let place;
    if (slot !== undefined) {
      if (!slotName(slot)) return fail(`Unknown slot "${slot}".`, "INVALID_INPUT");
      place = { slot: slotName(slot) };
    } else if (rect) {
      // Shares run 0 to 1: {relative, width: 500} was saved as is and opened nowhere sensible
      // (2026-12-06, "always open in the top-left corner").
      if (rect.relative && [rect.x, rect.y, rect.width, rect.height].some((v) => v < 0 || v > 1)) {
        return fail("A relative rect is shares of the screen from 0 to 1. For a half, quarter or corner give slot (left, top-left, ...).", "INVALID_INPUT");
      }
      place = { rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
      if (!rect.relative) {
        const now = await this._geometry(await this.compositor(), app);
        if (!now) return fail("Give rect as shares of the screen (relative: true), or open the app first.", "NO_WINDOW");
        place = { rect: relativeRect(now.workarea, rect) };
      }
    } else {
      const now = await this._geometry(await this.compositor(), app, { windowId, expectedIncarnation });
      if (!now) return fail(`${app} has no open window to remember.`, "NO_WINDOW");
      place = placeOf(now.workarea, now.rect);
    }
    const state = await this._load();
    // What it was before, so "undo that" puts exactly that back. "Always open the
    // calculator on the right half", then "actually, undo that" saved it again as "full"
    // (2026-12-07 test laptop, g.undo2.place): nothing said how to take it back.
    const before = state.apps[appId] ? (({ savedAt, ...p }) => p)(state.apps[appId]) : null;
    state.apps[appId] = { ...place, savedAt: new Date().toISOString() };
    await this._save(state);
    let placed = null;
    if ((slot !== undefined || rect) && findAppWindow(await this.windows.listWindows(), app)) placed = await this._put(app, place);
    return { ok: placed ? placed.ok : true, verified: true, app: appId, place, previous: before,
      undo: before ? `rememberWindowPlace ${JSON.stringify({ app: appId, ...before })}` : `forgetWindowPlace {"app":"${appId}"}`,
      ...(placed ? { placedNow: placed.ok, ...(placed.ok ? {} : { error: placed.error }) } : {}) };
  }

  /** Stop remembering an app's place: its windows open where the desktop puts them. */
  async forget({ app }) {
    const appId = this._appId(app);
    const state = await this._load();
    const had = Boolean(state.apps[appId]);
    delete state.apps[appId];
    if (had) await this._save(state);
    return { ok: true, verified: true, app: appId, forgotten: had };
  }

  /** Remembered places and saved layouts. */
  async list() {
    const state = await this._load();
    return {
      ok: true,
      apps: Object.entries(state.apps).map(([app, p]) => ({ app, ...p })),
      layouts: Object.entries(state.layouts).map(([name, l]) => ({ name, apps: l.windows.map((w) => w.app), workspaces: [...new Set(l.windows.map((w) => w.workspace).filter(Boolean))], savedAt: l.savedAt })),
    };
  }

  /** Several apps side by side: 2 halves, 3 columns, 4 quarters, a grid past that. Each confirmed. */
  async tile({ apps, windowIds }) {
    if (windowIds?.length) return this._tileWindows([...new Set(windowIds)]);
    const names = [...new Set((apps || []).filter(Boolean))];
    if (names.length < 2) return fail("Name two or more apps to tile.", "INVALID_INPUT");
    const places = tileRects(names.length);
    const open = await this.windows.listWindows();
    // An app that is not open is opened straight into its place, as a layout does: "put files and
    // the browser side by side" means both (2026-12-07: "Open them first" cost a voice turn's actions).
    const results = [];
    for (let i = 0; i < names.length; i++) {
      if (!findAppWindow(open, names[i])) {
        const opened = await this.openInto(names[i], places[i]);
        if (!opened.ok) { results.push({ app: names[i], ...opened }); continue; }
      }
      results.push({ app: names[i], ...(await this._put(names[i], places[i])) });
    }
    const failed = results.filter((r) => !r.ok);
    return { ok: failed.length === 0, verified: failed.length === 0, tiled: results.filter((r) => r.ok).map((r) => r.app),
      ...(failed.length ? { failed: failed.map((r) => ({ app: r.app, error: r.error })) } : {}) };
  }

  /** Exactly these windows side by side, the first on the left. */
  async _tileWindows(ids) {
    if (ids.length < 2) return fail("Give two or more windows to tile.", "INVALID_INPUT");
    const places = tileRects(ids.length);
    const c = await this.compositor();
    const results = [];
    for (const [index, windowId] of ids.entries()) {
      const { slot, rect } = places[index];
      results.push({ windowId, ...(await placeWindow(this.windows, c, { windowId, ...(slot ? { slot } : { rect: { ...rect, relative: true } }) }, this.placeOptions)) });
    }
    const failed = results.filter((r) => !r.ok);
    return { ok: failed.length === 0, verified: failed.length === 0, tiled: results.filter((r) => r.ok).map((r) => r.windowId),
      ...(failed.length ? { failed: failed.map((r) => ({ windowId: r.windowId, code: r.code, error: r.error })) } : {}) };
  }

  /** Save the open windows (all, or those of apps) and where they are, under a name. */
  async saveLayout({ name, apps = null }) {
    const key = String(name || "").trim();
    if (!key) return fail("Name the layout.", "INVALID_INPUT");
    const c = await this.compositor();
    const windows = (await this.windows.listWindows()).filter((w) => !w.minimized && w.appId);
    const wanted = apps?.length ? apps.map((a) => this._appId(a)) : null;
    // Each window's workspace too (numbered from 1, row by row), so a profile spans workspaces.
    const targets = (await c.call("appmage/get-workspaces").catch(() => null))?.targets || [];
    const saved = [];
    for (const win of windows) {
      if (wanted && !wanted.includes(win.appId)) continue;
      if (saved.some((s) => s.app === win.appId)) continue; // one place per app
      const now = await this._geometry(c, win.appId);
      if (!now) continue;
      const grid = targets.find((t) => t.current && (!now.view.output || t.output === now.view.output)) || targets.find((t) => t.current);
      const ws = now.view.workspace && grid ? now.view.workspace.y * grid.gridWidth + now.view.workspace.x + 1 : null;
      saved.push({ app: win.appId, ...placeOf(now.workarea, onItsWorkspace(now.rect, now.view.workspace, grid && { x: grid.workspaceX, y: grid.workspaceY }, grid && { width: grid.logicalWidth, height: grid.logicalHeight })), ...(ws ? { workspace: ws } : {}) });
    }
    if (!saved.length) return fail("No open windows to save.", "NO_WINDOW");
    const state = await this._load();
    if (!state.layouts[key] && Object.keys(state.layouts).length >= MAX_LAYOUTS) return fail(`At most ${MAX_LAYOUTS} layouts; delete one first.`, "LIMIT");
    state.layouts[key] = { windows: saved, savedAt: new Date().toISOString() };
    await this._save(state);
    return { ok: true, verified: true, name: key, windows: saved };
  }

  /** Bring a saved layout back: open windows move; apps not open are launched into their places. */
  async restoreLayout({ name }) {
    const state = await this._load();
    const layout = state.layouts[String(name || "").trim()];
    if (!layout) return fail(`No layout named "${name}". Saved: ${Object.keys(state.layouts).join(", ") || "none"}.`, "NOT_FOUND");
    const open = await this.windows.listWindows();
    const results = [];
    for (const entry of layout.windows) {
      const place = entry.slot ? { slot: entry.slot } : { rect: entry.rect };
      if (!findAppWindow(open, entry.app)) {
        const opened = await this.openInto(entry.app, place);
        if (!opened.ok) { results.push({ app: entry.app, ok: false, error: opened.error }); continue; }
      }
      let put = await this._put(entry.app, place);
      if (put.ok && entry.workspace) put = await placeWindow(this.windows, await this.compositor(), { app: entry.app, workspace: entry.workspace }, this.placeOptions);
      results.push({ app: entry.app, ok: put.ok, ...(put.ok ? {} : { error: put.error }) });
    }
    const failed = results.filter((r) => !r.ok);
    return { ok: failed.length === 0, verified: failed.length === 0, name, restored: results.filter((r) => r.ok).map((r) => r.app),
      ...(failed.length ? { failed } : {}) };
  }

  async deleteLayout({ name }) {
    const key = String(name || "").trim();
    const state = await this._load();
    if (!state.layouts[key]) return fail(`No layout named "${name}".`, "NOT_FOUND");
    delete state.layouts[key];
    await this._save(state);
    return { ok: true, verified: true, deleted: key };
  }

  /**
   * Where an app's next window opens, for the compositor to place it as it maps: a layout being
   * restored first, then the app's remembered place. null leaves it to the desktop.
   * Returns a request for appmage/place-next (shares of the work area; the compositor turns them
   * into pixels on the screen the window opens on).
   */
  async launchPlacement(appId) {
    const place = this.once.get(appId) || (await this._load()).apps[appId] || null;
    this.once.delete(appId);
    const rel = relativeOf(place);
    return rel ? { appId, relative: true, ...rel } : null;
  }
}
