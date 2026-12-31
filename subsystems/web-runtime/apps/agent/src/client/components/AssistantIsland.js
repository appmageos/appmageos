// AssistantIsland -- the pill the Assistant's orb grows into while it is active (design:
// mini-mode-and-one-assistant-surface.md §2). The orb is a panel applet; this pill is drawn in the desktop's
// system overlay, flush with the panel's inner edge under the orb, so the two read as one object. The host
// (AssistantVoiceOverlay) places it and gives it the voice state and the actions.
//
// What it holds, everything the old floating voice card had: the state word (with the step being worked on,
// the model download percent and the background agents), at most two lines of transcript (the person's
// words as they are heard, then the reply marked word by word as it is spoken), an approval, what the
// Assistant put on screen (`show`), a one-line type box, and the controls (mute / interrupt / talk, type,
// open the turn in the Assistant, end). The controls show on hover or focus (always on touch screens and
// while something needs an answer). The part names (`aga-vc-*`) are kept for automation (showcase tooling).
import { remoteImageHtml } from "@appmage/app-sdk";
import { SUBAGENT_ACTIVE } from "./AgentSubAgentsPanel.js";
import { voiceCardView } from "./voiceCard.js";
import { approveText, denyText } from "./planApproval.js";

const STATE_LABELS = {
  idle: "Assistant", connecting: "Connecting", preparing: "Getting voice ready", listening: "Listening",
  muted: "Microphone off", thinking: "Thinking", working: "Working", speaking: "Speaking", approval: "Waiting for you",
};

const ICONS = {
  mic: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5"/><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2"/></svg>',
  micOff: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5"/><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2M2 2l12 12"/></svg>',
  pause: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3v10M10.5 3v10"/></svg>',
  keyboard: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="4" width="13" height="8" rx="1.5"/><path d="M4 7h1M7 7h1M10 7h1M5 10h6"/></svg>',
  expand: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2h5v5M7 14H2V9M14 2 9 7M2 14l5-5"/></svg>',
  end: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>',
};

