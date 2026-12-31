import { appName, appNameMark } from "@appmage/app-sdk/app-name";
import { DesktopNotesWidget } from "../widgets/DesktopNotesWidget.js";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { centredWidgetX, migrateWidgetAlignment, parseFileUriList, removeWorkspaceItem, snapDesktopPoint, validatedDesktopGroupName, WIDGET_ALIGN_CENTER, WIDGET_ALIGN_MANUAL } from "../../DesktopCanvasModel.js";
import { currentWorkspaceFor, getEffectivePanelSettings } from "@appmage/app-sdk/presets";
import { destroyTelemetryCharts, updateTelemetryChart } from "@appmage/app-sdk/charts";
import { contractError, fieldOwnsKey, painted } from "@appmage/app-sdk/component";
import { CalendarWidgetEvents, dayAgenda } from "../widgets/CalendarWidgetEvents.js";
import { advanceWidgetTimer, followTimerAlarm, clockWeatherPlace, calendarWidgetState, validWidgetCalendarDate, validatedClockZones, validatedClockConfiguration, validatedQuickLinks, validatedSystemWidgetMetrics } from "../../DesktopWidgetModel.js";
import { savedWeekStart, weekdayNames } from "../../DesktopCalendarModel.js";
import { WeatherPlaceField } from "../widgets/WeatherPlaceField.js";
import { QuickLinksField } from "../widgets/QuickLinksField.js";
import { command, state } from "@appmage/app-sdk/component";
import { noteSource } from "../../DesktopNoteModel.js";
import { escapeHtml } from "@appmage/app-sdk/component";
import { ISLAND_ANCHOR_KEY, islandIconTopInset, onIsland, readIsland } from "@appmage/app-sdk/voice";
import { launchTrackedApplication, verifyNativeApplication } from "../../DesktopApplicationLaunch.js";
import { createExtensionFrame, extensionId, EXTENSION_PREFIX } from "../extensions/ExtensionFrame.js";
import { ExtensionDataFeeds } from "../extensions/ExtensionDataFeeds.js";
import { shellSurfaceId } from "../../ShellSurface.js";
import { openOrTell } from "../../OpenFailure.js";
import { DesktopFiles } from "../../DesktopFiles.js";
import { EMPTY_TEXT, ListPointer, SearchRun, withLateResults } from "../../SearchRun.js";

const workspaceSchema = { type: "string", maxLength: 64 };
const targetProperties = { widgetId: { type: "string", maxLength: 256 }, workspace: workspaceSchema };
const groupProperties = { groupId: { type: "string", maxLength: 128 }, workspace: workspaceSchema };
const LAYOUT_KEY = "appmage.desktop.canvas.v1";
const PANEL_STORAGE_KEY = "appmage.panel.settings";
const DEFAULT_PANEL_SETTINGS = { position: "top", autoHide: false };

