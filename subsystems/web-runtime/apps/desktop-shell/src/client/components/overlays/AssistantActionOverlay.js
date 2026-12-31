// AssistantActionOverlay -- what the Assistant is doing, where it happens, and its
// "show me how" captions.
//
// - A short outline on the window a step moved, sized, focused or opened (the server sends the
//   window's rectangle with the finished step).
// - A small strip: the last few steps, each with its result (✓ / ✗), Undo for a settings change
//   and Stop while a step is running.
// - A caption card for "show me how" (DesktopWindowRpc.showMeHow), with its numbered steps and an
//   outline on the window or spot it points at. It never acts.
//
// Drawn in the system overlay (main display). Only the strip and the card register input regions;
// the outlines are click-through. Settings > Default Applications turns it off
// (desktop-behavior.showAssistantActions). Reduced motion: no pulse, no slide.
import { initialActionState, applyAction, applySettingsChange, markUndone, working } from "./assistantActionState.js";
import { TourStage, TOUR_STAGE_STYLES, targetInOverlay, tourCardSpot } from "./tourStage.js";
import { TourSpark } from "./tourSpark.js";
import { overlayBus } from "@appmage/app-sdk/hosting";
import { fieldOwnsKey } from "@appmage/app-sdk/component";
import { TOUR_TARGET_KEY, TOUR_CLICKED_KEY, TOUR_CLOSED_KEY } from "../panel/tourHighlight.js";

const STRIP_HIDE_MS = 6000;
const OUTLINE_MS = 1800;
const SHOW_HOW_MS = 45000;
const EVENTS = ["assistant:action", "assistant:settings-change", "assistant:show-how", "assistant:show-how-end", "SETTINGS_CHANGED", "wake-word:heard"];
// The tour's own pacing: after a real click on the control (or the wake word heard), a beat to see the tick.
const TOUR_DONE_MS = 1300;
const TOUR_HEARD_MS = 1800;
// Menus that own the whole overlay while open (OverlayInteractionRegionManager.menuOwnsRegion): the dim and arrow
// step aside so the launcher or Quick Settings the person just opened is not dimmed.
const AMBIENT_OVERLAYS = new Set(["calls", "window_preview", "capture_card", "assistant_voice"]);
const menuOpen = () => { const a = overlayBus().openMenu(); return Boolean(a) && !AMBIENT_OVERLAYS.has(a); };
const reducedMotion = () => {
  try { return document.documentElement?.dataset?.reducedMotion === "true" || Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches); } catch { return false; }
};
// The welcome tour (WelcomeTour.js on the server: steps, chips, resume) starts by itself once, a moment after the desktop is up, unless the
// screen is phone-sized (a remote viewer); the server also refuses while a remote session is live.
const TOUR_AUTO_DELAY_MS = 4000;
const PHONE_WIDTH = 600;

