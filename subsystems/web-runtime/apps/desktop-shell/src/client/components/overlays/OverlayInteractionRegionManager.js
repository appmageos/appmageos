// OverlayInteractionRegionManager.js
//
// Plumbing for the future unified overlay input-region union (spec §53-56,
// §166 anti-pattern "let avatar overwrite menu input regions"). This module
// is the ONE place any overlay feature should register/update/clear a named
// interactive rectangle, so nothing ever independently calls a second native
// input-region API path.
//
// IMPORTANT — current status (Phase 1/2, not yet wired to native input
// regions):
//
// The native side (subsystems/web-runtime/shell/src/desktop.rs,
// "system_overlay" handling of "configure_window"/{visible} and the
// "overlay" script-message "close" action) currently implements the input
// region as a BINARY toggle tied to whole-overlay visibility:
//   - visible:true  -> full-screen input region (32767x32767 rect)
//   - visible:false / close -> empty input region (fully click-through)
// There is no existing native call that accepts a set of named rectangles to
// union — extending desktop.rs to accept and union arbitrary rectangles is
// real, non-trivial GTK/cairo::Region surface area (a second IPC message
// shape, new state tracked per-surface, and careful interaction with the
// existing anchor/margin "skip resets for system_overlay" logic already
// documented there) that is unsafe to redesign in the same pass as
// bootstrapping the avatar renderer.
//
// Per the task's explicit safe-fallback instruction: this module only
// tracks registered named rectangles and computes what the union WOULD be.
// It never calls OsWindowManager.configureWindow/setVisibility itself, and
// AgentAvatarLayer never registers a non-empty rectangle in this pass (see
// AgentAvatarLayer._applyEnabled — it always registers `null`). Menu/popover
// input-region behavior is therefore byte-for-byte unchanged: OsSystemOverlay
// keeps driving system_overlay visibility exactly as it did before this file
// existed, and this module's union is simply never consulted yet.
//
// TODO(Phase 5 — spec §165 "input-region integration"): extend
// desktop.rs's system_overlay handling to accept a list of rectangles (or a
// pre-unioned cairo::Region JSON payload) over the existing "overlay"/
// "desktop" script-message-channel IPC, replace the full-screen rectangle
// with `computeUnion()`'s result, and call `pushToNative()` (to be added
// here) from `registerAvatarRegion`/`clearAvatarRegion` whenever the union
// changes. At that point menu/popover regions must be registered through
// this same manager instead of the ad-hoc full/empty toggle, so there is
// still only one code path setting the native input region.

const regions = new Map();

// Native-push update (2026-08-27): desktop.rs's "system_overlay" input
// region is no longer a pure binary full/empty toggle -- a new
// `configure_window` property, `inputRegion: {x,y,width,height} | null`,
// sets an exact sub-rectangle hit-testable (or clears back to empty)
// independent of the "visible" full-screen toggle menus/popovers use. This
// is what makes the avatar actually draggable/clickable: register its live
// rect here on every move, and this pushes it to the native layer.
//
// Known limitation, not yet solved (direction: menu-close -> avatar):
// OsSystemOverlay's own menu-close path still sets the input region to fully
// empty via `visible:false` (a separate, older code path, untouched here on
// purpose -- rewriting it was explicitly out of scope for this pass), which
// still blanks out an active avatar region until the next
// registerAvatarRegion() call re-asserts it. In practice the avatar's own
// wander cycle and any drag/click naturally re-assert it within seconds; a
// real fix means routing menu-close through this same manager instead of its
// own toggle, left for a future pass.
//
// The OTHER direction (avatar -> menu) was a real, live bug, fixed
// 2026-08-29: pushToNative() used to call the native side unconditionally on
// every registerOverlayRegion/clearOverlayRegion call, including an avatar
// position tick registering `null` while popped out/hidden -- completely
// independent of whether some *other* overlay (a menu, via the old toggle)
// currently had a real region asserted. That silently clobbered it back to
// fully click-through on essentially any avatar animation frame, which is
// what "any overlay suddenly and unpredictably loses all mouse input, even
// with the avatar inactive" actually was. pushToNative() now only ever
// asserts a *non-empty* region -- an empty computed union means "I have
// nothing to contribute," not "assert click-through," and is skipped
// entirely. (A same-value dedup was tried here too, to cut down on redundant
// native round-trips/redraws, but reverted the same day: it broke the
// avatar's own resilience to the menu-close limitation above, since this
// module can't tell "unchanged since our last push" apart from "the native
// side was clobbered by something else since." Every non-empty push stays
// unconditional.)
import { OsWindowManager, overlayBus } from "@appmage/app-sdk/hosting";
import { cssRectToLogical, validCssPerLogical } from "../../CoordinateSpace.js";