// The island follows the person's appearance (light or dark, the look and its accent) through the --os-island-*
// tokens in themes.css, which have dark values by default and light values under [data-bs-theme="light"]; it
// never writes a colour of its own. The orb in the panel uses the same tokens. tests/voice-island-theme.test.js
// keeps literal colours out of these styles and measures the light pill's contrast for every look.
export const ISLAND_STYLES = `
  .aiv-pill { --isl-bg: var(--os-island-bg); --vc-accent: var(--os-accent); --vc-level: 0;
    position: absolute; inset-block-start: 0; inset-inline-start: 0; box-sizing: border-box; display: flex; flex-direction: column; color: var(--os-island-text); background: var(--isl-bg);
    font-family: var(--os-font-ui, inherit); font-size: var(--os-text-base, 14px); user-select: none; overflow: hidden; pointer-events: auto; contain: layout paint;
    border: 1px solid var(--os-island-line); }
  .aiv-pill { box-shadow: var(--os-shadow-island); }
  .aiv-pill[data-attached="true"][data-edge="bottom"] { box-shadow: var(--os-shadow-island-up); }
  /* The voice state is the pill's own border and glow (the screen edge stays dark): a ring
     drawn inside the pill's edge, coloured and moving per state, and a soft glow around the pill. */
  @property --isl-angle { syntax: "<angle>"; inherits: false; initial-value: 0deg; }
  .aiv-pill { --isl-tone: var(--os-accent); --isl-tone-b: var(--os-info); --isl-ring-o: 0;
    filter: drop-shadow(0 0 calc(2px + 10px * var(--isl-glow, 0)) color-mix(in srgb, var(--isl-tone) calc(60% * var(--isl-ring-o)), transparent));
    transition: filter var(--os-motion-duration-fast) linear; }
  .aiv-pill::before { content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 2px; pointer-events: none; z-index: 2;
    background: var(--isl-ring, var(--isl-tone)); opacity: var(--isl-ring-o);
    -webkit-mask: linear-gradient(var(--os-scrim-color) 0 0) content-box, linear-gradient(var(--os-scrim-color) 0 0); -webkit-mask-composite: xor;
    mask: linear-gradient(var(--os-scrim-color) 0 0) content-box exclude, linear-gradient(var(--os-scrim-color) 0 0);
    transition: opacity var(--os-motion-duration-fast) linear; }
  .aiv-pill[data-state="connecting"] { --isl-ring-o: .8; --isl-glow: .2; --isl-ring: conic-gradient(from var(--isl-angle), transparent 0 55%, var(--isl-tone)); }
  .aiv-pill[data-state="connecting"]::before { animation: aiv-ring-turn calc(var(--os-motion-duration-slow) * 5) linear infinite; }
  /* Listening: the accent, opening and brightening with the person's voice. */
  .aiv-pill[data-state="listening"] { --isl-ring-o: calc(.55 + .45 * var(--vc-level)); --isl-glow: calc(.3 + .7 * var(--vc-level)); }
  /* Thinking: accent and info chasing round the edge. */
  .aiv-pill:is([data-state="thinking"], [data-state="preparing"]) { --isl-ring-o: 1; --isl-glow: .45;
    --isl-ring: conic-gradient(from var(--isl-angle), var(--isl-tone), var(--isl-tone-b), transparent 40%, transparent 60%, var(--isl-tone-b), var(--isl-tone)); }
  .aiv-pill:is([data-state="thinking"], [data-state="preparing"])::before { animation: aiv-ring-turn calc(var(--os-motion-duration-slow) * 2.5) linear infinite; }
  /* Speaking: the info tone, pulsing with the voice that plays. */
  .aiv-pill[data-state="speaking"] { --isl-tone: var(--os-info); --isl-ring-o: calc(.35 + .65 * var(--vc-level)); --isl-glow: calc(.2 + .8 * var(--vc-level)); }
  .aiv-pill[data-state="working"] { --isl-tone: var(--os-island-warn); --isl-ring-o: .9; --isl-glow: .3;
    --isl-ring: conic-gradient(from var(--isl-angle), transparent 0 50%, var(--isl-tone)); }
  .aiv-pill[data-state="working"]::before { animation: aiv-ring-turn calc(var(--os-motion-duration-slow) * 6) linear infinite; }
  .aiv-pill[data-state="approval"] { --isl-tone: var(--os-island-warn); --isl-ring-o: 1; --isl-glow: .5; }
  .aiv-pill[data-state="approval"]::before { animation: aiv-ring-beat calc(var(--os-motion-duration-slow) * 4) ease-in-out infinite; }
  .aiv-pill[data-state="muted"] { --isl-tone: var(--os-island-dim); --isl-ring-o: .6; --isl-glow: 0; }
  .aiv-pill[data-notice="true"] { --isl-tone: var(--os-island-danger); --isl-ring-o: 1; --isl-glow: .4; }
  @keyframes aiv-ring-turn { to { --isl-angle: 360deg; } }
  @keyframes aiv-ring-beat { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
  .aiv-pill { max-block-size: var(--isl-max-h, 60vh); }
  .aiv-body { display: flex; flex-direction: column; gap: 6px; padding: 12px 14px 14px 18px; min-block-size: 0; flex: 1 1 auto; }
  .aiv-head { flex: none; }
  /* Everything below the head: shown in full up to the pill's maximum height (a share of the work area), then
     scrolled inside, with a fade where more is hidden and a visible thumb. Approve/Deny stay in view. */
  .aiv-scroll { display: flex; flex-direction: column; gap: 6px; min-block-size: 0; flex: 1 1 auto; overflow-y: auto; overscroll-behavior: contain;
    scrollbar-width: thin; scrollbar-color: var(--os-island-fill-strong) transparent; }
  .aiv-scroll::-webkit-scrollbar { inline-size: 6px; }
  .aiv-scroll::-webkit-scrollbar-thumb { background: var(--os-island-fill-strong); border-radius: var(--os-radius-pill, 999px); }
  .aiv-pill[data-more-below="true"] .aiv-scroll { -webkit-mask: linear-gradient(to bottom, var(--os-scrim-color) calc(100% - 28px), transparent); mask: linear-gradient(to bottom, var(--os-scrim-color) calc(100% - 28px), transparent); }
  .aiv-pill[data-more-above="true"] .aiv-scroll { -webkit-mask: linear-gradient(to top, var(--os-scrim-color) calc(100% - 28px), transparent); mask: linear-gradient(to top, var(--os-scrim-color) calc(100% - 28px), transparent); }
  .aiv-pill[data-more-above="true"][data-more-below="true"] .aiv-scroll { -webkit-mask: linear-gradient(transparent, var(--os-scrim-color) 28px calc(100% - 28px), transparent); mask: linear-gradient(transparent, var(--os-scrim-color) 28px calc(100% - 28px), transparent); }
  /* An approval: Approve / Deny stay at the bottom, so the bottom fade is theirs (a fade above the bar), not a mask
     that would ghost the buttons. */
  .aiv-pill[data-state="approval"][data-more-below="true"] .aiv-scroll { -webkit-mask: none; mask: none; }
  .aiv-pill[data-state="approval"][data-more-above="true"] .aiv-scroll { -webkit-mask: linear-gradient(to top, var(--os-scrim-color) calc(100% - 28px), transparent); mask: linear-gradient(to top, var(--os-scrim-color) calc(100% - 28px), transparent); }
  .aiv-pill[data-more-below="true"] .aga-vc-approval-actions::before { content: ""; position: absolute; inset-inline: 0; inset-block-end: 100%; block-size: 28px; background: linear-gradient(transparent, var(--isl-bg)); pointer-events: none; }
  .aiv-pill[data-attached="true"][data-edge="bottom"] .aiv-body { flex-direction: column-reverse; padding: 14px 14px 12px 18px; }
  .aiv-pill[data-entering="true"] .aiv-body { opacity: 0; }
  .aiv-body { transition: opacity var(--os-motion-duration-fast, 150ms) var(--os-motion-easing-standard, ease); }
  .aiv-head { display: flex; align-items: center; gap: 8px; min-block-size: 34px; }
  .aiv-mini-orb { display: none; flex: none; inline-size: 22px; block-size: 22px; border-radius: 50%; background: var(--os-island-orb);
    box-shadow: 0 0 calc(4px + 14px * var(--vc-level)) color-mix(in srgb, var(--vc-accent) 60%, transparent); transform: scale(calc(1 + .14 * var(--vc-level))); }
  .aiv-pill[data-attached="false"] .aiv-mini-orb { display: block; }
  .aga-vc-state { flex: 1 1 auto; min-inline-size: 0; font-size: var(--os-text-2xs, 11px); font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--os-island-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .aga-vc[data-state="working"] .aga-vc-state { color: var(--os-island-warn-text); }
  .aga-vc[data-state="approval"] .aga-vc-state { color: var(--os-island-warn-text); }
  .aga-vc[data-notice="true"] .aga-vc-state { color: var(--os-island-danger-text); }
  .aga-vc-bars { display: none; gap: 3px; align-items: center; block-size: 18px; flex: none; }
  .aga-vc[data-state="speaking"] .aga-vc-bars, .aga-vc[data-state="listening"] .aga-vc-bars { display: flex; }
  .aga-vc-bars i { display: block; inline-size: 3px; block-size: calc(4px + 14px * var(--vc-level)); border-radius: var(--os-radius-xs); background: var(--vc-accent); transition: block-size var(--os-motion-duration-fast) linear; }
  .aga-vc-bars i:nth-child(2) { block-size: calc(4px + 10px * var(--vc-level)); background: color-mix(in srgb, var(--vc-accent) 45%, var(--os-island-text)); }
  .aga-vc-bars i:nth-child(3) { block-size: calc(4px + 7px * var(--vc-level)); }
  .aga-vc[data-state="listening"] .aga-vc-bars i { background: color-mix(in srgb, var(--vc-accent) 70%, var(--os-island-text)); }
  .aga-vc-work { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: var(--os-text-2xs, 11px); color: var(--os-island-text-2); }
  .aga-vc-work:has(.aga-vc-hint[hidden]):has(.aga-vc-bg[hidden]) { display: none; }
  .aga-vc-hint[hidden], .aga-vc-bg[hidden] { display: none; }
  .aga-vc-bg { display: inline-flex; align-items: center; gap: 6px; padding: 1px 8px; border-radius: var(--os-radius-pill, 999px); background: color-mix(in srgb, var(--os-island-warn) 14%, transparent); color: var(--os-island-warn-text); font-weight: 600; }
  .aga-vc-bg i { inline-size: 6px; block-size: 6px; border-radius: 50%; background: var(--os-island-warn); animation: aga-vc-blink calc(var(--os-motion-duration-slow) * 4) ease-in-out infinite; }
  .aga-vc-controls { display: flex; gap: 4px; flex: none; opacity: 0; pointer-events: none; transition: opacity var(--os-motion-duration-fast, 150ms) var(--os-motion-easing-standard, ease); }
  .aiv-pill:hover .aga-vc-controls, .aiv-pill:focus-within .aga-vc-controls, .aiv-pill[data-pinned="true"] .aga-vc-controls { opacity: 1; pointer-events: auto; }
  @media (hover: none) { .aga-vc-controls { opacity: 1; pointer-events: auto; } }
  .aga-vc-btn { inline-size: 30px; block-size: 30px; border-radius: 50%; border: 0; background: var(--os-island-fill); display: grid; place-items: center; cursor: pointer; color: var(--os-island-text); padding: 0;
    transition: background var(--os-motion-duration-fast, 150ms), transform var(--os-motion-duration-fast, 150ms); }
  .aga-vc-btn svg { inline-size: 14px; block-size: 14px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; }
  .aga-vc-btn:hover { background: var(--os-island-fill-strong); } .aga-vc-btn:active { transform: scale(.92); }
  .aga-vc-btn[aria-pressed="true"] { background: var(--os-island-fill-strong); }
  .aga-vc-end { background: var(--os-island-danger); color: var(--os-on-color); } .aga-vc-end:hover { background: color-mix(in srgb, var(--os-island-danger) 85%, var(--os-scrim-color)); }
  .aga-vc[data-voice="off"] .aga-vc-end { background: var(--os-island-fill); color: var(--os-island-text); }
  .aga-vc[data-voice="off"] .aga-vc-end:hover { background: var(--os-island-fill-strong); }
  .aga-vc-btn:focus-visible, .aga-vc-approve:focus-visible, .aga-vc-deny:focus-visible, .aga-vc-details:focus-visible, .aiv-caption:focus-visible, .aga-vc-open:focus-visible, .aga-vc-shown-close:focus-visible { outline: 2px solid var(--os-island-text); outline-offset: 2px; }
  .aiv-caption { all: unset; display: block; cursor: pointer; border-radius: var(--os-radius-xs, 6px); }
  .aiv-caption[hidden] { display: none; }
  .aga-vc-caption { line-height: 1.45; color: var(--os-island-text); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; user-select: text; transition: opacity var(--os-motion-duration-slow) var(--os-motion-easing-standard, ease); }
  .aga-vc-caption:empty { display: none; }
  .aga-vc-caption[data-kind="user"] { color: var(--os-island-text-2); font-style: italic; }
  .aga-vc[data-notice="true"] .aga-vc-caption { color: var(--os-island-danger-text); font-style: normal; }
  .aga-vc-caption[data-spoken="true"] { display: block; -webkit-line-clamp: unset; max-block-size: calc(1.45em * 2); text-align: start; position: relative; }
  .aga-vc-caption[data-faded="true"] { opacity: 0; }
  .aga-vc-said { color: var(--os-island-text); }
  .aga-vc-rest { color: var(--os-island-dim); }
  .aga-vc-word { color: var(--os-island-text); background: var(--os-island-mark); border-radius: var(--os-radius-xs, 4px); padding: 0 2px; margin: 0 -2px; transition: background-color var(--os-motion-duration-fast, 150ms); }
  .aga-vc-approval { display: none; margin-block-start: 4px; padding: 10px; border-radius: var(--os-radius-md, 12px); background: var(--os-island-fill); border: 1px solid var(--os-island-line); flex-direction: column; gap: 6px; }
  .aga-vc[data-state="approval"] .aga-vc-approval { display: flex; }
  .aga-vc-approval-title { font-weight: 600; font-size: var(--os-text-sm, 13px); }
  .aga-vc-approval-detail { font-size: var(--os-text-xs, 12px); color: var(--os-island-text-2); white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--app-font-mono, monospace); line-height: 1.45; }
  .aga-vc-approval-detail[hidden], .aga-vc-approval-actions[hidden] { display: none; }
  .aga-vc-approval-actions { display: flex; gap: 6px; margin-block-start: 2px; position: sticky; inset-block-end: 0; padding-block: 6px 2px; background: var(--isl-bg); z-index: 1; }
  .aga-vc-approve, .aga-vc-deny { flex: 1; min-block-size: 36px; border-radius: var(--os-radius-sm, 8px); font: inherit; font-size: var(--os-text-sm, 13px); cursor: pointer; transition: filter var(--os-motion-duration-fast, 150ms), transform var(--os-motion-duration-fast, 150ms); }
  .aga-vc-approve { border: 0; background: var(--os-island-text); color: var(--os-island-bg); font-weight: 700; }
  .aga-vc-deny { border: 1px solid var(--os-island-fill-strong); background: transparent; color: var(--os-island-text); }
  .aga-vc-approve:hover, .aga-vc-deny:hover { filter: brightness(1.12); } .aga-vc-approve:active, .aga-vc-deny:active { transform: scale(.97); }
  /* A notice that offers a step (sign in, network settings) is no fault: whole text, calm colours, the step as a button. */
  .aga-vc-caption[data-action="true"] { display: block; -webkit-line-clamp: unset; }
  .aga-vc-notice-action { display: block; inline-size: fit-content; margin-block-start: 10px; padding: 7px 14px; border-radius: var(--os-radius-pill, 999px); background: color-mix(in srgb, var(--vc-accent) 75%, var(--os-scrim-color)); color: var(--os-on-color); font-size: var(--os-text-sm, 13px); font-weight: 600; transition: background var(--os-motion-duration-fast, 120ms); }
  .aiv-caption:hover .aga-vc-notice-action { background: var(--vc-accent); }
  .aiv-caption:active .aga-vc-notice-action { background: color-mix(in srgb, var(--vc-accent) 60%, var(--os-scrim-color)); }
  .aga-vc-details { align-self: center; border: 0; background: none; color: color-mix(in srgb, var(--vc-accent) 45%, var(--os-island-text)); font: inherit; font-size: var(--os-text-xs, 12px); cursor: pointer; text-decoration: underline; padding: 2px; }
  .aga-vc-shown { display: none; margin-block-start: 4px; padding: 10px 10px 8px; border-radius: var(--os-radius-md, 12px); background: var(--os-island-fill); border: 1px solid var(--os-island-line); min-block-size: 0; flex: none; flex-direction: column; gap: 8px; }
  .aga-vc[data-shown="true"] .aga-vc-shown { display: flex; }
  .aga-vc-shown-head { display: flex; align-items: center; gap: 8px; }
  .aga-vc-shown-title { flex: 1; font-weight: 600; font-size: var(--os-text-sm, 13px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .aga-vc-shown-close { inline-size: 26px; block-size: 26px; border-radius: var(--os-radius-sm, 8px); border: 0; background: transparent; color: var(--os-island-text-2); display: grid; place-items: center; cursor: pointer; }
  .aga-vc-shown-close:hover { background: var(--os-island-fill); color: var(--os-island-text); }
  .aga-vc-shown-close svg { inline-size: 12px; block-size: 12px; fill: none; stroke: currentColor; stroke-width: 1.8; }
  .aga-vc-shown-body { overflow-x: auto; min-block-size: 0; font-size: var(--os-text-sm, 13px); line-height: 1.5; color: var(--os-island-text); user-select: text; }
  .aga-vc-shown-body ul { margin: 0; padding-inline-start: 18px; display: flex; flex-direction: column; gap: 4px; }
  .aga-vc-shown-body table { border-collapse: collapse; inline-size: 100%; font-size: var(--os-text-xs, 12px); }
  .aga-vc-shown-body th, .aga-vc-shown-body td { text-align: start; padding: 4px 6px; border-block-end: 1px solid var(--os-island-fill); }
  .aga-vc-shown-body th { color: var(--os-island-text-2); font-weight: 600; }
  .aga-vc-shown-body pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: var(--bs-font-monospace, monospace); font-size: var(--os-text-xs, 12px); }
  .aga-vc-shown-body p { margin: 0; white-space: pre-wrap; }
  .aga-vc-shown-body img { max-inline-size: 100%; border-radius: var(--os-radius-sm, 8px); display: block; }
  .aga-vc-open { align-self: flex-start; min-block-size: 32px; padding: 0 12px; border-radius: var(--os-radius-sm, 8px); border: 0; background: var(--os-island-text); color: var(--os-island-bg); font: inherit; font-size: var(--os-text-sm, 13px); font-weight: 600; cursor: pointer; }
  .aga-vc-type { display: none; gap: 8px; margin-block-start: 4px; }
  .aga-vc[data-typing="true"] .aga-vc-type { display: flex; }
  .aga-vc[data-state="approval"] .aga-vc-type { display: none; }
  .aga-vc-input { flex: 1; min-inline-size: 0; block-size: 36px; border-radius: var(--os-radius-md, 12px); border: 1px solid var(--os-island-fill-strong); background: var(--os-island-fill); color: var(--os-island-text); padding: 0 12px; font: inherit; font-size: var(--os-text-sm, 13px); }
  .aga-vc-input::placeholder { color: var(--os-island-dim); }
  .aga-vc-input:focus { outline: none; border-color: var(--vc-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--vc-accent) 35%, transparent); }
  @keyframes aga-vc-blink { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .aiv-pill, .aiv-pill *, .aiv-pill::before { animation: none !important; transition: none !important; } }
  :root[data-reduced-motion="true"] .aiv-pill, :root[data-reduced-motion="true"] .aiv-pill *, :root[data-reduced-motion="true"] .aiv-pill::before { animation: none !important; transition: none !important; }
`;