export const ASSISTANT_ACTION_STYLES = `
  .os-assist-layer { position: fixed; inset: 0; pointer-events: none; z-index: 14500; }
  .os-assist-outline { position: absolute; box-sizing: border-box; border-radius: var(--os-radius-lg, 12px);
    border: 2px solid var(--os-accent); box-shadow: 0 0 0 4px color-mix(in srgb, var(--os-accent) 22%, transparent), 0 0 28px 4px color-mix(in srgb, var(--os-accent) 30%, transparent);
    opacity: 0; transform: scale(1.015); transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard), transform var(--os-motion-duration-base) var(--os-motion-easing-standard); }
  .os-assist-outline.is-on { opacity: 1; transform: none; }
  .os-assist-outline.is-guide { animation: os-assist-pulse 1.8s ease-in-out infinite; }
  @keyframes os-assist-pulse { 0%, 100% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--os-accent) 22%, transparent), 0 0 28px 4px color-mix(in srgb, var(--os-accent) 30%, transparent); }
    50% { box-shadow: 0 0 0 8px color-mix(in srgb, var(--os-accent) 12%, transparent), 0 0 36px 8px color-mix(in srgb, var(--os-accent) 22%, transparent); } }
  .os-assist-strip, .os-assist-card { position: absolute; pointer-events: auto; box-sizing: border-box; color: var(--os-text-primary, var(--bs-body-color));
    background: color-mix(in srgb, var(--bs-body-bg) 92%, transparent); border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
    border-radius: var(--os-radius-lg, 12px); box-shadow: var(--os-shadow-xl);
    backdrop-filter: blur(24px) saturate(160%); -webkit-backdrop-filter: blur(24px) saturate(160%); font-size: var(--os-text-sm, 13px);
    transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard), transform var(--os-motion-duration-base) var(--os-motion-easing-standard); }
  /* The strip is filmed over windows: its own solid surface, a step from the windows' (toward the text colour: lighter
     in a dark theme, darker in a light one), a 1px edge of text and accent, and a deep shadow. The theme's border token
     is not used: it is near-invisible in some themes (Orion dark: rgba(255,255,255,.03)), and the 92% body background
     matched the window under it, so the strip blended in (review, 2026-12-10). */
  .os-assist-strip {
    --os-assist-window: var(--os-surface-1, var(--bs-body-bg));
    --os-assist-bg: color-mix(in srgb, var(--os-text-primary) 10%, var(--os-assist-window));
    --os-assist-edge: color-mix(in srgb, var(--os-accent) 45%, color-mix(in srgb, var(--os-text-primary) 48%, var(--os-assist-window)));
    background: var(--os-assist-bg); border: 1px solid var(--os-assist-edge);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--os-shadow-color) 35%, transparent), var(--os-shadow-xl);
    backdrop-filter: none; -webkit-backdrop-filter: none; font-size: var(--os-text-md, 14px);
    inset-inline-start: 50%; inset-block-end: 96px; transform: translateX(-50%); inline-size: max-content; min-inline-size: min(380px, calc(100vw - 24px)); max-inline-size: min(600px, calc(100vw - 24px));
    padding: var(--os-space-xs, 4px) var(--os-space-sm, 8px); display: flex; flex-direction: column; gap: 2px; }
  [dir="rtl"] .os-assist-strip { transform: translateX(50%); }
  /* Moved clear of the window a step changed (stripPlacement): physical screen coordinates, no centring. */
  .os-assist-strip.is-placed, [dir="rtl"] .os-assist-strip.is-placed { inset-inline-start: auto; inset-block-end: auto; transform: none; }
  .os-assist-strip[hidden], .os-assist-card[hidden] { display: none; }
  .os-assist-row { display: flex; align-items: center; gap: var(--os-space-sm, 8px); min-block-size: 36px; padding-inline: 6px; }
  .os-assist-row + .os-assist-row { border-block-start: 1px solid color-mix(in srgb, var(--os-text-primary) 14%, transparent); }
  .os-assist-who { color: var(--os-accent); font-weight: 700; flex: none; }
  .os-assist-label { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Shown whole, and a long one scrolls: three of them, the most the strip holds, still fit above the panel. */
  .os-assist-label.is-whole { max-block-size: min(20vh, 12em); overflow: hidden auto; overscroll-behavior: contain; white-space: normal; overflow-wrap: anywhere; }
  .os-assist-row.is-undone .os-assist-label { text-decoration: line-through; color: var(--os-text-secondary); }
  /* The result as a coloured badge: a solid disc (success / danger, a shade deeper so the white mark reads on it). */
  .os-assist-state { flex: none; display: inline-flex; align-items: center; justify-content: center; inline-size: 22px; block-size: 22px;
    border-radius: 50%; font-size: var(--os-text-sm, 13px); line-height: 1; font-weight: 800; }
  .os-assist-row[data-status="done"] .os-assist-state { background: color-mix(in srgb, var(--os-success) 78%, var(--os-shadow-color)); color: var(--os-on-color);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--os-success) 30%, transparent); }
  .os-assist-row[data-status="failed"] .os-assist-state, .os-assist-row[data-status="stopped"] .os-assist-state { background: color-mix(in srgb, var(--os-danger) 82%, var(--os-shadow-color));
    color: var(--os-on-color); box-shadow: 0 0 0 2px color-mix(in srgb, var(--os-danger) 30%, transparent); }
  .os-assist-row[data-status="working"] .os-assist-state::before { content: ""; display: inline-block; inline-size: 12px; block-size: 12px; border-radius: 50%;
    border: 2px solid var(--os-accent); border-inline-end-color: transparent; animation: os-assist-spin 0.9s linear infinite; }
  @keyframes os-assist-spin { to { transform: rotate(360deg); } }
  .os-assist-btn { flex: none; border: 1px solid var(--os-border-color, rgba(255,255,255,.14)); background: var(--os-surface-2, transparent); color: inherit;
    border-radius: var(--os-button-radius); padding: 2px 10px; font: inherit; font-size: var(--os-text-xs, 12px); cursor: pointer;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
  .os-assist-btn:hover { background: color-mix(in srgb, var(--os-accent) 18%, transparent); }
  .os-assist-btn:active { transform: scale(0.96); }
  .os-assist-btn:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 1px; }
  .os-assist-btn[disabled] { opacity: .5; cursor: default; }
  .os-assist-card { inline-size: min(360px, calc(100vw - 24px)); padding: var(--os-space-sm, 8px) var(--os-space-md, 12px) var(--os-space-md, 12px); }
  .os-assist-card-head { display: flex; align-items: center; gap: var(--os-space-sm, 8px); margin-block-end: 4px; }
  .os-assist-card-head .os-assist-who { flex: 1; }
  .os-assist-close { border: 0; background: transparent; color: var(--os-text-secondary); font-size: var(--os-text-lg, 18px); line-height: 1; cursor: pointer; border-radius: var(--os-radius-sm, 6px); padding: 2px 6px; }
  .os-assist-close:hover { background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); color: var(--os-text-primary); }
  .os-assist-caption { margin: 0; line-height: 1.4; }
  .os-assist-steps { margin: 6px 0 0; padding-inline-start: 20px; line-height: 1.5; color: var(--os-text-secondary); }
  .os-assist-card.is-tour { inline-size: min(400px, calc(100vw - 24px)); padding: var(--os-space-md, 12px) var(--os-space-lg, 16px);
    background: color-mix(in srgb, var(--bs-body-bg) 98%, transparent); }
  .os-assist-tour-title { margin: 2px 0 4px; font-size: var(--os-text-md, 15px); font-weight: 700; }
  .os-assist-tour-count { color: var(--os-text-secondary); font-size: var(--os-text-xs, 12px); }
  .os-assist-tour-dots { display: flex; gap: 5px; flex: 1; }
  .os-assist-tour-dots span { inline-size: 6px; block-size: 6px; border-radius: 50%; background: color-mix(in srgb, var(--os-text-primary) 25%, transparent); transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
  .os-assist-tour-dots span.is-on { background: var(--os-accent); }
  .os-assist-tour-nav { display: flex; align-items: center; gap: var(--os-space-sm, 8px); margin-block-start: var(--os-space-md, 12px); }
  .os-assist-tour-try { margin: var(--os-space-sm, 8px) 0 4px; color: var(--os-text-secondary); font-size: var(--os-text-xs, 12px); }
  .os-assist-tour-chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .os-assist-chip { border: 1px solid color-mix(in srgb, var(--os-accent) 45%, transparent); background: color-mix(in srgb, var(--os-accent) 10%, transparent);
    color: inherit; border-radius: var(--os-radius-pill, 999px); padding: 4px 12px; font: inherit; font-size: var(--os-text-xs, 12px); cursor: pointer; text-align: start;
    transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
  .os-assist-chip:hover { background: color-mix(in srgb, var(--os-accent) 24%, transparent); transform: translateY(-1px); }
  .os-assist-chip:active { transform: scale(0.96); }
  .os-assist-chip:focus-visible, .os-assist-close:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 1px; }
  .os-assist-card.is-tour { animation: os-assist-tour-in var(--os-motion-duration-base, 200ms) var(--os-motion-easing-standard, ease-out); }
  @keyframes os-assist-tour-in { from { opacity: 0; transform: translateY(8px); } }
  .os-assist-btn.is-primary { background: var(--os-accent); color: var(--os-on-accent, white); border-color: transparent; }
  .os-assist-btn.is-primary:hover { background: color-mix(in srgb, var(--os-accent) 85%, var(--os-text-primary)); }
  .os-assist-strip .os-assist-btn { border-color: color-mix(in srgb, var(--os-text-primary) 28%, transparent); background: color-mix(in srgb, var(--os-text-primary) 6%, transparent); }
  .os-assist-strip .os-assist-btn:hover { background: color-mix(in srgb, var(--os-accent) 22%, transparent); }
  /* The accent label, mixed toward the text so it reads on the strip (4.5:1) in every look (Windows dark was dim). */
  .os-assist-strip .os-assist-who { color: color-mix(in srgb, var(--os-accent) 65%, var(--os-text-primary)); }
  .os-assist-btn.is-quiet { border-color: transparent; background: transparent; color: var(--os-text-secondary); }
  /* Welcome tour v2 (2026-12-17: the first-boot welcome is bigger): a larger card that grows
     with the screen (still inside 1280x720 at 125%), larger type and buttons, a progress bar, Spark's line and the
     step's own "try it" and wake-word panels. Narrow screens (under 600 px) get the full width. */
  .os-assist-card.is-tour { inline-size: clamp(380px, 32vw, 560px); max-inline-size: calc(100vw - 24px); box-sizing: border-box;
    padding: 18px 22px 16px; border-radius: var(--os-radius-xl, 18px); font-size: clamp(14px, 0.35vw + 10px, 16px);
    background: color-mix(in srgb, var(--os-text-primary) 6%, var(--os-surface-1, var(--bs-body-bg)));
    border: 1px solid color-mix(in srgb, var(--os-accent) 55%, transparent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--os-shadow-color) 30%, transparent), 0 0 40px color-mix(in srgb, var(--os-accent) 22%, transparent), var(--os-shadow-xl); }
  .os-assist-card.is-tour.is-hello { inline-size: clamp(400px, 36vw, 620px); text-align: start; }
  .os-assist-card.is-tour .os-assist-card-head { margin-block-end: 10px; }
  .os-assist-tour-host { display: inline-flex; align-items: center; gap: 8px; font-size: var(--os-text-sm, 13px); letter-spacing: .06em; text-transform: uppercase; }
  .os-assist-tour-badge { display: inline-grid; place-items: center; inline-size: 26px; block-size: 26px; border-radius: 50%; font-size: var(--os-text-base, 14px); text-transform: none;
    color: var(--os-on-accent, white); background: radial-gradient(circle at 35% 30%, color-mix(in srgb, var(--os-accent) 55%, white), var(--os-accent));
    box-shadow: 0 0 14px color-mix(in srgb, var(--os-accent) 60%, transparent); }
  .os-assist-card.is-tour .os-assist-close { inline-size: 34px; block-size: 34px; font-size: calc(var(--os-text-base, 14px) * 1.57); padding: 0; display: inline-grid; place-items: center; }
  .os-assist-tour-progress { block-size: 4px; border-radius: var(--os-radius-xs, 4px); margin-block-end: 14px; overflow: hidden;
    background: color-mix(in srgb, var(--os-text-primary) 12%, transparent); }
  .os-assist-tour-progress span { display: block; block-size: 100%; border-radius: inherit; background: var(--os-accent);
    transition: inline-size var(--os-motion-duration-base, 200ms) var(--os-motion-easing-standard, ease-out); }
  .os-assist-tour-body { animation: os-assist-tour-step var(--os-motion-duration-base, 220ms) var(--os-motion-easing-standard, ease-out); }
  @keyframes os-assist-tour-step { from { opacity: 0; transform: translateX(10px); } }
  [dir="rtl"] .os-assist-tour-body { animation-name: os-assist-tour-step-rtl; }
  @keyframes os-assist-tour-step-rtl { from { opacity: 0; transform: translateX(-10px); } }
  .os-assist-card.is-tour .os-assist-tour-title { margin: 0 0 8px; font-size: clamp(19px, 0.8vw + 12px, 26px); line-height: 1.25; font-weight: 750; }
  .os-assist-card.is-tour .os-assist-caption { line-height: 1.55; color: color-mix(in srgb, var(--os-text-primary) 88%, transparent); }
  .os-assist-card.is-tour .os-assist-tour-count { font-size: var(--os-text-sm, 13px); }
  .os-assist-tour-do { margin: 12px 0 0; padding: 8px 12px; border-radius: var(--os-radius-lg, 10px); font-weight: 600;
    background: color-mix(in srgb, var(--os-accent) 14%, transparent); border: 1px dashed color-mix(in srgb, var(--os-accent) 55%, transparent); }
  .os-assist-tour-do.is-done { border-style: solid; background: color-mix(in srgb, var(--os-success) 18%, transparent); border-color: color-mix(in srgb, var(--os-success) 60%, transparent);
    animation: os-assist-tour-pop var(--os-motion-duration-slow) var(--os-motion-easing-decelerate); }
  @keyframes os-assist-tour-pop { 0% { transform: scale(.96); } 60% { transform: scale(1.02); } }
  .os-assist-tour-wake { margin-block-start: 12px; padding: 12px 14px; border-radius: var(--os-radius-lg, 12px); display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
    background: color-mix(in srgb, var(--os-accent) 12%, transparent); border: 1px solid color-mix(in srgb, var(--os-accent) 40%, transparent); }
  .os-assist-tour-phrase { margin: 0; flex: 1 1 auto; font-size: clamp(18px, 0.6vw + 13px, 22px); font-weight: 750; color: color-mix(in srgb, var(--os-accent) 70%, var(--os-text-primary)); }
  .os-assist-tour-wake-status { margin: 0; flex: 1 1 100%; color: var(--os-text-secondary); }
  .os-assist-tour-wake[data-state="heard"] .os-assist-tour-wake-status { color: var(--os-text-primary); font-weight: 700; }
  .os-assist-tour-listening { display: inline-flex; align-items: center; gap: 3px; block-size: 22px; }
  .os-assist-tour-listening i { inline-size: 4px; block-size: 8px; border-radius: 2px; background: var(--os-accent); animation: os-assist-tour-ear 1s ease-in-out infinite; }
  .os-assist-tour-listening i:nth-child(2) { animation-delay: .15s; } .os-assist-tour-listening i:nth-child(3) { animation-delay: .3s; } .os-assist-tour-listening i:nth-child(4) { animation-delay: .45s; }
  @keyframes os-assist-tour-ear { 50% { block-size: 20px; } }
  .os-assist-tour-voice { display: flex; align-items: center; gap: 8px; margin-block-start: 12px; font-size: var(--os-text-sm, 13px); color: var(--os-text-secondary); }
  .os-assist-tour-voice-note { flex: 1; min-inline-size: 0; }
  .os-assist-card.is-tour .os-assist-tour-nav { margin-block-start: 16px; flex-wrap: wrap; }
  .os-assist-card.is-tour .os-assist-btn { padding: 7px 18px; min-block-size: 36px; font-size: var(--os-text-base, 14px); border-radius: var(--os-button-radius, 10px); }
  .os-assist-card.is-tour .os-assist-tour-wake .os-assist-btn { padding: 6px 14px; }
  .os-assist-card.is-tour .os-assist-tour-dots span { inline-size: 8px; block-size: 8px; transition: inline-size var(--os-motion-duration-fast, 150ms) var(--os-motion-easing-standard, ease-out), background var(--os-motion-duration-fast, 150ms); }
  .os-assist-card.is-tour .os-assist-tour-dots span.is-on { inline-size: 22px; border-radius: var(--os-radius-xs, 4px); }
  .os-assist-card.is-tour .os-assist-tour-dots span.is-past { background: color-mix(in srgb, var(--os-accent) 55%, transparent); }
  .os-assist-btn.is-primary.is-ready { animation: os-assist-tour-ready 1.2s ease-in-out infinite; }
  @keyframes os-assist-tour-ready { 50% { box-shadow: 0 0 0 6px color-mix(in srgb, var(--os-accent) 25%, transparent); } }
  .os-assist-card.is-tour .os-assist-chip { font-size: var(--os-text-base, 14px); padding: 6px 14px; }
  @media (max-width: 600px) {
    .os-assist-card.is-tour, .os-assist-card.is-tour.is-hello { inline-size: calc(100vw - 24px); padding: 14px 16px; }
    .os-assist-card.is-tour .os-assist-tour-dots { flex-basis: 100%; }
  }
  @media (prefers-reduced-motion: reduce) {
    .os-assist-outline, .os-assist-strip, .os-assist-card, .os-assist-btn, .os-assist-chip { transition: none; }
    .os-assist-card.is-tour { animation: none; }
    .os-assist-tour-body, .os-assist-tour-do.is-done, .os-assist-tour-listening i, .os-assist-btn.is-primary.is-ready { animation: none; }
    .os-assist-outline.is-guide, .os-assist-row[data-status="working"] .os-assist-state::before { animation: none; }
  }
  :root[data-reduced-motion="true"] .os-assist-outline, :root[data-reduced-motion="true"] .os-assist-strip, :root[data-reduced-motion="true"] .os-assist-card, :root[data-reduced-motion="true"] .os-assist-chip { transition: none; }
  :root[data-reduced-motion="true"] .os-assist-card.is-tour { animation: none; }
  :root[data-reduced-motion="true"] .os-assist-tour-body, :root[data-reduced-motion="true"] .os-assist-tour-do.is-done,
  :root[data-reduced-motion="true"] .os-assist-tour-listening i, :root[data-reduced-motion="true"] .os-assist-btn.is-primary.is-ready { animation: none; }
  :root[data-reduced-motion="true"] .os-assist-outline.is-guide, :root[data-reduced-motion="true"] .os-assist-row[data-status="working"] .os-assist-state::before { animation: none; }
`;