// Ambient parts (OsSystemOverlay's AMBIENT_CONTAINERS) never own the full-screen region; one named
// as the open menu by an older writer is not a menu, so it must not hold back the pushes.
const AMBIENT_OVERLAYS = new Set(["calls", "window_preview", "capture_card", "assistant_voice"]);

/** True while a full-screen menu or panel owns the native input region. */
export function menuOwnsRegion() {
  const active = overlayBus().openMenu();
  return Boolean(active) && !AMBIENT_OVERLAYS.has(active);
}

function pushToNative() {
  const computed = computeRegions();
  // Confirmed live 2026-08-29 as the root cause of overlay windows suddenly
  // and unpredictably losing all mouse input (and the interaction sluggishness
  // that goes with fighting that): desktop.rs's "inputRegions" handler builds
  // an empty cairo::Region from `[]` and unconditionally calls
  // surface.set_input_region() with it -- there is no "leave it alone" value,
  // only "assert this exact region." Every registerOverlayRegion/
  // clearOverlayRegion call pushes here, including the avatar's own per-frame
  // position tick calling clearAvatarRegion() while popped out/hidden --
  // completely independent of whether any *other* overlay (a menu, using the
  // older OsSystemOverlay visible:true/false binary toggle) currently has a
  // real, active input region asserted. An empty push here would silently
  // clobber that back to fully click-through, on essentially any avatar
  // animation frame. When there is nothing real to assert, don't touch the
  // native input region at all -- ownership of "nothing registered" stays
  // with whichever mechanism (the old toggle, or a future caller with
  // something real) last asserted content, rather than this manager
  // actively demanding empty.
  if (computed.length === 0) return;
  // Confirmed live 2026-08-29, the actual primary cause (the empty-push fix
  // above was real but secondary): desktop.rs's "inputRegions" handler
  // REPLACES the entire system_overlay input region with exactly the
  // rectangles given -- it doesn't union with whatever the older
  // OsSystemOverlay visible:true/false toggle already asserted. So pushing
  // just the avatar's own small rect while a menu is open shrinks the
  // ENTIRE interactive area down to that rect alone -- everywhere else in
  // the menu (e.g. hovering the launcher, nowhere near the avatar) becomes
  // click-through. OsSystemOverlay already tracks exactly this in
  // overlayBus().openMenu() (a real name while one is open, "" after
  // close) -- reuse that existing, already-global signal rather than a new
  // cross-module import: while any menu is open, defer to its full-screen
  // region entirely and skip the avatar's own push, resuming once it closes.
  if (menuOwnsRegion()) return;
  // Deliberately unconditional from here on, even if `computed` is identical
  // to the last push: reverted 2026-08-29 after live testing found it broke
  // the avatar's own resilience to the still-undocumented-fixed menu-close
  // limitation above. The avatar's per-tick re-push (even with unchanged
  // coordinates) is what recovers its clickability after a menu-close wipes
  // the native region out from under it -- this module has no visibility
  // into that external clobber, so "unchanged since our own last push" is
  // not a safe signal that the native side still matches. A real fix for the
  // redundant-push cost this was trying to buy back needs to route
  // menu-close through this same manager (the other known-limitation
  // paragraph above), not a same-value dedup here.
  const k = cssPerLogical();
  OsWindowManager.configureWindow("system_overlay", { inputRegions: computed.map(rect => toLogicalRegion(rect, k)) });
}