export class AssistantIsland {
  /** @param {object} host AssistantVoiceOverlay: t, voice state and actions, messages, pendingApproval. */
  constructor(host) {
    this.host = host;
    this.container = null;
    this.typing = false;
    this.view = null;
    this.faded = false;
  }

  _button(cls, icon, label, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `aga-vc-btn ${cls}`;
    b.innerHTML = ICONS[icon];
    this._label(b, label);
    b.addEventListener("click", (event) => { event.stopPropagation?.(); onClick(); });
    return b;
  }

  _label(el, label) { el.title = this.host.t(label); el.setAttribute("aria-label", this.host.t(label)); }

  mount(parentEl) {
    const t = (s) => this.host.t(s);
    const c = this.container = document.createElement("section");
    c.className = "aga-vc aiv-pill";
    c.setAttribute("aria-label", t("Assistant"));
    // The stable automation contract (tooling never depends on class names): data-assistant-voice marks
    // the pill; data-open, data-state, data-turn, data-turn-id (rises with each new turn) and data-shown are live; controls carry data-voice-action,
    // parts data-voice-part.
    c.dataset.assistantVoice = "";
    c.dataset.open = "false";
    c.dataset.turn = "idle";
    c.innerHTML = `
      <div class="aiv-body">
        <div class="aiv-head">
          <span class="aiv-mini-orb" aria-hidden="true"></span>
          <span class="aga-vc-bars" aria-hidden="true"><i></i><i></i><i></i></span>
          <span class="aga-vc-state" role="status" aria-live="polite"></span>
          <div class="aga-vc-controls"></div>
        </div>
        <div class="aiv-scroll">
        <div class="aga-vc-work" aria-live="polite"><span class="aga-vc-hint"></span><span class="aga-vc-bg"><i></i><b></b></span></div>
        <button type="button" class="aiv-caption"><div class="aga-vc-caption" dir="auto" aria-live="polite"></div></button>
        <div class="aga-vc-approval" role="group">
          <div class="aga-vc-approval-title" data-voice-part="approval-title" dir="auto" data-i18n-skip></div>
          <div class="aga-vc-approval-detail" data-voice-part="approval-detail" dir="auto" data-i18n-skip></div>
          <div class="aga-vc-approval-actions" data-human-only><button type="button" class="aga-vc-approve" data-voice-action="approve"></button><button type="button" class="aga-vc-deny" data-voice-action="deny"></button></div>
          <button type="button" class="aga-vc-details"></button>
        </div>
        <div class="aga-vc-shown" role="region">
          <div class="aga-vc-shown-head"><div class="aga-vc-shown-title" dir="auto"></div><button aria-label="Close" data-i18n-aria-label="Close" type="button" class="aga-vc-shown-close" data-voice-action="close-shown"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg></button></div>
          <div class="aga-vc-shown-body" dir="auto"></div>
        </div>
        <form class="aga-vc-type"><input class="aga-vc-input" type="text" autocomplete="off" dir="auto"></form>
        </div>
      </div>`;
    this.bodyEl = c.querySelector(".aiv-body");
    this.scrollEl = c.querySelector(".aiv-scroll");
    // The scroll affordance: a fade (and a visible thumb) on the side where more is hidden.
    this.scrollEl?.addEventListener?.("scroll", () => this.markScroll(), { passive: true });
    this.stateEl = c.querySelector(".aga-vc-state");
    this.captionBtn = c.querySelector(".aiv-caption");
    this.captionEl = c.querySelector(".aga-vc-caption");
    this.hintEl = c.querySelector(".aga-vc-hint");
    this.bgEl = c.querySelector(".aga-vc-bg");
    this.approvalTitle = c.querySelector(".aga-vc-approval-title");
    this.approvalDetail = c.querySelector(".aga-vc-approval-detail");
    this.approveBtn = c.querySelector(".aga-vc-approve");
    this.denyBtn = c.querySelector(".aga-vc-deny");
    this.detailsBtn = c.querySelector(".aga-vc-details");
    this.shownEl = c.querySelector(".aga-vc-shown");
    this.shownTitle = c.querySelector(".aga-vc-shown-title");
    this.shownBody = c.querySelector(".aga-vc-shown-body");
    const closeShown = c.querySelector(".aga-vc-shown-close");
    this._label(closeShown, "Dismiss");
    closeShown.addEventListener("click", () => this.host.dismissVoiceShown?.());
    this.form = c.querySelector(".aga-vc-type");
    this.input = c.querySelector(".aga-vc-input");
    this.input.placeholder = t("Message the Assistant");
    this.input.setAttribute("aria-label", t("Message the Assistant"));
    this.approveBtn.textContent = t("Approve");
    this.denyBtn.textContent = t("Deny");
    this.approveBtn.addEventListener("click", () => this._decide(true));
    this.denyBtn.addEventListener("click", () => this._decide(false));
    this.detailsBtn.addEventListener("click", () => this.host.openFull());
    // Tapping the words opens this turn in the Assistant (the full history lives there).
    this._label(this.captionBtn, "Open this conversation in the Assistant");
    this.captionBtn.addEventListener("click", () => this.host.openFull());
    this.form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = this.input.value.trim();
      if (!text) return;
      this.input.value = "";
      this.host.send(text);
    });
    this.input.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.stopPropagation(); this.setTyping(false); } });

    const controls = c.querySelector(".aga-vc-controls");
    this.primaryBtn = this._button("aga-vc-primary", "mic", "Talk", () => this._primary());
    this.typeBtn = this._button("aga-vc-typebtn", "keyboard", "Type instead", () => this.setTyping(!this.typing));
    this.expandBtn = this._button("aga-vc-expand", "expand", "Open the full Assistant", () => this.host.openFull());
    this.endBtn = this._button("aga-vc-end", "end", "Close", () => this.host.dismissVoiceCard());
    this.endBtn.dataset.voiceAction = "end";
    controls.append(this.primaryBtn, this.typeBtn, this.expandBtn, this.endBtn);
    parentEl.appendChild(c);
    this.update();
  }

  _primary() {
    const v = this.view;
    if (!v) return;
    if (v.primary === "interrupt") this.host.interruptVoice();
    else if (v.primary === "mute") this.host.setVoiceMuted(!this.host.voiceMuted);
    else this.host.startVoiceMode({ source: "pill" });
  }

  _decide(approved) {
    const view = this.view?.approval;
    if (!view) return;
    if (!view.inline) { this.host.openFull(); return; }
    // A sub-agent's request is answered through the approval router, as its panel row does.
    if (view.subAgent) { this.host.subAgentsPanel?.answer(view.id, approved); return; }
    const approval = this.host.pendingApproval;
    if (approval) this.host.resolveApproval(approval, approved);
  }

  setTyping(on) {
    this.typing = Boolean(on);
    // Typing pauses the microphone; going back to voice turns it on again.
    if (this.host.voiceModeEnabled) this.host.pauseVoiceForTyping(this.typing);
    // The overlay takes the keyboard only while the type box is open.
    this.host.onTypingChange?.(this.typing);
    this.update();
    if (this.typing) requestAnimationFrame(() => this.input?.focus());
  }

  /** The caption fades a few seconds after a turn (the words stay in the Assistant's chat). */
  setFaded(faded) {
    this.faded = Boolean(faded);
    if (this.captionEl) this.captionEl.dataset.faded = String(this.faded);
    if (this.captionBtn) this.captionBtn.hidden = this.faded;
  }

  /** The whole reply, the word being spoken marked like a video caption; the caption scrolls so
   * that word stays in view. Rebuilt only when the word changes. */
  _renderSpoken(w) {
    const key = `${w.said.length}|${w.word}|${w.rest.length}`;
    if (key === this._spokenKey) return;
    this._spokenKey = key;
    const el = this.captionEl;
    el.dataset.spoken = "true";
    // Screen readers get the reply once (the conversation), not one announcement per word.
    el.setAttribute("aria-live", "off");
    el.replaceChildren();
    const said = document.createElement("span");
    said.className = "aga-vc-said";
    said.textContent = w.said;
    const word = document.createElement("mark");
    word.className = "aga-vc-word";
    word.textContent = w.word;
    const rest = document.createElement("span");
    rest.className = "aga-vc-rest";
    rest.textContent = w.rest;
    el.append(said, word, rest);
    this._keepWordInView(w.word ? word : said);
  }

  /** Scrolls the caption (no scrollbar: overflow hidden, scrolled by code) so the marked word sits on the
   * bottom visible line, with the line just said above it. */
  _keepWordInView(target) {
    const el = this.captionEl;
    if (!el.getBoundingClientRect || !target.getClientRects) return;
    const box = el.getBoundingClientRect();
    const rect = target.getClientRects();
    const last = rect.length ? rect[rect.length - 1] : target.getBoundingClientRect();
    const bottom = last.bottom - box.top + el.scrollTop;
    const want = Math.max(0, Math.ceil(bottom - el.clientHeight));
    if (Math.abs(el.scrollTop - want) > 1) el.scrollTop = want;
  }

  update() {
    if (!this.container) return null;
    const h = this.host;
    const v = this.view = voiceCardView({
      voiceModeEnabled: h.voiceModeEnabled, voiceStatus: h.voiceStatus, voiceMuted: h.voiceMuted && !this.typing, soundOff: Boolean(h.voiceSoundOff),
      voiceModelStatus: h.voiceModelStatus, voiceStep: h.voiceStep || null, backgroundAgents: (h.subAgentsPanel?.agents || []).filter((a) => SUBAGENT_ACTIVE.has(a.status)).length, typing: this.typing, messages: h.messages, pendingApproval: h.pendingApproval, subAgentApprovals: h.subAgentsPanel?.approvals || [], shown: h.voiceShown || null, spoken: h.voiceSpoken || null,
    });
    const c = this.container;
    c.dataset.state = v.state;
    c.dataset.typing = String(v.typing);
    c.dataset.voice = h.voiceModeEnabled ? "on" : "off";
    c.dataset.shown = String(Boolean(v.shown));
    c.dataset.open = String(h.view !== "hidden");
    c.dataset.turnId = String(h._turn || 0);
    c.dataset.turn = v.approval ? "pendingApproval" : (["thinking", "preparing", "working", "speaking"].includes(v.state) ? "generating" : "idle");
    c.dataset.notice = String(Boolean(h.voiceNotice && !h.voiceNoticeActionLabel)); // one with a next step is no fault: not red
    // The controls stay out while something waits for the person (an approval, typing, a notice).
    c.dataset.pinned = String(Boolean(v.approval || v.typing || h.voiceNotice || !h.voiceModeEnabled));
    if (v.shown && v.shown.id !== this._shownId) this._renderShown(v.shown);
    const label = h.t(STATE_LABELS[v.state] || STATE_LABELS.idle);
    this.stateEl.textContent = v.state === "preparing" && v.percent != null ? `${label} · ${Math.round(v.percent)}%`
      : v.step ? `${h.t(v.step)}…` : label;
    // That it still listens while it works, and how many background agents run.
    this.hintEl.textContent = v.hint ? h.t(v.hint) : "";
    this.hintEl.hidden = !v.hint;
    this.bgEl.hidden = !v.background;
    this.bgEl.querySelector("b").textContent = v.background === 1 ? h.t("1 background agent working") : h.t("{n} background agents working").replace("{n}", String(v.background));
    c.dataset.background = String(v.background > 0);
    this.captionEl.dataset.kind = v.captionKind || "";
    if (v.spokenWords && !h.voiceNotice) this._renderSpoken(v.spokenWords);
    else {
      this._spokenKey = null;
      this.captionEl.dataset.spoken = "false";
      this.captionEl.setAttribute("aria-live", "polite");
      // A notice (voice cannot start, the call failed) wins over the last line.
      this.captionEl.textContent = h.voiceNotice ? h.t(h.voiceNotice) : (v.caption || (h.voiceModeEnabled ? "" : h.t("Say “Hey AppMage” or tap the mic"))); this.captionEl.toggleAttribute("data-i18n-skip", Boolean(!h.voiceNotice && v.caption));
    }
    // A notice with an action (sign in, network settings) is tapped to do it.
    const noticeAction = h.voiceNotice ? h.voiceNoticeActionLabel || null : null;
    this.captionEl.dataset.action = noticeAction ? "true" : "false";
    if (noticeAction) {
      const link = document.createElement("span");
      link.className = "aga-vc-notice-action";
      link.textContent = h.t(noticeAction);
      this.captionEl.append(" ", link);
    }
    this._label(this.captionBtn, noticeAction || "Open this conversation in the Assistant");
    if (h.voiceNotice && this.faded) this.setFaded(false);
    if (v.approval) {
      this.approvalTitle.textContent = v.approval.earlier ? `${h.t("From your earlier request")}: ${v.approval.title}` : v.approval.title; this.approvalTitle.dataset.i18nSkip = "";
      const detail = [v.approval.unchecked ? h.t("This description could not be checked. Open the full window to see exactly what runs.") : "", v.approval.detail].filter(Boolean).join("\n");
      this.approvalDetail.textContent = detail;
      this.approvalDetail.hidden = !detail;
      this.approveBtn.parentElement.hidden = !v.approval.inline;
      this.approveBtn.textContent = h.t(approveText(v.approval));
      this.denyBtn.textContent = h.t(denyText(v.approval));
      this.detailsBtn.textContent = h.t(v.approval.inline ? "Details in the full window" : "Open the full window to approve");
    }
    const primary = { interrupt: ["pause", "Interrupt"], mute: [h.voiceMuted ? "micOff" : "mic", h.voiceMuted ? "Turn the microphone on" : "Mute the microphone"], talk: ["mic", "Talk"] }[v.primary];
    this.primaryBtn.innerHTML = ICONS[primary[0]];
    this._label(this.primaryBtn, primary[1]);
    this.primaryBtn.setAttribute("aria-pressed", String(v.primary === "mute" && Boolean(h.voiceMuted)));
    this.typeBtn.innerHTML = ICONS[this.typing ? "mic" : "keyboard"];
    this._label(this.typeBtn, this.typing ? "Back to voice" : "Type instead");
    this.host.onIslandContent?.(v);
    return v;
  }

  /** What the Assistant put on the pill (`show`): built from text nodes only, never HTML. */
  _renderShown(item) {
    this._shownId = item.id;
    const t = (s) => this.host.t(s);
    const el = (tag, text) => { const n = document.createElement(tag); if (text != null) n.textContent = text; return n; };
    this.shownTitle.textContent = item.title; this.shownTitle.dataset.i18nSkip = "";
    this.shownEl.setAttribute("aria-label", item.title);
    const body = this.shownBody;
    body.replaceChildren();
    if (item.kind === "list") {
      const ul = el("ul");
      for (const line of item.items || []) ul.append(el("li", line));
      body.append(ul);
    } else if (item.kind === "table") {
      const table = el("table");
      (item.rows || []).forEach((row, i) => {
        const tr = el("tr");
        for (const cell of row) tr.append(el(i === 0 ? "th" : "td", cell));
        table.append(tr);
      });
      body.append(table);
    } else if (item.kind === "code") {
      body.append(el("pre", item.text));
    } else if (item.kind === "text") {
      body.append(el("p", item.text));
    } else if (item.kind === "image") {
      // A picture from outside is asked for only when the person clicks it (RemoteImages.js).
      const holder = el("div");
      holder.innerHTML = remoteImageHtml(item.url, { t: (key, values) => this.host.t(key, values) });
      body.append(holder);
    } else {
      const label = item.kind === "link" ? item.url : item.path;
      const p = el("p", label);
      p.style.wordBreak = "break-all";
      const open = el("button", t(item.kind === "link" ? "Open in the browser" : "Open"));
      open.type = "button";
      open.className = "aga-vc-open";
      open.addEventListener("click", () => {
        const call = item.kind === "link" ? ["DesktopAppRegistryRpc.openUrl", { url: item.url }] : ["DesktopAppRegistryRpc.openFile", { filePath: item.path }];
        this.host.rpc(...call).catch((err) => this.host.notWorking("Opening it failed", err));
      });
      body.append(p, open);
    }
  }

  /** Mic or playback level 0..1. */
  /** Marks which sides of the content hide more (the fade); called on scroll and after every layout. */
  markScroll() {
    const el = this.scrollEl, c = this.container;
    if (!el || !c?.dataset) return;
    const top = el.scrollTop || 0, max = (el.scrollHeight || 0) - (el.clientHeight || 0);
    c.dataset.moreAbove = String(top > 1);
    c.dataset.moreBelow = String(max - top > 1);
  }

  level(rms) { this.container?.style.setProperty("--vc-level", String(Math.min(1, Math.max(0, Number(rms) || 0) * 6))); }
}