const STATUS_MARK = { done: "✓", failed: "✗", stopped: "✗", working: "" };

// Where the strip goes: bottom centre (its CSS spot), and it stays there unless it would cover what the step changed.
// `element`: the thing itself (an event, a field, a control), when the step reports it; the strip then moves along
// the bottom edge just clear of it, nearest the centre first, else just above it. `target`: only the whole window
// is known; the strip moves only to the nearest spot along the bottom edge that misses the window, and otherwise
// stays at the bottom centre (review 2026-12-10: a far corner straddling the window's edge looked misplaced).
const STRIP_BOTTOM = 96;
const STRIP_GAP = 12;
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const isRect = (r) => Boolean(r) && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0;
/** The strip's spot ({ x, y } in screen pixels), or null for its default (bottom centre). */
export function stripPlacement({ vw, vh, width, height, target = null, element = null }) {
  const avoid = isRect(element) ? element : (isRect(target) ? target : null);
  if (!avoid) return null;
  const fits = (r) => r.x >= 0 && r.y >= 0 && r.x + r.width <= vw && r.y + r.height <= vh;
  const at = (x, y) => ({ x: Math.round(x), y: Math.round(y), width, height });
  const spot = at((vw - width) / 2, vh - STRIP_BOTTOM - height);
  if (!overlaps(spot, avoid)) return null;
  const alongBottom = [at(avoid.x - STRIP_GAP - width, spot.y), at(avoid.x + avoid.width + STRIP_GAP, spot.y)]
    .sort((p, q) => Math.abs(p.x - spot.x) - Math.abs(q.x - spot.x));
  const tries = isRect(element)
    ? [...alongBottom, at(Math.min(Math.max(avoid.x + (avoid.width - width) / 2, STRIP_GAP), vw - STRIP_GAP - width), avoid.y - STRIP_GAP - height)]
    : alongBottom;
  const clear = tries.find((r) => fits(r) && !overlaps(r, avoid));
  return clear ? { x: clear.x, y: clear.y } : null;
}