const WIDGET_CATALOG = {
  search: { title: "Universal Search", icon: "search", w: 440, h: 56, minW: 300, minH: 50, maxW: 680, maxH: 72 },
  clock: { title: "Clock & Weather", icon: "cloud-sun", w: 440, h: 200, minW: 320, minH: 170, maxW: 620, maxH: 320, fit: true },
  calendar: { title: "Calendar", icon: "calendar3", w: 340, h: 270, minW: 280, minH: 230, maxW: 520, maxH: 420, fit: true },
  world: { title: "World Clocks", icon: "globe2", w: 320, h: 220, minW: 260, minH: 170, maxW: 480, maxH: 360, fit: true },
  news: { title: "News", icon: "newspaper", w: 390, h: 300, minW: 300, minH: 220, maxW: 560, maxH: 420 },
  system: { title: "System Status", icon: "speedometer2", w: 430, h: 160, minW: 360, minH: 130, maxW: 640, maxH: 240 },
  systemgraphs: { title: "System Graphs", icon: "graph-up", w: 560, h: 330, minW: 420, minH: 260, maxW: 820, maxH: 560 },
  notes: { title: "Sticky Note", icon: "sticky", w: 240, h: 190, minW: 210, minH: 160, maxW: 420, maxH: 360 },
  timer: { title: "Timer", icon: "hourglass-split", w: 300, h: 220, minW: 250, minH: 180, maxW: 420, maxH: 320, fit: true },
  quicklinks: { title: "Quick Links", icon: "lightning-charge", w: 300, h: 230, minW: 250, minH: 180, maxW: 440, maxH: 360 }
};
/** What the calendar service says when events or calendars changed. */
const CALENDAR_CHANGES = ["calendar-events-changed", "calendar-calendars-changed"];
/** One line per widget for the Add widgets gallery (translation keys). */
const WIDGET_DESCRIPTIONS = {
  search: "Find apps, files, contacts and quick answers",
  clock: "The time here and elsewhere, with local weather",
  calendar: "This month and today's events",
  world: "The time in the places you choose",
  news: "Top stories from Hacker News",
  system: "Processor, memory and storage at a glance",
  systemgraphs: "Live usage graphs over time",
  notes: "A note or checklist on your desktop",
  timer: "A countdown for focus or cooking",
  quicklinks: "Open the apps you use most"
};
/** How long the desktop waits before it tries again to save a change that could not be saved. */
const SAVE_RETRY_MS = 15_000;
/** Why a widget's settings were refused, in words. The code stays in the command's answer. */
const CONFIGURATION_REFUSALS = {
  INVALID_TIME_ZONE: "One of the time zones isn't known. Write them like Europe/Madrid.",
  PLACE_NOT_CHOSEN: "Look the place up and choose it from the list.",
  STALE_TARGET: "The widget changed meanwhile. Open its settings again.",
  TARGET_NOT_FOUND: "The widget changed meanwhile. Open its settings again."
};
const STARTER_WIDGETS = [
  { id: "starter-clock", type: "clock", align: WIDGET_ALIGN_CENTER, x: 24, y: 48, w: 440, h: 170, zones: [Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC"], showWeather: true },
  { id: "starter-search", type: "search", align: WIDGET_ALIGN_CENTER, x: 24, y: 224, w: 440, h: 56 }
];

/**
 * A widget's saved height. Widgets whose content has a natural size (`fit` in the catalog: a
 * clock, a calendar) take it as their least height and grow to their content, so larger text
 * or another scale never gives them a scrollbar; the rest keep it as their height.
 */
const setWidgetHeight = (card, h) => { card.style.height = `${h}px`; card.style.setProperty("--widget-h", `${h}px`); };

/** A widget id inside a CSS attribute selector (CSS.escape where the page has it). */
// First-Run spec §2: online widgets refresh on a timer and when the connection comes
// back, skip the network while offline, keep their last data, and never wait without a deadline.
export const REMOTE_WIDGET_REFRESH_MS = 15 * 60_000;
const REMOTE_WIDGET_DEADLINE_MS = 12_000;
const withDeadline = (promise, ms = REMOTE_WIDGET_DEADLINE_MS) => {
  let timer = null;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })), ms); })])
    .finally(() => clearTimeout(timer));
};
const fetchJsonWithDeadline = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(REMOTE_WIDGET_DEADLINE_MS) });
  if (!response.ok || !/json/iu.test(response.headers?.get?.("content-type") || "application/json")) throw new Error(`unexpected answer ${response.status}`);
  return response.json();
};
const cssId = (id) => (globalThis.CSS?.escape ? globalThis.CSS.escape(String(id)) : String(id).replace(/["\\]/g, "\\$&"));

export class OsDesktopCanvas extends DesktopComponentBase {
  static styles = `
  .os-desktop-canvas .desktop-widget.widget-system .widget-body{overflow:auto}.system-tiles.system-widget-controls{height:auto;margin-block-start:8px}.system-tiles.system-widget-controls button{padding:5px;gap:3px}.system-tiles.system-widget-controls i{font-size:var(--os-text-md)}
  .os-desktop-canvas{position:absolute;inset:0;z-index:2;overflow:hidden;pointer-events:auto}.desktop-icons,.desktop-widgets,.desktop-groups{position:absolute;inset:0;pointer-events:none}.desktop-icon,.desktop-widget,.desktop-icon-group,.desktop-canvas-tools{pointer-events:auto;position:absolute}.desktop-canvas-tools{right:18px;bottom:18px;display:flex;gap:8px;opacity:.25;transition:opacity var(--os-motion-duration-base)}.desktop-canvas-tools:hover{opacity:1}.desktop-canvas-tools button{border:1px solid var(--os-border-color);background:var(--os-surface-overlay);color:var(--os-text-primary);border-radius:var(--os-radius-pill);padding:8px 12px}.desktop-delete-zone{pointer-events:none;position:absolute;z-index:20;left:50%;bottom:24px;translate:-50% 30px;opacity:0;display:flex;align-items:center;gap:10px;padding:12px 18px;border-radius:var(--os-radius-pill);background:color-mix(in srgb,var(--os-danger,#d33) 88%,var(--os-scrim-color));color:var(--os-on-color);box-shadow:var(--os-shadow-lg);transition:var(--os-motion-duration-fast)}.is-dragging .desktop-delete-zone{pointer-events:auto;translate:-50% 0;opacity:1}.desktop-composer{pointer-events:auto;position:absolute;z-index:30;inset:50% auto auto 50%;translate:-50% -50%;width:min(520px,calc(100vw - 40px));padding:16px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-overlay);backdrop-filter:var(--os-surface-overlay-blur);box-shadow:var(--os-shadow-lg);color:var(--os-text-primary)}.desktop-composer header,.desktop-composer footer{display:flex;align-items:center;justify-content:space-between;gap:10px}.desktop-composer button,.desktop-composer input{border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);background:var(--os-surface-2);color:inherit;padding:9px 12px}.desktop-composer header button{border:0;background:transparent}.desktop-composer label{display:grid;gap:8px;margin:18px 0}.desktop-composer footer{justify-content:flex-end}.desktop-composer .primary{background:var(--os-accent);color:var(--os-on-color)}.widget-gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;margin-top:16px}.widget-gallery button{font:inherit;cursor:pointer}.widget-gallery .widget-tile-preview>i{font-size:calc(var(--os-text-base) * 2);color:var(--os-accent)}.desktop-icon{width:82px;min-height:78px;border:0;background:transparent;color:var(--os-on-color);text-shadow:0 1px 3px var(--os-shadow-color);display:flex;flex-direction:column;align-items:center;gap:5px;padding:7px;border-radius:var(--os-radius-sm)}.desktop-icon:hover,.desktop-icon:focus-visible{background:rgba(70,110,180,.42);outline:1px solid color-mix(in srgb, var(--os-on-color) 55%, transparent)}.desktop-icon.is-selected{background:color-mix(in srgb,var(--os-accent) 42%,transparent);outline:1px solid var(--os-accent)}.desktop-selection-frame{position:absolute;z-index:1;pointer-events:none;box-sizing:border-box;border:1px solid var(--os-accent);background:color-mix(in srgb,var(--os-accent) 18%,transparent)}.desktop-icon i{font-size:calc(var(--os-text-base) * 2.571);color:#f7b33d;text-shadow:0 2px 5px color-mix(in srgb, var(--os-shadow-color) 25%, transparent)}.desktop-icon img{width:38px;height:38px;object-fit:contain}.desktop-icon span{font-size:var(--os-text-xs);max-width:100%;overflow:hidden;text-overflow:ellipsis}.desktop-icon-group{width:220px;min-height:100px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-overlay);color:var(--os-text-primary);padding:10px}.desktop-icon-group header{display:flex;gap:8px;align-items:center;font-weight:700}.desktop-icon-group header span{flex:1}.desktop-icon-group>div{display:flex;flex-wrap:wrap;gap:5px;margin-top:10px;font-size:var(--os-text-2xs);color:var(--os-text-secondary)}.desktop-icon-group>div span{padding:4px 7px;background:var(--os-surface-3);border-radius:var(--os-radius-sm)}.desktop-widget{border:1px solid var(--os-border-color);border-radius:var(--os-radius-lg,18px);background:var(--os-surface-overlay);backdrop-filter:var(--os-surface-overlay-blur);box-shadow:var(--os-shadow-lg);overflow:hidden;color:var(--os-text-primary)}.desktop-widget header{height:34px;padding:0 12px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--os-border-color);cursor:move;font-size:var(--os-text-xs);font-weight:700}.widget-body{height:calc(100% - 34px);padding:14px;overflow:auto}.widget-clock .widget-body{display:flex;flex-direction:column;justify-content:center}.widget-clock strong{font-size:calc(var(--os-text-base) * 3);line-height:1}.widget-clock span,.widget-body>span{margin-top:9px;color:var(--os-text-secondary);font-size:var(--os-text-xs)}.calendar-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;text-align:center}.calendar-grid em{font-size:calc(var(--os-text-base) * 0.714);color:var(--os-text-muted)}.calendar-grid b{padding:4px;font-size:var(--os-text-2xs);border-radius:50%}.calendar-grid .today{background:var(--os-accent);color:var(--os-on-color)}.widget-body h3{font-size:var(--os-text-base);margin:0 0 10px}.world-row{display:flex;justify-content:space-between;padding:7px 2px;border-bottom:1px solid var(--os-border-color);font-size:var(--os-text-xs)}.weather-main{display:flex;align-items:center;gap:12px}.weather-main i{font-size:calc(var(--os-text-base) * 2.429);color:#f5b942}.weather-main strong{font-size:calc(var(--os-text-base) * 2.714)}.news-row{display:flex;flex-direction:column;gap:2px;padding:7px 0;border-bottom:1px solid var(--os-border-color);color:inherit;text-decoration:none;font-size:var(--os-text-xs)}.news-row small{color:var(--os-text-muted)}.system-grid{display:grid;gap:10px;font-size:var(--os-text-xs)}.system-grid i{width:20px;color:var(--os-accent)}.widget-body.widget-extension-body{padding:0;overflow:hidden}.widget-notes{width:100%;height:100%;resize:none;border:0;outline:0;background:transparent;color:inherit;font:inherit}@media(max-width:900px){.desktop-widget{transform:scale(.9);transform-origin:top left}}:root[data-reduced-motion="true"] .desktop-widget,:root[data-reduced-motion="true"] .desktop-icon,:root[data-reduced-motion="true"] .desktop-delete-zone{transition:none!important}` +
    `.widget-notes{height:calc(100% - 38px)}.note-toolbar{display:flex;gap:6px;margin-bottom:8px}.note-toolbar input{min-width:0;flex:1;font-weight:700}.note-toolbar input,.note-toolbar select,.note-toolbar button{border:0;border-radius:var(--os-radius-sm);background:color-mix(in srgb, var(--os-text-primary) 22%, transparent);color:inherit;padding:5px}.note-toolbar button.active{background:var(--os-accent);color:var(--os-on-color)}.desktop-widget[data-note-color="yellow"]{--note-tint:rgba(255,210,72,.38)}.desktop-widget[data-note-color="blue"]{--note-tint:rgba(72,155,255,.34)}.desktop-widget[data-note-color="green"]{--note-tint:rgba(66,190,118,.34)}.desktop-widget[data-note-color="pink"]{--note-tint:rgba(241,102,167,.34)}.desktop-widget[data-note-color="neutral"]{--note-tint:rgba(170,175,185,.28)}.desktop-widget[data-note-color]{background:linear-gradient(var(--note-tint),var(--note-tint)),var(--os-surface-overlay);backdrop-filter:blur(18px) saturate(130%)}` +
    `.desktop-icon-group>div button{display:inline-flex;align-items:center;gap:4px;max-width:100%;border:0;border-radius:var(--os-radius-sm);padding:4px 7px;background:var(--os-surface-3);color:inherit;font-size:var(--os-text-2xs);overflow:hidden;text-overflow:ellipsis}` +
    `.desktop-icon-name{position:absolute;z-index:1;inline-size:132px;transform:translateX(-24px);pointer-events:auto;box-sizing:border-box;padding:3px 7px;font:inherit;font-size:var(--os-text-sm);text-align:center;color:var(--os-text-primary);background:var(--os-surface-1);border:1px solid var(--os-accent);border-radius:var(--os-radius-sm);outline:0;user-select:text}` +
    `.desktop-icons{z-index:3}.desktop-groups{z-index:4}.desktop-widgets{z-index:2}` +
    `.desktop-icon i{color:#5b8def;filter:saturate(.75)}.desktop-icon:not(.desktop-system-icon) i.bi-file-earmark-fill{color:#d7dde8}.desktop-system-icon[data-system-icon="trash"] i{color:#8b95a7}.desktop-delete-zone{display:none!important}` +
    `.desktop-widget>.widget-body{height:100%;padding:16px}.is-editing .desktop-widget{outline:2px solid color-mix(in srgb,var(--os-accent) 75%,transparent);outline-offset:2px;cursor:move}.desktop-canvas-tools button.active{background:var(--os-accent);color:var(--os-on-color)}:root[data-ux-widget~="bg"] .desktop-widget{background:var(--os-ux-widget-bg)}:root[data-ux-widget~="border-color"] .desktop-widget{border-color:var(--os-ux-widget-border-color)}:root[data-ux-widget~="radius"] .desktop-widget{border-radius:var(--os-ux-widget-radius)}:root[data-ux-widget~="shadow"] .desktop-widget{box-shadow:var(--os-ux-widget-shadow)}:root[data-ux-widget~="backdrop"] .desktop-widget{backdrop-filter:var(--os-ux-widget-backdrop);-webkit-backdrop-filter:var(--os-ux-widget-backdrop)}` +
    `.desktop-widget{opacity:var(--widget-opacity,.9)}.widget-gallery article{position:relative;display:flex;flex-direction:column;gap:10px;padding:10px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-2);transition:border-color var(--os-motion-duration-fast),translate var(--os-motion-duration-fast),box-shadow var(--os-motion-duration-fast)}.widget-gallery article:hover,:root:not([data-input-modality="pointer"]) .widget-gallery article:has(:focus-visible){border-color:color-mix(in srgb,var(--os-accent) 60%,var(--os-border-color));translate:0 -2px;box-shadow:var(--os-shadow-md,0 6px 18px rgba(0,0,0,.25))}.widget-tile-preview{position:relative;block-size:96px;border-radius:var(--os-radius-sm);overflow:hidden;display:grid;place-items:center;background:linear-gradient(135deg,color-mix(in srgb,var(--os-accent) 22%,var(--os-surface-3)),var(--os-surface-3));color:var(--os-text-primary)}.widget-tile-text{display:grid;gap:2px;min-inline-size:0;text-align:start}.widget-tile-text b{font-size:var(--os-text-sm);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.widget-tile-text small{color:var(--os-text-secondary);font-size:var(--os-text-2xs);line-height:1.35}.widget-tile-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-block-start:auto}.widget-tile-status{display:inline-flex;align-items:center;gap:4px;font-size:var(--os-text-2xs);color:var(--os-success,#5fd08a);visibility:hidden}.widget-gallery article[data-on-desktop="true"] .widget-tile-status{visibility:visible}.desktop-composer .widget-gallery-add{display:inline-flex;align-items:center;gap:6px;margin-inline-start:auto;padding:6px 14px;border:0;border-radius:var(--os-radius-pill);background:var(--os-accent);color:var(--os-on-color);font-size:var(--os-text-xs);font-weight:650;transition:filter var(--os-motion-duration-fast),scale var(--os-motion-duration-fast)}.desktop-composer .widget-gallery-add:hover{filter:brightness(1.12)}.desktop-composer .widget-gallery-add:active{scale:.96}.desktop-composer .widget-gallery-add:focus-visible,.desktop-composer .widget-favorite:focus-visible{outline:2px solid var(--os-accent);outline-offset:2px}.widget-gallery article[data-on-desktop="true"] .widget-gallery-add{background:var(--os-surface-3);color:var(--os-text-primary);border:1px solid var(--os-border-color)}.desktop-composer.is-widget-gallery{width:min(760px,calc(100vw - 40px));max-height:calc(100vh - 96px);overflow:auto;padding:20px}.desktop-composer.is-widget-gallery header span{margin-inline-start:auto;font-size:var(--os-text-xs);color:var(--os-text-secondary)}.desktop-composer .widget-favorite{position:absolute;z-index:2;inset-block-start:16px;inset-inline-end:16px;inline-size:30px;block-size:30px;display:grid;place-items:center;padding:0;border:0;border-radius:50%;background:color-mix(in srgb,var(--os-surface-overlay) 70%,transparent);color:var(--os-text-secondary)}.desktop-composer .widget-favorite:hover{color:var(--os-text-primary)}.desktop-composer .widget-favorite.active{color:#f5b942}.wp{inline-size:78%;display:grid;gap:6px;font-size:var(--os-text-xs)}.wp-clock{grid-template-columns:1fr auto;align-items:center;padding:10px 12px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-surface-overlay) 80%,transparent)}.wp-clock b{font-size:calc(var(--os-text-base) * 1.6);line-height:1}.wp-clock i{color:var(--os-warning, #f6c75f);font-size:calc(var(--os-text-base) * 1.4)}.wp-search{grid-template-columns:auto 1fr;align-items:center;padding:9px 12px;border-radius:var(--os-radius-pill);background:color-mix(in srgb,var(--os-surface-overlay) 85%,transparent)}.wp-search i{color:var(--os-accent)}.wp-search span,.wp-line{display:block;block-size:6px;border-radius:3px;background:color-mix(in srgb,var(--os-text-secondary) 45%,transparent)}.wp-bars span{display:block;block-size:7px;border-radius:4px;background:color-mix(in srgb,var(--os-text-secondary) 25%,transparent);overflow:hidden}.wp-bars span::before{content:"";display:block;block-size:100%;inline-size:var(--v);background:var(--os-accent);border-radius:inherit}.wp-graph svg{inline-size:100%;block-size:58px;color:var(--os-accent)}.wp-note{inline-size:58%;padding:10px;border-radius:6px;background:#f7d774;rotate:-3deg;box-shadow:0 4px 10px rgba(0,0,0,.25)}.wp-note .wp-line{background:rgba(70,55,10,.35)}.wp-cal{grid-template-columns:repeat(7,1fr);gap:4px;inline-size:70%}.wp-cal span{aspect-ratio:1;border-radius:50%;background:color-mix(in srgb,var(--os-text-secondary) 30%,transparent)}.wp-cal span.on{background:var(--os-accent)}.wp-row{display:flex;justify-content:space-between;gap:8px;padding-block-end:4px;border-block-end:1px solid color-mix(in srgb,var(--os-border-color) 70%,transparent)}.wp-timer b{justify-self:center;font-size:calc(var(--os-text-base) * 1.6);font-variant-numeric:tabular-nums}.wp-links{grid-template-columns:repeat(3,auto);justify-content:center;gap:10px}.wp-links i{display:grid;place-items:center;inline-size:32px;block-size:32px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-surface-overlay) 80%,transparent);color:var(--os-accent)}@media (prefers-reduced-motion:reduce){.widget-gallery article,.desktop-composer .widget-gallery-add{transition:none}}:root[data-reduced-motion="true"] .widget-gallery article{transition:none;translate:none}.note-tabs{display:flex;gap:5px;overflow:auto;margin-bottom:8px}.note-tabs button{flex:0 0 auto;border:0;border-radius:var(--os-radius-pill);padding:5px 9px;background:color-mix(in srgb, var(--os-text-primary) 18%, transparent);color:inherit}.note-tabs button.active{background:var(--os-accent);color:var(--os-on-color)}.widget-config-composer form{display:grid;gap:12px;margin-top:14px}.widget-config-composer label{margin:0}.widget-config-composer select,.widget-config-composer textarea{width:100%;border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);background:var(--os-surface-2);color:inherit;padding:9px}.widget-config-composer textarea{min-height:100px;resize:vertical}.config-find{display:grid;grid-template-columns:1fr auto;gap:8px}.config-note{margin:0;font-size:var(--os-text-sm);color:var(--os-text-secondary)}.config-link{display:grid;grid-template-columns:1fr auto auto auto;align-items:center;gap:6px}.config-link span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.desktop-unsaved{position:absolute;inset-inline:0;inset-block-end:24px;margin-inline:auto;inline-size:fit-content;max-inline-size:90%;padding:8px 14px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-overlay);color:var(--os-text-primary)}.widget-quicklinks img{inline-size:32px;block-size:32px}` +
    `.desktop-icon,.desktop-widget,.desktop-icon-group{touch-action:none;user-select:none;-webkit-user-drag:none}.desktop-icon,.desktop-widget{cursor:grab}.desktop-icon:active,.desktop-widget:active,.is-dragging-desktop-item .desktop-icon,.is-dragging-desktop-item .desktop-widget{cursor:grabbing}.desktop-icon img,.desktop-icon i,.desktop-icon span{pointer-events:none}` +
    `.desktop-widget{display:flex;flex-direction:column;min-width:220px;min-height:150px}.desktop-widget.is-resizing{cursor:nwse-resize;outline:2px solid var(--os-accent);outline-offset:2px}.desktop-widget .widget-header{flex:0 0 36px;height:36px;padding:0 10px;display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--os-border-color);cursor:move}.desktop-widget .widget-header>span{min-width:0;display:flex;align-items:center;gap:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.desktop-widget .widget-header-actions{display:flex;align-items:center;gap:4px}.desktop-widget .widget-header-actions button{inline-size:26px;block-size:26px;border:0;border-radius:var(--os-radius-sm);background:transparent;color:inherit;display:grid;place-items:center;cursor:pointer}.desktop-widget .widget-header-actions button:hover{background:color-mix(in srgb,var(--os-accent) 16%,transparent)}.desktop-widget>.widget-body{flex:1;min-height:0;height:auto!important;padding:14px;overflow:auto}.widget-resize-handle{position:absolute;z-index:3;background:transparent}.widget-resize-se{right:3px;bottom:3px;inline-size:18px;block-size:18px;cursor:nwse-resize}.widget-resize-e{right:0;top:38px;bottom:18px;inline-size:8px;cursor:ew-resize}.widget-resize-s{left:18px;right:18px;bottom:0;block-size:8px;cursor:ns-resize}.widget-resize-se::after{content:"";position:absolute;right:3px;bottom:3px;inline-size:8px;block-size:8px;border-right:2px solid color-mix(in srgb,var(--os-text-secondary) 70%,transparent);border-bottom:2px solid color-mix(in srgb,var(--os-text-secondary) 70%,transparent);border-radius:1px}.widget-notes{height:calc(100% - 86px)!important;min-height:96px;line-height:1.45;padding:10px;border-radius:var(--os-radius-sm);background:color-mix(in srgb, var(--os-text-primary) 12%, transparent)!important}.note-colors{display:flex;gap:6px;margin:0 0 8px}.note-colors button{inline-size:18px;block-size:18px;border:2px solid transparent;border-radius:var(--os-radius-pill);cursor:pointer}.note-colors button.active{border-color:var(--os-text-primary);box-shadow:0 0 0 2px color-mix(in srgb, var(--os-text-primary) 18%, transparent)}.note-colors [data-note-color="yellow"]{background:#ffd24d}.note-colors [data-note-color="blue"]{background:#63a8ff}.note-colors [data-note-color="green"]{background:#46c477}.note-colors [data-note-color="pink"]{background:#f067a6}.note-colors [data-note-color="neutral"]{background:#9aa3af}.widget-task-form{display:flex;gap:8px;margin-bottom:10px}.widget-task-form input{min-width:0;flex:1;border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);background:var(--os-surface-2);color:inherit;padding:8px 10px}.widget-task-form button,.widget-timer-controls button{border:0;border-radius:var(--os-radius-sm);background:var(--os-accent);color:var(--os-on-color);padding:8px 11px;cursor:pointer}.widget-task-list{display:grid;gap:6px}.widget-task-row{display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-surface-2) 80%,transparent)}.widget-task-row span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}.widget-task-row input:checked+span{text-decoration:line-through;color:var(--os-text-secondary)}.widget-task-row button{border:0;background:transparent;color:var(--os-text-secondary);cursor:pointer}.widget-empty{margin:20px 0;text-align:center;color:var(--os-text-secondary)}.widget-timer-face{font-size:calc(var(--os-text-base) * 3);font-weight:800;letter-spacing:.04em;text-align:center;margin:18px 0 14px}.widget-timer-controls{display:flex;justify-content:center;gap:8px;margin-bottom:14px}.widget-timer-controls button+button{background:var(--os-surface-3);color:inherit}.widget-timer input[type=range]{width:100%}.widget-quicklinks{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:8px}.widget-quicklinks button{min-height:74px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:color-mix(in srgb,var(--os-surface-2) 84%,transparent);color:inherit;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:7px;cursor:pointer}.widget-quicklinks button:hover{background:color-mix(in srgb,var(--os-accent) 14%,var(--os-surface-2))}.widget-quicklinks i{font-size:calc(var(--os-text-base) * 1.571);color:var(--os-accent)}` +
    `.desktop-widget .widget-header{position:absolute;z-index:5;top:8px;left:8px;right:8px;height:32px;flex:0 0 auto;border:1px solid color-mix(in srgb,var(--os-border-color) 75%,transparent);border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-surface-overlay) 86%,transparent);backdrop-filter:blur(14px);opacity:0;translate:0 -5px;pointer-events:none;transition:opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard),translate var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.desktop-widget:hover .widget-header,.desktop-widget:focus-within .widget-header,.desktop-widget.is-resizing .widget-header{opacity:1;translate:0;pointer-events:auto}.desktop-widget .widget-header>span{font-size:var(--os-text-xs)}.desktop-widget .widget-header-actions button{background:color-mix(in srgb,var(--os-surface-2) 78%,transparent)}.desktop-widget>.widget-body{height:100%!important;padding:14px}.widget-resize-handle{opacity:0;transition:opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.desktop-widget:hover .widget-resize-handle,.desktop-widget:focus-within .widget-resize-handle,.desktop-widget.is-resizing .widget-resize-handle{opacity:1}.widget-resize-e{top:12px}.widget-notes{height:calc(100% - 46px)!important;min-height:72px;border:0!important;box-shadow:none!important;background:transparent!important;padding:4px 0 0!important;border-radius:0!important;resize:none}.sticky-note-sheet{height:100%;display:flex;flex-direction:column;gap:8px}.sticky-note-title{border:0!important;background:transparent!important;color:inherit!important;font-size:var(--os-text-lg);font-weight:800;padding:0!important;outline:0}.note-hover-tools,.note-colors{position:absolute;z-index:4;display:flex;gap:6px;opacity:0;pointer-events:none;transition:opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.note-hover-tools{right:12px;bottom:12px}.note-colors{left:12px;bottom:14px;margin:0}.desktop-widget:hover .note-hover-tools,.desktop-widget:focus-within .note-hover-tools,.desktop-widget:hover .note-colors,.desktop-widget:focus-within .note-colors{opacity:1;pointer-events:auto}.note-hover-tools button{inline-size:30px;block-size:30px;border:0;border-radius:var(--os-radius-sm);background:color-mix(in srgb, var(--os-text-primary) 24%, transparent);color:inherit;display:grid;place-items:center;cursor:pointer}.note-hover-tools button.active{background:var(--os-accent);color:var(--os-on-color)}.desktop-widget.widget-note{border-color:transparent;box-shadow:0 16px 36px color-mix(in srgb, var(--os-shadow-color) 24%, transparent);backdrop-filter:none}.desktop-widget.widget-note[data-note-color="yellow"]{background:#ffe68f;color:#292211}.desktop-widget.widget-note[data-note-color="blue"]{background:#b9dcff;color:#102236}.desktop-widget.widget-note[data-note-color="green"]{background:#bff0c9;color:#102515}.desktop-widget.widget-note[data-note-color="pink"]{background:#ffc4dd;color:#351323}.desktop-widget.widget-note[data-note-color="neutral"]{background:#e5e7eb;color:#1f2937}.desktop-widget.widget-note .widget-header{background:color-mix(in srgb, var(--os-on-color) 34%, transparent);border-color:color-mix(in srgb, var(--os-on-color) 38%, transparent)}.desktop-widget.widget-note .widget-body{padding:20px 18px 52px}.desktop-widget.widget-note .sticky-note-textarea::placeholder{color:color-mix(in srgb,currentColor 54%,transparent)}` +
    `.widget-clock-main{display:grid;gap:4px}.widget-clock-main strong{font-size:calc(var(--os-text-base) * 3.143);line-height:1;font-weight:850}.widget-clock-main span{margin:0;color:var(--os-text-secondary);font-size:var(--os-text-xs)}.widget-clock-zones{display:grid;gap:6px;margin-top:12px}.widget-clock-zones div{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:6px;border-top:1px solid color-mix(in srgb,var(--os-border-color) 70%,transparent);font-size:var(--os-text-xs)}.widget-clock-zones span{min-width:0;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.calendar-header{display:grid;grid-template-columns:32px 1fr 32px;align-items:center;gap:8px;margin-bottom:10px}.calendar-header h3{margin:0;text-align:center;font-size:var(--os-text-base)}.calendar-header button,.calendar-agenda button{border:0;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-surface-2) 84%,transparent);color:inherit;min-height:30px;cursor:pointer}.calendar-header button:hover,.calendar-agenda button:hover{background:color-mix(in srgb,var(--os-accent) 18%,var(--os-surface-2))}.calendar-grid button{border:0;border-radius:var(--os-radius-pill);background:transparent;color:inherit;min-height:27px;font-size:var(--os-text-xs);cursor:pointer}.calendar-grid button:hover{background:color-mix(in srgb,var(--os-accent) 18%,transparent)}.calendar-grid button.today{background:color-mix(in srgb,var(--os-accent) 72%,transparent);color:var(--os-on-color)}.calendar-grid button.has-events{text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:4px;text-decoration-color:var(--os-accent)}.calendar-grid button.today.has-events{text-decoration-color:currentColor}.calendar-grid button.selected{outline:2px solid var(--os-accent);outline-offset:1px}.calendar-agenda{margin-top:12px;padding-top:10px;border-top:1px solid color-mix(in srgb,var(--os-border-color) 70%,transparent);font-size:var(--os-text-xs)}.calendar-agenda>div{display:flex;align-items:center;justify-content:space-between;gap:10px}.calendar-agenda p{margin:8px 0 0;color:var(--os-text-secondary)}.news-row{width:100%;border:0;border-bottom:1px solid color-mix(in srgb,var(--os-border-color) 70%,transparent);background:transparent;text-align: start;cursor:pointer}.news-row:hover{color:var(--os-accent)}.news-row span{line-height:1.3}.system-tiles{height:100%;display:grid;grid-template-columns:repeat(4,minmax(74px,1fr));gap:10px;align-items:stretch}.system-tiles button{min-width:0;border:1px solid color-mix(in srgb,var(--os-border-color) 72%,transparent);border-radius:var(--os-radius-md);background:color-mix(in srgb,var(--os-surface-2) 76%,transparent);color:inherit;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:10px 8px;cursor:pointer}.system-tiles button:hover{background:color-mix(in srgb,var(--os-accent) 16%,var(--os-surface-2));border-color:color-mix(in srgb,var(--os-accent) 46%,var(--os-border-color))}.system-tiles i{font-size:calc(var(--os-text-base) * 2);color:var(--os-accent)}.system-tiles span{max-width:100%;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--os-text-xs)}.desktop-widget.widget-note{min-width:210px;min-height:160px}.desktop-widget.widget-note .widget-body{padding:18px 16px 48px}.desktop-widget.widget-note .widget-header{top:7px;left:7px;right:7px}.desktop-widget.widget-note .sticky-note-textarea{flex:1;min-height:0!important;width:100%;font-size:var(--os-text-base);overflow:auto}.note-task-form{display:flex;gap:6px}.note-task-form input{min-width:0;flex:1;border:0;border-bottom:1px solid color-mix(in srgb,currentColor 26%,transparent);background:transparent;color:inherit;padding:6px 0;outline:0}.note-task-form button{inline-size:28px;block-size:28px;border:0;border-radius:var(--os-radius-sm);background:color-mix(in srgb, var(--os-on-color) 28%, transparent);color:inherit;display:grid;place-items:center;cursor:pointer}.note-task-list{display:grid;gap:4px;overflow:auto;min-height:0}.note-task-row{display:flex;align-items:center;gap:7px;padding:5px 0;font-size:var(--os-text-sm)}.note-task-row span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}.note-task-row input:checked+span{text-decoration:line-through;opacity:.62}.note-task-row button{border:0;background:transparent;color:inherit;opacity:.56;cursor:pointer}.note-task-row button:hover{opacity:1}.note-hover-tools{right:10px;bottom:10px}.note-colors{left:10px;bottom:13px}.desktop-widget.widget-system .widget-body{overflow:hidden}.desktop-widget.widget-calendar .widget-body{overflow:hidden}@media(max-width:680px){.system-tiles{grid-template-columns:repeat(2,minmax(96px,1fr))}.widget-clock-main strong{font-size:calc(var(--os-text-base) * 2.571)}}` +
    `.widget-chrome-toggle{position:absolute;z-index:6;top:8px;right:8px;inline-size:28px;block-size:28px;border:0;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-surface-overlay) 74%,transparent);color:inherit;display:grid;place-items:center;opacity:0;pointer-events:none;cursor:pointer;transition:opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.desktop-widget:hover>.widget-chrome-toggle{opacity:1;pointer-events:auto}.desktop-widget.is-widget-chrome-open>.widget-chrome-toggle{opacity:0!important;pointer-events:none!important}.desktop-widget .widget-header{opacity:0!important;translate:0 -6px!important;pointer-events:none!important}.desktop-widget.is-widget-chrome-open .widget-header{opacity:1!important;translate:0!important;pointer-events:auto!important}.desktop-widget.is-widget-chrome-open .widget-resize-handle{opacity:1}.desktop-widget:not(.is-widget-chrome-open) .widget-resize-handle{opacity:0!important;pointer-events:none}.desktop-widget .widget-header{right:8px!important;max-width:calc(100% - 16px);height:30px!important}.desktop-widget .widget-header>span{display:none!important}.desktop-widget .widget-header-actions{margin-inline-start:auto}.clock-weather-main{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:16px;align-items:center}.widget-weather-summary{min-width:120px;display:grid;grid-template-columns:auto auto;justify-content:end;justify-items:end;align-items:center;column-gap:8px;row-gap:2px}.widget-weather-summary span,.widget-weather-summary small{grid-column:1 / -1}.widget-weather-summary i{font-size:calc(var(--os-text-base) * 1.714);color:var(--os-warning, #f6c75f)}.widget-weather-summary strong{font-size:calc(var(--os-text-base) * 2.143);line-height:1}.widget-weather-summary span,.widget-weather-summary small{margin:0;color:var(--os-text-secondary);font-size:var(--os-text-2xs);text-align:end}.widget-clock-zones:empty{display:none}.desktop-widget.widget-note{background:var(--note-bg,#fff1a8)!important;color:var(--note-ink,#2b2412)!important;border:0!important;border-radius:3px 7px 5px 4px!important;box-shadow:0 18px 34px var(--note-shadow,rgba(90,66,10,.26)),0 2px 0 color-mix(in srgb, var(--os-on-color) 45%, transparent) inset!important;backdrop-filter:none!important;opacity:1!important;transform:rotate(-.4deg)}.desktop-widget.widget-note:nth-of-type(2n){transform:rotate(.35deg)}.desktop-widget.widget-note .widget-body{height:100%!important;box-sizing:border-box;padding:14px 12px 10px!important;overflow:hidden!important}.desktop-widget.widget-note .sticky-note-sheet{height:100%;min-height:0;display:grid!important;grid-template-rows:auto minmax(0,1fr) auto;gap:8px}.desktop-widget.widget-note .sticky-note-title{width:calc(100% - 30px);min-width:0;border:0!important;background:transparent!important;color:inherit!important;-webkit-text-fill-color:currentColor;font-size:calc(var(--os-text-base) * 1.071)!important;line-height:1.15;padding:0!important;box-shadow:none!important;outline:0}.desktop-widget.widget-note textarea.sticky-note-textarea{display:block;width:100%!important;min-width:0;min-height:0!important;height:100%!important;box-sizing:border-box;flex:initial!important;border:0!important;border-radius:0!important;background:transparent!important;color:inherit!important;-webkit-text-fill-color:currentColor!important;box-shadow:none!important;outline:0!important;padding:0!important;resize:none!important;font-size:var(--os-text-base)!important;line-height:1.42}.desktop-widget.widget-note textarea.sticky-note-textarea::placeholder{color:color-mix(in srgb,currentColor 48%,transparent)!important}.desktop-widget.widget-note .note-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px}.desktop-widget.widget-note .note-colors{position:static!important;opacity:1!important;pointer-events:auto!important;display:flex;gap:5px}.desktop-widget.widget-note .note-colors button{inline-size:16px;block-size:16px;border:1px solid color-mix(in srgb, var(--os-scrim-color) 16%, transparent);box-shadow:0 1px 2px color-mix(in srgb, var(--os-shadow-color) 12%, transparent)}.desktop-widget.widget-note .note-actions{display:flex;gap:5px}.desktop-widget.widget-note .note-actions button{inline-size:26px;block-size:26px;border:0;border-radius:var(--os-radius-sm);background:color-mix(in srgb, var(--os-on-color) 28%, transparent);color:inherit;display:grid;place-items:center;cursor:pointer}.desktop-widget.widget-note .note-actions button:hover,.desktop-widget.widget-note .note-actions button.active{background:color-mix(in srgb, var(--os-on-color) 48%, transparent)}.desktop-widget.widget-note .widget-chrome-toggle{background:color-mix(in srgb, var(--os-on-color) 36%, transparent)}.desktop-widget.widget-note:not(:hover):not(.is-widget-chrome-open)>.widget-chrome-toggle{opacity:0!important;pointer-events:none!important}.news-row{display:grid!important;grid-template-columns:10px minmax(0,1fr);gap:2px 10px;padding:10px 0!important;color:inherit!important}.news-row::before{content:"";grid-row:1/4;inline-size:10px;block-size:48px;border-radius:var(--os-radius-sm);background:linear-gradient(180deg,#5b8def,#46c477)}.news-row b{font-size:var(--os-text-sm);line-height:1.3;font-weight:750}.news-row span{font-size:var(--os-text-2xs);color:var(--os-accent);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.news-row small{font-size:calc(var(--os-text-base) * 0.714);color:var(--os-text-muted)}.archived-notes{margin-top:14px;padding-top:12px;border-top:1px solid var(--os-border-color)}.archived-notes h3{font-size:var(--os-text-sm);margin:0 0 8px}.archived-notes button{width:100%;min-height:0!important;align-items:flex-start!important;text-align: start!important;padding:8px 10px!important;margin-bottom:6px}.archived-notes span,.archived-notes small{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}` +
    `.desktop-widget.widget-system .widget-body,.desktop-widget.widget-systemgraphs .widget-body{box-sizing:border-box;overflow:hidden}.system-widget-health{display:flex;align-items:center;gap:7px;margin-block-end:10px;font-size:var(--os-text-xs);font-weight:650}.system-widget-health>span{inline-size:8px;block-size:8px;margin:0;border-radius:50%;background:#3fb950;box-shadow:0 0 0 3px color-mix(in srgb,#3fb950 18%,transparent)}.system-widget-health[data-level="warning"]>span{background:#d29922}.system-widget-health[data-level="critical"]>span{background:#f85149}.system-widget-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(82px,1fr));gap:8px}.system-widget-grid>div{min-inline-size:0;display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:4px 6px;padding:8px;border:1px solid color-mix(in srgb,var(--os-border-color) 72%,transparent);border-radius:var(--os-radius-md);background:color-mix(in srgb,var(--os-surface-2) 72%,transparent)}.system-widget-grid i{grid-row:1/3;color:var(--os-accent);font-size:calc(var(--os-text-base) * 1.214)}.system-widget-grid span{margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--os-text-secondary);font-size:calc(var(--os-text-base) * 0.714)}.system-widget-grid strong{font-size:var(--os-text-base);font-variant-numeric:tabular-nums}.system-widget-grid progress{grid-column:2/4;inline-size:100%;block-size:5px;accent-color:var(--os-accent)}.system-widget-grid small{grid-column:2/4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--os-text-muted);font-size:calc(var(--os-text-base) * 0.643)}.system-widget-skeleton,.system-graphs-skeleton{block-size:100%;display:grid;grid-template-columns:repeat(2,1fr);gap:8px}.system-widget-skeleton span,.system-graphs-skeleton span{border-radius:var(--os-radius-md);background:linear-gradient(90deg,color-mix(in srgb,var(--os-surface-2) 80%,transparent),color-mix(in srgb,var(--os-surface-3) 94%,transparent),color-mix(in srgb,var(--os-surface-2) 80%,transparent));background-size:220% 100%;animation:system-widget-loading 1.5s ease-in-out infinite}.system-graphs-grid{block-size:100%;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:minmax(82px,1fr);gap:8px}.system-graphs-grid section{min-inline-size:0;min-block-size:0;padding:8px 10px;border:1px solid color-mix(in srgb,var(--os-border-color) 72%,transparent);border-radius:var(--os-radius-md);background:color-mix(in srgb,var(--os-surface-2) 70%,transparent);overflow:hidden}.system-graphs-grid header{block-size:auto;padding:0;border:0;display:flex;gap:8px;cursor:default;font-size:calc(var(--os-text-base) * 0.714);font-weight:650}.system-graphs-grid header span{min-inline-size:0;flex:1;margin:0;color:var(--os-text-secondary)}.system-graphs-grid header strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:calc(var(--os-text-base) * 0.714);font-variant-numeric:tabular-nums}.system-graph-canvas{inline-size:100%;block-size:48px;margin-block-start:4px;overflow:hidden}@keyframes system-widget-loading{to{background-position:-220% 0}}:root[data-reduced-motion="true"] .system-widget-skeleton span,:root[data-reduced-motion="true"] .system-graphs-skeleton span{animation:none}@media(max-width:520px){.system-graphs-grid{grid-template-columns:1fr}}` +
    `.desktop-widget.widget-fit-content{height:auto!important;min-height:var(--widget-h,150px)!important}.desktop-widget.widget-fit-content>.widget-body{flex:1 0 auto!important;overflow:hidden!important}.desktop-widget .widget-body,.desktop-widget .note-task-list,.desktop-widget .note-tabs{scrollbar-width:none}.desktop-widget .widget-body::-webkit-scrollbar,.desktop-widget .note-task-list::-webkit-scrollbar,.desktop-widget .note-tabs::-webkit-scrollbar{display:none}` +
    `.desktop-widget.widget-search{border-radius:var(--os-radius-lg)!important;min-height:54px!important;max-height:56px!important;height:56px!important;overflow:visible!important;z-index:50;transition:box-shadow var(--os-motion-duration-base) var(--os-motion-easing-standard),border-color var(--os-motion-duration-base) var(--os-motion-easing-standard)}.desktop-widget.widget-search.is-search-active{z-index:1000!important;box-shadow:0 0 0 2px var(--os-accent,#6366f1),0 16px 40px color-mix(in srgb, var(--os-shadow-color) 50%, transparent)!important;border-color:var(--os-accent,#6366f1)!important}.desktop-widget.widget-search .widget-header{display:none!important}.desktop-widget.widget-search.is-widget-chrome-open .widget-header{display:flex!important;opacity:1!important;pointer-events:auto!important}.desktop-widget.widget-search .widget-body{height:100%!important;padding:0!important;display:flex;align-items:center;overflow:visible!important;position:relative}.desktop-search-widget-bar{display:flex;align-items:center;gap:10px;width:100%;height:100%;padding:0 14px;cursor:text}.desktop-search-icon{width:32px;height:32px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-accent,#6366f1) 22%,transparent);color:var(--os-accent,#6366f1);display:grid;place-items:center;font-size:calc(var(--os-text-base) * 1.071);flex-shrink:0}.desktop-search-input{flex:1;min-width:0;height:100%;background:transparent!important;border:0!important;outline:0!important;box-shadow:none!important;color:var(--os-text-primary,#fff);font-size:var(--os-text-base);font-weight:500;padding:0 4px}.desktop-search-input:focus,.desktop-search-input:focus-visible{border:0!important;outline:0!important;box-shadow:none!important}.desktop-search-input::placeholder{color:var(--os-text-secondary,rgba(255,255,255,.6))}.desktop-search-clear{width:22px;height:22px;border-radius:50%;border:0;background:var(--os-surface-3,rgba(255,255,255,.14));color:var(--os-text-secondary,rgba(255,255,255,.75));display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:calc(var(--os-text-base) * 0.714);transition:all var(--os-motion-duration-fast) var(--os-motion-easing-standard);flex-shrink:0}.desktop-search-clear:hover{background:var(--os-surface-3,rgba(255,255,255,.25));color:var(--os-on-color);transform:scale(1.1)}.desktop-search-overlay-panel{position:absolute;top:calc(100% + 8px);left:0;width:100%;min-width:440px;max-height:420px;background:#161922;border:1px solid var(--os-border-color,rgba(255,255,255,.14));border-radius:var(--os-radius-md);box-shadow:0 18px 45px color-mix(in srgb, var(--os-shadow-color) 65%, transparent);z-index:1001;padding:6px;overflow:hidden;animation:omni-dropdown-appear var(--os-motion-duration-fast) cubic-bezier(.16,1,.3,1)}@keyframes omni-dropdown-appear{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}.desktop-search-results-scroll{max-height:408px;overflow-y:auto;display:flex;flex-direction:column;gap:2px}.desktop-search-item{display:flex;align-items:center;gap:12px;padding:8px 10px;border-radius:var(--os-radius-sm);cursor:pointer;transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard);user-select:none}.desktop-search-item:hover,.desktop-search-item.selected{background:color-mix(in srgb,var(--os-accent,#6366f1) 22%,transparent)}.desktop-search-item-icon{width:32px;height:32px;border-radius:var(--os-radius-sm);display:grid;place-items:center;font-size:var(--os-text-md);flex-shrink:0;background:var(--os-surface-2,rgba(255,255,255,.08));color:var(--os-accent,#6366f1)}.desktop-search-item-icon img{width:28px;height:28px;object-fit:contain}.desktop-search-item-details{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px;overflow:hidden}.desktop-search-item-title-row{display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden}.desktop-search-item-title{font-size:calc(var(--os-text-base) * 0.964);font-weight:600;color:var(--os-text-primary,#fff);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.desktop-search-item-subtitle{font-size:calc(var(--os-text-base) * 0.821);color:var(--os-text-secondary,rgba(255,255,255,.6));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.desktop-search-item-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}.omni-inline-actions{display:flex;align-items:center;gap:6px}.omni-inline-btn{display:inline-grid;place-items:center;width:28px;height:28px;padding:0;font-size:var(--os-text-sm);border-radius:var(--os-radius-sm);border:1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);background:color-mix(in srgb, var(--os-text-primary) 7%, transparent);color:color-mix(in srgb, var(--os-on-color) 85%, transparent);cursor:pointer;transition:all var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.omni-inline-btn:hover{background:color-mix(in srgb, var(--os-text-primary) 18%, transparent);border-color:color-mix(in srgb, var(--os-text-primary) 30%, transparent);color:var(--os-on-color);transform:scale(1.08)}.desktop-search-status{position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}.desktop-search-empty{padding:24px 16px;text-align:center;font-size:var(--os-text-sm);color:var(--os-text-secondary,rgba(255,255,255,.6))}`;

  desktopIconsAlignCommand = command({
    id: "desktop.icons.align", risk: "local-write",
    description: "Align the exact mounted current-workspace icons using the existing grid; verify saved and rendered positions without exposing file paths.",
    inputSchema: { type: "object", additionalProperties: false, required: ["workspace"], properties: { workspace: workspaceSchema } },
    verify: function (input) { return this.verifyIconAlignment(input); }
  }, function (input) { return this.applyIconAlignment(input); });

  desktopWidgetFavoriteSetCommand = command({
    id: "desktop.widget.favorite.set", risk: "local-write",
    description: "Set existing installed widget shortlist membership; verify saved preference without replacing another user composer.",
    inputSchema: { type: "object", additionalProperties: false, required: ["type", "workspace", "value"], properties: { type: { type: "string", maxLength: 64 }, workspace: workspaceSchema, value: { type: "boolean" } } },
    verify: function (input) { return this.verifyWidgetFavorite(input); }
  }, function (input) { return this.setWidgetFavorite(input); });

  desktopGroupCreateCommand = command({
    id: "desktop.group.create", risk: "local-write",
    description: "Create one existing desktop icon-group presentation record; verify saved identity/name/membership, not member files.",
    enabled: function () { return this.desktopGroupsMounted(); },
    inputSchema: { type: "object", additionalProperties: false, required: ["workspace", "name"], properties: { ...groupProperties, name: { type: "string", maxLength: 40 } } },
    verify: function (input, result) { return this.verifyDesktopGroup(input, result); }
  }, function (input) { return this.createDesktopGroup(input); });

  desktopGroupRenameCommand = command({
    id: "desktop.group.rename", risk: "local-write",
    description: "Rename an exact desktop icon group with optional inspected-name guard; verify saved literal name.",
    enabled: function () { return this.desktopGroupsMounted(); },
    inputSchema: { type: "object", additionalProperties: false, required: ["groupId", "workspace", "name"], properties: { ...groupProperties, name: { type: "string", maxLength: 40 }, expectedName: { type: "string", maxLength: 4096 } } },
    verify: function (input, result) { return this.verifyDesktopGroup(input, result); }
  }, function (input) { return this.renameDesktopGroup(input); });

  desktopGroupRemoveCommand = command({
    id: "desktop.group.remove", risk: "destructive",
    description: "Remove one exact desktop group presentation; member files are never deleted.",
    enabled: function () { return this.desktopGroupsMounted(); },
    inputSchema: { type: "object", additionalProperties: false, required: ["groupId", "workspace"], properties: groupProperties },
    verify: function (input, result) { return this.verifyDesktopGroup(input, result, false); }
  }, function (input) { return this.removeDesktopGroup(input); });

  desktopWidgetSystemSettingsOpenCommand = command({
    id: "desktop.widget.system.settings.open", risk: "local-write",
    description: "Open one existing System Status Settings shortcut; verify exact native window, not internal-view readiness.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId", "workspace", "view"], properties: { ...targetProperties, view: { type: "string", enum: ["wifi", "audio", "bluetooth", "display"] } } },
    verify: function (input, result, { signal }) { return this.verifyWidgetSystemSettings(input, result, signal); }
  }, function (input, { signal }) { return this.openWidgetSystemSettings(input, signal); });

  desktopWidgetSystemMetricsSetCommand = command({
    id: "desktop.widget.system.metrics.set", risk: "local-write",
    description: "Set existing System Status metric selection; verify saved preferences, not sensor accuracy.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","value"],
      properties: { ...targetProperties, value: { type: "array", maxItems: 4, items: { type: "string", enum: ["cpu", "memory", "pressure", "load"] } } } },
    verify: function (input, result) { return this.verifyWidgetSystem(input, result); }
  }, function (input) { return this.applyWidgetSystem(input); });

  desktopShortcutAppOpenCommand = command({
    id: "desktop.shortcut.app.open", risk: "local-write",
    description: "Launch an exact existing workspace shortcut through registry policy; verify native incarnation, not app readiness.",
    inputSchema: { type: "object", additionalProperties: false, required: ["appId", "workspace"], properties: { appId: { type: "string", maxLength: 256 }, workspace: workspaceSchema } },
    verify: function (input, result, { signal }) { return this.verifyAppShortcutOpen(input, result, signal); }
  }, function (input, { signal }) { return this.openAppShortcut(input, signal); });

  desktopWidgetClockConfigureCommand = command({
    id: "desktop.widget.clock.configure", risk: "local-write",
    description: "Set existing Clock/World preferences. location is the weather place: a town's name is looked up (refused when none is found), an empty one means the city of the time zone; latitude and longitude set the point exactly. Verifies durable fields, not weather network results.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","value"],
      properties: { ...targetProperties, value: { type: "object", additionalProperties: false, properties: {
          zones: { type: "array", maxItems: 64, items: { type: "string", maxLength: 128 } }, showWeather: { type: "boolean" },
          location: { type: "string", maxLength: 256 }, latitude: { type: "number", minimum: -90, maximum: 90 }, longitude: { type: "number", minimum: -180, maximum: 180 } } } } },
    verify: function (input, result) { return this.verifyWidgetClock(input, result); }
  }, function (input) { return this.applyWidgetClock(input); });

  desktopShortcutAppPresentSetCommand = command({
    id: "desktop.shortcut.app.present.set", risk: "local-write",
    description: "Set registry-app desktop shortcut membership in the exact current workspace; verify saved layout and mounted icon, not application launch.",
    inputSchema: { type: "object", additionalProperties: false, required: ["appId", "workspace", "value"], properties: {
          appId: { type: "string", maxLength: 256 }, workspace: workspaceSchema, value: { type: "boolean" } } },
    verify: function (input, _result, { signal }) { return this.verifyAppShortcutPresent(input, signal); }
  }, function (input, { signal }) { return this.setAppShortcutPresent(input, signal); });

  desktopSystemIconVisibleSetCommand = command({
    id: "desktop.system-icon.visible.set", risk: "local-write",
    description: "Set Home/Trash global visibility from the exact current workspace; verify saved preference and rendered membership.",
    inputSchema: { type: "object", additionalProperties: false, required: ["iconId", "workspace", "value"], properties: { iconId: { type: "string", enum: ["home", "trash"] }, workspace: workspaceSchema, value: { type: "boolean" } } },
    verify: function (input) { return this.verifySystemIconVisible(input); }
  }, function (input) { return this.setSystemIconVisible(input); });

  desktopSystemIconOpenCommand = command({
    id: "desktop.system-icon.open", risk: "local-write",
    description: "Open visible Home/Trash in Files; verify exact native window only, not directory readiness.",
    inputSchema: { type: "object", additionalProperties: false, required: ["iconId", "workspace"], properties: { iconId: { type: "string", enum: ["home", "trash"] }, workspace: workspaceSchema } },
    verify: function (input, result, { signal }) { return this.verifySystemIconOpen(input, result, signal); }
  }, function (input, { signal }) { return this.openSystemIcon(input, signal); });

  desktopWidgetPresentationSetCommand = command({
    id: "desktop.widget.presentation.set", risk: "local-write",
    description: "Set existing widget size/opacity preferences; verifies saved preferences, not displayed pixels.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","value"],
      properties: { ...targetProperties, value: { type: "object", additionalProperties: false, properties: { size: { type: "string", enum: ["compact", "default", "large"] }, opacity: { type: "number", minimum: 0.45, maximum: 1 } } } } },
    verify: function (input, result) { return this.verifyWidgetPresentation(input, result); }
  }, function (input) { return this.applyWidgetPresentation(input); });

  desktopWidgetQuicklinksOpenCommand = command({
    id: "desktop.widget.quicklinks.open", risk: "local-write",
    description: "Open one unique existing widget application link; verifies exact native window, not app readiness.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId", "workspace", "appId"], properties: { ...targetProperties, appId: { type: "string", maxLength: 256 } } },
    verify: function (input, result, { signal }) { return this.verifyWidgetQuickLink(input, result, signal); }
  }, function (input, { signal }) { return this.openWidgetQuickLink(input, signal); });

  desktopWidgetQuicklinksSetCommand = command({
    id: "desktop.widget.quicklinks.set", risk: "local-write",
    description: "Set which installed apps a Quick Links widget shows, in this order: value is the whole list of app IDs. An app that is not installed is refused; verifies the saved list.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId", "workspace", "value"], properties: { ...targetProperties, value: { type: "array", maxItems: 24, items: { type: "string", maxLength: 256 } } } },
    verify: function (input) { return this.verifyWidgetQuickLinks(input); }
  }, function (input) { return this.applyWidgetQuickLinks(input); });

  desktopWidgetCalendarMonthSetCommand = command({
    id: "desktop.widget.calendar.month.set", risk: "local-write",
    description: "Set one exact Calendar widget's internal month; verifies persisted fields, not application navigation.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","value"],
      properties: { ...targetProperties, value: { type: "object", additionalProperties: false, required: ["year", "month"], properties: { year: { type: "integer", minimum: 100, maximum: 9999 }, month: { type: "integer", minimum: 1, maximum: 12 } } } } },
    verify: function (input, result) { return this.verifyWidgetCalendar(input, result); }
  }, function (input) { return this.applyWidgetCalendar(input, "month", input.value); });

  desktopWidgetCalendarDateSelectCommand = command({
    id: "desktop.widget.calendar.date.select", risk: "local-write",
    description: "Select a real Gregorian date in one exact Calendar widget; verifies persisted fields.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","value"],
      properties: { ...targetProperties, value: { type: "string", maxLength: 10 } } },
    verify: function (input, result) { return this.verifyWidgetCalendar(input, result); }
  }, function (input) { return this.applyWidgetCalendar(input, "date", input.value); });

  desktopWidgetCalendarTodayCommand = command({
    id: "desktop.widget.calendar.today", risk: "local-write",
    description: "Select today's local date/month in the exact widget and verify persisted fields.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } },
    verify: function (input, result) { return this.verifyWidgetCalendar(input, result); }
  }, function (input) { return this.applyWidgetCalendar(input, "today"); });

  desktopWidgetNoteRestoreCommand = command({
    id: "desktop.widget.note.restore", risk: "local-write",
    description: "Restore one exact archived note into the current workspace with a new widget identity; verify saved content and archive absence.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } },
    verify: function (input, result) { return this.verifyRestoredNote(input, result); }
  }, function (input) { return this.restoreWorkspaceNote(input); });

  desktopWidgetCreateCommand = command({
    id: "desktop.widget.create", risk: "local-write",
    description: "Create one installed widget type in the exact current workspace; persist and verify membership.",
    inputSchema: { type: "object", additionalProperties: false, required: ["type", "workspace"], properties: { type: { type: "string", maxLength: 64 }, workspace: workspaceSchema, widgetId: { type: "string", maxLength: 128 }, keepGalleryOpen: { type: "boolean" } } },
    verify: function (_input, result) { return this.verifyWidgetMembership(result.widgetId, true); }
  }, function (input) { return this.createWorkspaceWidget(input); });

  desktopWidgetRemoveCommand = command({
    id: "desktop.widget.remove", risk: "destructive",
    description: "Remove the exact current-workspace widget and persist membership; Notes are archived by the existing human behavior.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } },
    verify: function (input) { return this.verifyWidgetMembership(input.widgetId, false); }
  }, function (input) { return this.removeWorkspaceWidget(input); });

  desktopWidgetTimerRunningSetCommand = command({
    id: "desktop.widget.timer.running.set", risk: "local-write",
    description: "Start or pause the exact Timer widget. Starting it also starts the panel clock's countdown, and the person is alerted with a sound and a notification when it ends.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","value"],
      properties: { ...targetProperties, value: { type: "boolean" } } },
    verify: function (input) { return { passed: this.readWidgetTimer(input).running === input.value, scope: "ui" }; }
  }, function (input) { return this.applyWidgetTimer(input, "running", input.value); });

  desktopWidgetTimerDurationSetCommand = command({
    id: "desktop.widget.timer.duration.set", risk: "local-write",
    description: "Set timer duration in 60-second steps (60–3600), stopping and resetting it; verifies UI model only.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace","value"],
      properties: { ...targetProperties, value: { type: "integer", minimum: 60, maximum: 3600 } } },
    verify: function (input) { const state = this.readWidgetTimer(input); return { passed: state.duration === input.value && state.remaining === input.value && !state.running, scope: "ui" }; }
  }, function (input) { return this.applyWidgetTimer(input, "duration", input.value); });

  desktopWidgetTimerResetCommand = command({
    id: "desktop.widget.timer.reset", risk: "destructive",
    description: "Stop/reset the exact timer; verifies UI model only, not durable persistence.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } },
    verify: function (input) { const state = this.readWidgetTimer(input); return { passed: !state.running && state.remaining === state.duration, scope: "ui" }; }
  }, function (input) { return this.applyWidgetTimer(input, "reset"); });

  desktopGroupsState = state({
    id: "desktop.groups.state",
    description: "Bounded current-workspace group IDs and member counts; no group names or file paths in bulk discovery.",
    inputSchema: { type: "object", additionalProperties: false }
  }, function () {
        const groups = (this.layout.groups || []).filter(item => this.isOnCurrentWorkspace(item));
        return { workspace: this.currentWorkspaceKey, mounted: this.desktopGroupsMounted(), coverage: this.desktopGroupsMounted() ? "partial" : "not-mounted", total: groups.length, truncated: groups.length > 128,
          groups: groups.slice(0,128).map(item => ({ groupId: item.id, itemCount: (item.items || []).length })) };
      });

  desktopGroupState = state({
    id: "desktop.group.state",
    description: "Explicitly requested group literal name and member count; no private member file paths.",
    inputSchema: { type: "object", additionalProperties: false, required: ["groupId", "workspace"], properties: groupProperties }
  }, function (input) { return this.readDesktopGroup(input); });

  desktopWidgetSystemSettingsState = state({
    id: "desktop.widget.system.settings.state",
    description: "Targeted available Settings shortcut view IDs and typed failure; no native control samples.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } }
  }, function (input) { return this.readWidgetSystemSettings(input); });

  desktopWidgetSystemState = state({
    id: "desktop.widget.system.state",
    description: "Exact System Status widget selected metric IDs; no process listing or telemetry content.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } }
  }, function (input) { return this.readWidgetSystem(input); });

  desktopWidgetClockState = state({
    id: "desktop.widget.clock.state",
    description: "Explicit targeted Clock/World preferences including configured location; not included in bulk discovery.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } }
  }, function (input) { return this.readWidgetClock(input); });

  desktopShortcutsState = state({
    id: "desktop.shortcuts.state",
    description: "Bounded current-workspace registry-app shortcut identities; no user file paths or application contents.",
    inputSchema: { type: "object", additionalProperties: false }
  }, function () { return this.readAppShortcuts(); });

  desktopSystemIconsState = state({
    id: "desktop.system-icons.state", private: { none: "whether the Home and Trash icons are shown, no files" }, returns: "own",
    description: "Home/Trash shortcut visibility and typed launch errors; excludes paths and user files.",
    inputSchema: { type: "object", additionalProperties: false }
  }, function () { return this.readSystemIcons(); });

  desktopWidgetPresentationState = state({
    id: "desktop.widget.presentation.state",
    description: "Exact widget preferred size/opacity; responsive rendered pixels may differ.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } }
  }, function (input) { return this.readWidgetPresentation(input); });

  desktopWidgetQuicklinksState = state({
    id: "desktop.widget.quicklinks.state",
    description: "Targeted bounded linked application identities and typed launch failure, no arbitrary component state.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } }
  }, function (input) { return this.readWidgetQuickLinks(input); });

  desktopWidgetCalendarState = state({
    id: "desktop.widget.calendar.state",
    description: "Exact Calendar widget internal Gregorian month and selected date; excludes agenda content.",
    inputSchema: { type: "object", additionalProperties: false, required: ["widgetId","workspace"],
      properties: { ...targetProperties } }
  }, function (input) { return this.readWidgetCalendar(input); });

  desktopWidgetsState = state({
    id: "desktop.widgets.state", private: { none: "which widgets are where, no note text and no links" }, returns: "others",
    description: "Widget catalog and bounded live layout identity; no note text, link destinations or private content.",
    inputSchema: { type: "object", additionalProperties: false }
  }, function () { return {
        workspace: this.currentWorkspaceKey,
        catalog: Object.keys(this.widgetCatalog).sort().map(type => ({ type, installed: this.installedWidgetTypes.has(type), favorite: Array.isArray(this.layout.widgetFavorites) && this.layout.widgetFavorites.includes(type) })),
        total: this.layout.widgets.length,
        archivedNotes: (this.layout.archivedWidgets || []).filter(item => item.type === "notes").slice(0, 128).map(item => ({ widgetId: item.id, archivedAt: item.archivedAt || null })),
        archivedNoteTotal: (this.layout.archivedWidgets || []).filter(item => item.type === "notes").length,
        truncated: this.layout.widgets.length > 128,
        widgets: this.layout.widgets.slice(0, 128).map(widget => ({
          id: widget.id, type: widget.type, workspace: widget.workspace || "0,0",
          visibleOnWorkspace: this.isOnCurrentWorkspace(widget),
          ...(widget.type === "notes" ? {
            selectedNoteId: noteSource(widget).id || widget.id,
            ...this.notePlacementState(widget)
          } : {}),
          ...(extensionId(widget.type) ? { extension: { id: extensionId(widget.type), installed: Boolean(this.extensionWidgets[widget.type]), shown: this.element?.querySelector?.(`[data-widget-id="${CSS.escape(widget.id)}"] iframe[data-loaded="true"]`) ? true : false } } : {}),
          ...(widget.type === "timer" ? { timer: { running: Boolean(widget.timerRunning), duration: Number(widget.timerDuration || 300), remaining: Number(widget.timerRemaining ?? widget.timerDuration ?? 300) } } : {}),
          geometry: Object.fromEntries(["x", "y", "w", "h"].map(key => [key, Number.isFinite(widget[key]) ? widget[key] : null]))
        }))
      }; });

  constructor(config = {}) {
    super(config);
    this.layout = this.loadLayout();
    this.files = new DesktopFiles(this);
    this.noteWidgets = new Map();
    this.timers = [];
    this._directoryChangedHandler = null;
    this._remoteHydrated = false;
    this._saveTimer = null;
    this.currentWorkspaceKey = "0,0";
    this.installedWidgetTypes = new Set(["search", "clock", "notes", "system", "systemgraphs"]);
    // Widgets a person wrote, "ext:<id>" -> descriptor, from UserExtensionRpc.list.
    this.extensionWidgets = {};
    this.systemMetricsSnapshot = null;
    this.localeSettings = { timezone: "", use24h: true };
    this.systemMetricsConsumerId = `desktop-widget:${crypto.randomUUID()}`;
    this._systemMetricsHandler = snapshot => {
      this.systemMetricsSnapshot = snapshot;
      this.refreshSystemWidgets();
    };
    this._systemMetricsRenewal = null;
    this._workspaceStateHandler = ({ state } = {}) => this.applyWorkspaceState(state);
  }

  onLanguageChanged() {
    if (this.element?.isConnected) {
      this.rerender();
    }
  }

  applyStyles() {
    const styleId = "OsDesktopCanvas-style";
    let styleElement = document.getElementById(styleId);
    if (!styleElement) {
      styleElement = document.createElement("style");
      styleElement.id = styleId;
      document.head.appendChild(styleElement);
    }
    if (styleElement.textContent !== OsDesktopCanvas.styles) {
      styleElement.textContent = OsDesktopCanvas.styles;
    }
    this.styleId = styleId;
  }

  loadLayout({ ignoreCache = false } = {}) {
    if (!ignoreCache) {
      try {
        const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null");
        if (saved?.widgets && saved?.positions) {
          return this.normalizeLayout(saved);
        }
      } catch {}
    }
    const starterWidgets = structuredClone(STARTER_WIDGETS);
    // The starter clock and search are centre-aligned (align: "center"): their x is recomputed from the
    // live work area at every render and resize, so this first value is only a starting guess.
    const clockWidget = starterWidgets.find(widget => widget.id === "starter-clock");
    const searchWidget = starterWidgets.find(widget => widget.id === "starter-search");
    if (clockWidget) {
      const workArea = this.getDesktopWorkArea();
      const centerX = Math.max(workArea.left + 24, Math.round(workArea.left + (workArea.right - workArea.left - clockWidget.w) / 2));
      clockWidget.x = centerX;
      clockWidget.y = workArea.top + 40;
      if (searchWidget) {
        searchWidget.x = centerX;
        searchWidget.y = clockWidget.y + (clockWidget.h || 160) + 16;
      }
    }
    return this.normalizeLayout({ widgets: starterWidgets, positions: {}, groups: [], launchers: [] });
  }

  normalizeLayout(layout = {}) {
    layout.widgets ||= [];
    layout.positions ||= {};
    layout.groups ||= [];
    layout.launchers ||= [];
    layout.hiddenSystemIcons ||= [];
    layout.widgetFavorites ||= [];
    layout.archivedWidgets ||= [];
    layout.fileWorkspaces ||= {};
    layout.widgets.forEach(item => { item.workspace ||= "0,0"; migrateWidgetAlignment(item); });
    layout.groups.forEach(item => { item.workspace ||= "0,0"; });
    layout.launchers.forEach(item => { item.workspace ||= "0,0"; });

    // Ensure desktop has universal search widget below clock if clock exists
    const hasSearch = layout.widgets.some(w => w.type === "search");
    const existingClock = layout.widgets.find(w => w.type === "clock" || w.id === "starter-clock");
    if (!hasSearch && existingClock) {
      layout.widgets.push({
        id: "starter-search",
        type: "search",
        ...(existingClock.align ? { align: existingClock.align } : {}),
        x: existingClock.x,
        y: existingClock.y + (existingClock.h || 160) + 16,
        w: existingClock.w,
        h: 56,
        workspace: existingClock.workspace || "0,0"
      });
    } else if (hasSearch && existingClock) {
      const search = layout.widgets.find(w => w.type === "search");
      if (search && search.y < existingClock.y + (existingClock.h || 160) && (search.y + (search.h || 56)) > existingClock.y) {
        search.x = existingClock.x;
        if (existingClock.align) search.align = existingClock.align;
        search.y = existingClock.y + (existingClock.h || 160) + 16;
      }
    }
    layout.widgets = layout.widgets.map(widget => {
      if (widget.type === "weather") {
        return {
          ...widget,
          type: "clock",
          showWeather: true,
          zones: widget.zones?.length ? widget.zones : [Intl.DateTimeFormat().resolvedOptions().timeZone],
          w: Math.max(Number(widget.w) || 0, WIDGET_CATALOG.clock.w),
          h: Math.max(Number(widget.h) || 0, WIDGET_CATALOG.clock.h)
        };
      }
      if (widget.type === "tasks") {
        return {
          ...widget,
          type: "notes",
          title: widget.title || "Tasks",
          color: widget.color || "blue",
          mode: "todo",
          text: (widget.tasks || []).map(task => task.text).join("\n")
        };
      }
      if (widget.type === "clock") {
        return {
          ...widget,
          showWeather: widget.showWeather !== false,
          // Without a chosen place the widget shows the weather of its time zone's city.
          ...(clockWeatherPlace(widget, this.homeZone) || { latitude: undefined, longitude: undefined, location: "" }),
          w: Math.max(Number(widget.w) || 0, WIDGET_CATALOG.clock.minW),
          h: Math.max(Number(widget.h) || 0, WIDGET_CATALOG.clock.minH)
        };
      }
      if (widget.type === "notes") {
        return {
          ...widget,
          w: Math.min(WIDGET_CATALOG.notes.maxW, Math.max(WIDGET_CATALOG.notes.minW, Number(widget.w) || WIDGET_CATALOG.notes.w)),
          h: Math.min(WIDGET_CATALOG.notes.maxH, Math.max(WIDGET_CATALOG.notes.minH, Number(widget.h) || WIDGET_CATALOG.notes.h))
        };
      }
      return widget;
    });
    return layout;
  }

  saveLayout() {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(this.layout));
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.persistLayout().catch(() => {}), 250);
  }

  async flushLayout() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    return this.persistLayout();
  }

  /** Saves the layout. When that fails the desktop says so and tries again until it is saved: only a saved change is there after a restart. */
  async persistLayout() {
    const snapshot = structuredClone(this.layout);
    try {
      await this.rpc("OSConfigurationRpc.saveSettings", { name: "desktop-canvas", settings: snapshot });
    } catch (error) {
      this.log.warn("Could not persist layout:", error);
      if (!this._componentDisposed) {
        clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => this.persistLayout().catch(() => {}), SAVE_RETRY_MS);
        this.showUnsaved(true);
      }
      throw error;
    }
    this.showUnsaved(false);
    return snapshot;
  }

  showUnsaved(unsaved) {
    this._layoutUnsaved = unsaved;
    let note = this.element?.querySelector?.("[data-desktop-unsaved]");
    if (unsaved && !note && this.element?.appendChild) {
      note = this.el("p", "desktop-unsaved");
      note.dataset.desktopUnsaved = "true";
      note.setAttribute("role", "status");
      this.element.appendChild(note);
    }
    if (!note) return;
    note.hidden = !unsaved;
    note.textContent = unsaved ? this.t("Your last change to the desktop isn't saved yet. Trying again…") : "";
  }

  async createWorkspaceWidget({ type, workspace, widgetId = crypto.randomUUID(), keepGalleryOpen = false }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "The current workspace changed");
    if (!this.widgetCatalog[type] || !this.installedWidgetTypes.has(type)) throw contractError("CONTROL_NOT_ACTIONABLE", extensionId(type) ? `No installed widget extension "${extensionId(type)}"; install it with UserExtensionRpc.install first` : "This widget type is not installed");
    if (typeof widgetId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(widgetId)) throw contractError("INVALID_COMMAND_INPUT", "Widget ID must be a bounded opaque identifier");
    if (this.layout.widgets.some(widget => widget.id === widgetId) || this.layout.archivedWidgets?.some(widget => widget.id === widgetId)) throw contractError("TARGET_ALREADY_EXISTS", "This widget ID already exists");
    const previous = new Set(this.layout.widgets.map(widget => widget.id));
    const rendering = this.commitWidget(type, keepGalleryOpen, widgetId);
    const added = this.layout.widgets.filter(widget => !previous.has(widget.id));
    if (added.length !== 1) throw contractError("AMBIGUOUS_TARGET", "Widget creation did not identify one new widget");
    if (added[0].id !== widgetId) throw contractError("STALE_TARGET", "Widget creation identity changed");
    this.applicationContract.notify("desktop.widgets.state");
    await rendering;
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "The current workspace changed");
    await this.flushLayout();
    return { widgetId, workspace, type };
  }

  async removeWorkspaceWidget({ widgetId, workspace }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "The current workspace changed");
    const widget = this.layout.widgets.find(item => item.id === widgetId && this.isOnCurrentWorkspace(item));
    if (!widget) throw contractError("TARGET_NOT_FOUND", "The exact widget is not available in this workspace");
    await this.removeWidgetById(widgetId);
    this.applicationContract.notify("desktop.widgets.state");
    await this.flushLayout();
    return { widgetId, workspace, archived: widget.type === "notes" };
  }

  async verifyWidgetMembership(widgetId, present) {
    const persisted = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    if (!Array.isArray(persisted?.widgets)) return { passed: false, scope: "persisted-layout", reason: "layout-unavailable" };
    const local = this.layout.widgets.some(widget => widget.id === widgetId);
    const saved = persisted.widgets.some(widget => widget.id === widgetId);
    return { passed: local === present && saved === present, scope: "persisted-layout", local, saved };
  }

  async hydrateLayout() {
    if (this._remoteHydrated) return;
    this._remoteHydrated = true;
    try {
      const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
      if (saved?.widgets && saved?.positions) {
        this.layout = this.normalizeLayout(saved);
      } else {
        // The server is the source of truth for per-user layout, and has
        // nothing saved for this account -- a genuinely fresh account, not
        // an error. localStorage (loaded synchronously in the constructor,
        // before we could know that) is scoped to this browser origin, not
        // to any one OS account, so on a machine that's had more than one
        // account use this desktop it can hold another account's stale
        // icon/widget positions. Reset to real starter defaults instead of
        // silently keeping whatever was cached, rather than risk
        // reapplying another account's saved layout to this one.
        this.layout = this.loadLayout({ ignoreCache: true });
      }
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(this.layout));
    } catch (error) {
      this.log.warn("Using local layout cache:", error);
    }
  }

  /** The clocks follow the time zone and the 24-hour clock at once, not only after the desktop was drawn again. */
  followLocale() {
    if (this._localeHandler) return;
    this._localeHandler = ({ name, settings } = {}) => {
      if (name !== "locale" || !settings) return;
      this.localeSettings = { ...this.localeSettings, ...settings };
      if (this.element?.isConnected) this.refreshWidgets(this.element);
    };
    (this.appClient?.socket || this.appClient?.rpcClient?.socket)?.on?.("SETTINGS_CHANGED", this._localeHandler);
  }

  async render() {
    this.followLocale();
    this.localeSettings = await this.rpc("OSConfigurationRpc.getSettings", { name: "locale" }).catch(() => this.localeSettings);
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas closed during rendering");
    await this.initializeWorkspaceState();
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas closed during rendering");
    await this.initializeContentExtensions();
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas closed during rendering");
    await this.hydrateLayout();
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas closed during rendering");
    await this.reconcileInstallerShortcut();
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas closed during rendering");
    this.applyStyles();
    if (this.element) this.releaseCommandBindings(this.element);
    this.element = this.el("section", "os-desktop-canvas");
    this.element.dataset.workspace = this.currentWorkspaceKey;
    this.element.setAttribute("aria-label", (globalThis.translationManager?.t("Desktop items and widgets") ?? "Desktop items and widgets"));
    this.element.style.visibility = this.overviewActive ? "hidden" : "visible";
    this.element.style.pointerEvents = this.overviewActive ? "none" : "auto";
    this.element.setAttribute("aria-hidden", String(Boolean(this.overviewActive)));
    this.element.addEventListener("dragover", event => {
      let hasFreshSharedDrag = false;
      try { hasFreshSharedDrag = Date.now() - JSON.parse(localStorage.getItem("appmage.desktop.pending-file-drag") || "null")?.timestamp < 30000; } catch {}
      if (hasFreshSharedDrag || event.dataTransfer.types.includes("text/uri-list") || event.dataTransfer.types.includes("application/x-appmage-file-list") || event.dataTransfer.types.includes("application/x-appmage-app")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = event.shiftKey ? "move" : "copy";
      }
    });
    this.element.addEventListener("drop", event => this.handleFileDrop(event));
    this.files?.bindDesktop(this.element);

    await this.renderIcons();
    await this.renderWidgets();
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas closed during rendering");
    if (this._layoutUnsaved) this.showUnsaved(true);
    // Overlaps are measured on screen, so only once this canvas is in the page: measured before
    // (all rects zero) every spot looked free and the starter search stayed under a taller clock.
    requestAnimationFrame(() => this.whenMounted().then(() => {
      if (this._componentDisposed || !this.element?.isConnected) return;
      this.resolveWidgetOverlaps();
      this.resolveIconOverlaps();
    }));
    this.refreshRemoteWidgets();
    this.watchRemoteWidgets();
    this.watchDesktop();
    return this.element;
  }

  async initializeWorkspaceState() {
    if (this.workspaceLocalization === undefined) {
      const settings = await this.rpc("OSConfigurationRpc.getSettings", { name: "workspaces" }).catch(() => null);
      this.workspaceLocalization = settings?.localizeDesktop !== false;
    }
    if (!this._workspaceEventsBound) {
      const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
      socket?.on?.("compositor-state-changed", this._workspaceStateHandler);
      this._workspaceEventsBound = true;
    }
    const state = await this.rpc("DesktopWindowRpc.getWorkspaceState").catch(() => null);
    this.applyWorkspaceState(state, false);
  }

  async initializeContentExtensions() {
    if (!this._contentEventsBound) {
      const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
      this._contentChangedHandler = ({ installed = [] } = {}) => {
        this.installedWidgetTypes = new Set(["clock", "notes", "system", "systemgraphs", ...installed.filter(id => id.startsWith("widget.")).map(id => id.slice(7)), ...Object.keys(this.extensionWidgets)]);
      };
      this._userExtensionsHandler = (detail) => this.onUserExtensionsChanged(detail).catch(error => this.log.warn("Could not reload or place widget extensions:", error));
      socket?.on?.("user-extensions-changed", this._userExtensionsHandler);
      this._contentApplyHandler = ({ contentType, runtimeId } = {}) => {
        if (contentType === "widget" && this.installedWidgetTypes.has(runtimeId)) this.commitWidget(runtimeId);
      };
      this._contentRemovedHandler = ({ contentType, runtimeId } = {}) => {
        if (contentType !== "widget") return;
        this.layout.widgets = (this.layout.widgets || []).filter(widget => widget.type !== runtimeId);
        this.layout.widgetFavorites = (this.layout.widgetFavorites || []).filter(type => type !== runtimeId);
        this.saveLayout();
        if (this.element?.isConnected) this.rerender();
      };
      socket?.on?.("app-center-content-changed", this._contentChangedHandler);
      socket?.on?.("app-center-content-apply", this._contentApplyHandler);
      socket?.on?.("app-center-content-removed", this._contentRemovedHandler);
      this._contentEventsBound = true;
    }
    const state = await this.rpc("AppCenterRpc.getContentExtensions").catch(() => null);
    if (state) this._contentChangedHandler(state);
    await this.loadExtensionWidgets(false).catch(error => this.log.warn("Could not load widget extensions:", error));
  }

  /** Every widget type: the built-in catalogue plus the installed widget extensions. */
  get widgetCatalog() {
    return { ...WIDGET_CATALOG, ...this.extensionWidgets };
  }

  /** Installed widget extensions. An uninstalled one's widgets leave the desktop. */
  /** An install, update or removal reloads them; UserExtensionRpc.place adds a widget once, on the workspace shown now. */
  async onUserExtensionsChanged(detail = {}) {
    await this.loadExtensionWidgets(true);
    // One of the desktop's own widgets (UserExtensionRpc.placeDesktopWidget) by its type, or an extension by id.
    const type = typeof detail?.type === "string" && Object.hasOwn(WIDGET_CATALOG, detail.type) ? detail.type : `${EXTENSION_PREFIX}${detail?.id}`;
    if (detail?.action === "unplace-widget") {
      const ids = this.layout.widgets.filter(widget => widget.type === type).map(widget => widget.id);
      for (const widgetId of ids) await this.removeWidgetById(widgetId);
      if (ids.length) await this.flushLayout();
      return ids;
    }
    if (detail?.action !== "place-widget" || !this.currentWorkspaceKey || this.layout.widgets.some(widget => widget.type === type)) return null;
    return this.createWorkspaceWidget({ type, workspace: this.currentWorkspaceKey });
  }

  async loadExtensionWidgets(rerender) {
    const listed = await this.rpc("UserExtensionRpc.list");
    const next = {};
    for (const item of Array.isArray(listed) ? listed : []) {
      if (item.broken || item.kind !== "widget") continue;
      const w = Math.round(item.size?.w || 300), h = Math.round(item.size?.h || 200) + 34;
      next[`${EXTENSION_PREFIX}${item.id}`] = { title: item.name, icon: item.icon || "puzzle", w, h, minW: Math.min(160, w), minH: Math.min(120, h), maxW: 900, maxH: 740, extension: true };
    }
    const before = Object.keys(this.extensionWidgets);
    for (const type of before) this.installedWidgetTypes.delete(type);
    this.extensionWidgets = next;
    for (const type of Object.keys(next)) this.installedWidgetTypes.add(type);
    const gone = before.filter(type => !next[type]);
    if (gone.length && (this.layout.widgets || []).some(widget => gone.includes(widget.type))) {
      this.layout.widgets = this.layout.widgets.filter(widget => !gone.includes(widget.type));
      this.layout.widgetFavorites = (this.layout.widgetFavorites || []).filter(type => !gone.includes(type));
      this.saveLayout();
      if (rerender && this.element?.isConnected) this.rerender();
    } else if (rerender && this.element?.isConnected && (this.layout.widgets || []).some(widget => next[widget.type])) {
      this.rerender(); // an updated extension shows its new markup
    } else {
      this.remountEmptyExtensionWidgets();
    }
    this.applicationContract?.notify?.("desktop.widgets.state");
  }

  /** Extension widgets on the desktop whose frame never arrived (an empty card) are mounted again. */
  remountEmptyExtensionWidgets() {
    for (const widget of this.layout?.widgets || []) {
      if (!extensionId(widget.type) || !this.extensionWidgets[widget.type]) continue;
      const card = this.element?.querySelector?.(`[data-widget-id="${cssId(widget.id)}"]`);
      const body = card?.querySelector?.(".widget-body");
      if (body && !body.childElementCount && !String(body.textContent ?? "").trim() && !card.dataset.mounting) {
        card.dataset.mounting = "true";
        this.mountExtensionWidget(widget, card).finally(() => { delete card.dataset.mounting; });
      }
    }
  }

  /**
   * A newer card for the same widget is on the desktop (a re-render while the extension was read). A card that is
   * not attached yet is not replaced: the first render builds the cards before the desktop is in the page, and
   * bailing out then left an empty frame until the next re-render (a test laptop's "Countdown Test", 2026-12-09).
   */
  widgetCardReplaced(widget, card) {
    const current = this.element?.querySelector?.(`[data-widget-id="${cssId(widget.id)}"]`);
    return Boolean(current && current !== card);
  }

  /** The sandboxed frame inside an extension widget's card. */
  async mountExtensionWidget(widget, card) {
    const body = card.querySelector(".widget-body");
    if (!body) return;
    body.classList.add("widget-extension-body");
    try {
      const { frame, loaded, extension } = await createExtensionFrame(this.rpc.bind(this), extensionId(widget.type), { title: this.widgetTitle(widget.type) });
      if (this.widgetCardReplaced(widget, card)) return;
      body.replaceChildren(frame);
      await loaded;
      // Declared live data (extension.json "channels"): the desktop reads it and posts it in.
      this.extensionData().attach(widget.id, frame, extension?.channels);
      this.applicationContract?.notify?.("desktop.widgets.state");
    } catch (error) {
      body.textContent = this.t("This widget could not be shown: ") + (error?.message || String(error));
    }
  }

  applyWorkspaceState(state, rerender = true) {
    this.overviewActive = Boolean(state?.overviewActive);
    if (this.element) {
      this.element.style.visibility = this.overviewActive ? "hidden" : "visible";
      this.element.style.pointerEvents = this.overviewActive ? "none" : "auto";
      this.element.setAttribute("aria-hidden", String(this.overviewActive));
    }
    const current = currentWorkspaceFor(state, state?.mainOutput); // the icons and widgets are on the main monitor
    if (!current) return;
    const next = `${current.workspaceX},${current.workspaceY}`;
    if (next === this.currentWorkspaceKey) return;
    this.currentWorkspaceKey = next;
    this.element?.setAttribute("data-workspace", next);
    if (rerender && this.element?.isConnected) this.rerender();
  }

  isOnCurrentWorkspace(item) {
    return !this.workspaceLocalization || (item?.workspace || "0,0") === this.currentWorkspaceKey;
  }

  watchDesktop() {
    this.watchAssistantOrb();
    this.watchViewport();
    if (this.desktopFolder && this.desktopFolder !== this._watchedFolder) {
      if (this._watchedFolder) this.rpc("FileManagerRpc.unwatchDirectory", { directoryPath: this._watchedFolder }).catch(() => {});
      this._watchedFolder = this.desktopFolder;
      this.rpc("FileManagerRpc.watchDirectory", { directoryPath: this.desktopFolder }).catch(() => {});
    }
    if (this._directoryChangedHandler) return;
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
    this._directoryChangedHandler = event => {
      if (this.desktopFolder && event?.directoryPath === this.desktopFolder) this.rerender();
    };
    socket?.on?.("directory-changed", this._directoryChangedHandler);
  }

  async renderIcons() {
    let files = [];
    try {
      this.desktopFolder = await this.files.folder();
      const result = await this.rpc("FileManagerRpc.listDirectory", { directoryPath: this.desktopFolder, showHidden: false });
      files = result?.files || [];
    } catch (error) {
      this.log.warn("Desktop directory unavailable:", error);
    }
    this.files?.adopt(files);
    const host = this.el("div", "desktop-icons");
    const hiddenSystemIcons = new Set(this.layout.hiddenSystemIcons || []);
    if (!hiddenSystemIcons.has("home")) host.appendChild(this.createSystemIcon({ id: "home", name: "Home", icon: "appmage-home", path: "~" }, 0));
    if (!hiddenSystemIcons.has("trash")) host.appendChild(this.createSystemIcon({ id: "trash", name: "Trash", icon: "appmage-trash", path: "~/.local/share/Trash/files" }, 1));
    const groups = (this.layout.groups || []).filter(group => this.isOnCurrentWorkspace(group));
    const groupedPaths = new Set(groups.flatMap(group => group.items || []));
    const localFiles = files.filter(file => (this.layout.fileWorkspaces[file.path] || "0,0") === this.currentWorkspaceKey);
    localFiles.filter(file => !groupedPaths.has(file.path)).forEach((file, index) => host.appendChild(this.createIcon(file, index + 2)));
    (this.layout.launchers || []).filter(app => this.isOnCurrentWorkspace(app)).forEach((app, index) => host.appendChild(this.createAppIcon(app, localFiles.length + index + 2)));
    this.element.appendChild(host);
    this.files?.drawn(host);
  }

  createSystemIcon(item, index) {
    const key = `system:${item.id}`;
    const button = this.button("desktop-icon desktop-system-icon", "");
    this.bindCommand(button, { commandId: "desktop.system-icon.open", event: "dblclick", input: () => ({ iconId: item.id, workspace: this.currentWorkspaceKey }) });
    button.dataset.systemIcon = item.id;
    const saved = this.layout.positions[key] || this.defaultIconPoint(index);
    button.style.left = `${saved.x}px`;
    button.style.top = `${saved.y}px`;
    button.innerHTML = `<img src="/assets/icons?name=${encodeURIComponent(item.icon)}" alt="" draggable="false"><span>${this.escape(this.t(item.name))}</span>`;
    this.bindItemMenu(button, [
      { type: "action", label: this.t("Open"), icon: "box-arrow-up-right", action: "desktop_icon_open", desktopItemType: "system", systemIconId: item.id, path: item.path },
      { type: "action", label: this.t("Hide from desktop"), icon: "eye-slash", action: "desktop_system_icon_hide", systemIconId: item.id }
    ]);
    this.makeMovable(button, key);
    return button;
  }

  createAppIcon(app, index) {
    const button = this.button("desktop-icon desktop-app-icon", "");
    button.dataset.appId = app.id;
    this.bindCommand(button, { commandId: "desktop.shortcut.app.open", event: "dblclick", input: () => ({ appId: app.id, workspace: this.currentWorkspaceKey }) });
    const key = `app:${app.id}`;
    const saved = this.layout.positions[key] || this.defaultIconPoint(index);
    button.style.left = `${saved.x}px`;
    button.style.top = `${saved.y}px`;
    button.innerHTML = `<img src="/assets/icons?name=${encodeURIComponent(app.icon || app.id)}" alt=""><span ${appNameMark(app)}>${this.escape(appName(app, (text) => this.t(text)))}</span>`;
    button.draggable = false;
    button.addEventListener("dragstart", event => {
      event.dataTransfer.setData("text/plain", app.id);
      event.dataTransfer.setData("application/x-appmage-app", JSON.stringify(app));
    });
    this.bindItemMenu(button, [
      { type: "action", label: this.t("Open"), icon: "box-arrow-up-right", action: "desktop_icon_open", desktopItemType: "app", desktopAppId: app.id },
      { type: "action", label: this.t("Remove shortcut"), icon: "x-circle", action: "desktop_app_shortcut_remove", desktopAppId: app.id }
    ]);
    this.makeMovable(button, key);
    return button;
  }

  createIcon(file, index) {
    const open = () => this.openPath(file.path, file.isDir);
    const button = this.button("desktop-icon", "");
    button.addEventListener("dblclick", open);
    // Space: Quick Look over the desktop's files, at this one
    // not-a-text-field: an icon button
    button.addEventListener("keydown", event => {
      if (this.files.key(event, file)) return;
      if (event.key !== " " || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      void this.quickLookIcon(file.path);
    });
    button.draggable = false;
    button.dataset.path = file.path;
    const saved = this.layout.positions[file.path] || this.defaultIconPoint(index);
    button.style.left = `${saved.x}px`;
    button.style.top = `${saved.y}px`;
    button.innerHTML = `<i class="bi ${file.isDir ? "bi-folder-fill" : "bi-file-earmark-fill"}"></i><span data-i18n-skip>${this.escape(file.name)}</span>`;
    button.addEventListener("dragstart", event => {
      event.dataTransfer.effectAllowed = "copyMove";
      event.dataTransfer.setData("text/uri-list", `file://${encodeURI(file.path)}`);
      event.dataTransfer.setData("application/x-appmage-desktop-item", file.path);
    });
    this.files.bindIcon(button, file);
    // Open and Rename are about one file.
    const one = () => this.files.targets(file.path).length < 2;
    this.bindItemMenu(button, () => [
      ...(one() ? [{ type: "action", label: "Open", icon: "box-arrow-up-right", action: "desktop_icon_open", desktopItemType: "file", path: file.path, isDir: file.isDir },
      { type: "divider" }] : []),
      { type: "action", label: "Cut", icon: "scissors", shortcut: "Ctrl+X", action: "desktop_file_cut", path: file.path },
      { type: "action", label: "Copy", icon: "files", shortcut: "Ctrl+C", action: "desktop_file_copy", path: file.path },
      ...(one() ? [{ type: "action", label: "Rename", icon: "pencil", shortcut: "F2", action: "desktop_file_rename", path: file.path, isDir: file.isDir }] : []),
      { type: "divider" },
      { type: "action", label: "Move to Trash", icon: "trash3", shortcut: "Delete", action: "desktop_file_trash", path: file.path }
    ]);
    this.makeMovable(button, file.path);
    return button;
  }

  /** Quick Look (owned by Files) over the desktop's file icons, in their order, at `path`. */
  quickLookIcon(path) {
    const items = [...(this.element?.querySelectorAll(".desktop-icon[data-path]") || [])].map(icon => ({
      path: icon.dataset.path, name: icon.querySelector("span")?.textContent || "", isDir: Boolean(icon.querySelector(".bi-folder-fill"))
    }));
    const index = Math.max(0, items.findIndex(item => item.path === path));
    return this.rpc("DesktopWindowRpc.openTransientSurface", {
      component: "quick_look", lane: "modal", placement: "center",
      source: { coordinateSpace: "screen", surface: shellSurfaceId() },
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true },
      props: { items: items.slice(0, 2000), index }
    }).catch(error => this.log.warn("Quick Look unavailable", { error: error?.message }));
  }

  async releaseNoteWidgets() {
    const children = [...this.noteWidgets.values()];
    this.noteWidgets.clear();
    await Promise.all(children.map(child => this.releaseChild(child)));
  }

  notePlacementState(widget) {
    const child = this.noteWidgets.get(widget);
    const live = child && !child._componentDisposed && child.widget === widget && child.element?.isConnected !== false;
    return {
      componentInstanceId: live ? child._componentCapabilityInstanceId || null : null,
      readinessPhase: live ? child._componentCapabilityReady ? "ready" : "loading" : "not-mounted"
    };
  }

  async mountNoteWidget(widget, card, root) {
    if (this.noteWidgets.has(widget)) throw contractError("AMBIGUOUS_TARGET", "Note record is already mounted");
    const child = new DesktopNotesWidget({ canvas: this, widget, body: card.querySelector(".widget-body") });
    this.noteWidgets.set(widget, child);
    try {
      await this.initializeChild(child);
      if (this._componentDisposed || this.element !== root || this.noteWidgets.get(widget) !== child || !this.layout.widgets.includes(widget))
        throw contractError("STALE_TARGET", "Note placement changed during initialization");
      child.render();
      return child;
    } catch (error) {
      if (this.noteWidgets.get(widget) === child) this.noteWidgets.delete(widget);
      await this.releaseChild(child);
      throw error;
    }
  }

  async renderWidgets() {
    const root = this.element;
    await this.releaseNoteWidgets();
    if (this._componentDisposed || this.element !== root) throw contractError("STALE_TARGET", "Canvas changed during widget composition");
    const host = this.el("div", "desktop-widgets");
    root.appendChild(host);
    for (const widget of this.layout.widgets.filter(widget => this.isOnCurrentWorkspace(widget))) {
      const card = this.createWidget(widget);
      host.appendChild(card);
      if (widget.type === "notes") await this.mountNoteWidget(widget, card, root);
    }
    this.refreshWidgets(host);
    this.scheduleWidgetRefresh(host);
    this.reconcileSystemMetricsSubscription();
  }

  scheduleWidgetRefresh(host) {
    const previous = new Set([this._widgetTimeout, this._widgetInterval]);
    this.timers = this.timers.filter(timer => !previous.has(timer));
    if (this._widgetTimeout) clearTimeout(this._widgetTimeout);
    if (this._widgetInterval) clearInterval(this._widgetInterval);
    this._widgetTimeout = null;
    this._widgetInterval = null;

    const visibleWidgets = this.layout.widgets.filter(widget => this.isOnCurrentWorkspace(widget));
    if (visibleWidgets.length === 0) return;

    const hasActiveSecondTimer = visibleWidgets.some(w => w.type === "timer" && w.timerRunning);
    if (hasActiveSecondTimer) {
      this._widgetInterval = setInterval(() => this.refreshWidgets(host), 1000);
      this.timers.push(this._widgetInterval);
      return;
    }

    const now = new Date();
    const delay = (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 50;
    this._widgetTimeout = setTimeout(() => {
      this._widgetTimeout = null;
      this.refreshWidgets(host);
      this._widgetInterval = setInterval(() => this.refreshWidgets(host), 60_000);
      this.timers.push(this._widgetInterval);
    }, delay);
    this.timers.push(this._widgetTimeout);
  }


  renderGroups() {
    const host = this.el("div", "desktop-groups");
    (this.layout.groups || []).filter(group => this.isOnCurrentWorkspace(group)).forEach(group => {
      const card = this.el("section", "desktop-icon-group");
      card.dataset.groupId = group.id;
      card.style.left = `${group.x || 24}px`;
      card.style.top = `${group.y || 500}px`;
      card.innerHTML = `<header><i class="bi bi-folder-fill"></i><span data-i18n-skip>${this.escape(group.name)}</span><b>${group.items?.length || 0}</b></header><div>${(group.items || []).map(path => `<button type="button" data-group-path="${this.escape(path)}" title="${this.escape(path)}"><i class="bi bi-file-earmark"></i>${this.escape(path.split("/").pop())}</button>`).join("") || "Drop desktop icons here"}</div>`;
      card.querySelectorAll("[data-group-path]").forEach(button => button.addEventListener("click", () => this.rpc("DesktopAppRegistryRpc.openFile", { filePath: button.dataset.groupPath }).catch(() => {})));
      card.addEventListener("dragover", event => { if (event.dataTransfer.types.includes("application/x-appmage-desktop-item")) event.preventDefault(); });
      card.addEventListener("drop", event => {
        event.preventDefault();
        const path = event.dataTransfer.getData("application/x-appmage-desktop-item");
        if (path && !group.items.includes(path)) { group.items.push(path); this.saveLayout(); this.rerender(); }
      });
      this.makeMovable(card, group.id, group);
      this.bindItemMenu(card, [
        { type: "action", label: "Rename", icon: "pencil", action: "desktop_group_rename", groupId: group.id },
        { type: "action", label: "Remove group", icon: "x-circle", action: "desktop_group_remove", groupId: group.id }
      ]);
      host.appendChild(card);
    });
    this.element.appendChild(host);
  }

  addGroup() { this.showComposer("group"); }

  commitGroup(name, workspace = this.currentWorkspaceKey) {
    return this.applicationContract.execute("desktop.group.create", { name, workspace });
  }

  resolveDesktopGroup({ groupId, workspace }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "Current workspace changed");
    const matches = (this.layout.groups || []).filter(item => item.id === groupId);
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Group identity is not unique");
    if (!matches[0] || !this.isOnCurrentWorkspace(matches[0])) throw contractError("TARGET_NOT_FOUND", "Exact group is unavailable");
    return matches[0];
  }

  desktopGroupsMounted() { return Boolean(this.element?.querySelector('.desktop-groups')?.isConnected); }

  readDesktopGroup(target) {
    const group = this.resolveDesktopGroup(target);
    return { groupId: group.id, workspace: group.workspace || "0,0", name: String(group.name || "").slice(0,40), itemCount: (group.items || []).length };
  }

  async createDesktopGroup({ name, workspace, groupId = crypto.randomUUID() }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "Current workspace changed");
    const label = validatedDesktopGroupName(name);
    if (typeof groupId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(groupId)) throw contractError("INVALID_COMMAND_INPUT", "Group identity must be bounded");
    if ((this.layout.groups || []).some(item => item.id === groupId)) throw contractError("TARGET_ALREADY_EXISTS", "Group identity already exists");
    const group = { id: groupId, name: label, items: [], x: 24, y: 500, workspace };
    this.layout.groups ||= []; this.layout.groups.push(group);
    this.saveLayout(); await this.rerender(); await this.flushLayout();
    if (this.resolveDesktopGroup({ groupId, workspace }) !== group) throw contractError("STALE_TARGET", "Created group changed during save");
    this.applicationContract.notify("desktop.groups.state"); return this.readDesktopGroup({ groupId, workspace });
  }

  async renameDesktopGroup({ name, expectedName, ...target }) {
    const group = this.resolveDesktopGroup(target), label = validatedDesktopGroupName(name);
    if (expectedName !== undefined && group.name !== expectedName) throw contractError("STALE_TARGET", "Group name changed since inspection");
    group.name = label; this.saveLayout(); await this.rerender(); await this.flushLayout();
    if (this.resolveDesktopGroup(target) !== group) throw contractError("STALE_TARGET", "Group changed during save");
    this.applicationContract.notify("desktop.group.state"); return this.readDesktopGroup(target);
  }

  async removeDesktopGroup(target) {
    const group = this.resolveDesktopGroup(target);
    this.layout.groups = this.layout.groups.filter(item => item !== group);
    this.saveLayout(); await this.rerender(); await this.flushLayout();
    if (target.workspace !== this.currentWorkspaceKey || this.layout.groups.some(item => item.id === target.groupId)) throw contractError("STALE_TARGET", "Removed group was replaced");
    this.applicationContract.notify("desktop.groups.state"); return { groupId: target.groupId, removed: true };
  }

  async verifyDesktopGroup(target, result, present = true) {
    const groupId = result.groupId || target.groupId;
    const assert = () => {
      if (target.workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "Current workspace changed");
      if (present && JSON.stringify(this.readDesktopGroup({ groupId, workspace: target.workspace })) !== JSON.stringify(result)) throw contractError("STALE_TARGET", "Group changed during verification");
    };
    assert(); const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" }); assert();
    const matches = (saved?.groups || []).filter(item => item.id === groupId);
    return { passed: present ? matches.length === 1 && matches[0].name === result.name && (matches[0].workspace || "0,0") === result.workspace && (matches[0].items || []).length === result.itemCount
      : matches.length === 0 && !this.layout.groups.some(item => item.id === groupId), scope: "persisted-group-presentation-not-member-files" };
  }

  addWidget() { this.showComposer("widget"); }

  async commitWidget(type, keepGalleryOpen = false, widgetId = crypto.randomUUID()) {
    const descriptor = this.widgetCatalog[type];
    if (!descriptor) return;
    const workArea = this.getDesktopWorkArea();
    const widget = {
      id: widgetId,
      workspace: this.currentWorkspaceKey,
      type,
      x: workArea.left + 40,
      y: workArea.top + 32,
      w: descriptor.w,
      h: descriptor.h,
      zones: ["UTC", Intl.DateTimeFormat().resolvedOptions().timeZone],
      title: type === "notes" ? "Sticky note" : "",
      color: "yellow",
      mode: "note",
      text: "",
      tasks: [],
      links: [
        { label: "Files", appId: "org.appmage.Files", icon: "folder2-open" },
        { label: "Settings", appId: "org.appmage.Settings", icon: "gear" },
        { label: "Terminal", appId: "org.appmage.Terminal", icon: "terminal" }
      ],
      timerDuration: 300,
      timerRemaining: 300,
      timerRunning: false
    };
    const point = this.findAvailableWidgetPoint(widget.w, widget.h, widget.x, widget.y);
    widget.x = point.x;
    widget.y = point.y;
    this.layout.widgets.push(widget);
    this.saveLayout();
    if (!keepGalleryOpen) return this.rerender();
    const host = this.element.querySelector(".desktop-widgets");
    const card = this.createWidget(widget);
    host?.appendChild(card);
    if (widget.type === "notes") await this.mountNoteWidget(widget, card, this.element);
    this.refreshWidgets(host);
    this.refreshRemoteWidgets();
    this.saveLayout();
    const count = this.element.querySelector("[data-widget-added-count]");
    if (count) count.textContent = this.t("{count} added", { count: Number(count.dataset.widgetAddedCount || 0) + 1 });
    if (count) count.dataset.widgetAddedCount = String(Number(count.dataset.widgetAddedCount || 0) + 1);
    const gallery = this.element.querySelector(".desktop-composer.is-widget-gallery");
    if (gallery) this.refreshWidgetGalleryPlacement(gallery);
  }

  toggleWidgetFavorite(type) {
    return this.applicationContract.execute("desktop.widget.favorite.set", { type, workspace: this.currentWorkspaceKey, value: !(this.layout.widgetFavorites || []).includes(type) });
  }

  assertWidgetFavorite(target) {
    if (target.workspace !== this.currentWorkspaceKey || this.applicationContract.destroyed) throw contractError("STALE_TARGET", "Widget catalog workspace changed");
    if (!Object.hasOwn(this.widgetCatalog, target.type) || !this.installedWidgetTypes.has(target.type)) throw contractError("CONTROL_NOT_ACTIONABLE", "Widget type is not installed");
    if (this.layout.widgetFavorites !== undefined && !Array.isArray(this.layout.widgetFavorites)) throw contractError("STATE_UNAVAILABLE", "Widget favorites are unavailable");
    if ((this.layout.widgetFavorites || []).filter(type => type === target.type).length > 1) throw contractError("AMBIGUOUS_TARGET", "Favorite membership is not unique");
  }

  async setWidgetFavorite(target) {
    this.assertWidgetFavorite(target);
    if (typeof target.value !== "boolean") throw contractError("INVALID_COMMAND_INPUT", "Favorite membership must be boolean");
    const composer = this.element?.querySelector('.desktop-composer') || null;
    if (composer && !composer.querySelector('.widget-gallery')) throw contractError("CONTROL_NOT_ACTIONABLE", "Another user composer is active");
    const before = this.layout.widgetFavorites || [];
    if (before.includes(target.type) !== target.value) {
      this.layout.widgetFavorites = target.value ? [...before, target.type] : before.filter(type => type !== target.type);
      this.saveLayout(); await this.flushLayout();
    }
    this.assertWidgetFavorite(target);
    if ((this.element?.querySelector('.desktop-composer') || null) !== composer || (composer && !composer.isConnected)) throw contractError("STALE_TARGET", "Widget gallery was replaced or dismissed");
    if (composer) this.refreshWidgetGalleryFavorites(composer);
    this.applicationContract.notify("desktop.widgets.state");
    return { type: target.type, value: target.value };
  }

  async verifyWidgetFavorite(target) {
    this.assertWidgetFavorite(target);
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" }); this.assertWidgetFavorite(target);
    if (saved?.widgetFavorites !== undefined && !Array.isArray(saved.widgetFavorites)) throw contractError("STATE_UNAVAILABLE", "Saved favorites are unavailable");
    const count = (saved?.widgetFavorites || []).filter(type => type === target.type).length;
    return { passed: count === Number(target.value) && (this.layout.widgetFavorites || []).includes(target.type) === target.value, scope: "persisted-favorite-membership" };
  }

  /** One gallery tile: a small live preview, what the widget is for, its shortlist star and a real Add button. */
  widgetTileMarkup(type, item, favorite) {
    const star = this.t(favorite ? "Remove from shortlist" : "Shortlist widget");
    const description = WIDGET_DESCRIPTIONS[type] ? this.t(WIDGET_DESCRIPTIONS[type]) : "";
    return `<article data-widget-tile="${this.escape(type)}" data-on-desktop="false">
      <div class="widget-tile-preview" aria-hidden="true">${this.widgetPreviewMarkup(type, item)}</div>
      <button type="button" class="widget-favorite ${favorite ? "active" : ""}" data-favorite-widget="${this.escape(type)}" aria-pressed="${favorite}" title="${star}" aria-label="${star}"><i class="bi bi-star${favorite ? "-fill" : ""}"></i></button>
      <div class="widget-tile-text"><b>${this.escape(this.widgetTitle(type))}</b>${description ? `<small>${this.escape(description)}</small>` : ""}</div>
      <div class="widget-tile-footer"><span class="widget-tile-status"><i class="bi bi-check-circle-fill"></i>${this.t("On desktop")}</span><button type="button" class="widget-gallery-add" data-widget="${this.escape(type)}"><i class="bi bi-plus-lg"></i><span data-widget-add-label>${this.t("Add")}</span></button></div>
    </article>`;
  }

  /** A miniature of the widget, drawn from live values where the canvas has them (the time, the weather). */
  widgetPreviewMarkup(type, item = {}) {
    const now = new Date();
    const time = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: this.localeSettings?.use24h === false });
    const line = width => `<span class="wp-line" style="inline-size:${width}%"></span>`;
    switch (type) {
      case "clock": return `<div class="wp wp-clock"><b>${this.escape(time)}</b><i class="bi bi-cloud-sun-fill"></i>${line(55)}</div>`;
      case "search": return `<div class="wp wp-search"><i class="bi bi-search"></i><span></span></div>`;
      case "system": return `<div class="wp wp-bars"><span style="--v:62%"></span><span style="--v:38%"></span><span style="--v:24%"></span></div>`;
      case "systemgraphs": return `<div class="wp wp-graph"><svg viewBox="0 0 120 40" preserveAspectRatio="none"><polyline fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" points="0,30 15,26 28,31 42,18 56,22 70,10 84,16 98,8 120,14"/></svg></div>`;
      case "notes": return `<div class="wp wp-note">${line(80)}${line(64)}${line(72)}</div>`;
      case "calendar": return `<div class="wp wp-cal">${Array.from({ length: 21 }, (_, i) => `<span class="${i === 10 ? "on" : ""}"></span>`).join("")}</div>`;
      case "world": return `<div class="wp"><div class="wp-row"><span>${this.escape("UTC")}</span><b>${this.escape(now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: "UTC", hour12: this.localeSettings?.use24h === false }))}</b></div><div class="wp-row"><span>${this.escape(time)}</span>${line(30)}</div></div>`;
      case "news": return `<div class="wp">${line(90)}${line(70)}${line(82)}${line(54)}</div>`;
      case "timer": return `<div class="wp wp-timer"><b>05:00</b></div>`;
      case "quicklinks": return `<div class="wp wp-links"><i class="bi bi-folder2-open"></i><i class="bi bi-gear"></i><i class="bi bi-terminal"></i></div>`;
      default: return `<i class="bi bi-${this.escape(item.icon || "grid-1x2")}"></i>`;
    }
  }

  /** Marks the widgets already on this workspace: "On desktop", and Add becomes "Add another". */
  refreshWidgetGalleryPlacement(composer) {
    const placed = new Set((this.layout.widgets || []).filter(widget => this.isOnCurrentWorkspace(widget)).map(widget => widget.type));
    composer.querySelectorAll("[data-widget-tile]").forEach(tile => {
      const on = placed.has(tile.dataset.widgetTile);
      tile.dataset.onDesktop = String(on);
      const label = tile.querySelector("[data-widget-add-label]");
      if (label) label.textContent = this.t(on ? "Add another" : "Add");
    });
  }

  refreshWidgetGalleryFavorites(composer) {
    const favorites = new Set(this.layout.widgetFavorites || []), gallery = composer.querySelector('.widget-gallery');
    if (!gallery) throw contractError("STALE_TARGET", "Widget gallery unavailable");
    composer.querySelectorAll('[data-favorite-widget]').forEach(button => {
      const selected = favorites.has(button.dataset.favoriteWidget), label = this.t(selected ? "Remove from shortlist" : "Shortlist widget");
      button.classList.toggle('active', selected); button.setAttribute('aria-pressed', String(selected)); button.setAttribute('title', label); button.setAttribute('aria-label', label);
      const icon = button.querySelector('i'); if (icon) icon.className = selected ? 'bi bi-star-fill' : 'bi bi-star';
    });
    const type = article => article.querySelector('[data-widget]')?.dataset.widget || '';
    [...gallery.children].sort((a,b) => Number(favorites.has(type(b))) - Number(favorites.has(type(a))) || type(a).localeCompare(type(b))).forEach(article => gallery.appendChild(article));
  }

  showComposer(mode) {
    const workspace = this.currentWorkspaceKey;
    const previous = this.element.querySelector(".desktop-composer");
    if (previous) { this.releaseCommandBindings(previous); previous.remove(); }
    const dialog = this.el("section", "desktop-composer");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    if (mode === "group") {
      dialog.innerHTML = `<header><b>${this.t("Create icon group")}</b><button aria-label="${this.t("Close")}"><i class="bi bi-x-lg"></i></button></header><form><label>Group name<input name="name" maxlength="40" value="New group" required></label><footer><button type="button" data-cancel>${this.t("Cancel")}</button><button type="submit" class="primary">${this.t("Create group")}</button></footer></form>`;
      dialog.querySelector("form").addEventListener("submit", event => {
        event.preventDefault(); this.commitGroup(new FormData(event.currentTarget).get("name"), workspace).catch(failure => {
          if (!dialog.isConnected) return;
          let error = dialog.querySelector('[data-group-error]');
          if (!error) { error = this.el("p"); error.dataset.groupError = "true"; error.setAttribute("role", "alert"); dialog.querySelector("form").appendChild(error); }
          error.textContent = failure.code || "GROUP_OPERATION_FAILED";
        });
      });
      queueMicrotask(() => dialog.querySelector("input")?.select());
    } else {
      const favorites = new Set(this.layout.widgetFavorites || []);
      const widgets = Object.entries(this.widgetCatalog)
        .filter(([type]) => this.installedWidgetTypes.has(type))
        .sort(([a], [b]) => Number(favorites.has(b)) - Number(favorites.has(a)));
      const archivedNotes = (this.layout.archivedWidgets || []).filter(item => item.type === "notes").slice(-6).reverse();
      dialog.classList?.add("is-widget-gallery");
      dialog.setAttribute("aria-label", this.t("Add widgets"));
      dialog.innerHTML = `<header><b>${this.t("Add widgets")}</b><span data-widget-added-count="0" aria-live="polite"></span><button aria-label="${this.t("Close")}"><i class="bi bi-x-lg"></i></button></header><div class="widget-gallery">${widgets.map(([type, item]) => this.widgetTileMarkup(type, item, favorites.has(type))).join("")}</div>${archivedNotes.length ? `<section class="archived-notes"><h3>${this.t("Closed sticky notes")}</h3>${archivedNotes.map(note => `<button type="button" data-restore-note="${this.escape(note.id)}"><span data-i18n-skip>${this.escape(note.title || "Sticky note")}</span><small>${this.escape((note.text || "").split(/\r?\n/)[0] || "No text")}</small></button>`).join("")}</section>` : ""}`;
      this.refreshWidgetGalleryPlacement(dialog);
      dialog.querySelectorAll("[data-widget]").forEach(button => this.bindCommand(button, { commandId: "desktop.widget.create", input: () => ({ type: button.dataset.widget, workspace: this.currentWorkspaceKey, keepGalleryOpen: true }) }));
      dialog.querySelectorAll("[data-favorite-widget]").forEach(button => this.bindCommand(button, { commandId: "desktop.widget.favorite.set", input: () => ({ type: button.dataset.favoriteWidget, workspace, value: !(this.layout.widgetFavorites || []).includes(button.dataset.favoriteWidget) }) }));
      dialog.querySelectorAll("[data-restore-note]").forEach(button => this.bindCommand(button, { commandId: "desktop.widget.note.restore", input: () => ({ widgetId: button.dataset.restoreNote, workspace: this.currentWorkspaceKey }) }));
    }
    const close = () => { this.releaseCommandBindings(dialog); dialog.remove(); };
    dialog.querySelector("header button")?.addEventListener("click", close);
    dialog.querySelector("[data-cancel]")?.addEventListener("click", close);
    dialog.addEventListener?.("keydown", event => { if (event.key === "Escape") { event.preventDefault(); close(); } });
    this.element.appendChild(dialog);
    if (mode !== "group") queueMicrotask(() => dialog.querySelector(".widget-gallery-add")?.focus?.());
  }

  /**
   * Redraw the canvas in place. The host holds exactly one canvas: a redraw replaces whatever is there, and a
   * redraw asked for before the first render is on screen waits for it, so the two never both land in the host
   * (the live image showed every icon twice when the installer shortcut landed in ~/Desktop mid-render,
   * 2026-12-16).
   */
  async rerender() {
    this._renderRequested = true;
    if (this._rerenderPromise) return this._rerenderPromise;
    this._rerenderPromise = Promise.resolve().then(async () => {
      try {
        await this.whenMounted();
        while (this._renderRequested) {
          this._renderRequested = false;
          if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas is closed");
          await this.releaseNoteWidgets();
          if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas closed during rendering");
          this.timers.forEach(clearInterval); this.timers = [];
          const previous = this.element;
          const next = await this.render();
          if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Canvas closed during rendering");
          // The live host in the page, looked up after rendering: the parent captured before it can be
          // a host the desktop root has since replaced, which left the icons drawn but off the page.
          const pageHost = typeof document !== "undefined" ? document.querySelector?.("#os-desktop-canvas-host") : null;
          const host = (pageHost?.isConnected ? pageHost : null) || previous?.parentNode || pageHost;
          if (typeof host?.replaceChildren === "function") host.replaceChildren(next);
          else { previous?.remove?.(); host?.appendChild(next); }
        }
      } finally { this._rerenderPromise = null; }
    });
    return this._rerenderPromise;
  }

  /** Resolves once the first render is in the page (or the canvas closes); polls every two frames, at most 15 s. */
  async whenMounted() {
    for (let frame = 0; frame < 300; frame += 1) {
      // Wait while the first render is still in flight (no element yet) or not yet in the page: a
      // redraw started then (a Desktop-folder change while the first render writes the installer
      // shortcut) raced the first render and lost the canvas. Test doubles without isConnected pass.
      if (this._componentDisposed) return;
      if (this.element && this.element.isConnected !== false) return;
      await painted({ withinMs: 50 });
    }
  }

  createWidget(widget) {
    const descriptor = this.widgetCatalog[widget.type] || {};
    const geometry = { ...widget };
    this.clampWidgetGeometry(geometry, descriptor);
    if (widget.align === WIDGET_ALIGN_CENTER) widget.x = geometry.x;
    const widgetClass = widget.type === "notes" ? "widget-note" : `widget-${widget.type}`;
    const card = this.el("article", `desktop-widget ${widgetClass}${descriptor.fit ? " widget-fit-content" : ""}`);
    card.dataset.widgetId = widget.id;
    if (widget.align === WIDGET_ALIGN_CENTER) card.dataset.align = WIDGET_ALIGN_CENTER;
    card.style.left = `${geometry.x}px`;
    card.style.top = `${geometry.y}px`;
    card.style.width = `${geometry.w}px`;
    setWidgetHeight(card, geometry.h);
    card.style.setProperty("--widget-opacity", String(widget.opacity ?? 0.9));
    if (widget.type === "notes") card.dataset.noteColor = widget.color || "yellow";
    card.innerHTML = `
      <button type="button" class="widget-chrome-toggle" data-widget-chrome title="${this.t("Widget controls")}"><i class="bi bi-three-dots"></i></button>
      <header class="widget-header">
        <span><i class="bi bi-${escapeHtml(descriptor.icon || "grid-1x2")}"></i>${this.escape(this.widgetTitle(widget.type))}</span>
        <div class="widget-header-actions">
          <button type="button" data-widget-configure title="${this.t("Configure")}"><i class="bi bi-sliders"></i></button>
          <button type="button" data-widget-remove title="${this.t(widget.type === "notes" ? "Close note" : "Remove")}"><i class="bi bi-x-lg"></i></button>
        </div>
      </header>
      <div class="widget-body"></div>
      <span class="widget-resize-handle widget-resize-se" data-resize="se" title="${this.t("Resize")}"></span>
      <span class="widget-resize-handle widget-resize-e" data-resize="e" title="${this.t("Resize width")}"></span>
      <span class="widget-resize-handle widget-resize-s" data-resize="s" title="${this.t("Resize height")}"></span>
    `;
    card.querySelector("[data-widget-chrome]")?.addEventListener("click", event => {
      event.stopPropagation();
      card.classList.toggle("is-widget-chrome-open");
    });
    card.addEventListener("mouseleave", () => card.classList.remove("is-widget-chrome-open"));
    card.querySelector("[data-widget-configure]")?.addEventListener("click", event => {
      event.stopPropagation();
      this.configureWidget(widget, card);
    });
    this.bindCommand(card.querySelector("[data-widget-remove]"), { commandId: "desktop.widget.remove", input: () => ({ widgetId: widget.id, workspace: this.currentWorkspaceKey }) });
    this.bindItemMenu(card, [
      { type: "action", label: "Configure Widget", icon: "sliders", action: "desktop_widget_configure", widgetId: widget.id },
      { type: "action", label: "Close Widget", icon: "x-lg", action: "desktop_widget_remove", widgetId: widget.id }
    ]);
    this.makeMovable(card, widget.id, widget);
    this.makeResizable(card, widget);
    if (extensionId(widget.type)) this.mountExtensionWidget(widget, card);
    return card;
  }

  clampWidgetGeometry(widget, descriptor = this.widgetCatalog[widget.type] || {}) {
    const workArea = this.getDesktopWorkArea();
    const minW = descriptor.minW || 220;
    const minH = descriptor.minH || 150;
    const maxW = Math.max(minW, Math.min(descriptor.maxW || Infinity, workArea.right - workArea.left - 16));
    const maxH = Math.max(minH, Math.min(descriptor.maxH || Infinity, workArea.bottom - workArea.top - 16));
    widget.w = Math.min(maxW, Math.max(minW, Number(widget.w || descriptor.w || 280)));
    widget.h = Math.min(maxH, Math.max(minH, Number(widget.h || descriptor.h || 190)));
    if (widget.align === WIDGET_ALIGN_CENTER) widget.x = centredWidgetX(workArea, widget.w);
    widget.x = Math.min(Math.max(workArea.left + 8, Number(widget.x || workArea.left + 8)), Math.max(workArea.left + 8, workArea.right - widget.w - 8));
    widget.y = Math.min(Math.max(workArea.top + 8, Number(widget.y || workArea.top + 8)), Math.max(workArea.top + 8, workArea.bottom - widget.h - 8));
  }

  refreshWidgets(host) {
    const now = new Date();
    for (const widget of this.layout.widgets) {
      const body = host.querySelector(`[data-widget-id="${widget.id}"] .widget-body`);
      if (!body) continue;
      if (widget.type === "clock" || widget.type === "world") {
        try { validatedClockZones(widget.zones ?? []); }
        catch { body.textContent = this.t(CONFIGURATION_REFUSALS.INVALID_TIME_ZONE); delete body.dataset.renderedWorld; delete body.dataset.renderedClock; continue; }
      }
      if (widget.type === "clock") {
        this.renderClockWidget(body, widget, now);
      } else if (widget.type === "search") {
        this.renderSearchWidget(body, widget);
      } else if (widget.type === "calendar") {
        this.renderCalendarWidget(body, widget, now);
      } else if (widget.type === "world") {
        const worldKey = `${Math.floor(now.getTime() / 60_000)}:${(widget.zones || []).join(",")}`;
        if (body.dataset.renderedWorld === worldKey) continue;
        body.dataset.renderedWorld = worldKey;
        body.innerHTML = validatedClockZones(widget.zones ?? []).map(zone => `<div class="world-row"><span>${this.escape(zone.replaceAll("_", " "))}</span><b>${now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: zone, hour12: this.localeSettings.use24h === false })}</b></div>`).join("");
      } else if (widget.type === "notes") {
        this.noteWidgets.get(widget)?.render();
      } else if (widget.type === "timer") {
        this.renderTimerWidget(body, widget);
      } else if (widget.type === "quicklinks") {
        this.renderQuickLinksWidget(body, widget);
      } else if (widget.type === "system") {
        this.renderSystemWidget(body, widget, this.systemMetricsSnapshot);
      } else if (widget.type === "systemgraphs") {
        this.renderSystemGraphsWidget(body, widget, this.systemMetricsSnapshot);
      }
    }
  }

  reconcileSystemMetricsSubscription() {
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
    socket?.off?.("system-metrics-snapshot", this._systemMetricsHandler);
    clearInterval(this._systemMetricsRenewal);
    this._systemMetricsRenewal = null;
    const active = this.layout.widgets.some(widget => ["system", "systemgraphs"].includes(widget.type) && this.isOnCurrentWorkspace(widget));
    if (!active) {
      this.rpc("SystemRpc.unsubscribeSystemMetrics", { consumerId: this.systemMetricsConsumerId }).catch(() => {});
      return;
    }
    socket?.on?.("system-metrics-snapshot", this._systemMetricsHandler);
    const subscribe = () => this.rpc("SystemRpc.subscribeSystemMetrics", {
      consumerId: this.systemMetricsConsumerId, intervalMs: 2000, processes: false
    }).then(snapshot => {
      this.systemMetricsSnapshot = snapshot;
      this.refreshSystemWidgets();
    }).catch(error => {
      this.log.warn("The system monitor can't be read", { error: error?.message });
      this._systemMetricsFailed = true;
      this.refreshSystemWidgets();
    });
    subscribe();
    this._systemMetricsRenewal = setInterval(subscribe, 20_000);
  }

  refreshSystemWidgets() {
    const host = this.element?.querySelector(".desktop-widgets");
    if (!host) return;
    for (const widget of this.layout.widgets.filter(item => ["system", "systemgraphs"].includes(item.type))) {
      const body = host.querySelector(`[data-widget-id="${widget.id}"] .widget-body`);
      if (!body) continue;
      if (widget.type === "system") this.renderSystemWidget(body, widget, this.systemMetricsSnapshot);
      else this.renderSystemGraphsWidget(body, widget, this.systemMetricsSnapshot);
    }
  }

  /** In place of the bars of a monitor that has not answered: it is asked again every 20 seconds. */
  systemUnavailableMarkup() {
    return this._systemMetricsFailed ? `<p role="status">${this.escape(this.t("The system monitor can't be read right now. Trying again…"))}</p>` : "";
  }

  renderSystemWidget(body, widget, snapshot) {
    const summary = snapshot?.summary;
    if (!summary) {
      body.innerHTML = this.systemUnavailableMarkup() || `<div class="system-widget-skeleton" aria-label="${this.t("Connecting to system monitor")}"><span></span><span></span><span></span><span></span></div>`;
      return;
    }
    const metrics = new Set(Array.isArray(widget.metrics) ? widget.metrics : ["cpu", "memory", "pressure", "load"]);
    const controls = this._systemControlSamples?.get(widget);
    const memory = summary.memory?.totalBytes ? summary.memory.usedBytes / summary.memory.totalBytes * 100 : 0;
    const cards = [];
    if (metrics.has("cpu")) cards.push(["CPU", summary.cpuUsage, "processor", "cpu"]);
    if (metrics.has("memory")) cards.push(["Memory", memory, "memory", "memory"]);
    const pressure = Math.max(summary.pressure?.cpu?.avg10 || 0, summary.pressure?.memory?.avg10 || 0, summary.pressure?.io?.avg10 || 0);
    if (metrics.has("pressure")) cards.push(["Pressure", pressure, "speedometer", "pressure"]);
    const renderKey = JSON.stringify({
      health: summary.health,
      cards: cards.map(([label, value]) => [label, Math.round(value)]),
      load: metrics.has("load") ? Number(summary.loadAverage?.[0] || 0).toFixed(2) : null,
      uptimeHours: Math.round(summary.uptimeSeconds / 3600), controls
    });
    if (body.dataset.systemRenderKey === renderKey) return;
    body.dataset.systemRenderKey = renderKey;
    this.releaseCommandBindings(body);
    body.innerHTML = `<div class="system-widget-health" data-level="${escapeHtml(summary.health?.level || "healthy")}"><span></span>${this.escape(this.t(summary.health?.label || "System status"))}</div><div class="system-widget-grid">${cards.map(([label, value, icon, key]) => `<div data-system-metric="${escapeHtml(key)}"><i class="bi bi-${escapeHtml(icon)}"></i><span>${this.escape(this.t(label))}</span><strong>${Math.round(value)}%</strong><progress max="100" value="${Math.min(100, value)}"></progress></div>`).join("")}${metrics.has("load") ? `<div data-system-metric="load"><i class="bi bi-bar-chart-line"></i><span>${this.t("Load")}</span><strong>${(summary.loadAverage?.[0] || 0).toFixed(2)}</strong><small>${this.escape(this.t("Running for {hours} h", { hours: Math.round(summary.uptimeSeconds / 3600) }))}</small></div>` : ""}</div>`;
    if (controls) {
      const row = this.el("div", "system-tiles system-widget-controls");
      row.innerHTML = [["wifi", "wifi", controls.wifi], ["audio", "volume-up", controls.volume], ["bluetooth", "bluetooth", controls.bluetooth], ["display", "battery-full", controls.battery]]
        .map(([tab, icon, value]) => `<button type="button" data-settings-tab="${escapeHtml(tab)}" title="${this.escape(value)}"><i class="bi bi-${escapeHtml(icon)}"></i><span>${this.escape(value)}</span></button>`).join("");
      row.querySelectorAll('[data-settings-tab]').forEach(button => this.bindCommand(button, {
        commandId: "desktop.widget.system.settings.open", input: () => ({ widgetId: widget.id, workspace: this.currentWorkspaceKey, view: button.dataset.settingsTab })
      }));
      body.appendChild(row);
    }
  }

  renderSystemGraphsWidget(body, widget, snapshot) {
    const summary = snapshot?.summary;
    const history = snapshot?.history || [];
    if (!summary) {
      body.innerHTML = this.systemUnavailableMarkup() || `<div class="system-graphs-skeleton" aria-label="${this.t("Connecting to system monitor")}">${"<span></span>".repeat(4)}</div>`;
      return;
    }
    if (body.dataset.graphWidgetReady !== "true") {
      body.dataset.graphWidgetReady = "true";
      body.innerHTML = `<div class="system-graphs-grid">${[["cpu","CPU"],["memory","Memory"],["disk","Disk I/O"],["network","Network"],["gpu","GPU"],["capacity","Disk space"]].map(([key,label]) => `<section data-system-graph="${key}"><header><span>${this.escape(this.t(label))}</span><strong></strong></header><div class="system-graph-canvas"></div></section>`).join("")}</div>`;
    }
    const memoryPercent = point => point.memory?.totalBytes ? point.memory.usedBytes / point.memory.totalBytes * 100 : 0;
    const disk = summary.disk || {}, network = summary.network || {};
    const gpu = summary.gpu?.cards?.find(card => card.supported) || summary.gpu?.cards?.[0];
    const capacity = disk;
    const capacityPercent = capacity.totalBytes ? capacity.usedBytes / capacity.totalBytes * 100 : 0;
    const specs = [
      ["cpu",`${Math.round(summary.cpuUsage || 0)}%`,[{ label:"CPU", values:history.map(point => point.cpuUsage || 0) }],100],
      ["memory",`${Math.round(memoryPercent(summary))}%`,[{ label:this.t("Memory"), values:history.map(memoryPercent) }],100],
      ["disk",`R ${this.formatWidgetBytes(disk.readBytesPerSecond)}/s · W ${this.formatWidgetBytes(disk.writeBytesPerSecond)}/s`,[{ label:this.t("Read"), values:history.map(point => point.disk?.readBytesPerSecond || 0) },{ label:this.t("Write"), color:"var(--os-info, #54d2f0)", values:history.map(point => point.disk?.writeBytesPerSecond || 0) }],null],
      ["network",`↓ ${this.formatWidgetBytes(network.receivedBytesPerSecond)}/s · ↑ ${this.formatWidgetBytes(network.transmittedBytesPerSecond)}/s`,[{ label:this.t("Receive"), values:history.map(point => point.network?.receivedBytesPerSecond || 0) },{ label:this.t("Transmit"), color:"var(--os-info, #54d2f0)", values:history.map(point => point.network?.transmittedBytesPerSecond || 0) }],null],
      ["gpu",gpu?.busyPercent == null ? this.t("Unavailable") : `${Math.round(gpu.busyPercent)}%`,[{ label:"GPU", values:history.map(point => point.gpu?.cards?.find(card => card.supported)?.busyPercent || 0) }],100],
      ["capacity",capacity.totalBytes ? `${Math.round(capacityPercent)}% · ${this.t("{size} free", { size: this.formatWidgetBytes(capacity.availableBytes) })}` : this.t("Unavailable"),[{ label:this.t("Used"), values:history.map(point => { const item=point.disk; return item?.totalBytes ? item.usedBytes/item.totalBytes*100 : capacityPercent; }) }],100]
    ];
    for (const [key,value,series,max] of specs) {
      const section = body.querySelector(`[data-system-graph="${key}"]`);
      section.querySelector("strong").textContent = value;
      updateTelemetryChart(this,`widget:${widget.id}:${key}`,section.querySelector(".system-graph-canvas"),series,{ max, height:48 }).catch(() => {});
    }
  }

  formatWidgetBytes(value) {
    const bytes = Math.max(0, Number(value) || 0);
    if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`;
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${Math.round(bytes)} B`;
  }

  renderSearchWidget(body, widget) {
    if (body.dataset.renderedSearch === "true") return;
    body.dataset.renderedSearch = "true";

    body.innerHTML = `
      <div class="desktop-search-widget-bar">
        <div class="desktop-search-icon">
          <i class="bi bi-search"></i>
        </div>
        <input type="text" class="desktop-search-input" aria-label="${this.t("Search")}" placeholder="${this.t("Search apps, files, math, contacts...")}" autocomplete="off" spellcheck="false" value="">
        <button type="button" class="desktop-search-clear" style="display: none;" title="${this.t("Clear")}" aria-label="${this.t("Clear")}">
          <i class="bi bi-x-lg"></i>
        </button>
      </div>
      <div class="desktop-search-status" role="status"></div>
      <div class="desktop-search-overlay-panel" style="display: none;">
        <div class="desktop-search-results-scroll"></div>
      </div>
    `;

    const bar = body.querySelector(".desktop-search-widget-bar");
    const input = body.querySelector(".desktop-search-input");
    const clearBtn = body.querySelector(".desktop-search-clear");
    const overlay = body.querySelector(".desktop-search-overlay-panel");
    const scrollContainer = body.querySelector(".desktop-search-results-scroll");
    const widgetEl = body.closest(".desktop-widget");

    bar?.addEventListener("click", (e) => {
      if (e.target !== clearBtn && !clearBtn.contains(e.target)) {
        input.focus();
      }
    });

    let searchTimer = null;
    let currentResults = [];
    let selectedIndex = 0;
    let run = null;   // the search that currentResults answer
    let choseOld = false; // a row of the list before was chosen while the new one is not there yet
    const status = body.querySelector(".desktop-search-status");
    const say = (text) => { if (status && status.textContent !== text) status.textContent = text; };
    this._searchPointer?.stop();
    const pointer = this._searchPointer = new ListPointer(scrollContainer, scrollContainer, ".desktop-search-item");

    const stopSearch = () => {
      clearTimeout(searchTimer);
      run?.cancel();
      run = null;
      say("");
    };

    const closeSearch = () => {
      stopSearch();
      overlay.style.display = "none";
      widgetEl?.classList.remove("is-search-active");
      input.value = "";
      clearBtn.style.display = "none";
      currentResults = [];
      selectedIndex = 0;
      input.blur();
    };

    const open = (item, actionId) => {
      this.executeDesktopSearchAction(item, actionId);
      closeSearch();
    };

    const showResults = () => {
      if (currentResults.length || run.empty !== "unsure") this.renderDesktopSearchResults(scrollContainer, currentResults, run.query, selectedIndex, open, run.empty);
      else showFailure(EMPTY_TEXT.unsure);
      if (run.opensNow(currentResults[selectedIndex])) open(currentResults[selectedIndex], "default");
      else say(currentResults.length ? (run.ended ? this.t("Results: {count}", { count: currentResults.length }) : "") : run.empty === "unsure" ? "" : this.t(EMPTY_TEXT[run.empty], { query: run.query }));
    };

    const showFailure = (text) => {
      const failed = this.el("div", "desktop-search-empty", this.t(text));
      failed.setAttribute("role", "alert");
      scrollContainer.replaceChildren(failed);
    };

    // What a slower source finds after the answer is added to the list on screen.
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
    if (this._lateSearchHandler) socket?.off?.("omnisearch:stream", this._lateSearchHandler);
    this._lateSearchHandler = (late) => run?.take(late);
    socket?.on?.("omnisearch:stream", this._lateSearchHandler);

    const performSearch = async (query, enter = null) => {
      const q = (query || "").trim();
      stopSearch();
      if (!q) {
        currentResults = [];
        overlay.style.display = "none";
        widgetEl?.classList.remove("is-search-active");
        return;
      }
      pointer.reset();
      const mine = run = new SearchRun(q, {
        // While a button or a finger is down on the list it stays as it is.
        onLate: (late) => pointer.whenFree(() => {
          if (mine !== run) return;
          const results = withLateResults(currentResults, late, currentResults.length ? Math.max(selectedIndex, pointer.held) : -1);
          if (!results) return;
          currentResults = results;
          pointer.redraw(showResults);
        }),
        onEnd: () => pointer.whenFree(() => { if (mine === run) pointer.redraw(showResults); }),
      });
      mine.choseOld = choseOld;
      if (enter) mine.enterEarly(enter);
      try {
        const response = await this.rpc("OmniSearchRpc.query", { ...mine.request, category: "All" });
        if (mine !== run) return;
        currentResults = response.results || [];
        selectedIndex = 0;
        mine.answer(response);
        if (mine !== run) return; // Enter waited for the first result and has opened it
        if (!mine.ended) showResults();
      } catch (err) {
        this.log?.warn?.("Search query failed:", err);
        if (mine !== run) return;
        currentResults = [];
        mine.cancel();
        showFailure("Search isn't working right now.");
      }
      if (mine !== run) return;
      // Nothing found, and a search that failed, are answers too: the box opens for them.
      overlay.style.display = "block";
      widgetEl?.classList.add("is-search-active");
    };

    input.addEventListener("input", () => {
      const val = input.value;
      choseOld = false;
      clearBtn.style.display = val.length > 0 ? "flex" : "none";
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => performSearch(val), 80);
    });

    input.addEventListener("focus", () => {
      if (input.value.trim() && currentResults.length > 0) {
        overlay.style.display = "block";
        widgetEl?.classList.add("is-search-active");
      }
    });

    clearBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeSearch();
      input.focus();
    });

    /** An arrow key while the list of the words typed isn't there: true when it must do nothing. */
    const oldList = () => {
      if (run?.tooSoon) return true;
      if (!run?.isFor(input.value) || !run.answered) { choseOld = true; if (run?.isFor(input.value)) run.choseOld = true; }
      return false;
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeSearch();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (oldList()) return;
        if (currentResults.length > 0) {
          selectedIndex = (selectedIndex + 1) % currentResults.length;
          this.updateDesktopSearchSelection(scrollContainer, selectedIndex);
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (oldList()) return;
        if (currentResults.length > 0) {
          selectedIndex = (selectedIndex - 1 + currentResults.length) % currentResults.length;
          this.updateDesktopSearchSelection(scrollContainer, selectedIndex);
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (e.repeat || run?.tooSoon) return; // a key that is held down is one Enter, not many
        const wanted = { elevated: e.ctrlKey };
        if (!input.value.trim()) return;
        // Not searched for yet, or no result yet: the first one opens when it comes, never one of the words before.
        if (!run?.isFor(input.value)) void performSearch(input.value, wanted);
        else if (!run.ended && (!run.answered || !currentResults.length)) run.enterEarly(wanted);
        else if (currentResults[selectedIndex]) open(currentResults[selectedIndex], "default");
      }
    });

    // Close overlay on pointer down outside
    document.addEventListener("pointerdown", (e) => {
      if (!body.contains(e.target)) {
        run?.forgetEnter();
        overlay.style.display = "none";
        widgetEl?.classList.remove("is-search-active");
      }
    });
  }

  renderDesktopSearchResults(container, results, query, selectedIndex, onAction, empty = "none") {
    if (!results.length) {
      container.innerHTML = `<div class="desktop-search-empty">${this.escape(this.t(EMPTY_TEXT[empty], { query }))}</div>`;
      return;
    }

    container.innerHTML = results.map((item, idx) => {
      const isSelected = idx === selectedIndex;
      const actions = Array.isArray(item.actions) ? item.actions : [];
      let actionsHtml = "";

      if (actions.length > 4) {
        const inlineSlice = actions.slice(0, 2);
        actionsHtml = `
          <div class="omni-inline-actions">
            ${inlineSlice.map(act => `
              <button type="button" class="omni-inline-btn ${act.elevated ? "omni-btn-elevated" : ""}" data-action-id="${this.escape(act.id)}" title="${this.escape(this.t(act.label))}" aria-label="${this.escape(this.t(act.label))}">
                <i class="${this.escape(act.icon || "bi bi-arrow-right")}"></i>
              </button>
            `).join("")}
          </div>
        `;
      } else if (actions.length > 0) {
        actionsHtml = `
          <div class="omni-inline-actions">
            ${actions.map(act => `
              <button type="button" class="omni-inline-btn ${act.elevated ? "omni-btn-elevated" : ""}" data-action-id="${this.escape(act.id)}" title="${this.escape(this.t(act.label))}" aria-label="${this.escape(this.t(act.label))}">
                <i class="${this.escape(act.icon || "bi bi-arrow-right")}"></i>
              </button>
            `).join("")}
          </div>
        `;
      }

      const iconHtml = item.iconType === "url" || (item.icon && item.icon.startsWith("/"))
        ? `<img src="${this.escape(item.icon)}" alt="" class="omni-icon-img" />`
        : `<i class="${this.escape(item.icon || "bi bi-app")}"></i>`;

      return `
        <div class="desktop-search-item ${isSelected ? "selected" : ""}" data-index="${idx}">
          <div class="desktop-search-item-icon">${iconHtml}</div>
          <div class="desktop-search-item-details">
            <div class="desktop-search-item-title-row">
              <span class="desktop-search-item-title">${this.highlightSearchMatch(item.title, query)}</span>
              ${item.badge ? `<span class="omni-badge">${this.escape(item.badge)}</span>` : ""}
            </div>
            ${item.subtitle ? `<div class="desktop-search-item-subtitle">${this.escape(item.subtitle)}</div>` : ""}
          </div>
          <div class="desktop-search-item-actions">
            ${actionsHtml}
          </div>
        </div>
      `;
    }).join("");

    container.querySelectorAll(".desktop-search-item").forEach((row) => {
      const idx = Number(row.dataset.index);
      const item = results[idx];
      row.addEventListener("click", () => {
        onAction(item, "default");
      });
      row.querySelectorAll(".omni-inline-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          onAction(item, btn.dataset.actionId);
        });
      });
    });
  }

  updateDesktopSearchSelection(container, selectedIndex) {
    const items = container.querySelectorAll(".desktop-search-item");
    items.forEach((item, idx) => {
      if (idx === selectedIndex) {
        item.classList.add("selected");
        item.scrollIntoView({ block: "nearest" });
      } else {
        item.classList.remove("selected");
      }
    });
  }

  highlightSearchMatch(text, query) {
    if (!text || !query) return this.escape(text || "");
    const safe = this.escape(String(text));
    try {
      const escaped = String(query).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (!escaped) return safe;
      const regex = new RegExp(`(${escaped})`, "gi");
      return safe.replace(regex, `<mark class="omni-highlight">$1</mark>`);
    } catch {
      return safe;
    }
  }

  async executeDesktopSearchAction(item, actionId = "default") {
    if (!item) return;
    try {
      if (item.providerId === "apps" && item.payload?.appId) {
        await this.rpc("DesktopAppRegistryRpc.launchApp", {
          id: item.payload.appId,
          startupIntent: "default",
          contextKey: item.payload.contextKey,
          contextValue: item.payload.contextValue
        });
      } else {
        await this.rpc("OmniSearchRpc.executeAction", {
          providerId: item.providerId,
          itemId: item.id,
          actionId: actionId || "default",
          payload: item.payload || {}
        });
      }
    } catch (err) {
      this.log?.warn?.("Execute search action failed:", err);
    }
  }

  renderClockWidget(body, widget, now) {
    const runtimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const localZone = this.localeSettings.timezone || runtimeZone || "UTC";
    const zones = [...new Set([localZone, ...validatedClockZones(widget.zones ?? [])].filter(Boolean))].slice(0, 4);
    const primary = zones[0] || localZone;
    const weather = this.readClockWeather(widget);
    const renderKey = `${Math.floor(now.getTime() / 60_000)}:${zones.join(",")}:${this.localeSettings.use24h}:${widget.showWeather}:${weather.temperature}:${weather.apparent}:${weather.wind}:${this.weatherPlace(widget)?.location || ""}:${this._clockWeatherProblems?.get(widget) || ""}`;
    if (body.dataset.renderedClock === renderKey) return;
    body.dataset.renderedClock = renderKey;
    body.innerHTML = `
      <div class="clock-weather-main">
        <div class="widget-clock-main">
          <strong>${now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: primary, hour12: this.localeSettings.use24h === false })}</strong>
          <span>${this.escape(primary.replaceAll("_", " "))}</span>
        </div>
        ${widget.showWeather !== false ? `<div class="widget-weather-summary">
          ${this.weatherSummaryMarkup(widget)}
        </div>` : ""}
      </div>
      ${zones.length > 1 ? `<div class="widget-clock-zones">
        ${zones.slice(1).map(zone => `<div><span>${this.escape(zone.replaceAll("_", " "))}</span><b>${now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: zone, hour12: this.localeSettings.use24h === false })}</b></div>`).join("")}
      </div>` : ""}
    `;
  }

  /** The computer's time zone, by the settings and otherwise by the engine. */
  get homeZone() { return this.localeSettings?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || ""; }

  /** The place whose weather a widget shows: the chosen one, else the city of the time zone once it was looked up. */
  weatherPlace(widget) {
    return clockWeatherPlace(widget, this.homeZone) || (this._zonePlace?.zone === this.homeZone ? this._zonePlace.place : null);
  }

  /** Looks the time zone's city up, once: { place } or { place: null } when the zone names none. Null when it can't be looked up. */
  async findZonePlace() {
    const zone = this.homeZone;
    if (this._zonePlace?.zone !== zone) {
      const answer = await withDeadline(this.rpc("WeatherRpc.findPlaces", { timeZone: zone, language: this.language }));
      if (!answer?.ok) return null;
      const found = answer.places[0];
      this._zonePlace = { zone, place: found ? { latitude: found.latitude, longitude: found.longitude, location: found.name } : null };
    }
    return this._zonePlace;
  }

  get language() { return this.appClient?.tx?.currentLanguage || globalThis.document?.documentElement?.lang || "en"; }

  weatherSummaryMarkup(widget) {
    const weather = this.readClockWeather(widget), place = this.weatherPlace(widget);
    const location = place?.location || (place ? `${place.latitude.toFixed(2)}, ${place.longitude.toFixed(2)}` : this.t("Weather"));
    if (weather.temperature !== undefined) {
      const temp = Math.round(weather.apparent);
      const wind = Math.round(weather.wind);
      const summaryText = this.t("Feels {temp}° · Wind {wind} km/h", { temp, wind });
      return `<i class="bi bi-cloud-sun-fill"></i><strong>${Math.round(weather.temperature)}°</strong><span ${place ? "data-i18n-skip" : ""}>${this.escape(location)}</span><small>${this.escape(summaryText)}</small>`;
    }
    const why = this.remoteWidgetsOffline ? "No connection" : this._clockWeatherProblems?.get(widget) || "Updating";
    return `<i class="bi bi-cloud-sun"></i><strong>--°</strong><span ${place ? "data-i18n-skip" : ""}>${this.escape(location)}</span><small>${this.escape(this.t(why))}</small>`;
  }

  /** What a widget's last forecast was read for; another place needs another one. */
  weatherKey(widget) { const place = this.weatherPlace(widget); return place ? `${place.latitude},${place.longitude}` : ""; }

  readClockWeather(widget) {
    const sample = this._clockWeatherSamples?.get(widget);
    return sample && sample.contextKey === this.weatherKey(widget) ? sample.weather : widget.weather || {};
  }

  /** Reads one clock widget's weather. Returns why it has none, or null. */
  async readWeatherOf(clock) {
    if (!this.weatherPlace(clock)) {
      const zone = await this.findZonePlace();
      if (!zone) return "The weather can't be read right now";
      if (!zone.place) return "Choose a place in the widget's settings";
    }
    const { latitude, longitude } = this.weatherPlace(clock) || {}, contextKey = this.weatherKey(clock);
    // The OS's one weather source (WeatherRpc.current), never a weather service named here.
    const data = await withDeadline(this.rpc("WeatherRpc.current", { latitude, longitude }));
    const weather = data?.ok && data.current ? { temperature: data.current.temperature_2m, apparent: data.current.apparent_temperature, wind: data.current.wind_speed_10m } : null;
    if (!weather || !Object.values(weather).every(Number.isFinite)) return "The weather can't be read right now";
    if (!this.layout.widgets.includes(clock) || contextKey !== this.weatherKey(clock)) return undefined; // answered too late: nothing to show
    this._clockWeatherSamples ||= new WeakMap();
    this._clockWeatherSamples.set(clock, { contextKey, weather });
    return null;
  }

  renderCalendarWidget(body, widget, now) {
    const view = { ...widget,
      viewYear: widget.viewYear ?? now.getFullYear(),
      viewMonth: widget.viewMonth ?? now.getMonth(),
      selectedDate: widget.selectedDate || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
    };
    const shown = this.calendarEvents.month(view.viewYear, view.viewMonth);
    const renderedKey = `${view.viewYear}-${view.viewMonth}-${view.selectedDate}-${now.toDateString()}-${this.calendarEvents.revision}-${savedWeekStart()}`;
    if (body.dataset.renderedCalendar === renderedKey) return;
    this.releaseCommandBindings(body);
    body.dataset.renderedCalendar = renderedKey;
    body.innerHTML = this.calendarMarkup(view, shown);
    const target = () => ({ widgetId: widget.id, workspace: this.currentWorkspaceKey });
    for (const [selector, delta] of [["[data-calendar-prev]", -1], ["[data-calendar-next]", 1]]) {
      const button = body.querySelector(selector);
      if (button) this.bindCommand(button, { commandId: "desktop.widget.calendar.month.set", input: () => {
        const date = new Date(view.viewYear, view.viewMonth + delta, 1);
        return { ...target(), value: { year: date.getFullYear(), month: date.getMonth() + 1 } };
      } });
    }
    const today = body.querySelector("[data-calendar-today]");
    if (today) this.bindCommand(today, { commandId: "desktop.widget.calendar.today", input: target });
    body.querySelectorAll("[data-calendar-date]").forEach(button => this.bindCommand(button, {
      commandId: "desktop.widget.calendar.date.select", input: () => ({ ...target(), value: button.dataset.calendarDate })
    }));
  }

  /** The events of the Calendar widgets, read from the calendar service and again when it says that they changed. */
  get calendarEvents() {
    if (!this._calendarEvents) {
      const events = this._calendarEvents = new CalendarWidgetEvents({
        read: range => withDeadline(this.rpc("CalendarRpc.getOccurrences", range)),
        changed: () => this.refreshCalendarWidgets()
      });
      const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
      this._calendarChangedHandler = () => {
        clearTimeout(this._calendarChangedTimer);   // a sync reports many changes at once
        this._calendarChangedTimer = setTimeout(() => events.refresh(), 500);
      };
      for (const name of CALENDAR_CHANGES) socket?.on?.(name, this._calendarChangedHandler);
    }
    return this._calendarEvents;
  }

  refreshCalendarWidgets() {
    const host = this.element?.querySelector?.(".desktop-widgets");
    if (!host) return;
    for (const widget of this.layout.widgets.filter(item => item.type === "calendar" && this.isOnCurrentWorkspace(item))) {
      const body = host.querySelector(`[data-widget-id="${widget.id}"] .widget-body`);
      if (body) this.renderCalendarWidget(body, widget, new Date());
    }
  }

  resolveWidgetCalendar({ widgetId, workspace }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "The current workspace changed");
    const matches = this.layout.widgets.filter(item => item.id === widgetId);
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Widget identity is not unique");
    const widget = matches[0];
    if (!widget || widget.type !== "calendar" || !this.isOnCurrentWorkspace(widget)) throw contractError("TARGET_NOT_FOUND", "The exact Calendar widget is unavailable");
    return widget;
  }

  readWidgetCalendar(target) { return calendarWidgetState(this.resolveWidgetCalendar(target)); }

  async applyWidgetCalendar(target, operation, value) {
    const widget = this.resolveWidgetCalendar(target);
    if (operation === "month") {
      if (!Number.isInteger(value?.year) || value.year < 100 || value.year > 9999 || !Number.isInteger(value.month) || value.month < 1 || value.month > 12) throw contractError("INVALID_COMMAND_INPUT", "Calendar month is outside the supported range");
      widget.viewYear = value.year; widget.viewMonth = value.month - 1;
    } else if (operation === "date") {
      if (!validWidgetCalendarDate(value)) throw contractError("INVALID_COMMAND_INPUT", "Calendar date must be a real Gregorian YYYY-MM-DD");
      widget.selectedDate = value;
    } else if (operation === "today") {
      const current = calendarWidgetState({}, new Date());
      widget.viewYear = current.year; widget.viewMonth = current.month - 1; widget.selectedDate = current.selectedDate;
    } else throw contractError("INVALID_COMMAND_INPUT", "Unknown Calendar operation");
    const cards = [...(this.element?.querySelectorAll('[data-widget-id]') || [])].filter(item => item.dataset.widgetId === widget.id);
    const body = cards[0]?.querySelector(".widget-body");
    if (body) this.renderCalendarWidget(body, widget, new Date());
    this.applicationContract.notify("desktop.widget.calendar.state");
    await this.flushLayout();
    if (this.resolveWidgetCalendar(target) !== widget) throw contractError("STALE_TARGET", "Calendar widget was replaced during save");
    return calendarWidgetState(widget);
  }

  async verifyWidgetCalendar(target, result) {
    const widget = this.resolveWidgetCalendar(target);
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    if (this.resolveWidgetCalendar(target) !== widget) throw contractError("STALE_TARGET", "Calendar widget was replaced during verification");
    const matches = (saved?.widgets || []).filter(item => item.id === widget.id && item.type === "calendar");
    const current = calendarWidgetState(widget), durable = matches.length === 1 ? calendarWidgetState(matches[0]) : null;
    return { passed: !!durable && ["year", "month", "selectedDate"].every(key => current[key] === result[key] && durable[key] === result[key]), scope: "persisted-widget-fields" };
  }

  createParallelNoteWidget(source) {
    const descriptor = WIDGET_CATALOG.notes;
    const note = {
      id: crypto.randomUUID(),
      workspace: this.currentWorkspaceKey,
      type: "notes",
      x: (source.x || 24) + 36,
      y: (source.y || 24) + 36,
      w: Math.min(source.w || descriptor.w, descriptor.maxW),
      h: Math.min(source.h || descriptor.h, descriptor.maxH),
      title: "Sticky note",
      color: ["yellow", "blue", "green", "pink", "neutral"].find(color => color !== source.color) || "yellow",
      mode: "note",
      text: ""
    };
    this.clampWidgetGeometry(note, descriptor);
    const point = this.findAvailableWidgetPoint(note.w, note.h, note.x, note.y);
    note.x = point.x;
    note.y = point.y;
    this.layout.widgets.push(note);
    this.saveLayout();
    return this.rerender();
  }

  renderTasksWidget(body, widget) {
    if (body.dataset.renderedWidget === "tasks") return;
    body.dataset.renderedWidget = "tasks";
    widget.tasks ||= [];
    body.innerHTML = `
      <form class="widget-task-form"><input name="task" placeholder="${this.t("Add a task")}" autocomplete="off"><button aria-label="Add" data-i18n-aria-label="Add" type="submit"><i class="bi bi-plus-lg"></i></button></form>
      <div class="widget-task-list"></div>
    `;
    const renderList = () => {
      const list = body.querySelector(".widget-task-list");
      list.innerHTML = widget.tasks.length
        ? widget.tasks.map(task => `<label class="widget-task-row"><input type="checkbox" data-task-id="${escapeHtml(task.id)}" ${task.done ? "checked" : ""}><span data-i18n-skip>${this.escape(task.text)}</span><button type="button" data-remove-task="${escapeHtml(task.id)}" title="${this.t("Remove")}"><i class="bi bi-x"></i></button></label>`).join("")
        : `<p class="widget-empty">${this.t("No tasks yet.")}</p>`;
      list.querySelectorAll("[data-task-id]").forEach(input => input.addEventListener("change", () => {
        const task = widget.tasks.find(item => item.id === input.dataset.taskId);
        if (task) task.done = input.checked;
        this.saveLayout();
        renderList();
      }));
      list.querySelectorAll("[data-remove-task]").forEach(button => button.addEventListener("click", () => {
        widget.tasks = widget.tasks.filter(item => item.id !== button.dataset.removeTask);
        this.saveLayout();
        renderList();
      }));
    };
    body.querySelector("form").addEventListener("submit", event => {
      event.preventDefault();
      const input = event.currentTarget.elements.task;
      const text = String(input.value || "").trim();
      if (!text) return;
      widget.tasks.push({ id: crypto.randomUUID(), text, done: false });
      input.value = "";
      this.saveLayout();
      renderList();
    });
    renderList();
  }

  /** The timer service alerts at the end; without following it a widget would run on after a cancel in the panel or by the Assistant. */
  bindTimerAlarms() {
    if (this._timerAlarmsHandler) return;
    const follow = this._timerAlarmsHandler = state => {
      const changed = this.layout.widgets.filter(widget => widget.type === "timer" && followTimerAlarm(widget, state));
      if (changed.length) this.timersChanged(changed);
    };
    (this.appClient?.socket || this.appClient?.rpcClient?.socket)?.on?.("agent:countdowns", follow);
    this.rpc("AiAgentRpc.listCountdowns", {}).then(async state => {
      follow(state);
      // Timers left running by a version that had no alarm.
      for (const widget of this.layout.widgets.filter(item => item.type === "timer" && item.timerRunning && !item.timerAlarm)) {
        advanceWidgetTimer(widget);
        if (widget.timerRunning) await this.startTimerAlarm(widget);
        this.saveLayout();
      }
    }).catch(error => this.log.warn("Timer alarms can't be read", { error: error?.message }));
  }

  timersChanged(widgets) {
    this.saveLayout();
    this.applicationContract?.notify("desktop.widgets.state");
    const host = this.element?.querySelector?.(".desktop-widgets");
    if (!host) return;
    for (const widget of widgets) {
      const body = host.querySelector(`[data-widget-id="${CSS.escape(widget.id)}"] .widget-body`);
      if (body) this.renderTimerWidget(body, widget);
    }
    this.scheduleWidgetRefresh(host);
  }

  async startTimerAlarm(widget) {
    const seconds = Math.max(1, Math.round(Number(widget.timerRemaining ?? widget.timerDuration ?? 300)));
    const alarm = await this.rpc("AiAgentRpc.startTimer", { seconds, label: this.t("Timer") });
    if (!alarm?.id) throw contractError("TIMER_NOT_STARTED", "The timer service gave no timer");
    widget.timerAlarm = alarm.id;
  }

  async stopTimerAlarm(widget) {
    const triggerId = widget.timerAlarm;
    if (!triggerId) return;
    delete widget.timerAlarm;
    await this.rpc("AiAgentRpc.cancelTrigger", { triggerId });
  }

  renderTimerWidget(body, widget) {
    this.bindTimerAlarms();
    if (advanceWidgetTimer(widget)) { this.saveLayout(); this.applicationContract.notify("desktop.widgets.state"); }
    const remaining = Math.max(0, Number(widget.timerRemaining ?? widget.timerDuration ?? 300));
    const renderKey = `${remaining}:${Boolean(widget.timerRunning)}:${Number(widget.timerDuration || 300)}`;
    if (body.dataset.renderedTimer === renderKey) return;
    body.dataset.renderedTimer = renderKey;
    const minutes = Math.floor(remaining / 60).toString().padStart(2, "0");
    const seconds = Math.floor(remaining % 60).toString().padStart(2, "0");
    this.releaseCommandBindings(body);
    body.innerHTML = `
      <div class="widget-timer-face">${minutes}:${seconds}</div>
      <div class="widget-timer-controls">
        <button type="button" data-timer-start>${this.t(widget.timerRunning ? "Pause" : "Start")}</button>
        <button type="button" data-timer-reset>${this.t("Reset")}</button>
      </div>
      <input type="range" min="60" max="3600" step="60" value="${Number(widget.timerDuration || 300)}" aria-label="${this.t("Timer duration")}">
    `;
    const target = () => ({ widgetId: widget.id, workspace: widget.workspace || "0,0" });
    const onError = () => this.alertDialog(this.t(widget.timerRunning ? "The timer couldn't be stopped. Try again." : "The timer couldn't be started. Try again."), { title: this.t("Timer") });
    this.bindCommand(body.querySelector("[data-timer-start]"), { commandId: "desktop.widget.timer.running.set", onError, input: () => ({ ...target(), value: !widget.timerRunning }) });
    this.bindCommand(body.querySelector("[data-timer-reset]"), { commandId: "desktop.widget.timer.reset", onError, input: target });
    this.bindCommand(body.querySelector("input[type=range]"), { commandId: "desktop.widget.timer.duration.set", event: "input", input: ({ element }) => ({ ...target(), value: Number(element.value) }) });
  }

  resolveWidgetTimer({ widgetId, workspace }) {
    const widget = this.layout.widgets.find(item => item.id === widgetId);
    if (!widget || widget.type !== "timer" || (widget.workspace || "0,0") !== workspace || !this.isOnCurrentWorkspace(widget))
      throw contractError("STALE_TARGET", "Timer widget is missing or its workspace changed");
    return widget;
  }

  readWidgetTimer(target) {
    const widget = this.resolveWidgetTimer(target);
    return { running: Boolean(widget.timerRunning), duration: Number(widget.timerDuration || 300), remaining: Number(widget.timerRemaining ?? widget.timerDuration ?? 300) };
  }

  /** One change after the other: two quick clicks on Start must not set two alarms. */
  applyWidgetTimer(target, operation, value) {
    const change = (this._timerChange || Promise.resolve()).catch(() => {}).then(() => this.changeWidgetTimer(target, operation, value));
    this._timerChange = change;
    return change;
  }

  async changeWidgetTimer(target, operation, value) {
    const widget = this.resolveWidgetTimer(target);
    if ((operation === "running" && typeof value !== "boolean") || (operation === "duration" && (!Number.isInteger(value) || value < 60 || value > 3600 || value % 60 !== 0)) || !["running", "duration", "reset"].includes(operation))
      throw contractError("INVALID_COMMAND_INPUT", "Invalid timer operation/value");
    // The alarm first: a widget that counts down without one would end in silence, and one left behind would ring for nothing.
    const alarm = widget.timerAlarm;
    try {
      if (operation !== "running" || !value) await this.stopTimerAlarm(widget);
      else if (!widget.timerRunning) {
        if (widget.timerRemaining === 0) widget.timerRemaining = Number(widget.timerDuration || 300);
        await this.startTimerAlarm(widget);
      }
    } catch (error) {
      if (alarm) widget.timerAlarm = alarm;
      throw error;
    }
    if (operation === "running") widget.timerRunning = value;
    else {
      if (operation === "duration") widget.timerDuration = value;
      widget.timerRemaining = Number(widget.timerDuration || 300);
      widget.timerRunning = false;
    }
    widget._lastTick = Date.now();
    this.saveLayout();
    this.applicationContract.notify("desktop.widgets.state");
    const card = this.element?.querySelector(`[data-widget-id="${CSS.escape(widget.id)}"]`);
    const body = card?.querySelector(".widget-body");
    if (body) this.renderTimerWidget(body, widget);
    const host = this.element?.querySelector(".desktop-widgets");
    if (host) this.scheduleWidgetRefresh(host);
    return { ...this.readWidgetTimer(target), verificationScope: "ui" };
  }

  renderQuickLinksWidget(body, widget) {
    if (body.dataset.renderedWidget === "quicklinks") return;
    body.dataset.renderedWidget = "quicklinks";
    const links = Array.isArray(widget.links) ? widget.links : [];
    const picture = link => link.image && !link.icon ? `<img src="/assets/icons?name=${encodeURIComponent(link.image)}" alt="" draggable="false">` : `<i class="bi bi-${this.escape(link.icon || "app")}"></i>`;
    body.innerHTML = links.length ? `<div class="widget-quicklinks">${links.map(link => `<button type="button" data-app-id="${this.escape(link.appId)}">${picture(link)}<span ${appNameMark(link)}>${this.escape(appName({ id: link.appId, name: link.label }, (text) => this.t(text)))}</span></button>`).join("")}</div>`
      : `<p>${this.escape(this.t("No apps yet. Add some in the widget's settings."))}</p>`;
    body.querySelectorAll("[data-app-id]").forEach(button => this.bindCommand(button, {
      commandId: "desktop.widget.quicklinks.open", input: () => ({ widgetId: widget.id, workspace: this.currentWorkspaceKey, appId: button.dataset.appId })
    }));
  }

  resolveWidgetQuickLinks({ widgetId, workspace, appId }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "The current workspace changed");
    const matches = this.layout.widgets.filter(item => item.id === widgetId);
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Widget identity is not unique");
    const widget = matches[0];
    if (!widget || widget.type !== "quicklinks" || !this.isOnCurrentWorkspace(widget)) throw contractError("TARGET_NOT_FOUND", "The exact Quick Links widget is unavailable");
    if (appId !== undefined) {
      const links = (widget.links || []).filter(item => item.appId === appId);
      if (links.length > 1) throw contractError("AMBIGUOUS_TARGET", "Linked application identity is not unique");
      if (links.length === 0) throw contractError("TARGET_NOT_FOUND", "The application is not in this widget's links");
    }
    return widget;
  }

  readWidgetQuickLinks(target) {
    const widget = this.resolveWidgetQuickLinks(target);
    return { links: (widget.links || []).slice(0, 64).map(item => ({ appId: item.appId, label: String(item.label || item.appId).slice(0, 256) })), total: (widget.links || []).length,
      truncated: (widget.links || []).length > 64, error: this._quickLinkErrors?.get(widget) || null };
  }

  async openWidgetQuickLink(target, signal) {
    const widget = this.resolveWidgetQuickLinks(target);
    const guard = { assert: () => {
      if (signal?.aborted) throw contractError("CANCELLED", "Application launch cancelled");
      if (this.resolveWidgetQuickLinks(target) !== widget) throw contractError("STALE_TARGET", "Quick Links widget was replaced");
    } };
    this._quickLinkErrors ||= new WeakMap();
    const showError = code => {
      this._quickLinkErrors.set(widget, code ? { code } : null);
      const cards = [...(this.element?.querySelectorAll('[data-widget-id]') || [])].filter(item => item.dataset.widgetId === widget.id);
      const body = cards[0]?.querySelector(".widget-body");
      if (!body) return;
      let error = body.querySelector('[data-quicklinks-error]');
      if (!error && code) { error = this.el("p", "widget-command-error"); error.dataset.quicklinksError = "true"; error.setAttribute("role", "alert"); body.appendChild(error); }
      // The code stays in the contract state for automation; people see words.
      if (error) { error.textContent = code ? this.t("Couldn't open") : ""; error.hidden = !code; }
    };
    try {
      showError(null);
      const result = await launchTrackedApplication(this, guard, target, signal, target.appId, { startupIntent: "default" });
      guard.assert(); return result;
    } catch (error) {
      if (this.layout.widgets.includes(widget)) showError(error.code || "LAUNCH_FAILED");
      throw error;
    }
  }

  /** Sets the apps of a Quick Links widget, in this order. An app that is there keeps its record; a new one has to be installed. */
  async applyWidgetQuickLinks({ value, ...target }) {
    validatedQuickLinks(value);
    const widget = this.resolveWidgetQuickLinks(target), before = widget.links || [];
    const known = appId => before.find(link => link.appId === appId);
    const apps = value.every(known) ? [] : await this.rpc("DesktopAppRegistryRpc.listApps");
    const links = value.map(appId => {
      const app = known(appId) ? null : apps.find(item => item.id === appId);
      if (!known(appId) && !app) throw contractError("TARGET_NOT_FOUND", `The application ${appId} is not installed`);
      return known(appId) || { appId, label: app.name, image: app.icon };
    });
    if (this.resolveWidgetQuickLinks(target) !== widget) throw contractError("STALE_TARGET", "Quick Links widget was replaced");
    widget.links = links;
    this.saveLayout(); this.applicationContract.notify("desktop.widget.quicklinks.state");
    await this.rerender(); await this.flushLayout();
    return this.readWidgetQuickLinks(target);
  }

  async verifyWidgetQuickLinks({ value, ...target }) {
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    const ids = widget => JSON.stringify((widget?.links || []).map(link => link.appId));
    const matches = (saved?.widgets || []).filter(item => item.id === target.widgetId && item.type === "quicklinks");
    return { passed: matches.length === 1 && ids(matches[0]) === JSON.stringify(value) && ids(this.resolveWidgetQuickLinks(target)) === JSON.stringify(value), scope: "persisted-links-not-app-readiness" };
  }

  async verifyWidgetQuickLink(target, result, signal) {
    const widget = this.resolveWidgetQuickLinks(target);
    const verified = await verifyNativeApplication(this, result, signal);
    if (this.resolveWidgetQuickLinks(target) !== widget) throw contractError("STALE_TARGET", "Quick Links widget was replaced during verification");
    return verified;
  }

  /** The feeds for widgets that declare live data; their weather place is the first weather clock's. */
  extensionData() {
    return (this._extensionData ||= new ExtensionDataFeeds({
      read: (where) => this.rpc("WeatherRpc.current", where),
      place: () => this.weatherPlace((this.layout?.widgets || []).find(item => item.type === "clock" && item.showWeather !== false) || {}),
    }));
  }

  /** One subscription and one timer per canvas (a rerender keeps them): refresh when the connection
   *  comes back or goes, and every REMOTE_WIDGET_REFRESH_MS. */
  watchRemoteWidgets() {
    if (!this._offConnectivity && typeof this.onConnectivity === "function") {
      this._offConnectivity = this.onConnectivity(connectivity => this.connectivityChanged(connectivity));
    }
    if (!this._remoteRefreshTimer) {
      this._remoteRefreshTimer = setInterval(() => this.refreshRemoteWidgets(), REMOTE_WIDGET_REFRESH_MS);
    }
  }

  connectivityChanged(connectivity) {
    const previous = this._connectivity;
    this._connectivity = connectivity;
    if (!previous) return false;
    const reachable = (c) => c?.state === "available" || c?.state === "degraded";
    const changed = this.isOffline(previous) !== this.isOffline(connectivity) || (!reachable(previous) && reachable(connectivity));
    if (changed) this.refreshRemoteWidgets();
    return changed;
  }

  get remoteWidgetsOffline() { return Boolean(this._connectivity) && this.isOffline(this._connectivity); }

  async refreshRemoteWidgets() {
    // Never two refreshes at once: a slow answer must not pile up behind the timer.
    if (this._remoteRefreshing) return this._remoteRefreshing;
    this._remoteRefreshing = this.refreshRemoteWidgetsOnce().finally(() => { this._remoteRefreshing = null; });
    return this._remoteRefreshing;
  }

  async refreshRemoteWidgetsOnce() {
    const offline = this.remoteWidgetsOffline;
    // An installed weather widget needs the time zone's city too when no clock names a place.
    if (!offline && this._extensionData && !this.weatherPlace((this.layout.widgets || []).find(item => item.type === "clock" && item.showWeather !== false) || {}))
      await this.findZonePlace().catch(error => this.log.warn("The time zone's city can't be looked up", { error: error?.message }));
    if (!offline) this._extensionData?.refresh().catch(error => this.log.warn("Widget data refresh failed:", error));
    for (const clock of this.layout.widgets.filter(item => item.type === "clock" && item.showWeather)) {
      const body = this.element.querySelector(`[data-widget-id="${clock.id}"] .widget-body`);
      if (!body) continue;
      if (offline) {
        // The last forecast stays; with none, the summary says "No connection" instead of "Updating".
        body.dataset.renderedClock = "";
        this.renderClockWidget(body, clock, new Date());
        continue;
      }
      const read = () => this.readWeatherOf(clock).catch(error => {
        this.log.warn("Weather widget fetch failed:", error);
        return "The weather can't be read right now";
      });
      let problem = await read();
      // Another place was chosen meanwhile: once more, for that one.
      if (problem === undefined && this.layout.widgets.includes(clock)) problem = await read();
      if (problem === undefined || !this.layout.widgets.includes(clock)) continue;
      // With a forecast already there it stays; without one the widget says why, and asks again at the next refresh.
      this._clockWeatherProblems ||= new WeakMap();
      this._clockWeatherProblems.set(clock, problem);
      body.dataset.renderedClock = "";
      this.renderClockWidget(body, clock, new Date());
    }
    for (const news of this.layout.widgets.filter(item => item.type === "news")) {
      const body = this.element.querySelector(`[data-widget-id="${news.id}"] .widget-body`);
      if (!body) continue;
      const hasStories = Boolean(body.querySelector?.(".news-row"));
      if (offline) {
        if (!hasStories) body.innerHTML = `<p>${this.t("No connection")}</p><span>${this.t("Check network connectivity.")}</span>`;
        continue;
      }
      try {
        const ids = await fetchJsonWithDeadline("https://hacker-news.firebaseio.com/v0/topstories.json");
        if (!Array.isArray(ids)) throw new Error("unexpected answer");
        const stories = (await Promise.all(ids.slice(0, 5).map(id => fetchJsonWithDeadline(`https://hacker-news.firebaseio.com/v0/item/${Number(id)}.json`)))).filter(story => story?.title);
        body.innerHTML = stories.map(story => {
          const url = story.url || `https://news.ycombinator.com/item?id=${story.id}`;
          let host = "news.ycombinator.com";
          try { host = new URL(url).hostname.replace(/^www\./, ""); } catch {}
          return `<button type="button" class="news-row" data-url="${this.escape(url)}"><b data-i18n-skip>${this.escape(story.title)}</b><span>${this.escape(host)}</span><small>${this.escape(story.by || "Hacker News")}</small></button>`;
        }).join("");
        body.querySelectorAll("[data-url]").forEach(button => button.addEventListener("click", () => {
          window.open(button.dataset.url, "_blank", "noopener,noreferrer");
        }));
      } catch {
        // A stale list beats an empty card (rule 4).
        if (!hasStories) body.innerHTML = `<p>${this.t("News unavailable")}</p><span>${this.t("Check network connectivity.")}</span>`;
      }
    }
    for (const system of this.layout.widgets.filter(item => item.type === "system")) {
      const body = this.element.querySelector(`[data-widget-id="${system.id}"] .widget-body`);
      if (!body) continue;
      try {
        const status = await withDeadline(this.rpc("SystemRpc.getSystemControls"));
        if (!this.layout.widgets.includes(system) || !this.isOnCurrentWorkspace(system) || this.applicationContract?.destroyed) continue;
        this._systemControlSamples ||= new WeakMap();
        this._systemControlSamples.set(system, { wifi: this.networkTileLabel(status),
          volume: `${Math.round(status.volume || 0)}%`, bluetooth: this.t(status.bluetooth ? "On" : "Off"), battery: status.battery?.available ? `${status.battery.percentage}%` : "AC" });
        const current = this.element.querySelector(`[data-widget-id="${system.id}"] .widget-body`);
        if (current) this.renderSystemWidget(current, system, this.systemMetricsSnapshot);
      } catch (error) { this.log.warn("System widget control refresh failed", { code: error.code || "STATE_UNAVAILABLE" }); }
    }
  }

  /** The network tile: the Wi-Fi name, "Wired" on Ethernet, otherwise what the connectivity signal says. */
  networkTileLabel(status = {}) {
    if (status.wifiStatus?.connected) return String(status.wifiStatus.ssid || "").slice(0, 128) || this.t("Wi-Fi");
    if (status.wiredConnected) return this.t("Wired");
    const connectivity = status.connectivity || this._connectivity;
    if (connectivity?.state === "blocked") return this.t("Sign in to this network");
    if (connectivity?.state === "unavailable") return this.t("No connection");
    return this.t("Not connected");
  }

  calendarAgenda(events, date) {
    return dayAgenda(events, date, { t: (text, values) => this.t(text, values), language: this.language, hour12: this.localeSettings?.use24h === false })
      .map(row => `<p>${row.time ? `<b>${this.escape(row.time)}</b> ` : ""}<span ${row.own ? "data-i18n-skip" : ""}>${this.escape(row.text)}</span></p>`).join("");
  }

  calendarMarkup(widget, events = null) {
    const today = new Date();
    const yearValue = Number(widget.viewYear);
    const monthValue = Number(widget.viewMonth);
    const year = Number.isFinite(yearValue) ? yearValue : today.getFullYear();
    const month = Number.isFinite(monthValue) ? monthValue : today.getMonth();
    const weekStart = savedWeekStart(), language = this.language;
    const first = (new Date(year, month, 1).getDay() - weekStart + 7) % 7;
    const days = new Date(year, month + 1, 0).getDate();
    const selected = widget.selectedDate;
    const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const cells = Array.from({ length: first }, () => "<span></span>");
    for (let day = 1; day <= days; day++) {
      const dateKey = `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const classes = [dateKey === todayKey ? "today" : "", dateKey === selected ? "selected" : "", events?.days.has(dateKey) ? "has-events" : ""].filter(Boolean).join(" ");
      cells.push(`<button type="button" class="${classes}" data-calendar-date="${dateKey}">${day}</button>`);
    }
    const selectedDate = selected ? new Date(`${selected}T12:00:00`) : today;
    return `
      <div class="calendar-header">
        <button type="button" data-calendar-prev title="${this.t("Previous month")}"><i class="bi bi-chevron-left"></i></button>
        <h3>${new Date(year, month, 1).toLocaleDateString(language, { month: "long", year: "numeric", calendar: "gregory" })}</h3>
        <button type="button" data-calendar-next title="${this.t("Next month")}"><i class="bi bi-chevron-right"></i></button>
      </div>
      <div class="calendar-grid">${weekdayNames(language, weekStart).map(day => `<em title="${this.escape(day.long)}">${this.escape(day.short)}</em>`).join("")}${cells.join("")}</div>
      <div class="calendar-agenda">
        <div><strong>${selectedDate.toLocaleDateString(language, { weekday: "short", month: "short", day: "numeric", calendar: "gregory" })}</strong><button type="button" data-calendar-today>${this.t("Today")}</button></div>
        ${this.calendarAgenda(events, selected || todayKey)}
      </div>
    `;
  }

  makeMovable(element, key, widget = null) {
    let origin = null;
    element.tabIndex = 0;
    element.draggable = false;
    element.querySelectorAll?.("img,i,span").forEach(child => child.draggable = false);
    element.addEventListener("dragstart", event => event.preventDefault());
    element.addEventListener("keydown", event => {
      if (fieldOwnsKey(event)) return; // the search and notes widgets hold a field
      const delta = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] }[event.key];
      if (!delta) return;
      event.preventDefault();
      const current = widget || this.layout.positions[key] || { x: 8, y: 8 };
      const next = snapDesktopPoint((current.x || 8) + delta[0], (current.y || 8) + delta[1]);
      if (widget) { widget.x = next.x; widget.y = next.y; widget.align = WIDGET_ALIGN_MANUAL; delete element.dataset.align; element.style.left = `${next.x}px`; element.style.top = `${next.y}px`; }
      else { this.layout.positions[key] = next; element.style.left = `${next.x}px`; element.style.top = `${next.y}px`; }
      this.saveLayout();
    });
    element.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      if (event.target.closest("input,textarea,select,a,.sticky-note-textarea,.sticky-note-title,.note-hover-tools,.note-colors,.note-task-form,.note-task-list,.widget-task-form,.widget-task-list,.widget-timer-controls,.widget-quicklinks")) return;
      if (event.target.closest("button") && !element.classList.contains("desktop-icon")) return;
      event.preventDefault();
      origin = { x: event.clientX, y: event.clientY,
        left: Number.parseFloat(element.style.left) || widget?.x || this.layout.positions[key]?.x || 0,
        top: Number.parseFloat(element.style.top) || widget?.y || this.layout.positions[key]?.y || 0 };
      element.setPointerCapture(event.pointerId);
      this.element.classList.add("is-dragging-desktop-item");
    });
    element.addEventListener("pointermove", event => {
      if (!origin || !element.hasPointerCapture(event.pointerId)) return;
      const x = Math.max(8, origin.left + event.clientX - origin.x);
      const y = Math.max(8, origin.top + event.clientY - origin.y);
      if (widget) { element.style.left = `${x}px`; element.style.top = `${y}px`; }
      else { element.style.left = `${x}px`; element.style.top = `${y}px`; this.files?.dragAlong(key, event.clientX - origin.x, event.clientY - origin.y); }
    });
    element.addEventListener("pointerup", event => {
      if (!origin) return;
      // A click is not a move: snapping and saving on every press nudged a widget off its spot
      // (and off centre) without the person dragging it at all.
      if (Math.abs(event.clientX - origin.x) < 4 && Math.abs(event.clientY - origin.y) < 4) {
        element.style.left = `${origin.left}px`;
        element.style.top = `${origin.top}px`;
        this.files?.dragAlong(key, 0, 0);
        origin = null;
        this.element.classList.remove("is-dragging-desktop-item");
        return;
      }
      const snapped = snapDesktopPoint(origin.left + event.clientX - origin.x, origin.top + event.clientY - origin.y);
      const { x, y } = this.findAvailablePoint(element, snapped.x, snapped.y);
      if (widget) { widget.x = x; widget.y = y; widget.align = WIDGET_ALIGN_MANUAL; delete element.dataset.align; }
      else { this.layout.positions[key] = { x, y }; this.files?.dragAlong(key, x - origin.left, y - origin.top, true); }
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;
      origin = null;
      this.element.classList.remove("is-dragging-desktop-item");
      this.saveLayout();
    });
    element.addEventListener("pointercancel", () => {
      if (origin) this.files?.dragAlong(key, 0, 0);
      origin = null;
      this.element.classList.remove("is-dragging-desktop-item");
    });
  }

  makeResizable(element, widget) {
    if (!widget) return;
    element.querySelectorAll("[data-resize]").forEach(handle => {
      handle.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const descriptor = this.widgetCatalog[widget.type] || {};
        const workArea = this.getDesktopWorkArea();
        const direction = handle.dataset.resize || "se";
        const start = {
          x: event.clientX,
          y: event.clientY,
          w: Number.parseFloat(element.style.width) || widget.w || element.offsetWidth || descriptor.w || 280,
          h: Number.parseFloat(element.style.height) || widget.h || element.offsetHeight || descriptor.h || 190
        };
        const minW = descriptor.minW || 220;
        const minH = descriptor.minH || 150;
        const maxW = Math.max(minW, workArea.right - (Number.parseFloat(element.style.left) || widget.x || 0) - 8);
        const maxH = Math.max(minH, workArea.bottom - (Number.parseFloat(element.style.top) || widget.y || 0) - 8);
        element.classList.add("is-resizing");
        handle.setPointerCapture(event.pointerId);

        const onMove = moveEvent => {
          if (!handle.hasPointerCapture(moveEvent.pointerId)) return;
          let nextW = start.w;
          let nextH = start.h;
          if (direction.includes("e")) nextW = start.w + moveEvent.clientX - start.x;
          if (direction.includes("s")) nextH = start.h + moveEvent.clientY - start.y;
          nextW = Math.min(maxW, Math.max(minW, Math.round(nextW / 8) * 8));
          nextH = Math.min(maxH, Math.max(minH, Math.round(nextH / 8) * 8));
          widget.w = nextW;
          widget.h = nextH;
          element.style.width = `${nextW}px`;
          setWidgetHeight(element, nextH);
        };

        const onEnd = endEvent => {
          handle.releasePointerCapture?.(endEvent.pointerId);
          handle.removeEventListener("pointermove", onMove);
          handle.removeEventListener("pointerup", onEnd);
          handle.removeEventListener("pointercancel", onEnd);
          element.classList.remove("is-resizing");
          // Resizing is the person placing it: a centred widget keeps the spot it was resized at.
          if (widget.w !== start.w || widget.h !== start.h) {
            widget.x = Number.parseFloat(element.style.left) || widget.x;
            widget.align = WIDGET_ALIGN_MANUAL;
            delete element.dataset.align;
          }
          this.saveLayout();
        };

        handle.addEventListener("pointermove", onMove);
        handle.addEventListener("pointerup", onEnd);
        handle.addEventListener("pointercancel", onEnd);
      });
    });
  }

  loadEffectivePanelSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(PANEL_STORAGE_KEY) || "{}");
      const presetMode = saved.presetMode === "custom" ? "custom" : (saved.presetMode || document.documentElement.dataset.preset || "classic");
      return getEffectivePanelSettings({ ...DEFAULT_PANEL_SETTINGS, ...saved }, presetMode);
    } catch {
      return getEffectivePanelSettings({ ...DEFAULT_PANEL_SETTINGS }, document.documentElement.dataset.preset || "classic");
    }
  }

  getDesktopWorkArea() {
    const width = this.element?.clientWidth || window.innerWidth;
    const height = this.element?.clientHeight || window.innerHeight;
    const area = { left: 0, top: 0, right: width, bottom: height };
    const settings = this.loadEffectivePanelSettings();
    for (const panel of settings.panels || []) {
      if (panel.hidden === true) continue;
      const edge = ["top", "bottom", "left", "right"].includes(panel.position) ? panel.position : "top";
      const thickness = Math.max(24, Number(panel.height ?? panel.thickness ?? 48));
      const gap = panel.autoHide ? 8 : 10;
      if (edge === "top") area.top = Math.max(area.top, thickness + gap);
      else if (edge === "bottom") area.bottom = Math.min(area.bottom, height - thickness - gap);
      else if (edge === "left") area.left = Math.max(area.left, thickness + gap);
      else if (edge === "right") area.right = Math.min(area.right, width - thickness - gap);
    }
    if (area.right - area.left < 160) { area.left = 8; area.right = width - 8; }
    if (area.bottom - area.top < 160) { area.top = 8; area.bottom = height - 8; }
    return area;
  }

  defaultIconPoint(index) {
    const workArea = this.getDesktopWorkArea();
    const x = workArea.left + 24 + Math.floor(index / 8) * 92;
    return { x, y: workArea.top + this.iconTopInset(x, workArea) + (index % 8) * 92 };
  }

  /**
   * The default icon grid's top inset in the column at x: lower where the Assistant's pill, open in its default
   * state under a top panel, would cross that column (islandIconTopInset: gap + pill height + gap), 24 elsewhere.
   * Defaults only: saved positions are never moved.
   */
  iconTopInset(x, workArea = this.getDesktopWorkArea()) {
    let gap;
    try { gap = parseFloat(globalThis.getComputedStyle?.(globalThis.document?.documentElement)?.getPropertyValue("--os-space-2")) || undefined; } catch { gap = undefined; }
    return islandIconTopInset({ anchor: readIsland(ISLAND_ANCHOR_KEY), viewportWidth: globalThis.window?.innerWidth || workArea.right, columnLeft: x, columnWidth: 92, gap });
  }

  /** Keeps widgets placed for the live work area when the output's size or scale changes. */
  watchViewport() {
    if (this._viewportHandler || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    this._viewportHandler = () => {
      if (this._viewportFrame) cancelAnimationFrame(this._viewportFrame);
      this._viewportFrame = requestAnimationFrame(() => { this._viewportFrame = null; this.reflowWidgets(); });
    };
    window.addEventListener("resize", this._viewportHandler);
  }

  /**
   * Re-places the drawn widgets for the current work area: centre-aligned ones are re-centred, the
   * rest keep their saved spot clamped on screen. Saved positions are not rewritten, so a person's
   * placement comes back when the screen grows again.
   */
  reflowWidgets() {
    if (!this.element?.isConnected) return;
    for (const widget of this.layout.widgets.filter(item => this.isOnCurrentWorkspace(item))) {
      const card = this.element.querySelector(`.desktop-widget[data-widget-id="${cssId(widget.id)}"]`);
      if (!card) continue;
      const geometry = { ...widget };
      this.clampWidgetGeometry(geometry);
      if (widget.align === WIDGET_ALIGN_CENTER) widget.x = geometry.x;
      card.style.left = `${geometry.x}px`;
      card.style.top = `${geometry.y}px`;
      card.style.width = `${geometry.w}px`;
      setWidgetHeight(card, geometry.h);
    }
    this.resolveWidgetOverlaps();
  }

  /** Re-lays out default-placed icons when the orb moves enough to change where the grid starts (a look change). */
  watchAssistantOrb() {
    if (this._offOrbAnchor) return;
    this._orbInsetKey = this.iconTopInset(this.getDesktopWorkArea().left + 24);
    this._offOrbAnchor = onIsland(ISLAND_ANCHOR_KEY, () => {
      const key = this.iconTopInset(this.getDesktopWorkArea().left + 24);
      if (key === this._orbInsetKey) return;
      this._orbInsetKey = key;
      if (this.element?.isConnected) this.rerender();
    });
  }

  findAvailablePoint(element, requestedX, requestedY, { keepColumn = false } = {}) {
    const grid = 8;
    const width = element.offsetWidth || 82;
    const height = element.offsetHeight || 82;
    const workArea = this.getDesktopWorkArea();
    const minX = workArea.left + grid;
    const minY = workArea.top + grid;
    const maxX = Math.max(minX, workArea.right - width - grid);
    const maxY = Math.max(minY, workArea.bottom - height - grid);
    const blockers = Array.from(this.element.querySelectorAll(".desktop-icon,.desktop-widget"))
      .filter(item => item !== element)
      .map(item => item.getBoundingClientRect());
    const rootRect = this.element.getBoundingClientRect();
    const free = (x, y) => {
      const rect = { left: rootRect.left + x - grid, top: rootRect.top + y - grid, right: rootRect.left + x + width + grid, bottom: rootRect.top + y + height + grid };
      return blockers.every(other => rect.right <= other.left || rect.left >= other.right || rect.bottom <= other.top || rect.top >= other.bottom);
    };
    const baseX = Math.min(maxX, Math.max(minX, requestedX));
    const baseY = Math.min(maxY, Math.max(minY, requestedY));
    if (free(baseX, baseY)) return { x: baseX, y: baseY };
    // A centred widget only moves down, below what overlaps it from above, so it stays centred
    // (the starter search under a clock that grew taller); what lies below it moves instead.
    if (keepColumn) {
      const ownTop = rootRect.top + baseY;
      const above = blockers.filter(other => other.top < ownTop);
      const clear = y => {
        const rect = { left: rootRect.left + baseX - grid, top: rootRect.top + y - grid, right: rootRect.left + baseX + width + grid, bottom: rootRect.top + y + height + grid };
        return above.every(other => rect.right <= other.left || rect.left >= other.right || rect.bottom <= other.top || rect.top >= other.bottom);
      };
      if (clear(baseY)) return { x: baseX, y: baseY };
      for (let y = baseY + grid; y <= maxY; y += grid) if (clear(y)) return { x: baseX, y };
    }
    for (let radius = 1; radius <= 80; radius++) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (const dy of [-radius, radius]) {
          const x = Math.min(maxX, Math.max(minX, baseX + dx * grid));
          const y = Math.min(maxY, Math.max(minY, baseY + dy * grid));
          if (free(x, y)) return { x, y };
        }
      }
      for (let dy = -radius + 1; dy < radius; dy++) {
        for (const dx of [-radius, radius]) {
          const x = Math.min(maxX, Math.max(minX, baseX + dx * grid));
          const y = Math.min(maxY, Math.max(minY, baseY + dy * grid));
          if (free(x, y)) return { x, y };
        }
      }
    }
    return { x: baseX, y: baseY };
  }

  findAvailableWidgetPoint(width, height, requestedX, requestedY, ignoreId = null) {
    const grid = 8;
    const workArea = this.getDesktopWorkArea();
    const minX = workArea.left + grid;
    const minY = workArea.top + grid;
    const maxX = Math.max(minX, workArea.right - width - grid);
    const maxY = Math.max(minY, workArea.bottom - height - grid);
    const blockers = (this.layout.widgets || [])
      .filter(widget => widget.id !== ignoreId)
      .map(widget => ({
        left: Number(widget.x) || 0,
        top: Number(widget.y) || 0,
        right: (Number(widget.x) || 0) + (Number(widget.w) || 280),
        bottom: (Number(widget.y) || 0) + (Number(widget.h) || 190)
      }))
      // The desktop icons too (their saved spots, 82px tiles): a new widget never lands on them.
      .concat(Object.values(this.layout.positions || {}).filter(point => Number.isFinite(point?.x) && Number.isFinite(point?.y))
        .map(point => ({ left: point.x, top: point.y, right: point.x + 82, bottom: point.y + 94 })));
    const free = (x, y) => {
      const rect = { left: x - grid, top: y - grid, right: x + width + grid, bottom: y + height + grid };
      return blockers.every(other => rect.right <= other.left || rect.left >= other.right || rect.bottom <= other.top || rect.top >= other.bottom);
    };
    const baseX = Math.min(maxX, Math.max(minX, requestedX));
    const baseY = Math.min(maxY, Math.max(minY, requestedY));
    if (free(baseX, baseY)) return { x: baseX, y: baseY };
    for (let radius = 1; radius <= 80; radius++) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (const dy of [-radius, radius]) {
          const x = Math.min(maxX, Math.max(minX, baseX + dx * grid));
          const y = Math.min(maxY, Math.max(minY, baseY + dy * grid));
          if (free(x, y)) return { x, y };
        }
      }
      for (let dy = -radius + 1; dy < radius; dy++) {
        for (const dx of [-radius, radius]) {
          const x = Math.min(maxX, Math.max(minX, baseX + dx * grid));
          const y = Math.min(maxY, Math.max(minY, baseY + dy * grid));
          if (free(x, y)) return { x, y };
        }
      }
    }
    return { x: baseX, y: baseY };
  }

  resolveWidgetOverlaps() {
    const cards = Array.from(this.element.querySelectorAll(".desktop-widget"))
      .sort((a, b) => (Number.parseFloat(a.style.top) || 0) - (Number.parseFloat(b.style.top) || 0));
    for (const card of cards) {
      const next = this.findAvailablePoint(card, Number.parseFloat(card.style.left) || 0, Number.parseFloat(card.style.top) || 0, { keepColumn: card.dataset.align === WIDGET_ALIGN_CENTER });
      card.style.left = `${next.x}px`;
      card.style.top = `${next.y}px`;
    }
  }

  resolveIconOverlaps() {
    const occupied = [];
    const grid = 8;
    const workArea = this.getDesktopWorkArea();
    const minX = workArea.left + grid;
    const minY = workArea.top + grid;
    const maxX = Math.max(minX, workArea.right - 82 - grid);
    const maxY = Math.max(minY, workArea.bottom - 82 - grid);
    for (const widget of this.element.querySelectorAll(".desktop-widget")) {
      occupied.push({
        left: parseFloat(widget.style.left) || 0,
        top: parseFloat(widget.style.top) || 0,
        right: (parseFloat(widget.style.left) || 0) + (widget.offsetWidth || 280),
        bottom: (parseFloat(widget.style.top) || 0) + (widget.offsetHeight || 190)
      });
    }
    const free = (x, y, width, height) => {
      const rect = { left: x - grid, top: y - grid, right: x + width + grid, bottom: y + height + grid };
      return occupied.every(other => rect.right <= other.left || rect.left >= other.right || rect.bottom <= other.top || rect.top >= other.bottom);
    };
    const findFree = (requestedX, requestedY, width, height) => {
      const baseX = Math.min(maxX, Math.max(minX, requestedX));
      const baseY = Math.min(maxY, Math.max(minY, requestedY));
      if (free(baseX, baseY, width, height)) return { x: baseX, y: baseY };
      for (let radius = 1; radius <= 80; radius++) {
        for (let dx = -radius; dx <= radius; dx++) {
          for (const dy of [-radius, radius]) {
            const x = Math.min(maxX, Math.max(minX, baseX + dx * grid));
            const y = Math.min(maxY, Math.max(minY, baseY + dy * grid));
            if (free(x, y, width, height)) return { x, y };
          }
        }
        for (let dy = -radius + 1; dy < radius; dy++) {
          for (const dx of [-radius, radius]) {
            const x = Math.min(maxX, Math.max(minX, baseX + dx * grid));
            const y = Math.min(maxY, Math.max(minY, baseY + dy * grid));
            if (free(x, y, width, height)) return { x, y };
          }
        }
      }
      return { x: baseX, y: baseY };
    };
    for (const icon of this.element.querySelectorAll(".desktop-icon")) {
      const key = icon.dataset.path || (icon.classList.contains("desktop-system-icon") ? `system:${icon.dataset.systemIcon}` : null);
      if (!key) continue;
      const width = icon.offsetWidth || 82;
      const height = icon.offsetHeight || 82;
      const current = this.layout.positions[key] || { x: parseFloat(icon.style.left) || 8, y: parseFloat(icon.style.top) || 8 };
      const next = findFree(current.x, current.y, width, height);
      if (next.x !== current.x || next.y !== current.y) {
        icon.style.left = `${next.x}px`;
        icon.style.top = `${next.y}px`;
      }
      occupied.push({ left: next.x, top: next.y, right: next.x + width, bottom: next.y + height });
    }
  }

  alignIcons() {
    return this.applicationContract.execute("desktop.icons.align", { workspace: this.currentWorkspaceKey });
  }

  desktopIconKey(icon) {
    if (icon.dataset.path) return icon.dataset.path;
    if (icon.dataset.appId) return `app:${icon.dataset.appId}`;
    if (icon.classList.contains("desktop-system-icon") && icon.dataset.systemIcon) return `system:${icon.dataset.systemIcon}`;
    throw contractError("CONTROL_NOT_ACTIONABLE", "Mounted icon has no stable identity");
  }

  assertIconAlignment(target, plan) {
    if (this.applicationContract.destroyed || target.workspace !== this.currentWorkspaceKey || this.element?.isConnected === false) throw contractError("STALE_TARGET", "Desktop workspace is unavailable");
    if (plan) {
      const icons = [...this.element.querySelectorAll(".desktop-icon")];
      if (icons.length !== plan.icons.length || plan.icons.some((item, index) => icons[index] !== item.icon || item.icon.isConnected === false || this.desktopIconKey(item.icon) !== item.key)) throw contractError("STALE_TARGET", "Desktop icon set changed");
    }
  }

  async applyIconAlignment(target) {
    this.assertIconAlignment(target);
    const icons = Array.from(this.element.querySelectorAll(".desktop-icon"));
    const keys = icons.map(icon => this.desktopIconKey(icon));
    if (new Set(keys).size !== keys.length) throw contractError("AMBIGUOUS_TARGET", "Desktop icon identity is not unique");
    const workArea = this.getDesktopWorkArea();
    if (!["left", "top", "right", "bottom"].every(key => Number.isFinite(workArea[key]))) throw contractError("CONTROL_NOT_ACTIONABLE", "Desktop work area is unavailable");
    const occupied = Array.from(this.element.querySelectorAll(".desktop-widget")).map(widget => ({
      left: parseFloat(widget.style.left) || 0,
      top: parseFloat(widget.style.top) || 0,
      right: (parseFloat(widget.style.left) || 0) + (widget.offsetWidth || 280),
      bottom: (parseFloat(widget.style.top) || 0) + (widget.offsetHeight || 190)
    }));
    const cellW = 92;
    const cellH = 92;
    // Match defaultIconPoint()'s anchor exactly so "Align Icons" reproduces the same
    // tight top-left grid a fresh desktop starts with, instead of a slightly different offset.
    const startX = workArea.left + 24;
    const startY = workArea.top + 24;
    const topFor = (x) => workArea.top + this.iconTopInset(x, workArea);
    const maxY = Math.max(startY, workArea.bottom - 82 - 8);
    let column = 0;
    let row = 0;
    const isFree = (x, y, width, height) => {
      const rect = { left: x - 8, top: y - 8, right: x + width + 8, bottom: y + height + 8 };
      return occupied.every(other => rect.right <= other.left || rect.left >= other.right || rect.bottom <= other.top || rect.top >= other.bottom);
    };
    const plan = { workspace: target.workspace, icons: [], positions: structuredClone(this.layout.positions) };
    for (const [index, icon] of icons.entries()) {
      const key = keys[index];
      let x;
      let y;
      do {
        x = startX + column * cellW;
        y = topFor(x) + row * cellH;
        row += 1;
        if (y + cellH > maxY) {
          row = 0;
          column += 1;
        }
      } while (!isFree(x, y, icon.offsetWidth || 82, icon.offsetHeight || 82) && column < 80);
      if (x + (icon.offsetWidth || 82) > workArea.right || y + (icon.offsetHeight || 82) > workArea.bottom || !isFree(x, y, icon.offsetWidth || 82, icon.offsetHeight || 82)) throw contractError("CONTROL_NOT_ACTIONABLE", "No bounded icon placement is available");
      plan.icons.push({ icon, key, point: { x, y } });
      plan.positions[key] = { x, y };
      // Deliberately not adding this icon's own rect to `occupied`: the
      // fixed cellW/cellH grid stepping above already guarantees icons
      // can't overlap each other by construction, as long as the cell size
      // covers the icon (it does). `occupied`/isFree() exists only to keep
      // icons out from under desktop widgets. Checking an icon against its
      // own immediately-preceding neighbor here was a false-positive trap:
      // isFree()'s 8px padding on every side left too little real margin
      // against the ~92px cell pitch, so it would reject a perfectly valid
      // next-row placement as "colliding with the icon above it" and skip
      // an entire extra row -- compounding into a large, wrong gap between
      // every icon after the first.
    }
    this.assertIconAlignment(target, plan);
    for (const { icon, key, point } of plan.icons) {
      this.layout.positions[key] = point;
      icon.style.left = `${point.x}px`; icon.style.top = `${point.y}px`;
    }
    this._iconAlignment = plan;
    this.saveLayout();
    await this.flushLayout();
    this.assertIconAlignment(target, plan);
    return { count: plan.icons.length };
  }

  async verifyIconAlignment(target) {
    const plan = this._iconAlignment;
    if (!plan || plan.workspace !== target.workspace) throw contractError("STALE_TARGET", "Icon alignment operation is unavailable");
    this.assertIconAlignment(target, plan);
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    this.assertIconAlignment(target, plan);
    const same = positions => positions && Object.keys(positions).length === Object.keys(plan.positions).length && Object.entries(plan.positions).every(([key, point]) => positions[key]?.x === point.x && positions[key]?.y === point.y);
    const rendered = plan.icons.every(({ icon, point }) => parseFloat(icon.style.left) === point.x && parseFloat(icon.style.top) === point.y);
    return { passed: same(this.layout.positions) && same(saved?.positions) && rendered, scope: "saved-and-mounted-icon-positions" };
  }

  async handleFileDrop(event) {
    event.preventDefault();
    const appPayload = event.dataTransfer.getData("application/x-appmage-app");
    if (appPayload) {
      try {
        this.addAppShortcut(JSON.parse(appPayload));
      } catch {}
      return;
    }
    const uris = event.dataTransfer.getData("text/uri-list");
    let sourcePaths = parseFileUriList(uris);
    if (!sourcePaths.length) {
      try { sourcePaths = JSON.parse(event.dataTransfer.getData("application/x-appmage-file-list") || "[]"); } catch {}
    }
    if (!sourcePaths.length) sourcePaths = event.dataTransfer.getData("text/plain").split(/\r?\n/).filter(path => path.startsWith("/"));
    if (!sourcePaths.length) {
      try {
        const shared = JSON.parse(localStorage.getItem("appmage.desktop.pending-file-drag") || "null");
        if (Date.now() - shared?.timestamp < 30000) sourcePaths = shared.paths || [];
      } catch {}
    }
    if (!sourcePaths.length) return;
    localStorage.removeItem("appmage.desktop.pending-file-drag");
    // What lies on the desktop already is not brought to it.
    const externalPaths = sourcePaths.filter(path => !this.desktopFolder || !path.startsWith(`${this.desktopFolder}/`));
    if (!externalPaths.length) return;
    if (await this.files.bring(externalPaths, event.shiftKey)) setTimeout(() => this.rerender(), 500);
  }

  configureWidget(widget, card) {
    this.showWidgetConfiguration(widget);
  }

  widgetSizePresets(widget) {
    const base = this.widgetCatalog[widget.type] || { w: 280, h: 190 };
    return {
      compact: { w: Math.max(220, Math.round(base.w * 0.78)), h: Math.max(140, Math.round(base.h * 0.78)) },
      default: { w: base.w, h: base.h },
      large: { w: Math.round(base.w * 1.35), h: Math.round(base.h * 1.35) }
    };
  }

  resolveWidgetPresentation({ widgetId, workspace }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "The current workspace changed");
    const matches = this.layout.widgets.filter(item => item.id === widgetId);
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Widget identity is not unique");
    if (!matches[0] || !this.isOnCurrentWorkspace(matches[0])) throw contractError("TARGET_NOT_FOUND", "The exact widget is unavailable");
    return matches[0];
  }

  widgetPresentationValues(widget) {
    const preferred = { width: Number.isFinite(widget.w) ? widget.w : null, height: Number.isFinite(widget.h) ? widget.h : null, opacity: widget.opacity ?? 0.9 };
    return { ...preferred, size: Object.entries(this.widgetSizePresets(widget)).find(([, size]) => size.w === preferred.width && size.h === preferred.height)?.[0] || "custom" };
  }

  commitWidgetPresentation(widget, value) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length || Object.keys(value).some(key => !["size", "opacity"].includes(key))) throw contractError("INVALID_COMMAND_INPUT", "Specify size or opacity only");
    const patch = {};
    if (Object.hasOwn(value, "size")) {
      const presets = this.widgetSizePresets(widget);
      if (typeof value.size !== "string" || !Object.hasOwn(presets, value.size)) throw contractError("INVALID_COMMAND_INPUT", "Unknown widget size preset");
      patch.w = presets[value.size].w; patch.h = presets[value.size].h;
    }
    if (Object.hasOwn(value, "opacity")) {
      if (!Number.isFinite(value.opacity) || value.opacity < 0.45 || value.opacity > 1) throw contractError("INVALID_COMMAND_INPUT", "Widget opacity must be 0.45–1");
      patch.opacity = value.opacity;
    }
    Object.assign(widget, patch);
    return this.widgetPresentationValues(widget);
  }

  readWidgetPresentation(target) { return this.widgetPresentationValues(this.resolveWidgetPresentation(target)); }

  resolveWidgetSystem(target) {
    const widget = this.resolveWidgetPresentation(target);
    if (widget.type !== "system") throw contractError("TARGET_NOT_FOUND", "Target is not a System Status widget");
    return widget;
  }

  widgetSystemValues(widget) { return { metrics: validatedSystemWidgetMetrics(widget.metrics ?? ["cpu", "memory", "pressure", "load"]) }; }
  readWidgetSystem(target) { return this.widgetSystemValues(this.resolveWidgetSystem(target)); }
  commitWidgetSystem(widget, value) { widget.metrics = validatedSystemWidgetMetrics(value); return this.widgetSystemValues(widget); }

  async applyWidgetSystem({ value, ...target }) {
    const widget = this.resolveWidgetSystem(target), result = this.commitWidgetSystem(widget, value);
    this.saveLayout(); this.applicationContract.notify("desktop.widget.system.state");
    await this.rerender(); await this.flushLayout();
    if (this.resolveWidgetSystem(target) !== widget) throw contractError("STALE_TARGET", "System widget was replaced during save");
    return result;
  }

  async verifyWidgetSystem(target, result) {
    const widget = this.resolveWidgetSystem(target);
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    if (this.resolveWidgetSystem(target) !== widget) throw contractError("STALE_TARGET", "System widget was replaced during verification");
    const matches = (saved?.widgets || []).filter(item => item.id === widget.id && item.type === "system");
    return { passed: matches.length === 1 && JSON.stringify(this.widgetSystemValues(matches[0])) === JSON.stringify(result)
      && JSON.stringify(this.widgetSystemValues(widget)) === JSON.stringify(result), scope: "persisted-metric-selection-not-sensor-accuracy" };
  }

  readWidgetSystemSettings(target) {
    const widget = this.resolveWidgetSystem(target);
    return { views: this._systemControlSamples?.has(widget) ? ["wifi", "audio", "bluetooth", "display"] : [], error: this._systemSettingsErrors?.get(widget) || null };
  }

  async openWidgetSystemSettings(target, signal) {
    const widget = this.resolveWidgetSystem(target);
    if (!["wifi", "audio", "bluetooth", "display"].includes(target.view) || !this._systemControlSamples?.has(widget)) throw contractError("CONTROL_NOT_ACTIONABLE", "System shortcut is unavailable");
    const guard = { assert: () => {
      if (signal?.aborted) throw contractError("CANCELLED", "System shortcut cancelled");
      if (this.applicationContract.destroyed || this.currentWorkspaceKey !== target.workspace || !this.layout.widgets.includes(widget) || this.resolveWidgetSystem(target) !== widget) throw contractError("STALE_TARGET", "System shortcut widget changed");
    } };
    this._systemSettingsErrors ||= new WeakMap(); this._systemSettingsErrors.delete(widget);
    this.applicationContract.notify("desktop.widget.system.settings.state");
    try {
      const result = await launchTrackedApplication(this, guard, target, signal, "org.appmage.Settings", { tab: target.view });
      guard.assert(); this._systemSettingsLaunch = { widget, result, view: target.view }; return { ...result, view: target.view };
    } catch (failure) {
      if (this.layout.widgets.includes(widget)) {
        this._systemSettingsErrors.set(widget, { code: /^[A-Z][A-Z0-9_]{0,63}$/u.test(failure.code || "") ? failure.code : "LAUNCH_FAILED" });
        this.applicationContract.notify("desktop.widget.system.settings.state");
      }
      throw failure;
    }
  }

  async verifyWidgetSystemSettings(target, result, signal) {
    const launch = this._systemSettingsLaunch;
    const assert = () => {
      if (!launch || this.applicationContract.destroyed || this.currentWorkspaceKey !== target.workspace || !this.layout.widgets.includes(launch.widget) || this.resolveWidgetSystem(target) !== launch.widget || launch.view !== result.view ||
        ["appId", "windowInstanceId", "id", "nativeIncarnation"].some(key => launch.result[key] !== result[key])) throw contractError("STALE_TARGET", "System shortcut launch target changed");
    };
    try { assert(); const verified = await verifyNativeApplication(this, result, signal); assert(); return verified; }
    finally { if (this._systemSettingsLaunch === launch) this._systemSettingsLaunch = null; }
  }

  resolveWidgetClock(target) {
    const widget = this.resolveWidgetPresentation(target);
    if (!["clock", "world"].includes(widget.type)) throw contractError("TARGET_NOT_FOUND", "Target is not a Clock or World widget");
    return widget;
  }

  widgetClockValues(widget) {
    return { type: widget.type, zones: validatedClockZones(widget.zones ?? []),
      ...(widget.type === "clock" ? { showWeather: widget.showWeather !== false, ...(clockWeatherPlace(widget, this.homeZone) || { location: "" }) } : {}) };
  }

  readWidgetClock(target) { return this.widgetClockValues(this.resolveWidgetClock(target)); }

  commitWidgetClock(widget, value) {
    const patch = validatedClockConfiguration(widget.type, value);
    if (patch.location === "" && !("latitude" in value) && !("longitude" in value)) patch.latitude = patch.longitude = undefined; // automatic again
    const result = this.widgetClockValues({ ...widget, ...patch });
    Object.assign(widget, patch);
    return result;
  }

  /** A town's name alone is looked up: the old numbers under a new name would show another town's weather. */
  async withFoundPlace(type, value) {
    const name = validatedClockConfiguration(type, value).location;
    if (!name || "latitude" in value || "longitude" in value) return value;
    const answer = await this.rpc("WeatherRpc.findPlaces", { name, language: this.language });
    if (!answer?.ok) throw contractError("PLACE_LOOKUP_FAILED", "Places can't be looked up right now");
    const found = answer.places[0];
    if (!found) throw contractError("PLACE_NOT_FOUND", `No place called "${name}" was found`);
    return { ...value, location: found.name, latitude: found.latitude, longitude: found.longitude };
  }

  async applyWidgetClock({ value: asked, ...target }) {
    const widget = this.resolveWidgetClock(target);
    const value = await this.withFoundPlace(widget.type, asked);
    if (this.resolveWidgetClock(target) !== widget) throw contractError("STALE_TARGET", "Clock widget was replaced");
    const result = this.commitWidgetClock(widget, value);
    this.saveLayout(); this.applicationContract.notify("desktop.widget.clock.state");
    await this.rerender(); await this.flushLayout();
    if (this.resolveWidgetClock(target) !== widget) throw contractError("STALE_TARGET", "Clock widget was replaced during save");
    return result;
  }

  async verifyWidgetClock(target, result) {
    const widget = this.resolveWidgetClock(target);
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    if (this.resolveWidgetClock(target) !== widget) throw contractError("STALE_TARGET", "Clock widget was replaced during verification");
    const matches = (saved?.widgets || []).filter(item => item.id === widget.id);
    return { passed: matches.length === 1 && JSON.stringify(this.widgetClockValues(matches[0])) === JSON.stringify(result)
      && JSON.stringify(this.widgetClockValues(widget)) === JSON.stringify(result), scope: "persisted-preferences-not-weather-fetch" };
  }

  async applyWidgetPresentation({ value, ...target }) {
    const widget = this.resolveWidgetPresentation(target);
    const result = this.commitWidgetPresentation(widget, value);
    this.saveLayout();
    this.applicationContract.notify("desktop.widget.presentation.state");
    await this.rerender();
    await this.flushLayout();
    if (this.resolveWidgetPresentation(target) !== widget) throw contractError("STALE_TARGET", "Widget was replaced during save");
    return result;
  }

  async verifyWidgetPresentation(target, result) {
    const widget = this.resolveWidgetPresentation(target);
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    if (this.resolveWidgetPresentation(target) !== widget) throw contractError("STALE_TARGET", "Widget was replaced during verification");
    const matches = (saved?.widgets || []).filter(item => item.id === widget.id);
    const durable = matches.length === 1 ? this.widgetPresentationValues(matches[0]) : null;
    const current = this.widgetPresentationValues(widget);
    return { passed: !!durable && ["width", "height", "opacity", "size"].every(key => durable[key] === result[key] && current[key] === result[key]), scope: "persisted-preferences-not-rendered-pixels" };
  }

  showWidgetConfiguration(widget) {
    const workspace = this.currentWorkspaceKey;
    this.element.querySelector(".desktop-composer")?.remove();
    const presets = this.widgetSizePresets(widget);
    const currentSize = Object.entries(presets).find(([, size]) => size.w === widget.w && size.h === widget.h)?.[0] || "default";
    const dialog = this.el("section", "desktop-composer widget-config-composer");
    dialog.setAttribute("role", "dialog"); dialog.setAttribute("aria-modal", "true");
    const place = widget.type === "clock" ? new WeatherPlaceField(this, {
      find: name => withDeadline(this.rpc("WeatherRpc.findPlaces", { name, language: this.language })),
      location: clockWeatherPlace(widget, this.homeZone)?.location || "",
      automatic: this._zonePlace?.zone === this.homeZone ? this._zonePlace.place?.location || "" : ""
    }) : null;
    const quickLinks = widget.type === "quicklinks" ? new QuickLinksField(this, { links: widget.links || [], apps: () => withDeadline(this.rpc("DesktopAppRegistryRpc.listApps")) }) : null;
    const zones = `<label>${this.t("Time zones (one per line)")}<textarea name="zones">${this.escape((widget.zones || []).join("\n"))}</textarea></label>`;
    const sizes = { compact: "Compact", default: "Default", large: "Large" };
    const specific = widget.type === "clock"
      ? `<label><span><input name="showWeather" type="checkbox" ${widget.showWeather ? "checked" : ""}> ${this.t("Show weather")}</span></label><div data-widget-field></div>${zones}`
      : widget.type === "quicklinks" ? '<div data-widget-field></div>'
      : widget.type === "world"
        ? zones
        : widget.type === "notes"
          ? `<p>${this.t("Closing a sticky note archives it. Reopen closed notes from Add widgets.")}</p>`
          : widget.type === "system"
            ? `<fieldset><legend>${this.t("Visible metrics")}</legend>${[["cpu","CPU"],["memory","Memory"],["pressure","Pressure"],["load","Load and running time"]].map(([value,label]) => `<label><span><input type="checkbox" name="metric" value="${value}" ${(widget.metrics || ["cpu","memory","pressure","load"]).includes(value) ? "checked" : ""}> ${this.escape(this.t(label))}</span></label>`).join("")}</fieldset>`
            : "";
    dialog.innerHTML = `<header><b>${this.escape(this.t("Settings of {name}", { name: this.widgetTitle(widget.type) }))}</b><button type="button" data-close aria-label="${this.t("Close")}"><i class="bi bi-x-lg"></i></button></header><form><label>${this.t("Size")}<select name="size">${Object.keys(presets).map(name => `<option value="${escapeHtml(name)}" ${name === currentSize ? "selected" : ""}>${this.escape(this.t(sizes[name]))}</option>`).join("")}</select></label><label>${this.t("Opacity")} <output>${Math.round((widget.opacity ?? .9) * 100)}%</output><input name="opacity" type="range" min="0.45" max="1" step="0.05" value="${escapeHtml(widget.opacity ?? .9)}"></label>${specific}<footer><button type="button" data-close>${this.t("Cancel")}</button><button type="submit" class="primary">${this.t("Apply")}</button></footer></form>`;
    dialog.querySelector("[name=opacity]").addEventListener("input", event => { dialog.querySelector("output").textContent = `${Math.round(event.target.value * 100)}%`; });
    dialog.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => dialog.remove()));
    (place || quickLinks)?.mount(dialog.querySelector("[data-widget-field]"));
    const refuse = (selector, key, failure) => {
      let error = dialog.querySelector(selector);
      if (!error) { error = this.el("p"); error.dataset[key] = "true"; error.setAttribute("role", "alert"); dialog.querySelector("form").appendChild(error); }
      error.textContent = this.t(CONFIGURATION_REFUSALS[failure.code] || "These settings can't be used. Check what you entered.");
    };
    dialog.querySelector("form").addEventListener("submit", event => {
      event.preventDefault(); const data = new FormData(event.currentTarget);
      let clockValue, systemMetrics;
      if (widget.type === "system") {
        try {
          if (this.resolveWidgetSystem({ widgetId: widget.id, workspace }) !== widget) throw contractError("STALE_TARGET", "Widget was replaced");
          systemMetrics = validatedSystemWidgetMetrics(data.getAll("metric"));
        } catch (failure) {
          refuse("[data-system-metrics-error]", "systemMetricsError", failure);
          return;
        }
      }
      if (widget.type === "clock" || widget.type === "world") {
        try {
          if (this.resolveWidgetClock({ widgetId: widget.id, workspace }) !== widget) throw contractError("STALE_TARGET", "Widget was replaced");
          const chosen = place?.value();
          if (chosen === undefined && place) throw contractError("PLACE_NOT_CHOSEN", "A place has to be chosen");
          clockValue = validatedClockConfiguration(widget.type, {
            zones: String(data.get("zones") || "").split(/\r?\n/).map(item => item.trim()).filter(Boolean),
            ...(widget.type === "clock" ? { showWeather: data.get("showWeather") === "on", ...chosen } : {})
          });
        }
        catch (failure) {
          refuse("[data-clock-zone-error]", "clockZoneError", failure);
          return;
        }
      }
      this.commitWidgetPresentation(widget, { size: String(data.get("size")), opacity: Number(data.get("opacity")) });
      if (clockValue) this.commitWidgetClock(widget, clockValue);
      if (systemMetrics) this.commitWidgetSystem(widget, systemMetrics);
      const links = quickLinks?.value();
      if (links) widget.links = links;
      this.saveLayout(); dialog.remove(); this.rerender();
    });
    this.element.appendChild(dialog);
  }

  assertSystemIcon({ iconId, workspace }, visible = false) {
    if (!["home", "trash"].includes(iconId)) throw contractError("TARGET_NOT_FOUND", "Unknown system shortcut");
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "Current workspace changed");
    if (visible && (this.layout.hiddenSystemIcons || []).includes(iconId)) throw contractError("CONTROL_NOT_ACTIONABLE", "System shortcut is hidden");
  }

  readSystemIcons() {
    return { workspace: this.currentWorkspaceKey, visibilityScope: "global", icons: ["home", "trash"].map(iconId => ({ iconId,
      visible: !(this.layout.hiddenSystemIcons || []).includes(iconId), error: this._systemIconErrors?.get(iconId) || null })) };
  }

  async setSystemIconVisible(target) {
    this.assertSystemIcon(target);
    if (typeof target.value !== "boolean") throw contractError("INVALID_COMMAND_INPUT", "Visibility must be boolean");
    const hidden = this.layout.hiddenSystemIcons || [];
    this.layout.hiddenSystemIcons = hidden.filter(id => id !== target.iconId);
    if (!target.value) this.layout.hiddenSystemIcons.push(target.iconId);
    this.saveLayout();
    this.applicationContract.notify("desktop.system-icons.state");
    await this.rerender(); await this.flushLayout();
    this.assertSystemIcon(target);
    return { iconId: target.iconId, visible: target.value };
  }

  async verifySystemIconVisible(target) {
    this.assertSystemIcon(target);
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    this.assertSystemIcon(target);
    const nodes = [...(this.element?.querySelectorAll("[data-system-icon]") || [])].filter(node => node.dataset.systemIcon === target.iconId);
    if (nodes.length > 1) throw contractError("AMBIGUOUS_TARGET", "System shortcut was rendered more than once");
    return { passed: !!saved && !(saved.hiddenSystemIcons || []).includes(target.iconId) === target.value &&
      !(this.layout.hiddenSystemIcons || []).includes(target.iconId) === target.value && nodes.length === Number(target.value), scope: "saved-preference-and-rendered-membership" };
  }

  showSystemIconError(iconId, code) {
    this._systemIconErrors ||= new Map(); this._systemIconErrors.set(iconId, code ? { code } : null);
    const node = [...(this.element?.querySelectorAll("[data-system-icon]") || [])].find(item => item.dataset.systemIcon === iconId);
    if (!node) return;
    let alert = node.querySelector("[data-system-icon-error]");
    if (!alert && code) { alert = this.el("span", "widget-command-error"); alert.dataset.systemIconError = "true"; alert.setAttribute("role", "alert"); node.appendChild(alert); }
    // The code stays in the contract state for automation; people see words.
    if (alert) { alert.textContent = code ? this.t("Couldn't open") : ""; alert.title = code || ""; alert.hidden = !code; }
    this.applicationContract.notify("desktop.system-icons.state");
  }

  async openSystemIcon(target, signal) {
    const guard = { assert: () => { if (signal?.aborted) throw contractError("CANCELLED", "Shortcut launch cancelled"); this.assertSystemIcon(target, true); } };
    guard.assert();
    try {
      this.showSystemIconError(target.iconId, null);
      return await launchTrackedApplication(this, guard, target, signal, "org.appmage.Files", { filePath: target.iconId === "home" ? "~" : "~/.local/share/Trash/files" });
    } catch (error) { this.showSystemIconError(target.iconId, error.code || "LAUNCH_FAILED"); throw error; }
  }

  async verifySystemIconOpen(target, result, signal) {
    this.assertSystemIcon(target, true);
    const verified = await verifyNativeApplication(this, result, signal);
    this.assertSystemIcon(target, true); return verified;
  }

  hideSystemIcon(id) {
    return this.applicationContract.execute("desktop.system-icon.visible.set", { iconId: id, workspace: this.currentWorkspaceKey, value: false })
      .catch(error => this.log.warn("System shortcut visibility failed", { code: error.code || "VISIBILITY_FAILED" }));
  }

  /** Open a file or folder of the desktop; the person hears when it can't be opened. */
  openPath(filePath, isDir) {
    return openOrTell(this, String(filePath).split("/").pop(), () => isDir
      ? this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath })
      : this.rpc("DesktopAppRegistryRpc.openFile", { filePath }), "file");
  }

  openDesktopItem(data = {}) {
    if (data.desktopItemType === "app" && data.desktopAppId) {
      return this.applicationContract.execute("desktop.shortcut.app.open", { appId: data.desktopAppId, workspace: this.currentWorkspaceKey });
    }
    if (data.desktopItemType === "system") {
      return this.applicationContract.execute("desktop.system-icon.open", { iconId: data.systemIconId, workspace: this.currentWorkspaceKey })
        .catch(error => this.log.warn("System shortcut launch failed", { code: error.code || "LAUNCH_FAILED" }));
    }
    if (data.path) return this.openPath(data.path, data.isDir);
    return null;
  }

  // The installer isn't a dock app (removed from there deliberately -- it's
  // a one-time system action, not something worth permanent dock real
  // estate) but still needs to be reachable without opening the full
  // launcher grid, so it gets a desktop icon instead. Whether it belongs
  // there is entirely determined by install state, not a user
  // customization, so reconcile it every render the same way dock/launcher
  // visibility does (DesktopAppRegistryService only returns
  // org.appmage.Installer in listApps when not installed) rather than only
  // adding it once and letting a stale layout keep or drop it forever.
  async reconcileInstallerShortcut() {
    let apps = [];
    try {
      apps = await this.rpc("DesktopAppRegistryRpc.listApps");
    } catch {
      return;
    }
    const installer = apps.find(a => a.id === "org.appmage.Installer");
    const existing = (this.layout.launchers || []).find(item => item.id === "org.appmage.Installer" && this.isOnCurrentWorkspace(item));
    if (installer && !existing) {
      this.addAppShortcut(installer);
    } else if (!installer && existing) {
      this.removeAppShortcut("org.appmage.Installer");
    } else if (installer && existing && (existing.icon !== installer.icon || existing.name !== installer.name)) {
      // The shortcut is a snapshot taken at add-time (icon/name copied in,
      // not looked up live), so a later registry change -- like the icon
      // swap from drive-harddisk to package-x-generic -- silently never
      // reached an already-existing shortcut (confirmed live 2026-08-19).
      // Same "never trust a stale snapshot" fix as elsewhere this session.
      Object.assign(existing, installer, { workspace: existing.workspace });
      this.saveLayout();
      this.rerender();
    }
  }

  removeAppShortcut(appId) {
    if (!appId) return;
    this.layout.launchers = removeWorkspaceItem(this.layout.launchers, appId, this.currentWorkspaceKey, this.workspaceLocalization);
    this._shortcutErrors?.delete(appId);
    this.saveLayout();
    return this.rerender();
  }

  addAppShortcut(app) {
    if (!app?.id) return;
    this.layout.launchers ||= [];
    if (!this.layout.launchers.some(item => item.id === app.id && this.isOnCurrentWorkspace(item))) {
      this.layout.launchers.push({ ...app, workspace: this.currentWorkspaceKey });
    }
    this.saveLayout();
    return this.rerender();
  }

  readAppShortcuts() {
    if (!Array.isArray(this.layout?.launchers)) throw contractError("STATE_UNAVAILABLE", "Shortcut layout unavailable");
    const items = this.layout.launchers.filter(item => this.isOnCurrentWorkspace(item));
    const ids = items.map(item => item.id).filter(id => typeof id === "string" && id.length > 0 && id.length <= 256);
    return { workspace: this.currentWorkspaceKey, total: items.length, truncated: items.length > 128,
      identityCoverage: ids.length !== items.length ? "not-detected" : new Set(ids).size === ids.length ? "observed" : "ambiguous",
      appIds: ids.slice(0, 128), errors: ids.slice(0, 128).filter(id => this._shortcutErrors?.get(id)).map(appId => ({ appId, code: this._shortcutErrors.get(appId) })) };
  }

  resolveAppShortcut({ appId, workspace }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "Current workspace changed");
    const matches = (this.layout.launchers || []).filter(item => item.id === appId && this.isOnCurrentWorkspace(item));
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Shortcut identity is not unique");
    if (!matches.length) throw contractError("TARGET_NOT_FOUND", "Existing shortcut is unavailable");
    return matches[0];
  }

  showAppShortcutError(appId, code) {
    this._shortcutErrors ||= new Map();
    if (code) this._shortcutErrors.set(appId, code); else this._shortcutErrors.delete(appId);
    const icon = [...(this.element?.querySelectorAll('[data-app-id]') || [])].find(item => item.dataset.appId === appId);
    let alert = icon?.querySelector?.('[data-shortcut-error]');
    if (!alert && icon && code) { alert = this.el("small", "widget-command-error"); alert.dataset.shortcutError = "true"; alert.setAttribute("role", "alert"); icon.appendChild(alert); }
    // The code stays in the contract state for automation; people see words.
    if (alert) { alert.textContent = code ? this.t("Couldn't open") : ""; alert.title = code || ""; alert.hidden = !code; }
    this.applicationContract.notify("desktop.shortcuts.state");
  }

  async openAppShortcut(target, signal) {
    const record = this.resolveAppShortcut(target);
    const guard = { assert: () => {
      if (signal?.aborted) throw contractError("CANCELLED", "Shortcut launch cancelled");
      if (this.applicationContract.destroyed || this.currentWorkspaceKey !== target.workspace || !(this.layout.launchers || []).includes(record)) throw contractError("STALE_TARGET", "Shortcut was replaced or retired");
      if (this.resolveAppShortcut(target) !== record) throw contractError("STALE_TARGET", "Shortcut was replaced");
    } };
    this.showAppShortcutError(target.appId, null);
    try {
      const result = await launchTrackedApplication(this, guard, target, signal, target.appId, { startupIntent: "default" });
      guard.assert(); this._shortcutLaunch = { record, result }; return result;
    } catch (failure) {
      if ((this.layout.launchers || []).includes(record)) this.showAppShortcutError(target.appId, /^[A-Z][A-Z0-9_]{0,63}$/u.test(failure.code || "") ? failure.code : "LAUNCH_FAILED");
      throw failure;
    }
  }

  async verifyAppShortcutOpen(target, result, signal) {
    const launch = this._shortcutLaunch;
    const assert = () => {
      if (!launch || this.applicationContract.destroyed || this.currentWorkspaceKey !== target.workspace || !(this.layout.launchers || []).includes(launch.record) || this.resolveAppShortcut(target) !== launch.record ||
        ["appId", "windowInstanceId", "id", "nativeIncarnation"].some(key => launch.result[key] !== result[key])) throw contractError("STALE_TARGET", "Shortcut launch target changed");
    };
    try { assert(); const verified = await verifyNativeApplication(this, result, signal); assert(); return verified; }
    finally { if (this._shortcutLaunch === launch) this._shortcutLaunch = null; }
  }

  async setAppShortcutPresent({ appId, workspace, value }, signal) {
    const assertTarget = () => {
      if (signal?.aborted) throw contractError("CANCELLED", "Shortcut operation cancelled");
      if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "Shortcut workspace changed");
      if (this.applicationContract?.destroyed) throw contractError("STALE_TARGET", "Desktop canvas was retired");
      if (!this.element?.isConnected) throw contractError("TARGET_NOT_READY", "Desktop canvas is not mounted");
    };
    if (typeof appId !== "string" || !appId || appId.length > 256 || /[\u0000-\u001f]/u.test(appId) || typeof value !== "boolean") throw contractError("INVALID_COMMAND_INPUT", "Bounded app identity and boolean membership required");
    assertTarget(); this.readAppShortcuts();
    const matches = this.layout.launchers.filter(item => item.id === appId && this.isOnCurrentWorkspace(item));
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Shortcut identity is ambiguous");
    if (Boolean(matches.length) === value) return { appId, workspace, value, phase: "unchanged" };
    if (value) {
      const apps = await this.rpc("DesktopAppRegistryRpc.listApps");
      assertTarget();
      if (!Array.isArray(apps)) throw contractError("STATE_UNAVAILABLE", "Application registry unavailable");
      const candidates = apps.filter(app => app.id === appId);
      if (candidates.length > 1) throw contractError("AMBIGUOUS_TARGET", "Registry application identity is ambiguous");
      if (!candidates.length) throw contractError("TARGET_NOT_FOUND", "Registry application not found");
      if (this.layout.launchers.some(item => item.id === appId && this.isOnCurrentWorkspace(item))) throw contractError("STALE_TARGET", "Shortcut membership changed during lookup");
      await this.addAppShortcut(candidates[0]);
    } else await this.removeAppShortcut(appId);
    assertTarget();
    await this.flushLayout(); assertTarget();
    this.applicationContract?.notify("desktop.shortcuts.state");
    return { appId, workspace, value, phase: "saved" };
  }

  async verifyAppShortcutPresent({ appId, workspace, value }, signal) {
    if (signal?.aborted) throw contractError("CANCELLED", "Shortcut verification cancelled");
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "Shortcut workspace changed");
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    if (signal?.aborted) throw contractError("CANCELLED", "Shortcut verification cancelled");
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "Shortcut workspace changed during readback");
    if (!Array.isArray(saved?.launchers) || !this.element?.isConnected) return { passed: false, scope: "shortcut-persisted-and-rendered", reason: "state-unavailable" };
    const local = this.layout.launchers.filter(item => item.id === appId && this.isOnCurrentWorkspace(item)).length;
    const persisted = saved.launchers.filter(item => item.id === appId && this.isOnCurrentWorkspace(item)).length;
    const rendered = [...this.element.querySelectorAll(".desktop-app-icon[data-app-id]")].filter(node => node.dataset.appId === appId).length;
    const expected = value ? 1 : 0;
    return { passed: local === expected && persisted === expected && rendered === expected, scope: "shortcut-persisted-and-rendered", local, persisted, rendered };
  }

  hasAppShortcut(appId) {
    return (this.layout.launchers || []).some(item => item.id === appId && this.isOnCurrentWorkspace(item));
  }

  trashDesktopFile(path) { return this.files.trash(path); }

  configureWidgetById(widgetId) {
    const widget = this.layout.widgets.find(item => item.id === widgetId && this.isOnCurrentWorkspace(item));
    if (widget) this.showWidgetConfiguration(widget);
  }

  removeWidgetById(widgetId) {
    if (!widgetId) return;
    const widget = this.layout.widgets.find(item => item.id === widgetId && this.isOnCurrentWorkspace(item));
    if (!widget) return;
    if (widget.timerAlarm) this.stopTimerAlarm(widget).catch(error => this.log.warn("The removed timer's alarm is still set", { error: error?.message }));
    if (widget?.type === "notes") {
      this.layout.archivedWidgets ||= [];
      this.layout.archivedWidgets = [
        ...this.layout.archivedWidgets.filter(item => item.id !== widget.id),
        { ...structuredClone(widget), archivedAt: new Date().toISOString() }
      ];
    }
    this.layout.widgets = removeWorkspaceItem(this.layout.widgets, widgetId, this.currentWorkspaceKey, this.workspaceLocalization);
    this.saveLayout();
    return this.rerender();
  }

  async restoreArchivedWidget(widgetId) {
    if (typeof widgetId !== "string" || !widgetId.length || widgetId.length > 256 || /[\u0000-\u001f]/u.test(widgetId)) throw contractError("INVALID_COMMAND_INPUT", "Archived widget ID must be bounded and nonempty");
    const matches = (this.layout.archivedWidgets || []).filter(item => item.id === widgetId);
    if (matches.length > 1 || this.layout.widgets.some(item => item.id === widgetId)) throw contractError("AMBIGUOUS_TARGET", "Archived widget identity is not unique");
    const archived = matches[0];
    if (!archived) throw contractError("TARGET_NOT_FOUND", "Archived widget is no longer available");
    if (archived.type !== "notes") throw contractError("CONTROL_NOT_ACTIONABLE", "Only archived Notes can be restored");
    const restored = { ...structuredClone(archived), id: crypto.randomUUID() };
    delete restored.archivedAt;
    restored.workspace = this.currentWorkspaceKey;
    const point = this.findAvailableWidgetPoint(restored.w || WIDGET_CATALOG.notes.w, restored.h || WIDGET_CATALOG.notes.h, restored.x || 24, restored.y || 24);
    restored.x = point.x;
    restored.y = point.y;
    this.layout.widgets.push(restored);
    this.layout.archivedWidgets = this.layout.archivedWidgets.filter(item => item.id !== widgetId);
    this.saveLayout();
    await this.rerender();
    return restored.id;
  }

  async restoreWorkspaceNote({ widgetId, workspace }) {
    if (workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "The current workspace changed");
    const restoredWidgetId = await this.restoreArchivedWidget(widgetId);
    await this.flushLayout();
    return { archivedWidgetId: widgetId, widgetId: restoredWidgetId, workspace };
  }

  async verifyRestoredNote(input, result) {
    if (input.workspace !== this.currentWorkspaceKey) throw contractError("STALE_TARGET", "The current workspace changed");
    const saved = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
    const local = this.layout.widgets.filter(item => item.id === result?.widgetId);
    const persisted = (Array.isArray(saved?.widgets) ? saved.widgets : []).filter(item => item.id === result?.widgetId);
    const archiveAbsent = !this.layout.archivedWidgets?.some(item => item.id === input.widgetId) && !saved?.archivedWidgets?.some(item => item.id === input.widgetId);
    return { passed: result?.archivedWidgetId === input.widgetId && result?.widgetId !== input.widgetId && local.length === 1 && persisted.length === 1 && local[0].type === "notes" && !Object.hasOwn(local[0], "archivedAt") && local[0].workspace === input.workspace && archiveAbsent && JSON.stringify(local[0]) === JSON.stringify(persisted[0]), scope: "persisted-layout" };
  }

  renameGroupById(groupId) {
    const group = (this.layout.groups || []).find(item => item.id === groupId && this.isOnCurrentWorkspace(item));
    if (group) this.renameGroup(group);
  }

  removeGroupById(groupId) {
    return this.applicationContract.execute("desktop.group.remove", { groupId, workspace: this.currentWorkspaceKey });
  }

  addPathToGroup(filePath) {
    const group = this.layout.groups?.find(item => this.isOnCurrentWorkspace(item));
    if (!group) return this.showComposer("group");
    if (!group.items.includes(filePath)) group.items.push(filePath);
    this.saveLayout();
    this.rerender();
  }

  renameGroup(group) {
    const cards = [...this.element.querySelectorAll('[data-group-id]')].filter(item => item.dataset.groupId === group.id);
    if (cards.length !== 1) throw contractError("AMBIGUOUS_TARGET", "Group control identity is not unique");
    const label = cards[0].querySelector("header span"), workspace = this.currentWorkspaceKey, expectedName = group.name;
    if (!label) return;
    label.contentEditable = "true";
    label.focus();
    document.getSelection()?.selectAllChildren(label);
    label.addEventListener("blur", () => {
      label.contentEditable = "false";
      if (!label.isConnected) return;
      this.applicationContract.execute("desktop.group.rename", { groupId: group.id, workspace, name: label.textContent, expectedName }).catch(failure => {
        if (label.isConnected) { label.textContent = group.name; label.dataset.i18nSkip = ""; label.setAttribute("title", failure.code || "GROUP_OPERATION_FAILED"); }
        this.log.warn("Group rename failed", { code: failure.code || "GROUP_OPERATION_FAILED" });
      });
    }, { once: true });
  }

  bindItemMenu(element, actions) {
    element.addEventListener("contextmenu", event => {
      event.preventDefault();
      event.stopPropagation();
      const items = (typeof actions === "function" ? actions() : actions).map(action => ({ type: "action", ...action }));
      this.rpc("DesktopWindowRpc.requestContextMenu", {
        type: "desktop_item",
        surface: shellSurfaceId(),
        x: event.clientX,
        y: event.clientY,
        items
      }).catch(error => this.log.warn("Context menu request failed:", error));
    });
  }

  /** Built-in widget titles are translated; a widget a person wrote keeps its own title. */
  widgetTitle(type) {
    const title = this.widgetCatalog[type]?.title;
    return title ? (Object.hasOwn(WIDGET_CATALOG, type) ? this.t(title) : title) : this.t("Widget");
  }
  escape(value) { return escapeHtml(value); }
  destroy() {
    if (this._widgetTimeout) {
      clearTimeout(this._widgetTimeout);
      this._widgetTimeout = null;
    }
    if (this._widgetInterval) {
      clearInterval(this._widgetInterval);
      this._widgetInterval = null;
    }
    this.timers.forEach(t => { clearInterval(t); clearTimeout(t); });
    this.timers = [];
    clearInterval(this._systemMetricsRenewal);
    clearInterval(this._remoteRefreshTimer);
    this._remoteRefreshTimer = null;
    this._offConnectivity?.();
    this._offConnectivity = null;
    clearTimeout(this._saveTimer);
    this._offOrbAnchor?.();
    this._offOrbAnchor = null;
    if (this._viewportHandler) window.removeEventListener?.("resize", this._viewportHandler);
    if (this._viewportFrame) globalThis.cancelAnimationFrame?.(this._viewportFrame);
    this._viewportHandler = null;
    this._viewportFrame = null;
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
    socket?.off?.("system-metrics-snapshot", this._systemMetricsHandler);
    if (this._calendarChangedHandler) for (const name of CALENDAR_CHANGES) socket?.off?.(name, this._calendarChangedHandler);
    clearTimeout(this._calendarChangedTimer);
    if (this._lateSearchHandler) socket?.off?.("omnisearch:stream", this._lateSearchHandler);
    if (this._timerAlarmsHandler) socket?.off?.("agent:countdowns", this._timerAlarmsHandler);
    destroyTelemetryCharts(this);
    if (this._directoryChangedHandler) socket?.off?.("directory-changed", this._directoryChangedHandler);
    if (this._contentChangedHandler) socket?.off?.("app-center-content-changed", this._contentChangedHandler);
    if (this._contentApplyHandler) socket?.off?.("app-center-content-apply", this._contentApplyHandler);
    if (this._contentRemovedHandler) socket?.off?.("app-center-content-removed", this._contentRemovedHandler);
    if (this._localeHandler) socket?.off?.("SETTINGS_CHANGED", this._localeHandler);
    if (this._userExtensionsHandler) socket?.off?.("user-extensions-changed", this._userExtensionsHandler);
    if (this._watchedFolder) this.rpc("FileManagerRpc.unwatchDirectory", { directoryPath: this._watchedFolder }).catch(() => {});
    this.rpc("SystemRpc.unsubscribeSystemMetrics", { consumerId: this.systemMetricsConsumerId }).catch(() => {});
    super.destroy();
    this.noteWidgets.clear();
  }

}