// Reported 2026-12-17 (the welcome card's × did nothing): every caller registers its rectangle in
// this page's CSS pixels (getBoundingClientRect), but desktop.rs applies the list as the surface's
// input region, which is in logical pixels. On a fractionally scaled output they differ (125%: 1
// logical px = 1.18 CSS px here), so the region drifted down and left of the card: its top row (the
// ×) took no clicks while buttons near its bottom still did. The overlay tells this module its CSS
// pixels per logical pixel (OsSystemOverlay.computeViewportScale); every push is converted here, the
// one place, rounded outwards so the region always covers the whole box.
let regionScale = () => 1;

/** The page's CSS pixels per logical pixel, read at every push (it changes with the output's scale). */
export function setOverlayRegionScale(read) {
  regionScale = typeof read === "function" ? read : () => 1;
}

function cssPerLogical() {
  let value;
  try { value = regionScale(); } catch { value = 1; }
  return validCssPerLogical(value);
}

/** A rectangle in this page's CSS pixels as the native input region's logical pixels (outwards, CoordinateSpace). */
export function toLogicalRegion(rect, k = cssPerLogical()) {
  return cssRectToLogical(rect, { cssPerLogical: k, round: "outward" });
}

export function computeRegions() {
  return Array.from(regions.values()).filter(Boolean).map(rect => ({ ...rect }));
}

/**
 * Register or update a named rectangular region.
 * @param {string} name e.g. "avatar", "avatar-bubble"
 * @param {{x:number,y:number,width:number,height:number}|null} rect Pass
 *   null/undefined to register the name with no active rectangle (a no-op
 *   contribution to the union) without removing it from the map.
 */
export function registerOverlayRegion(name, rect) {
  if (!name) return;
  const had = regions.get(name);
  regions.set(name, rect || null);
  settle(Boolean(had && !rect));
}

/** Remove a named region entirely. */
export function clearOverlayRegion(name) {
  const had = regions.get(name);
  regions.delete(name);
  settle(Boolean(had));
}

/**
 * Pushes what is registered now. When a part just gave up a real rectangle and it was the last one, the overlay lets
 * clicks through again: a notification that went away kept the corner of the window under it dead, its close button
 * too, until a menu was opened. A part that had nothing (an avatar tick) still touches nothing. While a full-screen
 * overlay is open it owns the native region.
 */
function settle(gaveUp) {
  if (computeRegions().length || !gaveUp) return pushToNative();
  if (menuOwnsRegion()) return;
  OsWindowManager.configureWindow("system_overlay", { inputRegions: [] });
}

// Compatibility names retained for the avatar integration. Calls and future
// persistent system surfaces must share this same union rather than competing
// for the native Wayland input region.
export const registerAvatarRegion = registerOverlayRegion;
export const clearAvatarRegion = clearOverlayRegion;

/** Like clearOverlayRegion, and the overlay lets clicks through again even when the part had no rectangle. */
export function releaseOverlayRegion(name) {
  regions.delete(name);
  settle(true);
}

/** Re-push the current computed union to the native window */
export function reassertAvatarRegion() {
  pushToNative();
}

/**
 * Bounding-box union of every currently-registered non-null rectangle.
 * Not yet consumed by anything — see the module-level TODO. Exposed now so
 * Phase 5 doesn't need to re-derive this logic.
 */
export function computeUnion() {
  let union = null;
  for (const rect of regions.values()) {
    if (!rect) continue;
    if (!union) {
      union = { ...rect };
      continue;
    }
    const left = Math.min(union.x, rect.x);
    const top = Math.min(union.y, rect.y);
    const right = Math.max(union.x + union.width, rect.x + rect.width);
    const bottom = Math.max(union.y + union.height, rect.y + rect.height);
    union = { x: left, y: top, width: right - left, height: bottom - top };
  }
  return union;
}