export class AssistantActionOverlay {
  constructor({ mountRoot, socket, rpc = null, t = (key) => key, registerRegion = () => {}, clearRegion = () => {}, readViewport = () => ({ insets: {}, cssPerLogical: 1 }), avatar = null, pinOutput = () => {} }) {
    this.socket = socket;
    // During a tour step the overlay sits on the output of the panel it points at.
    this.pinOutput = pinOutput;
    this.readViewport = readViewport;
    this.rpc = rpc;
    this.t = t;
    this.registerRegion = registerRegion;
    this.clearRegion = clearRegion;
    this.state = initialActionState();
    this.enabled = true;
    this.layer = document.createElement("div");
    this.layer.className = "os-assist-layer";
    const style = document.createElement("style");
    style.textContent = ASSISTANT_ACTION_STYLES + TOUR_STAGE_STYLES;
    this.layer.appendChild(style);
    this.strip = document.createElement("div");
    this.strip.className = "os-assist-strip";
    this.strip.hidden = true;
    this.strip.setAttribute("role", "status");
    this.strip.setAttribute("aria-live", "polite");
    this.layer.appendChild(this.strip);
    this.card = document.createElement("div");
    this.card.className = "os-assist-card";
    this.card.hidden = true;
    this.card.setAttribute("role", "dialog");
    this.layer.appendChild(this.card);
    mountRoot.appendChild(this.layer);
    // The dim and arrow sit under the strip and the card (TourStage); Spark hosts the tour when it is on.
    this.stage = new TourStage({ layer: this.layer, before: this.strip });
    this.spark = new TourSpark({ avatar });
    this._onStorage = (event) => this._tourStorage(event?.key);
    window.addEventListener?.("storage", this._onStorage);
    // Also for a menu closed from this same page (the launcher's own Escape), so the dim and arrow come back.
    this._offOpenMenu = overlayBus().onOpenMenu(() => { if (this._tour) this._refreshTourStage(); });
    this._onResize = () => { if (this._tour) this._refreshTourStage(); };
    window.addEventListener?.("resize", this._onResize);
    this.strip.addEventListener("click", (event) => this._onStripClick(event));
    this.card.addEventListener("click", (event) => {
      const tourButton = event.target.closest("[data-tour]");
      if (tourButton) return void (tourButton.disabled || this._tourAction(tourButton.dataset.tour, tourButton.dataset.chip));
      if (event.target.closest(".os-assist-close")) this.hideShowHow();
    });
    this.card.addEventListener("keydown", (event) => this._tourKey(event));
    this._handlers = EVENTS.map((event) => [event, (payload) => this.handle(event, payload)]);
    for (const [event, handler] of this._handlers) this.socket?.on?.(event, handler);
    this._loadEnabled();
    this._tourAutoTimer = setTimeout(() => this._autoTour(), TOUR_AUTO_DELAY_MS);
  }

  /** The welcome tour is running: Spark may stand in front of what it shows. */
  get touring() { return Boolean(this._tour); }

  /** The first-run tour, once per user (the server decides: seen, remote session). */
  async _autoTour() {
    if (typeof this.rpc !== "function" || window.innerWidth < PHONE_WIDTH) return;
    try {
      await this.rpc("DesktopWindowRpc.startWelcomeTour", { auto: true });
    } catch (error) {
      this.log.warn("Welcome tour: not started", { error: error?.message });
    }
  }

  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  async _loadEnabled() {
    if (typeof this.rpc !== "function") return;
    try {
      const behavior = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-behavior" });
      this.setEnabled(behavior?.showAssistantActions !== false);
    } catch (error) {
      this.log.warn("Assistant actions: setting not read", { error: error?.message });
    }
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (!this.enabled) { this.hideStrip(); this.hideShowHow(); this._clearOutline(); }
  }

  handle(event, payload = {}) {
    if (event === "SETTINGS_CHANGED") {
      if (payload?.name === "desktop-behavior") this.setEnabled(payload.settings?.showAssistantActions !== false);
      return;
    }
    // The tour is the person's own request (or the first login), not an Assistant action: it shows
    // even when "Show what the Assistant does" is off.
    if (event === "assistant:show-how" && payload?.tour) return void this.showHow(payload);
    if (event === "wake-word:heard") return void this._wakeHeard();
    if (event === "assistant:show-how-end") {
      if (this._tour) this.hideShowHow();
      return;
    }
    if (!this.enabled) return;
    if (event === "assistant:action") {
      this.state = applyAction(this.state, payload);
      if (payload?.status === "done" && (payload.rect || payload.element)) {
        if (payload.rect) this.outline(payload.rect);
        this._stripTarget = payload.rect || null;
        this._stripElement = payload.element || null; // what the step changed inside the window, when it says
      }
      this.renderStrip();
    } else if (event === "assistant:settings-change") {
      this.state = applySettingsChange(this.state, payload);
      this.renderStrip();
    } else if (event === "assistant:show-how") {
      this.showHow(payload);
    }
  }

  // --- outlines ---------------------------------------------------------------------------

  _outlineEl(rect, guide) {
    const el = document.createElement("div");
    el.className = `os-assist-outline${guide ? " is-guide" : ""}`;
    const pad = 3;
    // Screen coordinates from the compositor: physical on purpose (the same in RTL).
    Object.assign(el.style, { left: `${rect.x - pad}px`, top: `${rect.y - pad}px`, width: `${rect.width + pad * 2}px`, height: `${rect.height + pad * 2}px` });
    this.layer.insertBefore(el, this.strip);
    requestAnimationFrame(() => el.classList.add("is-on"));
    return el;
  }

  /** A short outline on the rectangle a step changed. */
  outline(rect) {
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return;
    this._clearOutline();
    const el = this._outlineEl(rect, false);
    this._outline = el;
    this._outlineTimer = setTimeout(() => {
      el.classList.remove("is-on");
      setTimeout(() => el.remove(), 400);
      if (this._outline === el) this._outline = null;
    }, OUTLINE_MS);
  }

  _clearOutline() {
    clearTimeout(this._outlineTimer);
    this._outline?.remove();
    this._outline = null;
  }

  // --- the strip ----------------------------------------------------------------------------

  renderStrip() {
    const steps = this.state.steps;
    if (!steps.length) return this.hideStrip();
    this.strip.replaceChildren(...steps.map((step) => this._row(step)));
    this.strip.hidden = false;
    this._placeStrip();
    this._syncRegion("assistant-strip", this.strip);
    clearTimeout(this._stripTimer);
    // Stays up while a step runs; otherwise long enough to read it and reach Undo.
    if (!working(this.state)) this._stripTimer = setTimeout(() => this.hideStrip(), STRIP_HIDE_MS);
  }

  /** Clear of the window the last step changed (stripPlacement), else its default spot. */
  _placeStrip() {
    const strip = this.strip;
    strip.classList.remove("is-placed");
    Object.assign(strip.style, { left: "", top: "" });
    const width = strip.offsetWidth || 0;
    const height = strip.offsetHeight || 0;
    const spot = width && height ? stripPlacement({ vw: window.innerWidth, vh: window.innerHeight, width, height, target: this._stripTarget, element: this._stripElement }) : null;
    if (!spot) return;
    strip.classList.add("is-placed");
    // Screen coordinates from the compositor: physical on purpose (the same in RTL).
    Object.assign(strip.style, { left: `${spot.x}px`, top: `${spot.y}px` });
  }

  _row(step) {
    const row = document.createElement("div");
    row.className = `os-assist-row${step.undone ? " is-undone" : ""}`;
    row.dataset.status = step.status;
    row.dataset.callId = step.callId;
    const who = document.createElement("span");
    who.className = "os-assist-who";
    who.textContent = this.t("Assistant");
    const label = document.createElement("span");
    label.className = `os-assist-label${step.whole ? " is-whole" : ""}`;
    label.dataset.i18nSkip = "";
    label.textContent = step.label;
    label.title = step.label;
    const mark = document.createElement("span");
    mark.className = "os-assist-state";
    mark.textContent = STATUS_MARK[step.status] || "";
    mark.setAttribute("aria-label", this.t(step.status === "done" ? "Done" : step.status === "working" ? "Working…" : step.status === "stopped" ? "Stopped" : "Not done"));
    row.append(who, label, mark);
    if (step.status === "working" && step.threadId) row.append(this._button("stop", this.t("Stop")));
    if (step.undoId) {
      const undo = this._button("undo", this.t(step.undone ? "Undone" : "Undo"));
      undo.dataset.undoId = step.undoId;
      undo.disabled = Boolean(step.undone);
      row.append(undo);
    }
    return row;
  }

  _button(action, text) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "os-assist-btn";
    button.dataset.action = action;
    button.textContent = text;
    return button;
  }

  async _onStripClick(event) {
    const button = event.target.closest(".os-assist-btn");
    if (!button || button.disabled || typeof this.rpc !== "function") return;
    clearTimeout(this._stripTimer);
    const row = button.closest(".os-assist-row");
    const step = this.state.steps.find((s) => s.callId === row?.dataset.callId);
    if (!step) return;
    button.disabled = true;
    try {
      if (button.dataset.action === "undo") {
        const result = await this.rpc("OSConfigurationRpc.undoSettingsChange", { id: step.undoId });
        if (result?.ok === false && result.code !== "ALREADY_UNDONE") throw new Error(result.error || "Undo failed");
        this.state = markUndone(this.state, step.undoId);
      } else if (button.dataset.action === "stop") {
        await this.rpc("AiAgentRpc.stopTurn", { threadId: step.threadId });
        this.state = applyAction(this.state, { callId: step.callId, status: "stopped" });
      }
    } catch (error) {
      this.log.warn("Assistant actions: button failed", { action: button.dataset.action, error: error?.message });
      button.disabled = false;
      button.textContent = this.t("Not done");
    }
    this.renderStrip();
  }

  hideStrip() {
    clearTimeout(this._stripTimer);
    this.strip.hidden = true;
    this.strip.replaceChildren();
    this.state = initialActionState();
    this._stripTarget = null;
    this._stripElement = null;
    this.strip.classList.remove("is-placed");
    Object.assign(this.strip.style, { left: "", top: "" });
    this.clearRegion("assistant-strip");
  }

  // --- show me how ------------------------------------------------------------------------

  showHow(payload = {}) {
    this.hideShowHow({ replacing: true });
    if (payload.tour) return this._showTour(payload);
    const head = document.createElement("div");
    head.className = "os-assist-card-head";
    const who = document.createElement("span");
    who.className = "os-assist-who";
    who.textContent = this.t("Show me how");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "os-assist-close";
    close.textContent = "×";
    close.setAttribute("aria-label", this.t("Close"));
    close.title = this.t("Close");
    head.append(who, close);
    const caption = document.createElement("p");
    caption.className = "os-assist-caption";
    caption.dataset.i18nSkip = "";
    caption.textContent = payload.caption || "";
    this.card.replaceChildren(head, caption);
    if (Array.isArray(payload.steps) && payload.steps.length) {
      const list = document.createElement("ol");
      list.className = "os-assist-steps";
      list.dataset.i18nSkip = "";
      for (const text of payload.steps) {
        const item = document.createElement("li");
        item.textContent = text;
        list.appendChild(item);
      }
      this.card.appendChild(list);
    }
    const target = payload.window || payload.rect || null;
    this._showHowId = payload.id || null;
    if (target && target.width > 0 && target.height > 0) this._guide = this._outlineEl(target, true);
    this.card.hidden = false;
    this._placeCard(target);
    // The same arrow as the tour from the card to the spot it points at (no dim: the Assistant is mid-task).
    if (target && target.width > 0 && target.height > 0) {
      const r = this.card.getBoundingClientRect();
      this.stage.draw({ card: { x: r.x, y: r.y, width: r.width, height: r.height }, target, vw: window.innerWidth, vh: window.innerHeight, dim: false });
    }
    this._syncRegion("assistant-show-how", this.card);
    this._showHowTimer = setTimeout(() => this.hideShowHow(), SHOW_HOW_MS);
  }

  /** Beside what it points at (below, else above, else inside its top), or above the strip. */
  _placeCard(target) {
    const card = this.card;
    Object.assign(card.style, { left: "", top: "", bottom: "", transform: "" });
    const width = card.offsetWidth || 360;
    const height = card.offsetHeight || 120;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (!target) {
      Object.assign(card.style, { left: `${Math.round((vw - width) / 2)}px`, bottom: "150px" });
      return;
    }
    const gap = 12;
    let top = target.y + target.height + gap;
    if (top + height > vh - 8) top = target.y - height - gap;
    if (top < 8) top = target.y + gap;
    const left = Math.max(8, Math.min(target.x + (target.width - width) / 2, vw - width - 8));
    Object.assign(card.style, { left: `${Math.round(left)}px`, top: `${Math.round(Math.max(8, top))}px` });
  }

  // --- the welcome tour (v2 review 2026-12-17) ---------------------------------
  // Spark hosts it (tourSpark.js), the arrow and dim point at the real control (tourStage.js), and a step that
  // asks the person to try the control goes on by itself when they click it (the panel reports the click).

  _showTour(payload) {
    const { index, count, last } = payload.tour;
    const position = Number.isInteger(payload.tour.position) ? payload.tour.position : index;
    const first = typeof payload.tour.first === "boolean" ? payload.tour.first : index === 0;
    this._tour = { index, count, last, position, first, id: payload.id || null };
    this._tourPayload = payload;
    this._tourDone = false;
    this._wakeState = payload.wake?.enabled ? "listening" : "idle";
    this._renderTour({ focus: true });
    // The panel reports where the control is (TOUR_TARGET_KEY) as it outlines it; read it now and shortly after
    // in case the panel answered first or a beat later (a storage event also arrives for its later writes).
    this._refreshTourStage();
    clearTimeout(this._tourStageTimer);
    this._tourStageTimer = setTimeout(() => { this._refreshTourStage(); this._presentSpark(); }, 450);
  }

  /** The card for the current step; re-rendered for the step's own states (clicked, wake word, Spark's voice). */
  _renderTour({ focus = false } = {}) {
    const payload = this._tourPayload;
    const tour = this._tour;
    if (!payload || !tour) return;
    const card = this.card;
    const tr = (text) => (payload.translate ? this.t(text || "") : text || "");
    card.classList.add("is-tour");
    card.classList.toggle("is-hello", Boolean(payload.hello));
    card.setAttribute("aria-label", this.t("Welcome tour"));
    card.setAttribute("aria-roledescription", this.t("Welcome tour"));
    const head = document.createElement("div");
    head.className = "os-assist-card-head";
    const who = document.createElement("span");
    who.className = "os-assist-who os-assist-tour-host";
    const badge = document.createElement("span");
    badge.className = "os-assist-tour-badge";
    badge.setAttribute("aria-hidden", "true");
    badge.textContent = "✦";
    const whoText = document.createElement("span");
    whoText.textContent = this.t("Welcome");
    who.append(badge, whoText);
    const counter = document.createElement("span");
    counter.className = "os-assist-tour-count";
    counter.textContent = this.t("Step {n} of {count}", { n: tour.position + 1, count: tour.count });
    counter.setAttribute("aria-label", this.t("Step {n} of {count}", { n: tour.position + 1, count: tour.count }));
    // Skippable from every step, the last one too: the × ends the tour like Skip.
    const close = this._tourButton("skip", "×");
    close.className = "os-assist-close";
    close.setAttribute("aria-label", this.t("Close the tour"));
    close.title = this.t("Close the tour");
    head.append(who, counter, close);
    const progress = document.createElement("div");
    progress.className = "os-assist-tour-progress";
    progress.setAttribute("aria-hidden", "true");
    const fill = document.createElement("span");
    fill.style.inlineSize = `${Math.round(((tour.position + 1) / Math.max(1, tour.count)) * 100)}%`;
    progress.appendChild(fill);
    const body = document.createElement("div");
    body.className = "os-assist-tour-body";
    const title = document.createElement("h2");
    title.className = "os-assist-tour-title";
    title.id = "os-assist-tour-title";
    title.textContent = tr(payload.title);
    const caption = document.createElement("p");
    caption.className = "os-assist-caption";
    caption.id = "os-assist-tour-caption";
    caption.textContent = tr(payload.caption);
    card.setAttribute("aria-labelledby", title.id);
    card.setAttribute("aria-describedby", caption.id);
    body.append(title, caption);
    if (payload.advanceOnClick) body.appendChild(this._tourTryLine());
    if (payload.wake) body.appendChild(this._wakePanel(payload.wake));
    // The last step: a few things to try asking the Assistant (fixed requests, sent by id).
    if (Array.isArray(payload.chips) && payload.chips.length) {
      const label = document.createElement("p");
      label.className = "os-assist-tour-try";
      label.textContent = this.t("Try asking the Assistant:");
      const chips = document.createElement("div");
      chips.className = "os-assist-tour-chips";
      chips.setAttribute("role", "group");
      chips.setAttribute("aria-label", this.t("Try asking the Assistant:"));
      for (const chip of payload.chips) {
        const button = this._tourButton("ask", tr(chip.text), "os-assist-chip");
        button.className = "os-assist-chip";
        button.dataset.chip = chip.id;
        chips.appendChild(button);
      }
      body.append(label, chips);
    }
    body.appendChild(this._voiceLine(payload));
    const nav = document.createElement("div");
    nav.className = "os-assist-tour-nav";
    const dots = document.createElement("div");
    dots.className = "os-assist-tour-dots";
    dots.setAttribute("aria-hidden", "true");
    for (let i = 0; i < tour.count; i += 1) {
      const dot = document.createElement("span");
      if (i === tour.position) dot.className = "is-on";
      else if (i < tour.position) dot.className = "is-past";
      dots.appendChild(dot);
    }
    let next;
    if (payload.hello) {
      next = this._tourButton("next", this.t("Show me around"), "is-primary");
      nav.append(dots, this._tourButton("skip", this.t("Not now"), "is-quiet"), next);
    } else {
      const back = this._tourButton("back", this.t("Back"));
      back.disabled = tour.first;
      next = this._tourButton(tour.last ? "done" : "next", this.t(tour.last ? "Done" : "Next"), "is-primary");
      if (this._tourDone || this._wakeState === "heard") next.classList.add("is-ready");
      nav.append(dots, ...(tour.last ? [] : [this._tourButton("skip", this.t("Skip"), "is-quiet")]), back, next);
    }
    card.replaceChildren(head, progress, body, nav);
    card.hidden = false;
    this._syncRegion("assistant-show-how", card);
    // Not while a menu the person opened (the launcher a step asked for) has the keyboard: its Escape must close
    // the menu, not skip the tour (seen live 2026-12-17).
    if (focus && !menuOpen()) requestAnimationFrame(() => next.focus?.({ preventScroll: true }));
  }

  /** "Try it: click the highlighted button", then a tick once the panel saw the click. */
  _tourTryLine() {
    const line = document.createElement("p");
    line.className = `os-assist-tour-do${this._tourDone ? " is-done" : ""}`;
    line.setAttribute("role", "status");
    line.textContent = this._tourDone ? `✓ ${this.t("That's it! You found it.")}` : this.t("Try it: click the highlighted control.");
    return line;
  }

  /** The wake-word step: the phrase, why it is private, Turn on (the panel menu's own WakeWordRpc.setEnabled). */
  _wakePanel(wake) {
    const box = document.createElement("div");
    box.className = "os-assist-tour-wake";
    box.dataset.state = this._wakeState;
    const phrase = document.createElement("p");
    phrase.className = "os-assist-tour-phrase";
    phrase.textContent = `“${wake.phrase}”`;
    const status = document.createElement("p");
    status.className = "os-assist-tour-wake-status";
    status.setAttribute("role", "status");
    const mic = wake.mic || "ok";
    const lines = {
      idle: mic === "missing" ? "No microphone found. Connect one to use the wake word."
        : mic === "muted" ? "Your microphone is muted. Unmute it in Quick Settings to use the wake word." : null,
      "turning-on": "Turning on the wake word…",
      listening: "The wake word is on. Try it now: say it out loud.",
      heard: "Heard you! That's all it takes.",
      failed: "The wake word didn't turn on. You can turn it on later in Settings › Assistant.",
    };
    const text = lines[this._wakeState];
    if (text) status.textContent = (this._wakeState === "heard" ? "✓ " : "") + this.t(text);
    box.append(phrase);
    if (this._wakeState === "listening") {
      const ears = document.createElement("span");
      ears.className = "os-assist-tour-listening";
      ears.setAttribute("aria-hidden", "true");
      for (let i = 0; i < 4; i += 1) ears.appendChild(document.createElement("i"));
      box.appendChild(ears);
    }
    if (text) box.appendChild(status);
    if (this._wakeState === "idle" || this._wakeState === "failed") {
      const on = this._tourButton("wake-on", this.t("Turn on the wake word"), "is-primary");
      on.disabled = mic !== "ok" || this._wakeState === "failed";
      box.appendChild(on);
    }
    return box;
  }

  /** Which way the tour is told (Spark's voice, silent, text only) and the Mute / Read aloud switch. */
  _voiceLine(payload) {
    const lang = document.documentElement?.lang || document.documentElement?.getAttribute?.("lang") || "en";
    const mode = this.spark.mode(payload, lang);
    this._narration = mode;
    const line = document.createElement("div");
    line.className = "os-assist-tour-voice";
    line.dataset.mode = mode.mode;
    const icon = document.createElement("span");
    icon.className = "os-assist-tour-voice-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = mode.mode === "voice" ? "🔊" : mode.mode === "muted" ? "🔇" : "ⓘ";
    const note = document.createElement("span");
    note.className = "os-assist-tour-voice-note";
    note.textContent = this.t(mode.note);
    line.append(icon, note);
    if (mode.mode === "voice" || mode.mode === "muted") {
      const toggle = this._tourButton("voice", this.t(mode.mode === "voice" ? "Read instead" : "Read aloud"), "is-quiet");
      toggle.setAttribute("aria-pressed", String(mode.mode === "muted"));
      line.appendChild(toggle);
    }
    return line;
  }

  _readTourTarget() {
    let value = null;
    try { value = JSON.parse(localStorage.getItem(TOUR_TARGET_KEY) || "null"); } catch { value = null; }
    if (!value?.rect || !this._tour || (value.id && value.id !== this._tour.id)) return null;
    if (Number.isFinite(value.at) && Date.now() - value.at > 120000) return null;
    if (value.panelWindow) this.pinOutput?.({ outputOf: value.panelWindow });
    return targetInOverlay(value.rect, this.readViewport?.() || {});
  }

  /** Place the card across from the control and draw the dim and the arrow (none while a menu is open). */
  _refreshTourStage() {
    if (!this._tour || this.card.hidden) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const target = this._tourPayload?.hello ? null : this._readTourTarget();
    this._tourTarget = target;
    const card = this.card;
    Object.assign(card.style, { left: "", top: "", bottom: "", transform: "" });
    const width = card.offsetWidth || 440;
    const height = card.offsetHeight || 220;
    if (target) {
      const spot = tourCardSpot({ vw, vh, width, height, target });
      Object.assign(card.style, { left: `${spot.left}px`, top: `${spot.top}px` });
    } else {
      // No control (the hello step) or not reported: the middle of the screen, a little above centre.
      Object.assign(card.style, { left: `${Math.round((vw - width) / 2)}px`, top: `${Math.round(Math.max(16, (vh - height) * 0.42))}px` });
    }
    if (menuOpen() || this._tourDone) this.stage.hide();
    else {
      const r = card.getBoundingClientRect();
      this.stage.draw({ card: { x: r.x, y: r.y, width: r.width, height: r.height }, target, vw, vh, dim: true });
    }
    this._syncRegion("assistant-show-how", card);
  }

  /** Spark glides beside the card, points (or waves hello) and, in voice mode, reads the step. Once a step. */
  _presentSpark() {
    const payload = this._tourPayload;
    if (!payload || this._sparkFor === payload.id) return;
    this._sparkFor = payload.id;
    const r = this.card.getBoundingClientRect();
    const tr = (text) => (payload.translate ? this.t(text || "") : text || "");
    const view = this.readViewport?.() || {};
    const windows = (view.windows || []).map((w) => targetInOverlay(w, view)).filter(Boolean);
    this.spark.present({ mode: this._narration?.mode, text: `${tr(payload.title)}. ${tr(payload.caption)}`, card: { x: r.x, y: r.y, width: r.width, height: r.height },
      target: this._tourTarget, windows, vw: window.innerWidth, vh: window.innerHeight, hello: Boolean(payload.hello), reducedMotion: reducedMotion() })
      .catch(() => null);
  }

  /** The shared storage bus: the panel reported the control, or the person clicked it. */
  _tourStorage(key) {
    if (!this._tour) return;
    if (key === TOUR_TARGET_KEY) return void this._refreshTourStage();
    if (key !== TOUR_CLICKED_KEY || !this._tourPayload?.advanceOnClick || this._tourDone) return;
    let clicked = null;
    try { clicked = JSON.parse(localStorage.getItem(TOUR_CLICKED_KEY) || "null"); } catch { clicked = null; }
    if (clicked?.id && clicked.id !== this._tour.id) return;
    this._tourDone = true;
    this.stage.hide();
    this._renderTour();
    const at = this._tour.index;
    clearTimeout(this._tourAdvanceTimer);
    this._tourAdvanceTimer = setTimeout(() => { if (this._tour?.index === at && !this._tour.last) this._tourAction("next"); }, TOUR_DONE_MS);
  }

  /** The wake word fired while its step is on screen: say so, then go on. */
  _wakeHeard() {
    if (!this._tourPayload?.wake || this._wakeState !== "listening") return;
    this._wakeState = "heard";
    this._renderTour();
    const at = this._tour.index;
    clearTimeout(this._tourAdvanceTimer);
    this._tourAdvanceTimer = setTimeout(() => { if (this._tour?.index === at && !this._tour.last) this._tourAction("next"); }, TOUR_HEARD_MS);
  }

  _tourButton(action, text, extra = "") {
    const button = this._button(action, text);
    button.dataset.tour = action;
    if (extra) button.classList.add(extra);
    return button;
  }

  async _tourAction(action, chip = null) {
    const tour = this._tour;
    if (!tour || typeof this.rpc !== "function") return;
    if (action === "voice") {
      this.spark.setMuted(this._narration?.mode === "voice");
      return void this._renderTour();
    }
    if (action === "wake-on") return void this._turnOnWake();
    clearTimeout(this._tourAdvanceTimer);
    this.spark.stop();
    try {
      if (action === "ask" && chip) {
        this.hideShowHow();
        return void await this.rpc("DesktopWindowRpc.welcomeTourAsk", { chip });
      }
      if (action === "next") await this.rpc("DesktopWindowRpc.welcomeTourStep", { index: tour.index + 1 });
      else if (action === "back" && !tour.first) await this.rpc("DesktopWindowRpc.welcomeTourStep", { index: tour.index - 1 });
      else if (action === "done" || action === "skip") {
        this.hideShowHow();
        await this.rpc("DesktopWindowRpc.endWelcomeTour", { completed: action === "done", step: tour.index });
      }
    } catch (error) {
      this.log.warn("Welcome tour: step failed", { action, error: error?.message });
    }
  }

  /** Turn on the wake word through its owning RPC (the same one the panel's Assistant menu uses). */
  async _turnOnWake() {
    if (this._wakeState !== "idle") return;
    this._wakeState = "turning-on";
    this._renderTour();
    let ok = false;
    try {
      const result = await this.rpc("WakeWordRpc.setEnabled", { enabled: true });
      ok = result?.success === true && result?.enabled === true;
    } catch (error) {
      this.log.warn("Welcome tour: wake word not turned on", { error: error?.message });
    }
    if (!this._tourPayload?.wake) return;
    this._wakeState = ok ? "listening" : "failed";
    this._renderTour();
  }

  /** Keyboard: arrows move (mirrored in RTL), Enter goes on, Escape skips. */
  _tourKey(event) {
    if (!this._tour || menuOpen() || fieldOwnsKey(event)) return;
    const rtl = document.dir === "rtl" || document.documentElement?.dir === "rtl";
    const forward = rtl ? "ArrowLeft" : "ArrowRight";
    const backward = rtl ? "ArrowRight" : "ArrowLeft";
    let action = null;
    if (event.key === "Escape") action = "skip";
    else if (event.key === forward) action = this._tour.last ? null : "next";
    else if (event.key === backward) action = "back";
    if (!action) return;
    event.preventDefault();
    this._tourAction(action);
  }

  /** replacing: another card takes its place at once (the panels get the new step; nothing to clear there). */
  hideShowHow({ replacing = false } = {}) {
    clearTimeout(this._showHowTimer);
    clearTimeout(this._tourStageTimer);
    clearTimeout(this._tourAdvanceTimer);
    clearTimeout(this._regionSettleTimer);
    const wasShown = !this.card.hidden;
    const closedId = this._tour?.id || this._showHowId || null;
    if (!replacing) this.spark?.leave?.();
    else if (this._tour) this.spark?.stop();
    if (this._tour) this.pinOutput?.(null);
    this._tour = null;
    this._tourPayload = null;
    this._tourTarget = null;
    this._sparkFor = null;
    this.stage?.hide();
    // The panels clear their ring too: the card is gone (a one-off "show me how" has no end event of its own).
    if (wasShown && !replacing) {
      try { localStorage.setItem(TOUR_CLOSED_KEY, JSON.stringify({ id: closedId, at: Date.now() })); } catch { /* the ring fades by itself */ }
    }
    this._showHowId = null;
    this.card.classList.remove("is-tour", "is-hello");
    for (const name of ["aria-label", "aria-roledescription", "aria-labelledby", "aria-describedby"]) this.card.removeAttribute?.(name);
    this._guide?.remove();
    this._guide = null;
    this.card.hidden = true;
    this.card.replaceChildren();
    this.clearRegion("assistant-show-how");
  }

  _syncRegion(name, el) {
    const sync = () => {
      if (el.hidden) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) this.registerRegion(name, { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width) + 1, height: Math.ceil(r.height) + 1 });
    };
    requestAnimationFrame(sync);
    // Once more after the card's slide-in has settled: the first frame measures it mid-animation (8 px low).
    if (name === "assistant-show-how") {
      clearTimeout(this._regionSettleTimer);
      this._regionSettleTimer = setTimeout(sync, 320);
    }
  }

  dispose() {
    for (const [event, handler] of this._handlers || []) this.socket?.off?.(event, handler);
    this._handlers = null;
    clearTimeout(this._stripTimer);
    clearTimeout(this._showHowTimer);
    clearTimeout(this._tourAutoTimer);
    clearTimeout(this._tourStageTimer);
    clearTimeout(this._tourAdvanceTimer);
    clearTimeout(this._regionSettleTimer);
    this._offOpenMenu?.();
    window.removeEventListener?.("storage", this._onStorage);
    window.removeEventListener?.("resize", this._onResize);
    this.spark?.stop();
    this.stage?.dispose();
    this._clearOutline();
    this.clearRegion("assistant-strip");
    this.clearRegion("assistant-show-how");
    this.layer?.remove();
  }
}
