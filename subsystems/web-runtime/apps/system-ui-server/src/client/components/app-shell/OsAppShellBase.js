import { WindowModeControl } from "./WindowModeControl.js";
import { requestWindowSize, keepWindowOnScreen } from "./WindowSize.js";
import { ResidentWindowControl } from "./ResidentWindowControl.js";
import { DesktopComponentBase } from "../DesktopComponentBase.js";
import { path } from "../../helpers/path.js";
import { installUiController } from "../../core/UiController.js";
import { bytesToBase64, readHttpFile, readNativeFile } from "../../core/DocumentFileReader.js";
import { UTF8, base64ToBytes, decodeDocument, encodeDocument, isPlainUtf8, normalizeLines, withFileLines, withLineEnding } from "../../core/DocumentEncoding.js";
import { DocumentDrafts } from "../../core/DocumentDrafts.js";
import { fileStamp, sha256Of } from "../../core/WholeFileWrite.js";
import { TransientSurfaceClient } from "../transient/TransientSurfaceClient.js";
import { contractError } from "../../core/ApplicationContract.js";
import { fieldOwnsKey } from "../../core/TextFieldKeys.js";
import { CLOSE_TABS, PIN_TAB } from "./SharedTabCommands.js";
import { pinSharedTab, verifySharedPin, closeSharedTabs, verifySharedClose } from "./SharedTabOperations.js";
import { documentVersion, askAboutDocument } from "./DocumentQuestion.js";
import { menuEntryFlags } from "./AppMenuState.js";
import { MenuKeys, parseKey } from "./MenuKeys.js";
import { AdaptiveLayout } from "./AdaptiveLayout.js";
import { bindAppViewState } from "./AppViewState.js";
import { AppTitlebar, TITLEBAR_STYLES } from "./TitlebarSlots.js";
import { WindowHandle } from "./WindowHandle.js";
import { UnsavedWorkGuard } from "../../core/UnsavedWorkGuard.js";
import { APPLICATION_PACKAGES } from "../../core/application-packages.generated.js";

/** The app that shows the guides. */
const HELP_APP_ID = "org.appmage.Help";
const PRINT_AFTER_ANSWER_MS = 300;

export class OsAppShellBase extends DesktopComponentBase {
  static styles = `
    /* No border/radius here: the native GTK window frame (see
       install_app_window_chrome in shell/src/bridge.rs) now owns the border,
       corner radius, and shadow for every app window, so this stays a plain
       content fill and doesn't double up on top of the native frame. */
    .oas-root { inline-size: 100%; block-size: 100dvh; box-sizing: border-box; display: flex; flex-direction: column; overflow: hidden; background: var(--os-surface-0, var(--bs-body-bg)); color: var(--os-text-primary, var(--bs-body-color)); font-family: var(--os-font-ui, inherit); font-size: var(--os-text-base); } /* UI kit: the UI font; page titles alone use the display font */
    /* The entire chrome bar is a drag surface by default. Interactive children opt-out with no-drag. */
    .oas-chrome { min-block-size: 32px; display: flex; align-items: stretch; border-block-end: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, var(--bs-border-color-translucent)); background: var(--os-surface-1, var(--bs-secondary-bg)); user-select: none; -webkit-app-region: drag; }
    /* --os-ctrl (38px) sizes the menu/tab buttons globally, which would force
       the chrome row back up to 38px regardless of min-block-size, since flex
       items with an explicit block-size ignore align-items:stretch. Pin these
       controls to the same size as the window buttons (TitlebarControls'
       .otc-button) so the menu glyph and the window controls read as one
       consistent control row instead of mismatched sizes. */
    /* min-inline-size:0 + overflow:hidden: without them a grid/flex item won't
       shrink below its icon glyph's intrinsic content size, so inline-size
       gets silently ignored and adjacent controls visually collide instead of
       actually shrinking -- the icon's own font-size has to shrink too. */
    .oas-menu-button, .oas-add-tab-button, .oas-search-tab-button { inline-size: 20px; block-size: 20px; min-inline-size: 0; overflow: hidden; }
    .oas-menu-button i, .oas-add-tab-button i, .oas-search-tab-button i { font-size: var(--os-text-sm); }
    .oas-root[data-tabs-enabled="false"] .oas-chrome { min-block-size: 26px; }
    /* A dialog window (config.dialog): its own heading sits in the bar beside Close, no separate empty strip. */
    .oas-root[data-dialog="true"] .oas-chrome { align-items: center; gap: 8px; padding-block: 10px 6px; padding-inline: 16px 6px; border-block-end: 0; background: transparent; }
    .oas-root[data-dialog="true"] .oas-dialog-header { flex: 1 1 auto; min-inline-size: 0; }
    .oas-root[data-dialog="true"] .oas-drag-surface { display: none; }
    .oas-root[data-dialog="true"] .oas-window-controls { align-self: flex-start; }
    .oas-root[data-tabs-enabled="false"] .oas-tabs-host { display: none; }
    .oas-root[data-tabs-enabled="false"] .oas-menu-button { inline-size: 20px; block-size: 20px; }
    .oas-root[data-tabs-enabled="false"] .oas-menu-button i { font-size: var(--os-text-sm); }
    .oas-root[data-tabs-enabled="false"] .oas-add-tab-button,
    .oas-root[data-tabs-enabled="false"] .oas-search-tab-button { display: none; }
    .oas-menu-wrap { position: relative; display: flex; align-items: center; padding-inline: 4px; -webkit-app-region: no-drag; }
    .oas-menu-button, .oas-add-tab-button, .oas-search-tab-button { border: 0; border-radius: var(--os-radius-sm); color: var(--os-text-primary, var(--bs-body-color)); background: transparent; display: inline-grid; place-items: center; cursor: pointer; transition: background var(--os-t-fast); -webkit-app-region: no-drag; }
    @media (hover: hover) { .oas-menu-button:hover, .oas-add-tab-button:hover, .oas-search-tab-button:hover { background: var(--os-hover-bg); } }
    .oas-menu-button:active, .oas-add-tab-button:active, .oas-search-tab-button:active { opacity: .8; }
    .oas-menu-button:focus-visible, .oas-add-tab-button:focus-visible, .oas-search-tab-button:focus-visible { outline: none; box-shadow: var(--os-focus-ring); }
    .oas-add-tab-button, .oas-search-tab-button { align-self: center; margin-inline-start: 2px; }
    .oas-menu { position: absolute; inset-block-start: calc(100% + 2px); inset-inline-start: 4px; z-index: var(--os-z-dropdown); min-inline-size: 260px; max-inline-size: min(380px, calc(100vw - 16px)); max-block-size: min(70vh, 620px); overflow: auto; padding: 6px; border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); box-shadow: var(--os-shadow-lg); background: var(--os-surface-2, var(--bs-body-bg)); -webkit-app-region: no-drag; }
    .oas-menu[hidden] { display: none; }
    .oas-menu-group { padding: 3px 0; }
    .oas-menu-group + .oas-menu-group { border-block-start: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, var(--bs-border-color-translucent)); }
    .oas-menu-item, .oas-submenu > summary { inline-size: 100%; min-block-size: 34px; padding: 6px 9px; border: 0; border-radius: var(--os-radius-sm); display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; align-items: center; gap: 8px; color: var(--os-text-primary, var(--bs-body-color)); background: transparent; text-align: start; font-size: var(--os-text-sm); cursor: pointer; list-style: none; }
    .oas-submenu > summary::-webkit-details-marker { display: none; }
    @media (hover: hover) { .oas-menu-item:hover, .oas-submenu > summary:hover { background: var(--os-hover-bg); } }
    .oas-menu-item:focus-visible, .oas-submenu > summary:focus-visible { outline: none; box-shadow: var(--os-focus-ring); }
    .oas-menu-item:disabled { opacity: .45; cursor: not-allowed; }
    .oas-menu-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .oas-menu-hint { color: var(--os-text-muted, var(--bs-secondary-color)); font-size: var(--os-text-xs); }
    .oas-submenu[open] > summary { background: var(--os-active-bg); color: var(--os-active-color); }
    .oas-submenu-body { padding-inline-start: 12px; }
    /* Tabs host: must be no-drag so tab clicks work, but its empty gap area is covered by the chrome's drag region */
    .oas-tabs-host { min-inline-size: 0; flex: 1 1 auto; display: flex; align-items: stretch; overflow: hidden; -webkit-app-region: no-drag; }
    /* Drag surface is now a minimal flex spacer; actual drag is handled by .oas-chrome */
    .oas-drag-surface { flex: 1 1 48px; min-inline-size: 24px; -webkit-app-region: drag; display: flex; align-items: center; min-block-size: 0; overflow: hidden; }
    .oas-title { display: none; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; pointer-events: none; }
    .oas-actions-host, .oas-window-controls { display: flex; align-items: center; -webkit-app-region: no-drag; }
    /* Window controls sit at the end of the bar unless the theme puts them on the left
       (theme-ux.css). The drag spacer used to do this, but it is hidden in narrow and mini
       windows, which left the controls on the left in every style. */
    .oas-window-controls { margin-inline-start: auto; }
    /* Mini mode: one slim drag strip; the app draws its compact layout. */
    .oas-root[data-window-mode="mini"] .oas-menu-wrap, .oas-root[data-window-mode="mini"] .oas-tabs-host,
    .oas-root[data-window-mode="mini"] .oas-actions-host, .oas-root[data-window-mode="mini"] .oas-vertical-tabs { display: none !important; }
    .oas-root[data-window-mode="mini"] .otc-button[aria-label] { display: none; }
    .oas-root[data-window-mode="mini"] .otc-close { display: grid !important; }
    .oas-root[data-window-mode="mini"][data-mini-chrome="none"] .oas-chrome { display: none !important; }
    .oas-mini-button i { transition: transform .18s ease; }
    @media (hover: hover) { .oas-mini-button:hover i { transform: scale(1.12); } }
    @media (prefers-reduced-motion: reduce) { .oas-mini-button i { transition: none; } }
    /* Right edge even when narrow windows hide the drag spacer (Calculator, 470px). */
    .oas-actions-host { margin-inline-start: auto; }
    .oas-body { flex: 1 1 auto; min-block-size: 0; min-inline-size: 0; display: flex; overflow: hidden; }
    /* The drawer and back buttons appear only on a phone-sized window that has a sidebar
       or a detail pane open (AdaptiveLayout.js); mini windows keep their own compact layout. */
    .oas-drawer-button, .oas-back-button { display: none; inline-size: 32px; block-size: 32px; margin-inline-start: 2px; align-self: center; }
    .oas-drawer-button i, .oas-back-button i { font-size: var(--os-text-base); }
    .oas-root[data-os-size="phone"]:not([data-window-mode="mini"]):has(.oas-workspace :is(.os-sidebar, [data-os-adaptive="sidebar"]):not(:is([role="dialog"], dialog, .modal, .os-sidebar, [data-os-adaptive="sidebar"]) *)) .oas-drawer-button { display: inline-grid; }
    .oas-root[data-os-size="phone"]:not([data-window-mode="mini"])[data-os-pane="detail"]:has(.oas-workspace [data-os-adaptive="detail"]) .oas-back-button { display: inline-grid; }
    .oas-root[data-os-size="phone"]:not([data-window-mode="mini"])[data-os-pane="detail"]:has(.oas-workspace [data-os-adaptive="detail"]) .oas-drawer-button { display: none; }
    .oas-root[data-os-size="phone"] .oas-menu-button { inline-size: 32px; block-size: 32px; }
    .oas-root[data-os-size="phone"]:not([data-window-mode="mini"]) .oas-chrome { min-block-size: 40px; }
    .oas-workspace { position: relative; }
    .oas-drawer-scrim { display: none; }
    .oas-root[data-os-size="phone"][data-sidebar-open]:not([data-window-mode="mini"]) .oas-drawer-scrim { display: block; position: absolute; inset: 0; z-index: calc(var(--os-z-dropdown, 1000) - 1); background: color-mix(in srgb, var(--os-shadow-color) 35%, transparent); }
    .os-toolbar-overflow-menu { position: absolute; z-index: var(--os-z-dropdown, 1000); min-inline-size: 200px; max-inline-size: calc(100% - 8px); padding: var(--os-space-1); display: flex; flex-direction: column; border: var(--os-border-width, 1px) solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); background: var(--os-surface-overlay, var(--os-surface-2)); box-shadow: var(--os-shadow-lg); }
    .os-toolbar-overflow-menu > .os-list-row { border: 0; background: transparent; color: inherit; text-align: start; border-radius: var(--os-radius-sm); cursor: pointer; }
    .oas-vertical-tabs { display: none; flex: 0 0 min(300px, 32vw); min-inline-size: 220px; border-inline-end: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, var(--bs-border-color)); background: var(--os-surface-1, var(--bs-secondary-bg)); flex-direction: column; align-items: stretch; }
    .oas-root[data-tabs-orientation="vertical"] .oas-vertical-tabs { display: flex; }
    .oas-workspace { flex: 1 1 auto; min-block-size: 0; min-inline-size: 0; overflow: hidden; padding-block-start: 2px; }

    /* The trailing spacer inside the tab strip that makes all empty tab-strip space draggable */
    .oas-tabs-drag-tail { flex: 1 1 auto; min-inline-size: 0; -webkit-app-region: drag; cursor: default; }
    .oas-tabs-list { min-inline-size: 0; flex: 1 1 auto; display: flex; align-items: stretch; gap: 1px; overflow-x: auto; overflow-y: hidden; overscroll-behavior-inline: contain; scrollbar-width: none; }
    .oas-tabs-list::-webkit-scrollbar { display: none; inline-size: 0; block-size: 0; }
    .oas-tab-row { position: relative; flex: 1 1 180px; min-inline-size: 52px; max-inline-size: 240px; block-size: 100%; display: flex; border-radius: 8px 8px 0 0; overflow: hidden; touch-action: none; }
    .oas-tab-row.oas-tab-dragging { opacity: .6; cursor: grabbing; }
    .oas-tab-row.oas-tab-dragging .oas-tab { cursor: grabbing; }
    .oas-tab { flex: 1 1 auto; min-inline-size: 0; block-size: 100%; padding-inline: 10px 34px; border: 0; border-block-end: 2px solid transparent; display: flex; align-items: center; gap: 7px; color: var(--bs-secondary-color); background: transparent; font-size: var(--os-tab-size); cursor: pointer; text-decoration: none; text-align: start; }
    @media (hover: hover) { .oas-tab:hover { background: var(--os-hover-bg); color: var(--bs-body-color); } }
    .oas-tab[aria-selected="true"] { color: var(--bs-body-color); background: var(--os-active-bg); border-block-end-color: var(--bs-primary); }
    .oas-tab:focus-visible, .oas-tab-close:focus-visible { outline: none; box-shadow: inset var(--os-focus-ring); }
    .oas-tab-title { min-inline-size: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: start; }
    .oas-tab-close { position: absolute; inset-inline-end: 4px; inset-block-start: 50%; transform: translateY(-50%); inline-size: 26px; block-size: 26px; border: 0; border-radius: var(--os-radius-xs); display: grid; place-items: center; background: transparent; color: inherit; opacity: 0; cursor: pointer; }
    .oas-tab-row:hover .oas-tab-close, .oas-tab[aria-selected="true"] ~ .oas-tab-close, .oas-tab-close:focus-visible { opacity: .75; }
    @media (hover: hover) { .oas-tab-close:hover { background: var(--os-hover-bg); opacity: 1; } }

    /* Tab Dirty Badge */
    .oas-tab-dirty-marker { font-size: calc(var(--os-text-base) * 0.571); vertical-align: middle; line-height: 1; }

    /* Inline Search & Search Drawer */
    .oas-inline-search { display: none; margin: 8px; min-block-size: 34px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); padding-inline: 9px; background: var(--bs-body-bg); color: var(--bs-body-color); font-family: var(--app-font-content); }

    .oas-root[data-tabs-orientation="vertical"] .oas-tabs-list { flex-direction: column; overflow-x: hidden; overflow-y: auto; padding: 6px; flex: 1 1 auto; }
    .oas-root[data-tabs-orientation="vertical"] .oas-tab-row { inline-size: 100%; max-inline-size: none; min-block-size: 38px; block-size: auto; }
    .oas-root[data-tabs-orientation="vertical"] .oas-tab { inline-size: 100%; max-inline-size: none; min-block-size: 38px; block-size: auto; border-block-end: 0; border-inline-start: 2px solid transparent; border-radius: var(--os-radius-sm); }
    .oas-root[data-tabs-orientation="vertical"] .oas-tab[aria-selected="true"] { border-inline-start-color: var(--bs-primary); }
    .oas-root[data-tabs-orientation="vertical"] .oas-inline-search { display: block; }
    .oas-root[data-tabs-orientation="vertical"] .oas-tabs-host { flex-direction: column; block-size: 100%; }

    /* Search input must be no-drag since chrome is globally draggable */
    .oas-inline-search { -webkit-app-region: no-drag; }

    @media (max-width: 575.98px) {
      .oas-chrome { min-block-size: 44px; }
      .oas-root[data-tabs-enabled="false"] .oas-chrome { min-block-size: 38px; }
      .oas-menu-button, .oas-add-tab-button, .oas-search-tab-button { inline-size: var(--os-ctrl-lg); block-size: var(--os-ctrl-lg); }
      .oas-drag-surface { display: none; }
      .oas-vertical-tabs { position: fixed; z-index: var(--os-z-modal); inset-block: 44px 0; inset-inline-start: 0; inline-size: min(320px, 88vw); }
      .oas-menu { position: fixed; inset: auto 8px max(8px, env(safe-area-inset-bottom)) 8px; max-inline-size: none; max-block-size: 75dvh; border-radius: var(--os-radius-lg); }
    }
    @media (prefers-reduced-motion: reduce) { .oas-menu-button { transition: none; } }

    /* Window Resize Handles */
    .oas-resize-handle { position: absolute; z-index: 9999; background: transparent; -webkit-app-region: no-drag; }
    .oas-resize-top { inset-block-start: 0; inset-inline: 6px; block-size: 5px; cursor: n-resize; }
    .oas-resize-bottom { inset-block-end: 0; inset-inline: 6px; block-size: 5px; cursor: s-resize; }
    .oas-resize-left { inset-inline-start: 0; inset-block: 6px; inline-size: 5px; cursor: w-resize; }
    .oas-resize-right { inset-inline-end: 0; inset-block: 6px; inline-size: 5px; cursor: e-resize; }
    .oas-resize-top-left { inset-block-start: 0; inset-inline-start: 0; inline-size: 8px; block-size: 8px; cursor: nw-resize; }
    .oas-resize-top-right { inset-block-start: 0; inset-inline-end: 0; inline-size: 8px; block-size: 8px; cursor: ne-resize; }
    .oas-resize-bottom-left { inset-block-end: 0; inset-inline-start: 0; inline-size: 8px; block-size: 8px; cursor: sw-resize; }
    .oas-resize-bottom-right { inset-block-end: 0; inset-inline-end: 0; inline-size: 8px; block-size: 8px; cursor: se-resize; }

    /* Tab Favicon & Media Indicators */
    .oas-tab-favicon { inline-size: 16px; block-size: 16px; object-fit: contain; flex-shrink: 0; -webkit-user-drag: none; }
    .oas-tab-row[data-pinned="true"] { min-inline-size: 40px !important; max-inline-size: 44px !important; flex: 0 0 42px !important; }
    .oas-tab-row[data-pinned="true"] .oas-tab { padding-inline: 11px !important; justify-content: center; }
    .oas-tab-row[data-pinned="true"] .oas-tab-title, .oas-tab-row[data-pinned="true"] .oas-tab-close { display: none !important; }
    .oas-tab-media-btn { border: 0; background: transparent; color: var(--bs-body-color); padding: 0 3px; font-size: var(--os-text-xs); cursor: pointer; display: grid; place-items: center; border-radius: var(--os-button-radius); opacity: 0.8; margin-inline-end: 22px; flex-shrink: 0; }
    .oas-tab-media-btn:hover { opacity: 1; background: var(--os-hover-bg); }
    .oas-tab-row[data-discarded="true"] { opacity: .72; }
    
    /* Tab Context Menu */
    .oas-tab-menu-backdrop { position: fixed; inset: 0; z-index: calc(var(--os-z-modal, 1050) + 10); background: transparent; }
    .oas-tab-context-menu { position: fixed; z-index: calc(var(--os-z-modal, 1050) + 11); background: var(--bs-secondary-bg); border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-md); box-shadow: var(--os-shadow-lg); padding: 5px; min-inline-size: 160px; display: flex; flex-direction: column; gap: 2px; }
    .oas-tab-menu-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 10px; border: 0; border-radius: var(--os-radius-sm); background: transparent; color: var(--bs-body-color); font-size: var(--os-text-sm, 12.5px); cursor: pointer; text-align: start; width: 100%; }
    .oas-tab-menu-item:hover { background: var(--os-hover-bg); }
    .oas-tab-menu-sep { block-size: 1px; background: var(--bs-border-color); margin: 3px 0; }

    /* ── Unsaved-changes modal (three-button, rendered in WebView DOM) ── */
    .ote-modal-backdrop { position: fixed; inset: 0; z-index: 10000; display: grid; place-items: center; background: rgba(0,0,0,0.50); backdrop-filter: blur(4px); animation: ote-fade-in 0.12s ease; }
    @keyframes ote-fade-in { from { opacity: 0; } to { opacity: 1; } }
    .ote-modal-card { background: var(--bs-secondary-bg); border: 1px solid var(--bs-border-color); border-radius: var(--os-card-radius); box-shadow: 0 24px 80px rgba(0,0,0,0.45); padding: 24px 28px; inline-size: min(440px, calc(100vw - 48px)); animation: ote-slide-in 0.15s ease; }
    @keyframes ote-slide-in { from { opacity: 0; transform: translateY(-8px) scale(0.97); } to { opacity: 1; transform: none; } }
    .ote-modal-icon { font-size: calc(var(--os-text-base) * 2); margin-block-end: 12px; }
    .ote-modal-title { font-size: calc(var(--os-text-base) * 1.071); font-weight: 600; margin-block-end: 6px; color: var(--bs-body-color); }
    .ote-modal-msg { font-size: var(--os-text-sm); color: var(--bs-secondary-color); line-height: 1.5; margin-block-end: 20px; white-space: pre-wrap; }
    .ote-modal-actions { display: flex; gap: 8px; justify-content: flex-end; }
    .ote-modal-btn { padding: 7px 16px; border: 1px solid var(--bs-border-color); border-radius: var(--os-button-radius); font-size: var(--os-button-size); cursor: pointer; transition: background var(--os-t-fast), border-color var(--os-t-fast); color: var(--bs-body-color); background: var(--bs-tertiary-bg); font-weight: var(--os-button-weight); }
    .ote-modal-btn:hover { background: var(--os-hover-bg); }
    .ote-modal-btn-primary { background: var(--bs-primary); color: white; border-color: var(--bs-primary); }
    .ote-modal-btn-primary:hover { filter: brightness(1.1); }
    .ote-modal-btn-danger { background: transparent; color: var(--bs-danger, #dc3545); border-color: var(--bs-danger, #dc3545); }
    .ote-modal-btn-danger:hover { background: rgba(220,53,69,0.12); }
  `;

  constructor(config) {
    const mergedConfig = {
      menuEnabled: true,
      tabsEnabled: false,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      documentMode: false,
      crashDrafts: true,   // document apps: unsaved work survives a crash; false only for an app with a store of its own
      supportedExtensions: [],
      localStorageKey: null,
      defaultTabTitle: "Untitled",
      readEncoding: "utf8",
      // Built-in document apps own their file toolbar. The old shared controls
      // were inherited from the abandoned integrated-office experiment.
      quickActionsEnabled: false,
      ...config
    };
    super(mergedConfig);
    this.uiController = installUiController(this.appClient);
    this.uiController?.setApplicationContext?.({ appId: mergedConfig.appId });
    this.appClient?.onReady?.(() => this.uiController?.setReadinessPhase?.("ready"));
    this.tabs = [];
    this.activeTabId = null;
    this.uiController?.setTabsProvider?.(() => this.tabs.map(tab => ({
      id: String(tab.id), title: tab.title || tab.name || String(tab.id), selected: tab.id === this.activeTabId,
      closable: tab.closable !== false && this.config.tabsClosable !== false, pinned: tab.pinned === true, recordId: tab.path || null
    })));
    this.tabSearchQuery = "";
    this.menuModel = [];
    this._agentMenuRevision = 0;
    this._agentMenuEntries = new Map();
    this._agentMenuCoverage = "not-detected";
    this.uiController?.setMenusProvider?.(() => this.agentMenuState());
    this.transients = new TransientSurfaceClient(this);
    this._menuActions = new Map();
    this._agentCommandCleanups = [];
    this._agentMenuCommandCleanups = [];
    this._agentTabCommandCleanups = [];
    this.installAgentTabCommands();
    this.installAgentMenuCommand();
    // The app's declared state (static rememberedState) is restored just before its
    // initialize() and saved when it changes. Nothing for an app that declares none.
    this._appViewState = bindAppViewState(this);
    this._outsideMenuHandler = event => {
      if (this.menu && !this.menu.hidden && this.menuWrap && !this.menuWrap.contains(event.target)) {
        this.menu.hidden = true;
        this.menuButton?.setAttribute("aria-expanded", "false");
      }
    };

    if (this.config.documentMode) {
      this.documentTabs = [];
      this._saveStateTimer = null;
    }

    this.applyStyles();
    // The title bar standard's styles join only for an app that declares a title bar.
    if (this.config.titlebar) {
      if (this.config.tabsEnabled) throw Object.assign(new Error("A title bar is for single-window apps: tabs are the bar of a tabbed app"), { code: "INVALID_DEFINITION" });
      this.applyStyles("OsAppShellBase-titlebar-style", TITLEBAR_STYLES);
    }
  }

  /** What a title-bar item runs. A human click waits its turn behind a command that is
   * still settling (the app's own runCommand when it has one), and never throws into the DOM. */
  titlebarCommand(id, input = {}) {
    if (typeof this.runCommand === "function") return this.runCommand(id, input);
    const turn = (this._titlebarQueue || Promise.resolve()).then(async () => {
      const deadline = Date.now() + 25_000;
      for (;;) {
        try { return (await this.applicationContract.execute(id, input)).result; }
        catch (error) {
          if (error?.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 25)); continue; }
          throw error;
        }
      }
    });
    this._titlebarQueue = turn.catch(() => null);
    return turn;
  }

  onLanguageChanged(language, dir) {
    if (this.config?.title) {
      this.setWindowTitle(this.t(this.config.title));
    }
    if (typeof this._updateMenu === "function") {
      this._updateMenu();
    }
    if (typeof this.renderTabs === "function") {
      this.renderTabs();
    }
    this.titlebar?.sync();
    if (this.tx) {
      this.tx.applyTranslations(this.container || document);
    }
  }

  // Every app window's native GTK frame (border/radius/shadow) is driven by
  // one shared style provider on the native side (see app_window_chrome_css
  // in shell/src/bridge.rs), applied to every app window through a single
  // "set-theme" AppMageWindow action rather than each app owning its own
  // native styling. This just has to report the current light/dark mode --
  // it doesn't touch the frame itself.
  _setupWindowChromeThemeSync() {
    let current = null;
    const getMode = () => {
      const attr = document.documentElement.getAttribute("data-bs-theme") ||
                   document.documentElement.getAttribute("data-theme") ||
                   document.body?.getAttribute("data-theme") ||
                   localStorage.getItem("theme") ||
                   "dark";
      return attr.toLowerCase().includes("light") ? "light" : "dark";
    };
    const apply = (mode) => {
      mode = mode || getMode();
      if (mode === current) return;
      current = mode;
      window.AppMageWindow?.control("set-theme", { isDark: mode !== "light" });
    };
    apply();
    new MutationObserver(() => apply()).observe(document.documentElement, {
      attributes: true, attributeFilter: ["data-bs-theme", "data-theme", "class", "data-mode"]
    });
    window.addEventListener("storage", event => { if (event.key === "theme") apply(); });
  }

  /** "normal" or "mini". */
  get windowMode() { return this._windowModeControl?.mode || "normal"; }

  /** Shrink to the app's mini window (always on top) or back. Apps with `mini` only. */
  async setWindowMode(mode) {
    if (!this.config.mini) return "normal";
    return this._modeControl().set(mode);
  }

  /** This app window's own id, as the launch URL gives it to the shell. */
  get windowInstanceId() {
    return new URLSearchParams(location.search).get("windowInstanceId")
      || (this.config.launchPolicy ? `${this.config.launchPolicy}-${this.config.appId}` : `singleton-${this.config.appId}`);
  }

  /** Ask the shell to resize this window (an app that changes mode, never a maximized
   * window). Returns false when it did not ask: maximized, or no window bridge (a plain browser). */
  requestWindowSize(width, height) {
    if (window.AppMageWindow?.isMaximized?.()) return false;
    const asked = requestWindowSize({ windowInstanceId: this.windowInstanceId, width, height });
    // A window that grows to the right of where it sits must not run off the screen.
    if (asked && typeof this.rpc === "function") {
      setTimeout(() => keepWindowOnScreen({ rpc: (method, params) => this.rpc(method, params), appId: this.config.appId, windowInstanceId: this.windowInstanceId, width, height })
        .catch((error) => this.log.debug?.("Window stays where it is", { error: error?.message })), 250);
    }
    return asked;
  }

  _modeControl() {
    if (!this._windowModeControl) {
      const windowInstanceId = new URLSearchParams(location.search).get("windowInstanceId")
        || (this.config.launchPolicy ? `${this.config.launchPolicy}-${this.config.appId}` : `singleton-${this.config.appId}`);
      this._windowModeControl = new WindowModeControl({
        appId: this.config.appId, windowInstanceId, mini: this.config.mini, normal: this.config.normal || null, rpc: (method, params) => this.rpc(method, params), root: this.container,
        onChange: (next) => { this._labelMiniButton(next); this.onWindowModeChange?.(next); },
        initialMode: this.launchWindowMode,
      });
    }
    return this._windowModeControl;
  }

  /** The mode this window was opened (or shown) in, from the launch URL (?mode=). */
  get launchWindowMode() {
    const mode = new URLSearchParams(location.search).get("mode");
    return mode === "mini" && this.config.mini ? "mini" : "normal";
  }

  /** The app's manifest declares it resident (the launch URL carries ?resident=1). */
  get isResident() { return new URLSearchParams(location.search).get("resident") === "1"; }

  /** Generic resident wiring -- close hides, app:resident-show maps in a mode.
   * Apps override `mountMode(mode)` to mount a mode's view lazily, and `onResidentHidden()` /
   * `onResidentShown(mode)` to pause and resume their own timers. */
  async _startResident() {
    if (!this.isResident || this._resident) return;
    const windowInstanceId = this.config.mini ? this._modeControl().windowInstanceId
      : new URLSearchParams(location.search).get("windowInstanceId") || `singleton-${this.config.appId}`;
    this._resident = new ResidentWindowControl({
      appId: this.config.appId, windowInstanceId, rpc: (method, params) => this.rpc(method, params),
      socket: this.appClient?.rpcClient?.socket,
      modeControl: () => (this.config.mini ? this._modeControl() : null),
      mountMode: (mode, request) => this.mountMode?.(mode, request),
      onHidden: () => this.onResidentHidden?.(),
      onShown: (mode, request) => this.onResidentShown?.(mode, request),
    });
    const warm = new URLSearchParams(location.search).get("warm") === "1";
    await this._resident.start({ warm });
  }

  /** The window's own close (its close button, a card's Close): a resident app hides,
   * staying ready; any other app closes, after the unsaved-work question. */
  async closeWindow() {
    if (this._resident) return this._resident.hide();
    return this._closeForReal();
  }

  /** Really close a resident app (its Quit); a plain close only hides it. */
  async quitApp() {
    if (this._resident) {
      if (!(await this.unsavedGuard.confirmClose())) return false;
      return this._resident.quit();
    }
    return this._closeForReal();
  }

  async _closeForReal() {
    if (!(await this.unsavedGuard.confirmClose())) return false;
    return window.AppMageWindow?.control?.("close", { confirmed: true });
  }

  // ── Unsaved work (core/UnsavedWorkGuard.js; app-spec.md "Closing never loses work") ──

  /** The one guard every way to close this window goes through. */
  get unsavedGuard() { return (this._unsavedGuard ||= new UnsavedWorkGuard(this)); }

  /** What would be lost if this window closed now: [{ id, title, neverSaved? }]. A document app
   * answers with its changed tabs; any other app that holds unsaved input overrides this. */
  unsavedWork() {
    return (this.documentTabs || []).filter((tab) => tab.dirty).map((tab) => ({ id: tab.id, title: tab.title, neverSaved: !tab.path }));
  }

  /** Another answer after every change of this entry: "Don't Save" counts only for the work the question was about. */
  unsavedWorkVersion(item) {
    const tab = this.documentTabs?.find((entry) => entry.id === item.id);
    return tab ? documentVersion(this, tab) : null;
  }

  /** Asks a person about one document (DocumentQuestion.js): null when it changed or was closed while the question was open. */
  askAboutDocument(tab, ask) { return askAboutDocument(this, tab, ask); }

  /** Stores one entry of unsavedWork(); true only when it is really stored. */
  async saveUnsavedWork(item) {
    const tab = this.documentTabs?.find((entry) => entry.id === item.id);
    return tab ? this.saveTab(tab) : false;
  }

  /** The window goes (`closing`), or the session ends: what a timer would have saved later is saved now. An app with a
   * timer of its own adds to it and calls super. The page isn't waited for longer than half a second. */
  async keepLastChanges(_options) {
    if (this._saveStateTimer && this.documentTabs) {
      clearTimeout(this._saveStateTimer);
      this._saveStateTimer = null;
      this.persistTabsState();
    }
    await Promise.all([this._appViewState?.save(), ...this.terminalPanels().map((panel) => panel.saveZoom?.())]);
  }

  /** Call when unsavedWork() may answer differently (document apps: every tab change does). */
  unsavedWorkChanged() {
    this._unsavedGuard?.changed();
    if (!this._drafts) return;
    for (const id of [...this._drafts.kept.keys()]) if (!this.documentTabs.some((tab) => tab.id === id && tab.dirty)) this._dropDraft(id);
    for (const tab of this.documentTabs) if (tab.dirty && !this._drafts.kept.has(tab.id) && !this._draftTimers?.has(tab.id)) this.keepDraft(tab);
  }

  // ---- drafts for after a crash (config.crashDrafts; core/DocumentDrafts.js) -------------------

  /** Call after every change of a tab: in the next pause, or after ten seconds without one, its unsaved
   * work is kept on this computer. markActiveTabDirty(true) calls it. */
  keepDraft(tab = this.currentTab) {
    if (tab) { this._givenUp?.delete(tab.id); this._unsavedGuard?.workedOnAgain(tab.id); }
    if (!this._drafts || !tab) return;
    this._draftTimers ||= new Map();
    const waiting = this._draftTimers.get(tab.id), since = waiting?.since ?? Date.now();
    clearTimeout(waiting?.timer);
    const timer = setTimeout(() => {
      this._draftTimers.delete(tab.id);
      this._storeDraft(tab).catch((error) => this._draftNotKept(error));
    }, Math.max(0, Math.min(this.config.draftDelayMs ?? 1500, since + (this.config.draftLatestMs ?? 10_000) - Date.now())));
    this._draftTimers.set(tab.id, { timer, since });
  }

  /** The person believes their work survives a crash; when it does not, they are told, once per window. */
  _draftNotKept(error) {
    this.log.warn("A draft was not kept", { error: error?.message });
    if (this._draftWarningShown) return;
    this._draftWarningShown = true;
    const text = this.t("Your unsaved changes can't be kept safe right now; the disk may be full. Save your work, or a crash could lose it.");
    const notifier = this.appClient?.notifier;
    if (notifier?.toast) notifier.toast(text, { type: "warning", title: this.t("Unsaved changes"), duration: 60_000 });
    else void this._alert(text);
  }

  async _storeDraft(tab) {
    if (!tab.dirty || !this.documentTabs.includes(tab)) return;
    const parts = await this.draftParts(tab);
    if (!parts || !tab.dirty || !this.documentTabs.includes(tab)) return;
    const { path: filePath, title, stamp = null, mayReplace = false, draftNotes = null, textFormat = null, diskFormat = null } = tab;
    await this._drafts.keep(tab.id, { path: filePath, title, stamp, mayReplace, draftNotes, textFormat, diskFormat, mode: tab.modeFallbackFrom || tab.mode }, parts);
    // Saved or closed while it was being written: it is no draft any more.
    if (!tab.dirty || !this.documentTabs.includes(tab)) await this._drafts.drop(tab.id);
  }

  _dropDraft(id) {
    clearTimeout(this._draftTimers?.get(id)?.timer);
    this._draftTimers?.delete(id);
    return this._drafts.drop(id).catch((error) => this.log.warn("A draft was not removed", { error: error?.message }));
  }

  /** What brings this tab's unsaved work back: named texts or byte arrays. Null: nothing to keep. */
  async draftParts(tab) {
    if (tab.id === this.activeTabId) await this.flushActiveEditorToTab();
    if (typeof tab.content !== "string") return null;
    // With a file: also the text the changes were made to, so a file changed since is noticed.
    return { content: tab.content, ...(tab.path && typeof tab.originalContent === "string" ? { base: tab.originalContent } : {}) };
  }

  /** Puts the parts back into a tab, before it is shown. */
  async applyDraft(tab, parts) {
    tab.content = parts.content;
    if (!tab.path || typeof parts.base !== "string") return;
    tab.originalContent = parts.base;
    // A draft kept by a version that did not remember line endings: its base still holds the file's own.
    const base = normalizeLines({ text: parts.base, format: tab.diskFormat });
    // A tab that remembers its own ending is newer: its file changed under it and the person kept their text.
    if (base.text === parts.base || tab.textFormat?.eol) return;
    tab.originalContent = base.text;
    tab.content = tab.content.replace(/\r\n?/gu, "\n");
    tab.textFormat = withLineEnding(tab.textFormat || UTF8, base.format);
    tab.diskFormat = base.format;
  }

  /** The person chose Don't Save. */
  async forgetUnsavedWork(items) {
    // Nor does the list of tabs bring it back, unless the window stays and the person goes on with it.
    this._givenUp = new Set([...(this._givenUp || []), ...items.map((item) => item.id)]);
    if (this.config.documentMode) this.persistTabsState();
    if (this._drafts) await Promise.all(items.map((item) => this._dropDraft(item.id)));
  }

  /** The window stays open after all: what was given up is on screen, so it is kept like the rest. */
  keepUnsavedWorkAgain() {
    this._unsavedGuard?.countsAgain();
    if (!this._givenUp?.size) return;
    this._givenUp.clear();
    this.unsavedWorkChanged();
    this.persistTabsState();
  }

  async _recoverDrafts() {
    if (!this.config.documentMode || !this.config.crashDrafts) return;   // without a database every keep fails, and that is told
    this._drafts = new DocumentDrafts({ appId: this.config.appId, ...(this.config.draftDatabase || {}) });
    this._drafts.start();
    const [blank] = this.documentTabs, onlyBlank = this.documentTabs.length === 1 && !blank.path && !blank.dirty && !blank.restoredFrom
      && (blank.content || "") === (blank.originalContent || "");
    const names = [];
    const opened = await this._drafts.takeOver(async (draft) => {
      try {
        const gone = draft.path && (await fileStamp((method, params) => this.rpc(method, params), draft.path))?.missing;
        const filePath = gone ? null : draft.path;
        // The saved tabs may have brought an older state of the same document back already.
        const known = this.documentTabs.find((tab) => !tab.dirty && filePath ? tab.path === filePath : tab.restoredFrom === draft.tabId);
        const tab = known || { id: `doc-${crypto.randomUUID()}`, path: filePath, title: draft.title, content: "", originalContent: "", mode: "code" };
        Object.assign(tab, { stamp: draft.stamp, mayReplace: draft.mayReplace, draftNotes: draft.draftNotes, ...(draft.mode ? { mode: draft.mode } : {}),
          ...(draft.textFormat ? { textFormat: draft.textFormat, diskFormat: draft.diskFormat } : {}) });
        await this.applyDraft(tab, draft.parts);
        tab.dirty = true;
        if (!known) this.documentTabs.push(tab);
        names.push(tab.title);
        if (tab.id === this.activeTabId) { this._renderTabStrip(); await this.mountEditor(); }
        else this.selectTab(tab.id);
        return tab.id;
      } catch (error) {
        this.log.error("Unsaved work from before could not be opened", { error: error?.message });
        return null;
      }
    }, (error) => this._draftNotKept(error));
    if (!opened.length) return;
    if (onlyBlank && !blank.dirty && !opened.includes(blank.id)) this.documentTabs.splice(this.documentTabs.indexOf(blank), 1);
    this._renderTabStrip();
    this.appClient?.notifier?.toast?.(this.t("Your unsaved work is back: {names}", { names: names.join(", ") }), { type: "info" });
  }

  // ── Programs in this window's terminals (the same guard; terminal docs/usage.md) ──

  /** The terminals inside this window. An app that keeps one elsewhere than `terminalPanel` overrides this. */
  terminalPanels() { return this.terminalPanel ? [this.terminalPanel] : []; }

  /** What runs in them now: every program for the given sessions, else those that end with this window. */
  async runningPrograms(sessionIds) {
    const ids = sessionIds || this.terminalPanels().flatMap((panel) => panel.liveSessionIds?.() || []);
    if (!ids.length) return [];
    const running = await this.rpc("TerminalRpc.runningPrograms", { sessionIds: ids });
    return sessionIds ? running : running.filter((item) => item.endsWithWindow);
  }

  askRunning({ title, message, items = [] }) {
    return this.showDialog("choice", message, { title, isDestructive: true, humanOnly: true, ...(items.length ? { items } : {}), actions: [
      { id: "cancel", value: "cancel", label: this.t("Cancel") },
      { id: "close", value: "close", label: this.t("Close Anyway"), tone: "danger" }
    ] });
  }

  /** Runs before the question, so what is on screen is what gets saved. */
  async settleUnsavedWork() { if (this.config.documentMode) await this.flushActiveEditorToTab(); }

  askUnsaved({ title, message, items = [], saveLabel }) {
    return this._showUnsavedDialog(title, message, saveLabel, this.t("Don't Save"), { items });
  }

  /** The compositor changed this window's mode (the Assistant arranged windows): follow it. */
  _followServerWindowMode() {
    const socket = this.appClient?.rpcClient?.socket;
    if (!socket || !this.config.mini || this._windowModeHandler) return;
    this._windowModeHandler = ({ windowInstanceId, appId, mode, normalSize } = {}) => {
      const control = this._modeControl();
      if (windowInstanceId !== control.windowInstanceId && !(appId === this.config.appId && windowInstanceId?.startsWith("singleton-"))) return;
      if (mode === "mini" || mode === "normal") control.adopt(mode, normalSize);
    };
    socket.on("desktop-window-mode-changed", this._windowModeHandler);
    // A window opened straight into mini already has the mini layout and size; the
    // compositor part (on top, every workspace, its corner) follows once it is mapped. A warm
    // (hidden) window does this when it is shown.
    if (this.launchWindowMode === "mini" && new URLSearchParams(location.search).get("warm") !== "1") {
      this._labelMiniButton("mini");
      this._modeControl().settle().catch((error) => this.log?.warn?.("Window mode: mini start failed", { error: error?.message }));
    }
    // A page that reloaded inside a mini window picks the mode back up (and the real normal size).
    Promise.resolve(this.rpc?.("DesktopWindowRpc.getWindowMode", { windowInstanceId: this._modeControl().windowInstanceId }))
      .then((state) => { if (state?.mode === "mini") this._modeControl().adopt("mini", state.normalSize); })
      .catch((error) => this.log?.debug?.("Window mode: no server state", { error: error?.message }));
  }

  _labelMiniButton(mode) {
    if (!this.miniButton) return;
    const label = mode === "mini" ? "Expand" : "Mini window";
    this.miniButton.querySelector("i").className = mode === "mini" ? "bi bi-arrows-angle-expand" : "bi bi-pip";
    this.miniButton.setAttribute("data-i18n-aria-label", label);
    this.miniButton.setAttribute("data-i18n-title", label);
    this.miniButton.setAttribute("aria-label", this.t(label));
    this.miniButton.title = this.t(label);
  }

  createShell() {
    this.initializeCapabilities();
    if (this.container) return this.container;
    this.container = this.el("section", "oas-root");
    this.container.setAttribute("data-app-shell", this.config.appId || this.constructor.name);
    this.container.setAttribute("data-tabs-enabled", String(this.config.tabsEnabled !== false));
    // An app may draw its mini window without the shell's title bar (it drags itself).
    if (this.config.mini?.chrome === false) this.container.setAttribute("data-mini-chrome", "none");
    // The mode's layout is in place before the first paint (no full view then a shrink).
    this.container.setAttribute("data-window-mode", this.launchWindowMode);

    const chrome = this.el("header", "oas-chrome");
    this.chrome = chrome;
    chrome.addEventListener("contextmenu", event => {
      if (event.target.closest("button, input, [role='tab']")) return;
      event.preventDefault();
      this.showWindowMenu(event);
    });
    // The empty parts of the bar move the window (after a few pixels of travel) and a double-click
    // there maximizes or restores it (TITLEBAR-fix: see WindowHandle for why not on pointerdown).
    this.windowHandle?.destroy();
    // A dialog window (config.dialog: a chooser such as Open With) moves but never maximizes.
    this.windowHandle = new WindowHandle(chrome);
    if (this.config.dialog) this.windowHandle.control = (action) => (action === "toggle-maximize" ? null : window.AppMageWindow?.control?.(action));
    this.setupLanguageListener();
    this.menuWrap = this.el("div", "oas-menu-wrap");
    this.menuButton = this.button("oas-menu-button", '<i class="bi bi-list" aria-hidden="true"></i>', () => this.toggleMenu());
    this.menuButton.setAttribute("aria-label", this.t("Application menu"));
    this.menuButton.setAttribute("aria-haspopup", "menu");
    this.menuButton.setAttribute("aria-expanded", "false");
    this.menuButton.title = `${this.t("Application menu")} (Alt+M)`;
    this.menu = this.el("div", "oas-menu");
    this.menu.hidden = true;
    this.menu.setAttribute("role", "menu");
    this.menuWrap.append(this.menuButton, this.menu);

    if (this.config.menuEnabled === false || this.config.dialog) {
      this.menuWrap.style.display = "none";
    }

    this.addTabButton = this.button("oas-add-tab-button", '<i class="bi bi-plus-lg" aria-hidden="true"></i>', () => {
      if (typeof this._addTabCallback === "function") this._addTabCallback();
      else this.emit("addTabRequested");
    });
    this.addTabButton.setAttribute("aria-label", this.t("New tab"));
    this.addTabButton.style.display = "none";

    this.searchTabButton = this.button("oas-search-tab-button", '<i class="bi bi-chevron-down" aria-hidden="true"></i>', () => this.openTabSearch());
    this.searchTabButton.setAttribute("aria-label", this.t("Search tabs"));
    this.searchTabButton.style.display = "none";

    this.tabsHost = this.el("div", "oas-tabs-host");
    this._setupTabDragTracking();

    this.inlineSearch = this.el("input", "oas-inline-search");
    this.inlineSearch.type = "search";
    this.inlineSearch.placeholder = this.t("Search tabs");
    this.inlineSearch.setAttribute("aria-label", this.t("Search tabs"));
    this.inlineSearch.addEventListener("input", () => {
      this.tabSearchQuery = this.inlineSearch.value;
      this.renderTabs();
    });

    // The drag surface is kept as a flex spacer between tabs and actions.
    // The actual drag logic is now on the chrome element itself (see above).
    this.dragSurface = this.el("div", "oas-drag-surface");
    this.dragSurface.setAttribute("aria-hidden", "true");
    // The window title, shown in the chrome when the theme's title bar asks for one (theme-ux.css);
    // it sits in the drag surface so it never takes a click.
    this.titleLabel = this.el("div", "oas-title");
    this.titleLabel.setAttribute("aria-hidden", "true");
    this.titleLabel.dir = "auto"; // as the title of TitlebarSlots
    this.titleLabel.textContent = this._shownTitle || "";
    this.dragSurface.append(this.titleLabel);
    this.actionsHost = this.el("div", "oas-actions-host");
    this.windowControlsHost = this.el("div", "oas-window-controls");
    // An app with `mini: {width, height}` gets a Mini button; in mini mode it is Expand.
    if (this.config.mini) {
      this.miniButton = this.button("oas-menu-button oas-mini-button", '<i class="bi bi-pip" aria-hidden="true"></i>', () => this.setWindowMode(this.windowMode === "mini" ? "normal" : "mini"));
      this._labelMiniButton("normal");
      this.windowControlsHost.append(this.miniButton);
    }

    if (this.config.documentMode && this.config.quickActionsEnabled !== false) {
      this.quickOpenButton = this.button("oas-menu-button", '<i class="bi bi-folder2-open" aria-hidden="true"></i>', () => this.openFileSelector());
      this.quickOpenButton.setAttribute("aria-label", this.t("Open File"));
      this.quickOpenButton.title = this.t("Open File (Ctrl+O)");

      this.quickSaveButton = this.button("oas-menu-button", '<i class="bi bi-save" aria-hidden="true"></i>', () => this.saveActiveFile());
      this.quickSaveButton.setAttribute("aria-label", this.t("Save"));
      this.quickSaveButton.title = this.t("Save (Ctrl+S)");

      this.quickSaveAsButton = this.button("oas-menu-button", '<i class="bi bi-save2" aria-hidden="true"></i>', () => this.saveActiveFileAs());
      this.quickSaveAsButton.setAttribute("aria-label", this.t("Save As"));
      this.quickSaveAsButton.title = this.t("Save As");

      chrome.append(this.menuWrap, this.quickOpenButton, this.quickSaveButton, this.quickSaveAsButton, this.addTabButton, this.searchTabButton, this.tabsHost, this.dragSurface, this.actionsHost, this.windowControlsHost);
    } else {
      chrome.append(this.menuWrap, this.addTabButton, this.searchTabButton, this.tabsHost, this.dragSurface, this.actionsHost, this.windowControlsHost);
    }

    this.verticalTabsHost = this.el("aside", "oas-vertical-tabs");
    this.workspaceHost = this.el("main", "oas-workspace");
    this.bodyHost = this.el("div", "oas-body");
    this.bodyHost.append(this.verticalTabsHost, this.workspaceHost);
    this.container.append(chrome, this.bodyHost);
    // Phone/tablet/desktop sizing, the sidebar drawer, list/detail panes, toolbar overflow.
    if (this.config.adaptive !== false) {
      this.adaptive = new AdaptiveLayout({ root: this.container, chrome, workspace: this.workspaceHost, anchor: this.menuWrap, t: (text) => this.t(text) });
    }
    // An app that declares a title bar fills the slots; the drag spacer becomes the
    // drag reserve and actionsHost the trailing slot. Others keep today's bar unchanged.
    if (this.config.titlebar) {
      this.titlebar = new AppTitlebar({ host: this, root: this.container, chrome, spacer: this.dragSurface, trailingHost: this.actionsHost,
        windowControls: this.windowControlsHost, workspace: this.workspaceHost,
        config: typeof this.config.titlebar === "function" ? this.config.titlebar(this) : this.config.titlebar, appName: this.config.title || "",
        appIcon: this.config.icon || APPLICATION_PACKAGES.find((entry) => entry.id === this.config.appId)?.registry?.icon || "" });
    }
    // A dialog keeps the size its app declares: no resize edges, close is its only window button.
    if (this.config.dialog) this.container.dataset.dialog = "true";
    else this.createResizeHandles();
    document.addEventListener("pointerdown", this._outsideMenuHandler, true);
    return this.container;
  }

  createResizeHandles() {
    const edges = [
      { name: "top", edge: "top" },
      { name: "bottom", edge: "bottom" },
      { name: "left", edge: "left" },
      { name: "right", edge: "right" },
      { name: "top-left", edge: "top-left" },
      { name: "top-right", edge: "top-right" },
      { name: "bottom-left", edge: "bottom-left" },
      { name: "bottom-right", edge: "bottom-right" }
    ];

    edges.forEach(e => {
      const handle = this.el("div", `oas-resize-handle oas-resize-${e.name}`);
      handle.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        window.AppMageWindow?.control("begin-resize", { edge: e.edge });
      });
      this.container.append(handle);
    });
  }


  /**
   * A dialog window's heading (config.dialog): shown in the window bar beside Close instead of an empty strip.
   * The heading is not a control, so the bar still moves the window from it.
   */
  setDialogHeader(node) {
    if (!this.chrome || !node) return;
    this._dialogHeader?.remove();
    node.classList.add("oas-dialog-header");
    this._dialogHeader = node;
    this.chrome.insertBefore(node, this.dragSurface);
  }

  /**
   * Size a dialog window to its content: `contentHeight` is what the body needs; the window gets that plus its bar,
   * between `min` and `max` (never taller than the screen). Width is kept.
   */
  fitDialogToContent(contentHeight, { min = 260, max = 680 } = {}) {
    if (!this.config.dialog) return false;
    const screenMax = Math.max(min, Math.round((globalThis.screen?.availHeight || max) - 80));
    const height = Math.round(Math.min(max, screenMax, Math.max(min, (this.chrome?.offsetHeight || 0) + contentHeight)));
    if (Math.abs(height - (globalThis.innerHeight || 0)) < 4) return false;
    return this.requestWindowSize(globalThis.innerWidth || 480, height);
  }

  /** `callback` serves the button; `openTab`, when the button opens a menu, opens a tab at once for the key and "New Tab". */
  enableAddTab(callback, { openTab = null } = {}) {
    this._addTabCallback = callback;
    this._openTabCallback = openTab;
    if (this.addTabButton) {
      this.addTabButton.style.display = callback ? "inline-grid" : "none";
    }
    this.uiController?.register?.();
  }

  installAgentTabCommands() {
    if (!this.uiController?.registerCommand || this.config.tabsEnabled !== true) return;
    this._agentTabCommandCleanups.push(this.uiController.registerCommand({
      ...PIN_TAB,
      run: input => pinSharedTab(this, input), verify: (_input, result) => verifySharedPin(this, result)
    }));
    if (this.config.tabsClosable !== false) this._agentTabCommandCleanups.push(this.uiController.registerCommand({
      ...CLOSE_TABS,
      run: input => closeSharedTabs(this, input), verify: (_input, result) => verifySharedClose(this, result)
    }));
    this._agentTabCommandCleanups.push(this.uiController.registerCommand({
      id: "app.tab.select", name: "Select tab", visible: true,
      disabled: () => this.tabs.length === 0,
      run: value => {
        const tab = this.tabs.find(item => String(item.id) === String(value));
        if (!tab) throw Object.assign(new Error("Requested live tab does not exist"), { code: "TAB_NOT_FOUND" });
        this.selectTab(tab.id);
        return { tabId: String(tab.id) };
      },
      verify: (_value, result) => ({ passed: this.tabs.some(item => String(item.id) === result?.tabId) && String(this.activeTabId) === result?.tabId,
        selectedTabId: this.activeTabId === null ? null : String(this.activeTabId) })
    }));
    this._agentTabCommandCleanups.push(this.uiController.registerCommand({
      id: "app.tab.new", name: "New tab", visible: true,
      disabled: () => typeof this._addTabCallback !== "function",
      run: async () => {
        const before = this.tabs.map(tab => String(tab.id));
        await (this._openTabCallback || this._addTabCallback).call(this);
        return { before };
      },
      verify: (_value, result) => {
        const created = this.tabs.find(tab => !result?.before?.includes(String(tab.id)));
        return { passed: Boolean(created), newTabId: created ? String(created.id) : null };
      }
    }));
  }

  installAgentMenuCommand() {
    if (!this.uiController?.registerCommand) return;
    this._agentCommandCleanups.push(this.uiController.registerCommand({
      id: "app.menu.invoke", name: "Invoke current live menu entry", visible: true,
      disabled: () => this._agentMenuEntries.size === 0,
      run: async token => {
        const entry = typeof token === "string" ? this._agentMenuEntries.get(token) : null;
        if (!entry) throw Object.assign(new Error("Live menu entry is stale or absent"), { code: "STALE_MENU_ITEM" });
        const { item } = entry;
        if (entry.ancestors.some(parent => !menuEntryFlags(parent).visible || menuEntryFlags(parent).disabled)
          || !menuEntryFlags(item).visible || menuEntryFlags(item).disabled || typeof item.action !== "function") {
          throw Object.assign(new Error("Live menu entry is not actionable"), { code: "CONTROL_NOT_ACTIONABLE" });
        }
        const menuRevision = this._agentMenuRevision;
        await item.action();
        return { menuEntryId: token, menuRevision, dispatched: true };
      }
      // No generic verifier: an app-specific stable command or owning RPC
      // must prove the semantic outcome of an arbitrary menu callback.
    }));
  }

  agentMenuState() {
    return { revision: this._agentMenuRevision, coverage: this._agentMenuCoverage,
      entries: [...this._agentMenuEntries.values()].map(({ token, item, path, ancestors }) => ({
        token, stableId: item.id || null, name: String(item.labelKey || item.label || item.id || "").slice(0, 128),
        path, visible: menuEntryFlags(item).visible && ancestors.every(parent => menuEntryFlags(parent).visible),
        enabled: !menuEntryFlags(item).disabled && ancestors.every(parent => !menuEntryFlags(parent).disabled),
        checked: item.checked === undefined ? null : menuEntryFlags(item).checked
      })) };
  }

  indexAgentMenuEntries() {
    this._agentMenuRevision += 1;
    this._agentMenuEntries.clear();
    this._agentMenuCoverage = this.menuModel.length ? "partial" : "not-detected";
    let visited = 0;
    const visit = (items, prefix = [], parents = [], ancestors = [], depth = 0) => {
      if (depth > 8) { this._agentMenuCoverage = "partial"; return; }
      for (let index = 0; index < items.length; index += 1) {
        if (++visited > 100) { this._agentMenuCoverage = "partial"; return; }
        const item = items[index];
        // Function-generated entries may change without setMenuModel(), so
        // they cannot safely receive a cached runtime token.
        if (!item || typeof item === "function" || item.type === "separator") continue;
        const location = [...prefix, index];
        const name = String(item.labelKey || item.label || item.id || "").slice(0, 128);
        if (typeof item.action === "function" && !Array.isArray(item.items) && !Array.isArray(item.children)) {
          const token = `menu-${this._agentMenuRevision}:${location.join(".")}`;
          this._agentMenuEntries.set(token, { token, item, path: [...parents, name], ancestors });
        }
        const children = Array.isArray(item.children) ? item.children : item.items;
        if (Array.isArray(children)) visit(children, location, [...parents, name], [...ancestors, item], depth + 1);
      }
    };
    visit(this.menuModel);
    this.uiController?.register?.();
  }

  bindMenuCommand(item) {
    if (!item.commandId) return item;
    const contract = this.applicationContract;
    if (!contract?.commands.has(item.commandId)) throw new Error(`Unknown menu command: ${item.commandId}`);
    const disabled = item.disabled;
    Object.defineProperty(item, "disabled", { configurable: true, get: () =>
      (typeof disabled === "function" ? disabled() : disabled) === true || contract.commands.get(item.commandId).enabled?.() === false });
    item.action = () => contract.execute(item.commandId, typeof item.commandInput === "function" ? item.commandInput() : item.commandInput ?? {});
    return item;
  }

  /** Opens the Help app at this app's guide. */
  async openHelp() {
    const result = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: HELP_APP_ID, tab: this.config.appId });
    if (result?.success === false) throw new Error(String(result.error || "Help was not opened"));
  }

  /** Every app's menu ends with Help (before Close). An app with an entry of its own for it marks that with `opensHelp`. */
  withHelp(model) {
    if (!this.config?.appId || this.config.appId === HELP_APP_ID || this.config.menuEnabled === false || this.config.dialog || model.some((item) => item?.opensHelp)) return model;
    const help = { id: "app.help", labelKey: "Help", icon: "question-circle", opensHelp: true, action: () => this.openHelp() };
    const isLine = (item) => item?.type === "separator" || item?.separator === true;
    const last = model.at(-1), closes = last && !last.items && !last.children && last.icon === "x-lg";
    const before = closes ? model.slice(0, -1) : [...model];
    while (isLine(before.at(-1))) before.pop();
    return [...before, ...(before.length ? [{ type: "separator" }] : []), help, ...(closes ? [{ type: "separator" }, last] : [])];
  }

  setMenuModel(model) {
    this.menuModel = this.withHelp(Array.isArray(model) ? model : []);
    for (const cleanup of this._agentMenuCommandCleanups) cleanup();
    this._agentMenuCommandCleanups = [];
    const registerItems = items => {
      for (const rawItem of items || []) {
        const item = typeof rawItem === "function" ? rawItem() : rawItem;
        if (!item) continue;
        this.bindMenuCommand(item);
        // A component-owned command may deliberately share the menu item's
        // semantic ID while providing a safer result/verifier contract. Keep
        // that registration authoritative instead of replacing or duplicating
        // it whenever the live menu model refreshes.
        const ownedCommand = this.uiController?.commands && [...this.uiController.commands.values()].some(command =>
          command.id === item.id && (!command.componentInstanceId || command.componentInstanceId === this._componentCapabilityInstanceId));
        if (this.uiController && item.id && !item.commandId && item.type !== "separator" && !ownedCommand) {
          this._agentMenuCommandCleanups.push(this.uiController.registerCommand({
            id: item.id, name: item.labelKey || item.label || item.id,
            visible: () => menuEntryFlags(item).visible, disabled: () => menuEntryFlags(item).disabled,
            checked: () => menuEntryFlags(item).checked, run: async value => {
              await item.action?.(value);
              return { dispatched: true };
            }, verify: item.verify
          }));
        }
        if (item.children || item.items) registerItems(item.children || item.items);
      }
    };
    registerItems(this.menuModel);
    this.indexAgentMenuEntries();
    if (!this.menu?.hidden) this.renderMenu();
    if (globalThis.window) this._menuKeys ||= new MenuKeys({ menu: () => this.menuModel, paused: (event) => this.menuKeysPaused(event),
      run: (item) => this.runMenuAction(item.commandId || item.id || item.label, item.action) });
  }

  /** True while the keys shown in the menu do nothing: an app says so for a panel or notice of its own that covers it. */
  menuKeysPaused(_event) { return false; }

  setAgentView(view) { this.uiController?.setCurrentView?.(view); }

  setWindowTitle(title) {
    const resolved = String(title || this.config.title || this.config.appId || "AppMageOS");
    const windowInstanceId = new URLSearchParams(window.location.search).get("windowInstanceId");
    // A "singleton-<appId>" instance id is constant and never distinguishes
    // anything (there is only ever the one window) -- showing it in the
    // title is only useful for genuinely multi-window shared apps
    // (confirmed live 2026-08-19: it leaked into the installer's real GTK
    // titlebar as "Install AppMageOS | singleton-org.appmage.Installer"
    // once the installer got a real native decorated window).
    const showInstanceId = windowInstanceId && !windowInstanceId.startsWith("singleton-");
    const fullResolved = showInstanceId ? `${resolved} | ${windowInstanceId}` : resolved;
    document.title = fullResolved;
    this._shownTitle = resolved;
    // label-ok: a translated title, or one with the app's name behind it
    if (this.titleLabel) this.titleLabel.textContent = resolved;

    // desktop.rs only ever embeds " - AppMageOS - {appId}" into the native
    // title ONCE, at create_window time (its `final_title` format) --
    // that's also the ONLY thing appmage-remote's `appmage/focus-view` IPC
    // (used to un-minimize/raise/focus a singleton app on relaunch) can
    // match a window by, since every one of this shell's webview
    // subprocesses reports the same generic Wayland app_id regardless of
    // which app it hosts (see appmage-remote.cpp's app_id_from_title
    // comment). Every app calls setWindowTitle() at least once on startup
    // (see initialize() above), which used to overwrite the native title
    // with a bare string and silently drop that suffix -- breaking
    // focus-view's title match for the rest of that window's life (raising
    // a minimized window via a hotkey/relaunch would then no-op). Re-append
    // it on every update so the window stays reachable by appId for as
    // long as it exists, regardless of how many times its title changes.
    const appId = this.config.appId;
    // Presentation may hide singleton IDs, but native window tracking must not.
    // DesktopWindowService reads the final identity segment before the AppMageOS
    // app suffix. Dropping it makes singleton launch/reuse unaddressable.
    const nativeResolved = windowInstanceId ? `${resolved} | ${windowInstanceId}` : resolved;
    const nativeTitle = appId ? `${nativeResolved} - AppMageOS - ${appId}` : nativeResolved;
    window.AppMageWindow?.setTitle(nativeTitle);
  }

  setTabsOrientation(orientation) {
    const vertical = orientation === "vertical";
    this.container.dataset.tabsOrientation = vertical ? "vertical" : "horizontal";
    if (vertical) {
      this.verticalTabsHost.appendChild(this.inlineSearch);
      this.verticalTabsHost.appendChild(this.tabsHost);
      this.searchTabButton.style.display = "none";
    } else {
      this.chrome.insertBefore(this.tabsHost, this.dragSurface);
      this.inlineSearch.remove();
      if (this.config.tabsEnabled && this.tabs.length > 1) {
        this.searchTabButton.style.display = "inline-grid";
      } else {
        this.searchTabButton.style.display = "none";
      }
    }
  }

  setTabs(tabs, activeId) {
    const pins = new Map((this.tabs || []).map(tab => [String(tab.id), Boolean(tab.pinned)]));
    const incoming = (Array.isArray(tabs) ? tabs : []).map(tab => Object.hasOwn(tab, "pinned") || !pins.has(String(tab.id)) ? tab : { ...tab, pinned: pins.get(String(tab.id)) });
    this.tabs = [...incoming.filter(tab => tab.pinned), ...incoming.filter(tab => !tab.pinned)];
    this.activeTabId = activeId;
    
    // Toggle search tab button visibility depending on count and vertical orientation
    const vertical = this.container?.dataset.tabsOrientation === "vertical";
    if (this.searchTabButton) {
      this.searchTabButton.style.display = (this.config.tabsEnabled && this.tabs.length > 1 && !vertical) ? "inline-grid" : "none";
    }

    this.renderTabs();
    this.uiController?.register?.();
  }

  selectTab(id) {
    if (this.activeTabId === id) return;
    if (this.config.documentMode) {
      this.flushActiveEditorToTab();
    }
    const previousId = this.activeTabId;
    this.activeTabId = id;
    this.uiController?.register?.();
    if (this.config.documentMode) {
      this._renderTabStrip();
    } else if (this.updateTabSelection?.(previousId, id) !== true) {
      // An app may handle selection in place. Structural changes still render.
      this.renderTabs();
    }
    this.emit("tab-selected", { id });
    if (typeof this.onTabSelected === "function") {
      this.onTabSelected(id);
    }
    if (this.config.documentMode) {
      this.mountEditor();
    }
  }

  async closeTab(id) {
    if (this.config.documentMode) {
      const tab = this.documentTabs.find(t => t.id === id);
      if (!tab) return;
      if (tab.dirty && !(await this.unsavedGuard.confirmItem(tab))) return false;
      // Other tabs may have come or gone while the person was answering.
      const idx = this.documentTabs.indexOf(tab);
      if (idx === -1) return;

      const wasActive = this.activeTabId === id;
      if (wasActive) {
        this.flushActiveEditorToTab();
        if (typeof this._destroyEditors === "function") {
          this._destroyEditors();
        }
      }

      this.documentTabs.splice(idx, 1);
      // The tab is really going: release what belongs to it here, never before the question.
      try { await this.onDocumentTabClosed?.(tab); } catch (error) { this.log.warn("Releasing a closed tab failed", { error: error?.message }); }
      this._renderTabStrip();

      if (this.documentTabs.length === 0) {
        this.newUntitledTab();
      } else if (wasActive) {
        const nextId = this.documentTabs[Math.min(idx, this.documentTabs.length - 1)].id;
        this.selectTab(nextId);
      }
      this.scheduleSaveTabsState();
      return;
    }

    this.emit("tab-closed", { id });
    if (typeof this.onTabClosed === "function") {
      this.onTabClosed(id);
    }
  }

  /**
   * closeTab for the Assistant: it never waits for a person's answer. A tab whose work would be lost is refused;
   * the app's own command for one tab is where that loss is asked about. An app with another question overrides this.
   */
  async closeTabUnattended(id) {
    const holdsWork = [...(this.tabs || []), ...(this.documentTabs || [])].some(tab => String(tab.id) === String(id) && tab.dirty);
    if (holdsWork) throw contractError("CONTROL_NOT_ACTIONABLE", "This tab has unsaved changes; save it, or close it alone, which asks before they are lost.");
    return this.closeTab(id);
  }

  selectRelativeTab(offset) {
    if (!this.tabs || this.tabs.length < 2) return;
    const currentIndex = this.tabs.findIndex(t => t.id === this.activeTabId);
    if (currentIndex === -1) return;
    const nextIndex = (currentIndex + offset + this.tabs.length) % this.tabs.length;
    this.selectTab(this.tabs[nextIndex].id);
  }

  focusActive() {
    this.tabsHost.querySelector('[aria-selected="true"]')?.focus();
  }

  filteredTabs() {
    const needle = String(this.tabSearchQuery || "").trim().toLocaleLowerCase();
    return needle ? this.tabs.filter(tab => {
      const titleText = tab.title || tab.name || (tab.path ? path.basename(tab.path) : "") || "";
      return titleText.toLocaleLowerCase().includes(needle);
    }) : this.tabs;
  }

  // Sets up pointer capture and move/up tracking on tabsHost itself, not on
  // individual tab rows. Confirmed live 2026-08-26 ("it stops following the
  // drag after moving one tab", during a single continuous press-hold-drag
  // that was never released): WebKitGTK silently drops pointer capture when
  // the capturing element is physically reparented mid-gesture via
  // sib.before(row)/sib.after(row) -- which happens on every successful
  // swap, since the dragged row itself is what gets moved. tabsHost never
  // moves, so capturing there instead means a reorder can no longer break
  // event delivery for the rest of the drag.
  _setupTabDragTracking() {
    this.tabsHost.addEventListener("pointermove", event => {
      const state = this._tabDragState;
      if (!state || event.pointerId !== state.pointerId) return;
      const { row, tab } = state;
      if (!state.moved) {
        // Let go outside the tabs before anything moved: that was no drag.
        if (!(event.buttons & 1)) { this._tabDragState = null; return; }
        if (Math.abs(event.clientX - state.startX) < 4 && Math.abs(event.clientY - state.startY) < 4) return;
        state.moved = true;
        // Only now: a capture taken at the press sends the click and the double click to tabsHost, never to the tab's title.
        this.tabsHost.setPointerCapture(state.pointerId);
        row.classList.add("oas-tab-dragging");
      }
      const isPinned = row.dataset.pinned === "true";
      // Hit-test against each sibling's *layout* box (offsetLeft/Top,
      // resolved against its real offsetParent, not assumed to be
      // tabsHost) rather than getBoundingClientRect() -- confirmed live
      // 2026-08-26 that getBoundingClientRect() caused direction-dependent
      // misses ("left works, right doesn't"): a sibling bumped by the
      // previous pointermove is still mid-FLIP-animation (a transform
      // sliding it into its resting slot over 150ms) when the next
      // pointermove arrives, and getBoundingClientRect() reports its
      // current transformed position during that window. offsetLeft/Top
      // are pure layout-box properties and are *never* affected by a
      // transform, so this needs no destructive clearing beforehand.
      const trueRect = el => {
        const parent = el.offsetParent;
        const parentRect = parent ? parent.getBoundingClientRect() : { left: 0, top: 0 };
        return { left: parentRect.left + el.offsetLeft, right: parentRect.left + el.offsetLeft + el.offsetWidth };
      };
      // Repeat swaps within this single pointermove until the row has
      // fully caught up to the cursor, instead of doing at most one swap
      // and stopping -- the browser coalesces rapid pointermove events, so
      // a fast drag can jump the cursor past several tab-widths between
      // two consecutive events.
      let swappedThisRound = true;
      let safety = 0;
      while (swappedThisRound) {
        swappedThisRound = false;
        if (++safety > 50) break;
        const rows = Array.from(this.tabsHost.querySelectorAll(".oas-tab-row"))
          .filter(r => (r.dataset.pinned === "true") === isPinned || r === row);
        const rowIndex = rows.indexOf(row);
        for (const sib of rows) {
          if (sib === row) continue;
          const rect = trueRect(sib);
          if (event.clientX < rect.left || event.clientX > rect.right) continue;
          const sibIndex = rows.indexOf(sib);
          if (sibIndex === rowIndex) continue;
          // FLIP capture: read the sibling's *actual current* (possibly
          // still mid-transform from an earlier swap) rect right before
          // and right after the DOM move below. The delta between the two
          // measurements cancels out any pre-existing transform on its own,
          // so this needs no clearing either.
          const firstRect = sib.getBoundingClientRect();
          if (sibIndex < rowIndex) sib.before(row);
          else sib.after(row);
          const lastRect = sib.getBoundingClientRect();
          const deltaX = firstRect.left - lastRect.left;
          if (deltaX) {
            sib.style.transition = "none";
            sib.style.transform = `translateX(${deltaX}px)`;
            requestAnimationFrame(() => {
              sib.style.transition = "transform 150ms ease";
              sib.style.transform = "";
            });
          }
          swappedThisRound = true;
          break;
        }
      }
    });
    const endTabDrag = event => {
      const state = this._tabDragState;
      if (!state || event.pointerId !== state.pointerId) return;
      const { row, tab } = state;
      if (state.moved) this.tabsHost.releasePointerCapture(state.pointerId);
      row.classList.remove("oas-tab-dragging");
      if (state.moved) {
        const newOrderIds = Array.from(this.tabsHost.querySelectorAll(".oas-tab-row")).map(r => r.dataset.tabId);
        this.tabs.sort((a, b) => newOrderIds.indexOf(a.id) - newOrderIds.indexOf(b.id));
        this.emit("tabs-reordered", { tabs: this.tabs.map(t => t.id) });
        if (typeof this.saveBrowserState === "function") this.saveBrowserState();
      }
      // Always select directly from here rather than relying on the native
      // "click" event the button would otherwise fire -- a plain
      // (non-drag) tap through this pointer-capturing row was not reliably
      // producing a click afterward. selectTab() no-ops if already active.
      this.selectTab(tab.id);
      this._tabDragState = null;
    };
    this.tabsHost.addEventListener("pointerup", endTabDrag);
    this.tabsHost.addEventListener("pointercancel", endTabDrag);
  }

  _startTabDrag(event, tab, row) {
    this._tabDragState = { tabId: tab.id, tab, row, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false };
  }

  // Builds one tab's row element. Extracted out of renderTabs()
  // so a single tab's property change (title/favicon/media/etc.)
  // can replace just its own row via patchTab() below instead of every
  // caller rebuilding and re-animating the entire tab strip.
  buildTabRow(tab) {
    const active = tab.id === this.activeTabId;
    const row = this.el("div", "oas-tab-row");
    row.dataset.tabId = tab.id;
    if (tab.pinned) row.dataset.pinned = "true";
    if (tab.keepActive) row.dataset.keepActive = "true";
    if (tab.discarded) row.dataset.discarded = "true";

    if (this.config.tabsReorderable !== false) {
      // Pointer-events-based reordering, NOT native HTML5 draggable/DnD (see
      // _setupTabDragTracking() for the full rationale and the swap/FLIP
      // logic). This row only ever starts a drag on pointerdown; move/up
      // tracking lives on the stable tabsHost container, not on this row,
      // since this row itself gets physically reparented mid-drag.
      row.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        if (event.target.closest(".oas-tab-close, .oas-tab-media-btn")) return;
        this._startTabDrag(event, tab, row);
      });
    }

    const btn = this.button("oas-tab", "", () => this.selectTab(tab.id));
    btn.dataset.tabId = tab.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(active));
    btn.setAttribute("tabindex", active ? "0" : "-1");
    if (tab.pinned) {
      btn.title = tab.title || tab.name || this.t("Pinned tab");
    }

    // 1. Icon or Favicon
    let iconEl;
    if (tab.favicon) {
      const img = this.el("img", "oas-tab-favicon");
      img.src = tab.favicon;
      img.alt = "";
      // <img> is natively draggable in WebKit by default (a browser-level
      // "drag this image out" behavior, independent of our own pointer-
      // events reorder logic below) -- confirmed live 2026-08-26 this made
      // dragging a *pinned* tab (where the favicon is nearly the whole
      // visible row) "almost impossible" since the native image-drag
      // session was hijacking the gesture before our own handlers saw it.
      img.draggable = false;
      img.onerror = () => {
        img.replaceWith(this.el("i", `bi bi-${tab.icon || "globe"} oas-tab-icon`));
      };
      iconEl = img;
    } else if (tab.icon === false) {
      // Tabs whose title already says what they are (Terminal) show no icon.
      iconEl = null;
    } else {
      let iconClass = tab.icon || this.config.defaultTabIcon || "file-earmark";
      if (this.config.appId === "org.appmage.Files") {
        iconClass = "folder-fill";
      }
      iconEl = this.el("i", `bi bi-${iconClass} oas-tab-icon`);
      if (tab.iconColor) {
        iconEl.style.color = tab.iconColor;
      } else if (this.config.appId === "org.appmage.Files") {
        iconEl.style.color = "#f3a638";
      }
    }

    const titleText = tab.title || tab.name || (tab.path ? path.basename(tab.path) : "") || this.t("Tab");
    const title = this.el("span", "oas-tab-title", { name: titleText });

    title.addEventListener("dblclick", event => {
      event.stopPropagation();
      this.emit("tab-rename-requested", { id: tab.id, title: titleText });
      if (typeof this.onTabRenameRequested === "function") {
        this.onTabRenameRequested(tab.id, titleText);
      }
    });

    if (iconEl) btn.append(iconEl);
    if (!tab.pinned) {
      btn.append(title);
    }

    if (tab.dirty && !tab.pinned) {
      const dirtyMarker = this.el("span", "oas-tab-dirty-marker", "●");
      dirtyMarker.style.color = "var(--bs-warning)";
      dirtyMarker.style.marginInlineStart = "4px";
      btn.append(dirtyMarker);
    }

    if (tab.keepActive) {
      // Distinct from the pin icon: signals discard-immunity, not
      // ordering/priority. Small and persistent, not a hover-only affordance.
      const keepActiveMarker = this.el("i", "bi bi-shield-fill-check oas-tab-keep-active-marker");
      keepActiveMarker.title = this.t("Protected from being discarded to free memory");
      keepActiveMarker.style.marginInlineStart = "4px";
      keepActiveMarker.style.color = "var(--bs-info)";
      keepActiveMarker.style.fontSize = "0.7em";
      btn.append(keepActiveMarker);
    }

    row.appendChild(btn);

    // 2. Audio indicator button
    if (tab.mediaPlaying) {
      const mediaBtn = this.button("oas-tab-media-btn", `<i class="bi bi-${tab.isMuted ? 'volume-mute-fill' : 'volume-up-fill'}"></i>`, (e) => {
        e.stopPropagation();
        tab.isMuted = !tab.isMuted;
        this.emit("tab-mute-toggle", { id: tab.id, isMuted: tab.isMuted });
        this.patchTab(tab.id);
      });
      mediaBtn.title = tab.isMuted ? this.t("Unmute tab") : this.t("Mute tab");
      row.appendChild(mediaBtn);
    }

    // 3. Tab Close button
    if (!tab.pinned && this.config.tabsClosable !== false && (this.tabs.length > 1 || !this.config.hideSingleTab)) {
      const closeBtn = this.button("oas-tab-close", '<i class="bi bi-x"></i>', (e) => {
        e.stopPropagation();
        this.closeTab(tab.id);
      });
      closeBtn.setAttribute("aria-label", this.t("Close tab"));
      row.appendChild(closeBtn);
    }

    // 4. Tab Context Menu
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.showTabContextMenu(e, tab);
    });

    return row;
  }

  // Targeted single-tab update: replaces just one tab's
  // row in place instead of calling renderTabs(), which used to rebuild the
  // entire tab strip -- re-running every tab's DOM construction, animation,
  // and listener registration -- for a change to a single tab's title, url,
  // favicon, media state, capture state, or discarded flag. Falls back to a
  // full renderTabs() only when the row genuinely isn't present yet (tab
  // just added, or a structural config like hideSingleTab changes the count
  // that's visible at all) or when a real tab-select needs the whole
  // strip re-evaluated -- see call sites in OsBrowserApp.js.
  patchTab(tabId) {
    if (!this.tabsHost) return;
    const tab = this.tabs.find(t => t.id === tabId);
    if (!tab) return;
    if (this.config.hideSingleTab === true && this.tabs.length <= 1) {
      this.renderTabs();
      return;
    }
    const existingButton = this.tabsHost.querySelector(`.oas-tab[data-tab-id="${CSS.escape(tabId)}"]`);
    const existingRow = existingButton?.closest(".oas-tab-row");
    if (!existingRow) {
      this.renderTabs();
      return;
    }
    existingRow.replaceWith(this.buildTabRow(tab));
  }

  renderTabs() {
    if (!this.tabsHost) return;
    const previousRects = new Map(Array.from(this.tabsHost.querySelectorAll(".oas-tab-row")).map(row => [
      row.querySelector(".oas-tab")?.dataset.tabId,
      row.getBoundingClientRect()
    ]));
    this.tabsHost.replaceChildren();

    if (this.config.tabsEnabled === false) return;

    const hideSingle = this.config.hideSingleTab === true;
    if (hideSingle && this.tabs.length <= 1) {
      return;
    }

    const list = this.el("div", "oas-tabs-list");
    list.setAttribute("role", "tablist");

    list.addEventListener("wheel", event => {
      const orientation = this.container.dataset.tabsOrientation || "horizontal";
      if (orientation !== "horizontal" || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      list.scrollLeft += event.deltaY;
      event.preventDefault();
    }, { passive: false });

    list.addEventListener("keydown", event => this.handleTabsKeydown(event));

    for (const tab of this.filteredTabs()) {
      list.appendChild(this.buildTabRow(tab));
    }

    // Trailing drag-region spacer: fills remaining space in the tab strip
    const tail = this.el("div", "oas-tabs-drag-tail");
    tail.setAttribute("aria-hidden", "true");
    list.appendChild(tail);

    this.tabsHost.appendChild(list);
    for (const row of list.querySelectorAll(".oas-tab-row")) {
      const previous = previousRects.get(row.querySelector(".oas-tab")?.dataset.tabId);
      if (!previous) {
        row.animate([{ opacity: 0, transform: "translateX(12px) scale(.96)" }, { opacity: 1, transform: "none" }], { duration: 150, easing: "cubic-bezier(.2,.8,.2,1)" });
        continue;
      }
      const current = row.getBoundingClientRect();
      const delta = previous.left - current.left;
      if (Math.abs(delta) > 1) row.animate([{ transform: `translateX(${delta}px)` }, { transform: "none" }], { duration: 180, easing: "cubic-bezier(.2,.8,.2,1)" });
    }
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  async showTabContextMenu(event, tab) {
    const items = [];
    const actions = new Map();
    let sequence = 0;
    const addItem = (label, callback, shortcut = "", disabled = false) => {
      const action = `tab-menu-${++sequence}`;
      actions.set(action, callback);
      items.push({ type: "item", action, label, shortcut, disabled });
    };
    const separator = () => items.push({ type: "separator" });

    addItem(this.t("New Tab"), () => {
      const open = this._openTabCallback || this._addTabCallback;
      if (typeof open === "function") open.call(this);
      else this.emit("addTabRequested");
    }, "Ctrl+T");

    addItem(tab.pinned ? this.t("Unpin Tab") : this.t("Pin Tab"), () => {
      const result = pinSharedTab(this, { tabId: String(tab.id), pinned: !tab.pinned });
      if (!verifySharedPin(this, result).passed) throw contractError("VERIFICATION_FAILED", "Tab pin state was not observed");
    });

    if (this.config.appId === "org.appmage.Browser") {
      addItem(tab.keepActive ? this.t("Stop Keeping Tab Active") : this.t("Keep This Tab Active"), () => {
        this.setTabKeepActive(tab.id, !tab.keepActive);
      });
    }

    addItem(this.t("Duplicate Tab"), () => {
      this.emit("tab-duplicate-requested", { id: tab.id });
      return this.duplicateTab?.(tab.id);
    }, "", typeof this.duplicateTab !== "function");

    if (tab.mediaPlaying) {
      addItem(tab.isMuted ? this.t("Unmute Tab") : this.t("Mute Tab"), () => {
        tab.isMuted = !tab.isMuted;
        this.emit("tab-mute-toggle", { id: tab.id, isMuted: tab.isMuted });
        this.patchTab(tab.id);
      });
    }

    const closable = this.config.tabsClosable !== false;
    if (closable) separator();
    if (closable) addItem(this.t("Close Tab"), () => this.closeTab(tab.id), "Ctrl+W");

    const expectedTabIds = this.tabs.map(item => String(item.id));
    const closeScope = async scope => {
      let result;
      try { result = await closeSharedTabs(this, { tabId: String(tab.id), scope, expectedTabIds }, { interactive: true }); }
      catch (error) {
        if (error?.code === "CANCELLED") return;   // the person kept a tab: that is an answer, not a failure
        throw error;
      }
      if (!verifySharedClose(this, result).passed) throw contractError("VERIFICATION_FAILED", "Tab closure was not observed");
    };
    if (closable) addItem(this.t("Close Other Tabs"), () => closeScope("others"));

    if (closable) addItem(this.t("Close Tabs to Right"), () => closeScope("right"));

    const handle = await this.transients.open({
      component: "app_shell_menu",
      lane: "interactive",
      source: {
        appId: this.config.appId,
        windowInstanceId: new URLSearchParams(location.search).get("windowInstanceId"),
        coordinateSpace: "window"
      },
      anchor: { x: event.clientX, y: event.clientY, width: 0, height: 0 },
      placement: "bottom-start",
      behavior: { keyboard: "navigation", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: false },
      props: { type: "tab-context-menu", appId: this.config.appId, items }
    });
    const result = await handle.closed;
    if (result?.reason === "action") await actions.get(result.action)?.();
  }

  /**
   * Where a pointer event happened, for a menu that opens there: a point of this window in its own CSS pixels. A Wayland
   * window does not know where it is on the screen (screenX/Y are the same as clientX/Y), so only the compositor's window
   * position, which the server adds, gives the place, on any monitor and at any scale.
   */
  pointerAnchor(event) {
    return {
      source: { appId: this.config.appId, windowInstanceId: new URLSearchParams(location.search).get("windowInstanceId"), coordinateSpace: "window" },
      anchor: { x: event.clientX, y: event.clientY, width: 0, height: 0 }
    };
  }

  /**
   * The right-click menu of an app: opens the shared context menu at the pointer and runs the chosen entry's `_fn`.
   * Entries: { label, icon, shortcut, disabled, action, _fn }, { type: "separator" }, { type: "submenu", label, children }.
   */
  async openPointerMenu(event, model, type = "context-menu") {
    const actions = new Map();
    const entry = ({ _fn, children, ...item }) => {
      if (typeof _fn === "function") actions.set(item.action, _fn);
      return Array.isArray(children) ? { ...item, children: children.map(entry) } : item;
    };
    const items = model.map(entry);
    let result;
    try {
      const handle = await this.transients.open({
        component: "context_menu", lane: "interactive", ...this.pointerAnchor(event), placement: "bottom-start",
        behavior: { keyboard: "navigation", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: false },
        props: { type, items, appId: this.config.appId }
      });
      result = await handle.closed;
    } catch (error) {
      this.log.warn("Unable to open the context menu", { type, code: error?.code });
      return null;
    }
    if (result?.reason !== "action" || this.destroyed) return null;
    return this.runMenuAction(result.action, actions.get(result.action));
  }

  /**
   * Runs what a person chose in a menu, whichever menu it was. A refused or failed action is told to
   * the person and never ends as an unhandled error of the page. Resolves { ok, value }.
   */
  async _runChosen(id, run) {
    try { return { ok: true, value: await run?.() }; }
    catch (error) {
      this.log.warn("Menu action failed", { action: id, code: error?.code, error: error?.message });
      this.tellFailure(error);
      return { ok: false, value: null };
    }
  }

  /** Tells the person that what they asked for did not work, unless they cancelled it. The details are for the log. */
  tellFailure(error, message = this.t("The operation failed")) {
    const cancelled = error?.name === "AbortError" || /CANCEL/u.test(String(error?.code || ""));
    if (!cancelled && !this.destroyed) this.appClient?.notifier?.toast?.(message, { type: "error" });
  }

  async runMenuAction(id, run) { return (await this._runChosen(id, run)).value; }

  /** The window menu (Minimize, Maximize, Close) at the pointer; the desktop builds it and acts on the window. */
  showWindowMenu(event, title = document.title) {
    const { source, anchor } = this.pointerAnchor(event);
    return this.rpc("DesktopWindowRpc.requestContextMenu", {
      type: "window", appId: this.config.appId, title, windowInstanceId: source.windowInstanceId, anchor,
      source: { ...source, devicePixelRatio: Number(window.devicePixelRatio) || 1 }
    }).catch(error => this.log.warn("Window context menu request failed", { code: error?.code }));
  }

  setTabPinned(tabId, pinned) {
    const index = this.tabs.findIndex(item => item.id === tabId);
    if (index < 0) return false;
    if (Boolean(this.tabs[index].pinned) === Boolean(pinned)) return true;
    const [tab] = this.tabs.splice(index, 1);
    tab.pinned = Boolean(pinned);
    const pinnedCount = this.tabs.filter(item => item.pinned).length;
    this.tabs.splice(pinnedCount, 0, tab);
    if (this.config.documentMode && Array.isArray(this.documentTabs)) {
      const source = this.documentTabs.find(item => item.id === tabId);
      if (source) source.pinned = tab.pinned;
      const order = new Map(this.tabs.map((item, position) => [item.id, position]));
      this.documentTabs.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
      this.scheduleSaveTabsState();
    }
    this.emit("tab-pinned-toggle", { id: tab.id, pinned: tab.pinned });
    this.renderTabs();
    return true;
  }

  // "Keep Active" tab-freeze-protection: distinct from Pin. Pin only lowers
  // discard priority in the background-tab memory-pressure ranking; this
  // flag makes the tab fully ineligible for discard (consumed via
  // `_isTabProtected()` in OsBrowserApp.js, which feeds
  // BrowserControllerService.js's `discardOneForPressure` victim ranking the
  // same way audible/capturing/PiP tabs are already excluded).
  setTabKeepActive(tabId, keepActive) {
    const tab = this.tabs.find(item => item.id === tabId);
    if (!tab) return false;
    tab.keepActive = Boolean(keepActive);
    this.emit("tab-keep-active-toggle", { id: tab.id, keepActive: tab.keepActive });
    this.renderTabs();
    return true;
  }

  handleTabsKeydown(event) {
    if (fieldOwnsKey(event)) return;
    const visible = this.filteredTabs();
    const currentIndex = visible.findIndex(tab => tab.id === this.activeTabId);
    if (currentIndex < 0 || !visible.length) return;
    let nextIndex = null;
    const direction = getComputedStyle(this.container).direction;
    const orientation = this.container.dataset.tabsOrientation || "horizontal";
    if (orientation === "vertical") {
      if (event.key === "ArrowDown") nextIndex = currentIndex + 1;
      if (event.key === "ArrowUp") nextIndex = currentIndex - 1;
    } else {
      if (event.key === "ArrowRight") nextIndex = direction === "rtl" ? currentIndex - 1 : currentIndex + 1;
      if (event.key === "ArrowLeft") nextIndex = direction === "rtl" ? currentIndex + 1 : currentIndex - 1;
    }
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = visible.length - 1;
    if (event.key === "Delete") {
      event.preventDefault();
      this.closeTab(this.activeTabId);
      return;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    nextIndex = (nextIndex + visible.length) % visible.length;
    this.selectTab(visible[nextIndex].id);
    queueMicrotask(() => {
      this.tabsHost.querySelector(`[data-tab-id="${visible[nextIndex].id}"]`)?.focus();
    });
  }

  // Tab search, via the shared native transient-overlay menu (same
  // `app_shell_menu` component the app menu and browser page context menu
  // already use) rather than an in-page DOM overlay. Confirmed live
  // 2026-08-26 for the browser app: an in-page `position: fixed` overlay
  // only spans the browser's small *chrome* WebView (a separate, ~104px-tall
  // native widget from the page-content WebView), not the actual window --
  // so the search results existed in the DOM but were clipped to a few
  // visible pixels. Every tabbed app built on this shared base gets the fix
  // this way, including ones whose chrome happens to be a single full-window
  // WebView (Files, Terminal, etc.) where the old approach merely happened
  // to look fine by accident. `OsContextMenu` (the renderer behind
  // `app_shell_menu`) now supports a `type: "search-input"` item for
  // Chrome-style live filtering + arrow-key/Enter navigation, and renders a
  // real favicon `<img>` when `icon` is a data:/http(s) URL instead of a
  // bootstrap-icon name -- both added specifically for this.
  async openTabSearch() {
    if (!this.tabs.length) return;
    const rect = this.searchTabButton.getBoundingClientRect();
    let iconClass = this.config.defaultTabIcon || "file-earmark";
    if (this.config.appId === "org.appmage.Terminal") iconClass = "terminal";
    else if (this.config.appId === "org.appmage.Files") iconClass = "folder-fill";

    const actions = new Map();
    const items = [
      { type: "search-input", placeholder: this.t("Search tabs") },
      ...this.tabs.map((tab, index) => {
        const id = `oas-tab-search-${index}`;
        actions.set(id, tab.id);
        return {
          id,
          action: id,
          label: tab.title || tab.name || (tab.path ? path.basename(tab.path) : "") || this.t("Tab"),
          icon: tab.favicon || tab.icon || iconClass,
          active: tab.id === this.activeTabId
        };
      })
    ];

    const windowInstanceId = new URLSearchParams(location.search).get("windowInstanceId")
      || (this.config.launchPolicy ? `${this.config.launchPolicy}-${this.config.appId}` : `singleton-${this.config.appId}`);
    this.searchTabButton.setAttribute("aria-expanded", "true");
    try {
      const handle = await this.transients.open({
        component: "app_shell_menu",
        lane: "interactive",
        source: { appId: this.config.appId, windowInstanceId, coordinateSpace: "window" },
        anchor: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        placement: "bottom-start",
        behavior: { keyboard: "navigation", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: false, toggle: true },
        props: { type: "app-shell-menu", appId: this.config.appId, items }
      });
      const result = await handle.closed;
      this.searchTabButton.setAttribute("aria-expanded", "false");
      if (result?.reason === "action") {
        const tabId = actions.get(result.action);
        if (tabId) this.selectTab(tabId);
      }
    } catch (error) {
      this.searchTabButton.setAttribute("aria-expanded", "false");
      this.log.warn("Unable to open tab search menu", error);
    }
  }

  registerStandardTabsHotkeys() {
    const isTerminal = this.config.appId === "org.appmage.Terminal";
    const ctrlKey = true;
    const shiftKey = isTerminal ? true : false;

    this.registerHotkey("shell-new-tab", { key: "t", ctrlKey, shiftKey }, this.t("New Tab"), () => {
      const open = this._openTabCallback || this._addTabCallback;
      if (typeof open === "function") open.call(this);
      else this.emit("addTabRequested");
    });

    this.registerHotkey("shell-close-tab", { key: "w", ctrlKey, shiftKey }, this.t("Close Tab"), () => {
      if (this.activeTabId) this.closeTab(this.activeTabId);
    });

    this.registerHotkey("shell-next-tab", { key: "Tab", ctrlKey: true }, this.t("Next Tab"), () => {
      this.selectRelativeTab(1);
    });

    this.registerHotkey("shell-prev-tab", { key: "Tab", ctrlKey: true, shiftKey: true }, this.t("Previous Tab"), () => {
      this.selectRelativeTab(-1);
    });

    this.registerHotkey("shell-next-tab-pg", { key: "PageDown", ctrlKey: true }, this.t("Next Tab"), () => {
      this.selectRelativeTab(1);
    });

    this.registerHotkey("shell-prev-tab-pg", { key: "PageUp", ctrlKey: true }, this.t("Previous Tab"), () => {
      this.selectRelativeTab(-1);
    });

    // No shortcut was ever registered for openSearch() -- confirmed live
    // 2026-08-26 the tab-search button worked fine but Ctrl+Shift+F (the
    // user's expected binding) did nothing at all. Ctrl+F is already Find
    // in Page in the browser, so this avoids that collision.
    this.registerHotkey("shell-search-tabs", { key: "f", ctrlKey: true, shiftKey: true }, this.t("Search Tabs"), () => {
      this.openTabSearch();
    });
  }

  toggleMenu() {
    if (this._menuSurface) this.closeMenu(); else this.openMenu();
  }

  async openMenu() {
    return this.openAnchoredMenu(this.menuButton, this.menuModel);
  }

  async openAnchoredMenu(button, model) {
    if (this._menuSurface) return;
    const items = [];
    this._menuActions.clear();
    let sequence = 0;
    // Turns a raw item list (a group's .items/.children, or a bare
    // top-level array) into the client-item shape OsContextMenu.js renders,
    // registering each action's real callback along the way. Shared by both
    // the top-level flattening loop below and nested submenus, so a
    // History/Bookmarks-style flyout's own rows get actions wired exactly
    // the same way flat top-level rows do.
    const mapItems = (rawItems) => {
      const mapped = [];
      for (const rawItem of rawItems) {
        const item = typeof rawItem === "function" ? rawItem() : rawItem;
        if (!item || !menuEntryFlags(item).visible) continue;
        if (item.type === "separator" || item.separator) {
          mapped.push({ type: "separator" });
          continue;
        }
        const action = `app-shell-menu-${++sequence}`;
        this._menuActions.set(action, item.action);
        mapped.push({
          id: action,
          action,
          label: this.t(item.labelKey || item.label || ""),
          icon: item.icon || null,
          shortcut: item.shortcut || item.hint || null,
          disabled: menuEntryFlags(item).disabled,
          type: item.type === "checkbox" || item.type === "radio" ? item.type : "item",
          checked: menuEntryFlags(item).checked
        });
      }
      return mapped;
    };
    for (const rawGroup of model) {
      const group = typeof rawGroup === "function" ? rawGroup() : rawGroup;
      if (!group || !menuEntryFlags(group).visible) continue;
      if (group.children) {
        // A group with .children (not .items) is a genuine nested submenu
        // (History, Bookmarks, ...) -- pushed as ONE flyout item instead of
        // being flattened inline. Confirmed live 2026-08-26/27 that
        // flattening these read as "the menu doesn't have real submenus,
        // it's still broken" even after the duplicate-header bug was fixed:
        // a flat header + rows isn't what a submenu request actually means.
        items.push({
          type: "submenu",
          label: this.t(group.labelKey || group.label || ""),
          icon: group.icon || null,
          children: mapItems(group.children)
        });
        continue;
      }
      // Only entries that actually carry a child list are "groups" whose
      // label/labelKey should render as a section header. A bare actionable
      // item (no .items) uses its own label as the item text, not a header
      // — treating it as one duplicated every flat item as both a header
      // and a row (2026-08-26).
      const isRealGroup = Boolean(group.items);
      if (isRealGroup && (group.label || group.labelKey)) items.push({ type: "header", label: this.t(group.labelKey || group.label) });
      items.push(...mapItems(group.items || [group]));
    }
    const rect = button.getBoundingClientRect();
    this._menuAnchor = button;
    button.setAttribute("aria-expanded", "true");
    const windowInstanceId = new URLSearchParams(location.search).get("windowInstanceId")
      || (this.config.launchPolicy ? `${this.config.launchPolicy}-${this.config.appId}` : `singleton-${this.config.appId}`);
    try {
      const handle = await this.transients.open({
        component: "app_shell_menu",
        lane: "interactive",
        source: {
          appId: this.config.appId,
          windowInstanceId,
          coordinateSpace: "window"
        },
        anchor: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        placement: "bottom-start",
        behavior: { keyboard: "navigation", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: false, toggle: true },
        props: { type: "app-shell-menu", appId: this.config.appId, items }
      });
      this._menuSurface = handle;
      const result = await handle.closed;
      this._menuSurface = null;
      button?.setAttribute("aria-expanded", "false");
      if (result?.reason === "action") await this.runMenuAction(result.action, () => this._menuActions.get(result.action)?.(result.payload));
    } catch (error) {
      button?.setAttribute("aria-expanded", "false");
      this.log.warn("Unable to open shared application menu", error);
    }
  }

  closeMenu() {
    this._menuSurface?.close("programmatic").catch(() => {});
    this._menuSurface = null;
    if (this.menu) this.menu.hidden = true;
    this._menuAnchor?.setAttribute("aria-expanded", "false");
    this._menuAnchor = null;
  }

  renderMenu() {
    this.menu.replaceChildren();
    let group = this.el("div", "oas-menu-group");
    this.menu.appendChild(group);
    for (const rawItem of this.menuModel) {
      const item = typeof rawItem === "function" ? rawItem() : rawItem;
      if (!item || !menuEntryFlags(item).visible) continue;
      if (item.type === "separator") {
        group = this.el("div", "oas-menu-group");
        this.menu.appendChild(group);
        continue;
      }
      group.appendChild(this.renderMenuItem(item));
    }
  }

  renderMenuItem(item) {
    if (item.type === "submenu") {
      const details = this.el("details", "oas-submenu");
      const summary = this.el("summary");
      summary.setAttribute("role", "menuitem");
      summary.append(this.menuIcon(item), this.menuLabel(item), this.el("span", "oas-menu-hint", "›"));
      const body = this.el("div", "oas-submenu-body");
      body.setAttribute("role", "menu");
      for (const child of item.children || []) body.appendChild(this.renderMenuItem(typeof child === "function" ? child() : child));
      details.append(summary, body);
      return details;
    }
    const button = this.button("oas-menu-item", "", async () => {
      if (!menuEntryFlags(item).visible || menuEntryFlags(item).disabled) return;
      if (!(await this._runChosen(item.id || item.commandId, () => item.action?.())).ok) return;
      if (item.keepOpen !== true) this.closeMenu();
    });
    button.setAttribute("role", item.type === "checkbox" ? "menuitemcheckbox" : item.type === "radio" ? "menuitemradio" : "menuitem");
    if (item.type === "checkbox" || item.type === "radio") button.setAttribute("aria-checked", String(menuEntryFlags(item).checked));
    button.disabled = menuEntryFlags(item).disabled;
    button.append(this.menuIcon(item), this.menuLabel(item), this.el("span", "oas-menu-hint", item.hint || (menuEntryFlags(item).checked ? "✓" : "")));
    return button;
  }

  menuIcon(item) {
    const wrap = this.el("span");
    if (item.icon) wrap.innerHTML = `<i class="bi bi-${this.escapeAttr(item.icon)}" aria-hidden="true"></i>`;
    return wrap;
  }

  menuLabel(item) {
    const label = this.el("span", "oas-menu-label", this.t(item.labelKey || item.label || ""));
    if (item.labelKey) label.dataset.i18n = item.labelKey;
    return label;
  }

  registerMenuHotkeys() {
    if (this.config.menuEnabled === false) return;

    if (this._menuHotkeyCleanups) {
      for (const cleanup of this._menuHotkeyCleanups) {
        try { cleanup(); } catch {}
      }
    }
    this._menuHotkeyCleanups = [];

    let configuredStr = "Alt+M";
    try {
      if (typeof localStorage !== "undefined") {
        configuredStr = localStorage.getItem("appmage.shortcut.toggleAppMenu") || "Alt+M";
      }
    } catch {}

    const parsed = this.parseShortcutStringToHotkey(configuredStr);

    try {
      const cleanup = this.registerHotkey("shell-toggle-menu-custom", parsed, this.t("Toggle Application Menu"), () => {
        this.toggleMenu();
      });
      if (cleanup) this._menuHotkeyCleanups.push(cleanup);
    } catch (e) {
      this.log.warn("Failed to register custom menu hotkey:", e);
    }

    const fallbacks = [
      { id: "shell-toggle-menu-alt-m", combo: { key: "m", altKey: true } },
      { id: "shell-toggle-menu-ctrl-shift", combo: { key: "m", ctrlKey: true, shiftKey: true } },
      { id: "shell-toggle-menu-alt-space", combo: { key: " ", altKey: true } },
      { id: "shell-toggle-menu-f10", combo: { key: "F10" } }
    ];

    for (const fb of fallbacks) {
      try {
        const cleanup = this.registerHotkey(fb.id, fb.combo, this.t("Toggle Application Menu"), () => {
          this.toggleMenu();
        });
        if (cleanup) this._menuHotkeyCleanups.push(cleanup);
      } catch {}
    }

    if (this.menuButton) {
      this.menuButton.title = `${this.t("Application menu")} (${configuredStr})`;
    }
  }

  setupMenuShortcutListener() {
    if (this._menuShortcutListenerBound) return;
    this._menuShortcutListenerBound = true;
    this._onShortcutChanged = (e) => {
      if (!e.detail || e.detail.action === "toggleAppMenu") {
        this.registerMenuHotkeys();
      }
    };
    window.addEventListener("appmage:shortcut-changed", this._onShortcutChanged);
    window.addEventListener("storage", (e) => {
      if (e.key === "appmage.shortcut.toggleAppMenu") {
        this.registerMenuHotkeys();
      }
    });
  }

  parseShortcutStringToHotkey(str) {
    return parseKey(str) || { key: "m", altKey: true };
  }

  async render() {
    return this.createShell();
  }

  async initialize() {
    this.createShell();
    if (!this.menuModel.length) this.setMenuModel([]); // an app without entries of its own still has Help
    this.setWindowTitle(this.config.title);
    this._setupWindowChromeThemeSync();
    if (!this.titlebarControls && this.config.windowControls !== false) {
      this.titlebarControls = await this.createManagedComponent("app-shell/TitlebarControls", this.windowControlsHost, {
        instanceId: `${this.config.instanceId}-window-controls`,
        ...(this.config.dialog ? { controls: ["close"] } : {})
      });
    }
    if (this.config.tabsEnabled && this.config.tabsShortcutsEnabled !== false) {
      this.registerStandardTabsHotkeys();
    }

    if (this.config.menuEnabled !== false) {
      this.registerMenuHotkeys();
      this.setupMenuShortcutListener();
    }

    if (this.config.documentMode) {
      // Register document hotkeys
      this.registerHotkey("oas-save", { key: "s", ctrlKey: true }, this.t("Save"), () => this.saveActiveFile());
      this.registerHotkey("oas-open", { key: "o", ctrlKey: true }, this.t("Open File"), () => this.openFileSelector());
      this.registerHotkey("oas-new",  { key: "n", ctrlKey: true }, this.t("New Tab"), () => this.newUntitledTab());

      // Set up tab selected/closed handlers
      this.enableAddTab(() => this.newUntitledTab());

      // Startup: the file this window was opened with, or the last state
      const startFile = this.launchIntent.file;
      if (startFile) {
        const unsaved = this._unsavedInSavedTabs();   // read before this window writes its own list
        await this.loadFile(startFile);
        await this._bringBackSavedTabs(unsaved);
      } else {
        await this.restoreTabsState();
      }
      await this._recoverDrafts().catch((error) => this.log.warn("Drafts are not available", { error: error?.message }));

      // Register generic tab opening handler
      const socket = this.appClient?.rpcClient?.socket;
      if (socket) {
        this._openTabHandler = ({ appId, windowInstanceId, filePath }) => {
          const myWindowId = new URLSearchParams(window.location.search).get("windowInstanceId");
          if (appId === this.config.appId && (windowInstanceId === myWindowId || !windowInstanceId)) {
            if (filePath) {
              this.loadFile(filePath).catch(() => {});
            }
          }
        };
        socket.on("app:open-tab", this._openTabHandler);
      }
    }

    this.unsavedGuard.start();
    this._followServerWindowMode();
    await this._startResident().catch((error) => this.log?.warn?.("Resident window: start failed", { error: error?.message }));
    await super.initialize();
  }

  destroy() {
    for (const { timer } of this._draftTimers?.values() || []) clearTimeout(timer);
    this._drafts?.stop();
    if (this._windowModeHandler) this.appClient?.rpcClient?.socket?.off?.("desktop-window-mode-changed", this._windowModeHandler);
    this._appViewState?.destroy();
    this._resident?.destroy();
    this._unsavedGuard?.stop();
    this.applicationContract?.destroy();
    for (const cleanup of this._agentCommandCleanups) cleanup();
    this._agentCommandCleanups = [];
    for (const cleanup of this._agentMenuCommandCleanups) cleanup();
    this._agentMenuCommandCleanups = [];
    this._menuKeys?.destroy(); this._menuKeys = null;
    for (const cleanup of this._agentTabCommandCleanups) cleanup();
    this._agentTabCommandCleanups = [];
    this.uiController?.setTabsProvider?.(null);
    this.uiController?.setMenusProvider?.(null);
    document.removeEventListener("pointerdown", this._outsideMenuHandler, true);
    this.titlebarControls?.destroy();
    this.titlebar?.destroy();
    this.windowHandle?.destroy();
    this.adaptive?.destroy();
    this.searchOverlay?.remove();
    this.transients?.destroy();

    if (this.config.documentMode) {
      clearTimeout(this._saveStateTimer);
      this.flushActiveEditorToTab();
      this.persistTabsState();

      const socket = this.appClient?.rpcClient?.socket;
      if (socket && this._openTabHandler) {
        socket.off("app:open-tab", this._openTabHandler);
      }
    }

    super.destroy();
  }

  // ── Document Mode Helper Methods ──

  get currentTab() {
    return this.documentTabs?.find(t => t.id === this.activeTabId) || null;
  }

  newUntitledTab(initialContent = "") {
    const tab = {
      id: `doc-${crypto.randomUUID()}`,
      path: null,
      title: this.t(this.config.defaultTabTitle || "Untitled"),
      content: initialContent,
      originalContent: initialContent,
      mode: "code",
      dirty: false,
    };
    this.documentTabs.push(tab);
    this.selectTab(tab.id);
    this.scheduleSaveTabsState();
  }

  async loadFile(filePath, { interactive = true } = {}) {
    const existing = this.documentTabs.find(t => t.path === filePath);
    if (existing) {
      this.selectTab(existing.id);
      return existing;
    }
    try {
      const isBinary = this.config.readEncoding === "base64" || this._isBinaryFile(filePath);
      const { text: content, format } = isBinary ? { text: await this.readDocumentFile(filePath, "base64") } : await this.readTextDocument(filePath);
      if (typeof content !== "string") throw contractError("DOCUMENT_READ_FAILED", "The document reader returned invalid content");
      
      const isRich = [".md", ".mdx", ".html", ".htm"].includes(path.extname(filePath).toLowerCase());
      const tab = {
        id: `doc-${crypto.randomUUID()}`,
        path: filePath,
        title: path.basename(filePath) || filePath,
        content,
        originalContent: content,
        mode: isRich ? "wysiwyg" : "code",
        dirty: false,
        ...(format ? { textFormat: format, diskFormat: format } : {}),
      };
      this.documentTabs.push(tab);
      this.selectTab(tab.id);
      this.scheduleSaveTabsState();
      return tab;
    } catch (err) {
      // A folder handed to a document app (launch with a folder path, Open With on a folder): open the files in it
      // this app reads instead of an "EISDIR" read error (showcase a6, 2026-12-10: Photos on a pictures folder)
      if (await this._isDirectoryPath(filePath)) return this.loadFolder(filePath, { interactive });
      this.log.error("loadFile failed:", err);
      if (!interactive) throw contractError("DOCUMENT_READ_FAILED", "The document could not be read");
      await this._alert(this.t("Could not read file: ") + err.message);
    }
  }

  async _isDirectoryPath(filePath) {
    try { return Boolean((await this.rpc("FileManagerRpc.getFileMetadata", { filePath }))?.isDirectory); } catch { return false; }
  }

  /** Opens the files of a folder this app reads (its supportedExtensions), in name order, as tabs; the first is shown. */
  async loadFolder(folderPath, { interactive = true, limit = 12 } = {}) {
    const exts = (this.config.supportedExtensions || []).map(e => String(e).toLowerCase());
    let files = [];
    try {
      const listed = await this.rpc("FileManagerRpc.listDirectory", { directoryPath: folderPath });
      files = (listed?.files || [])
        .filter(f => !f.isDir && (!exts.length || exts.includes(path.extname(f.name).toLowerCase())))
        .sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }))
        .slice(0, limit);
    } catch (err) {
      this.log.error("loadFolder failed:", err);
    }
    if (!files.length) {
      const message = this.t("This folder has no files this app can open: ") + (path.basename(folderPath) || folderPath);
      if (!interactive) throw contractError("DOCUMENT_READ_FAILED", message);
      await this._alert(message);
      return null;
    }
    const tabs = [];
    for (const f of files) {
      const tab = await this.loadFile(f.path || path.join(folderPath, f.name), { interactive: false }).catch(err => { this.log.warn("loadFolder: a file could not be read", { file: f.name, error: err?.message }); return null; });
      if (tab) tabs.push(tab);
    }
    if (tabs[0]) this.selectTab(tabs[0].id);
    return tabs[0] ?? null;
  }

  /**
   * A text file as { text, format }: format says how its bytes are encoded and how its lines end, so
   * a save writes both back (core/DocumentEncoding.js). A UTF-8 file costs one read.
   */
  async readTextDocument(filePath) { return normalizeLines(await this._readEncodedText(filePath)); }

  async _readEncodedText(filePath) {
    const text = await this.readDocumentFile(filePath, "utf8", { keepBom: true });
    if (typeof text !== "string") return { text, format: UTF8 };
    // A replacement character or a zero byte: it may not be UTF-8, so its own bytes decide.
    if (/[\uFFFD\0]/u.test(text)) return decodeDocument(base64ToBytes(await this.readDocumentFile(filePath, "base64")));
    return text.startsWith("\uFEFF") ? { text: text.slice(1), format: { encoding: "utf-8", bom: true } } : { text, format: UTF8 };
  }

  /** What the file service is given for this tab: text, or bytes for any other encoding. */
  documentPayload(tab, content) {
    if (this.config.readEncoding === "base64" || this._isBinaryFile(tab.path || "")) return { content, encoding: "base64" };
    if (isPlainUtf8(tab.textFormat)) return { content: withFileLines(content, tab.textFormat), encoding: "utf8" };
    return { content: bytesToBase64(encodeDocument(content, tab.textFormat)), encoding: "base64" };
  }

  /** The text has a character this file's encoding cannot hold: ask whether to save it as UTF-8. */
  async offerUtf8(tab, error) {
    const go = await this.confirmDialog(this.t("“{name}” is saved as {encoding}, which has no place for these characters: {characters}. Save it as UTF-8 instead?",
      { name: tab.title, encoding: error.encoding, characters: error.characters.join(" ") }), { title: this.t("Save as UTF-8?"), confirmLabel: this.t("Save as UTF-8") });
    if (go) tab.textFormat = withLineEnding(UTF8, tab.textFormat);
    return go;
  }

  async readDocumentFile(filePath, encoding = "utf8", { keepBom = false } = {}) {
    try {
      const streamedContent = await readHttpFile(filePath, encoding, undefined, { keepBom });
      if (typeof streamedContent === "string") return streamedContent;
    } catch (error) {
      this.log?.warn?.("Local file stream unavailable; trying native bridge", error);
    }
    try {
      const nativeContent = await readNativeFile(filePath, encoding, undefined, { keepBom });
      if (typeof nativeContent === "string") return nativeContent;
    } catch (error) {
      this.log?.warn?.("Native file stream unavailable; falling back to RPC", error);
    }
    const result = await this.rpc("FileManagerRpc.readFile", { filePath, encoding });
    if (typeof result?.content !== "string") throw contractError("DOCUMENT_READ_FAILED", "The file service returned invalid content");
    return result.content;
  }

  _isBinaryFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return [".docx", ".xlsx", ".pptx", ".doc", ".xls", ".ppt", ".odt", ".ods", ".odp", ".png", ".jpg", ".jpeg", ".webp"].includes(ext);
  }

  _renderTabStrip() {
    if (!this.config.documentMode) return;
    const display = this.documentTabs.map(t => {
      const ext = path.extname(t.path || "").toLowerCase();
      const isRich = [".md", ".mdx", ".html", ".htm"].includes(ext);
      return {
        id:    t.id,
        title: t.title,
        dirty: t.dirty,
        pinned: t.pinned === true,
        icon:  isRich ? "file-earmark-richtext" : (this.config.defaultTabIcon || "file-earmark")
      };
    });
    this.setTabs(display, this.activeTabId);
    
    const t = this.currentTab;
    const baseTitle = this.t(this.config.title || "Editor");
    this.setWindowTitle(t ? `${t.title}${t.dirty ? " ●" : ""} — ${baseTitle}` : baseTitle);
    this.unsavedWorkChanged();
  }

  async onTabRenameRequested(tabId, currentTitle) {
    if (!this.config.documentMode) return;
    const tab = this.documentTabs.find(t => t.id === tabId);
    if (!tab) return;
    const newTitle = await this.promptDialog(this.t("Rename Tab:"), { title:this.t("Rename Tab"), defaultValue:currentTitle });

    if (newTitle !== null) {
      const trimmed = newTitle.trim();
      tab.title = trimmed || this.t(this.config.defaultTabTitle || "Untitled");
      this._renderTabStrip();
      this.scheduleSaveTabsState();
    }
  }

  /** Copies what is on screen into its tab. An app whose serializeEditorState is async gets a
   * promise back; the tab keeps its previous content until there is new text to hold. */
  flushActiveEditorToTab() {
    try {
      const captured = this._captureActiveEditor();
      return typeof captured?.then === "function" ? captured.catch((e) => this.log.error("flushActiveEditorToTab failed:", e)) : captured;
    } catch (e) {
      this.log.error("flushActiveEditorToTab failed:", e);
    }
  }

  /** The same, but an editor that cannot give its content throws (a save must not write older text). */
  _captureActiveEditor() {
    const tab = this.documentTabs.find(t => t.id === this.activeTabId);
    if (!tab || typeof this.serializeEditorState !== "function") return;
    const keep = (content) => { if (typeof content === "string") tab.content = content; };
    const content = this.serializeEditorState(tab);
    if (typeof content?.then === "function") return content.then(keep);
    keep(content);
  }

  /** Shows the active tab's content. `editorReady` settles when it is on screen. */
  mountEditor() {
    const tab = this.currentTab;
    if (!tab) return;
    try {
      if (typeof this._mountEditor === "function") {
        this.editorReady = Promise.resolve(this._mountEditor(tab)).catch((e) => this.log.error("_mountEditor failed:", e));
      }
    } catch (e) {
      this.log.error("_mountEditor failed:", e);
    }
    return this.editorReady;
  }

  markActiveTabDirty(dirty) {
    const tab = this.currentTab;
    if (tab) tab.changes = (tab.changes || 0) + 1;   // DocumentQuestion.js, for apps whose work is not in `content`
    if (tab && dirty) this.keepDraft(tab);
    if (!tab || tab.dirty === dirty) return;
    tab.dirty = dirty;
    this._renderTabStrip();
    this.scheduleSaveTabsState();
  }

  scheduleSaveTabsState() {
    if (!this.config.localStorageKey) return;
    clearTimeout(this._saveStateTimer);
    this._saveStateTimer = setTimeout(() => this.persistTabsState(), 2000);
  }

  persistTabsState() {
    if (!this.config.localStorageKey) return;
    try {
      // A tab with a file is read from it again. The page's small storage takes the text of unsaved
      // ones only up to a limit: beyond it no tab at all would be remembered. The rest is in their drafts.
      let room = 1_000_000;
      const kept = this.documentTabs.filter((t) => {
        if (!t.path && this._givenUp?.has(t.id)) return false;
        const size = t.path ? 0 : String(t.content || "").length + String(t.originalContent || "").length;
        if (size > room) return false;
        room -= size;
        return true;
      });
      const activeIdx = kept.findIndex(t => t.id === this.activeTabId);
      const state = {
        activeIndex: Math.max(0, activeIdx),
        tabs: kept.map(t => ({
          id: t.id,
          path: t.path,
          title: t.title,
          ...(t.path ? {} : { content: t.content, originalContent: t.originalContent }),
          // A mode the app fell back to (rich text that could not show the file) is not remembered as chosen.
          mode: t.modeFallbackFrom || t.mode,
          dirty: t.dirty,
          // Its unsaved text is a draft's to bring back, not this list's.
          ...(t.dirty && this._drafts && !this._draftWarningShown ? { drafted: true } : {})
        }))
      };
      localStorage.setItem(this.config.localStorageKey, JSON.stringify(state));
    } catch (e) {
      this.log.warn("could not persist state:", e);
    }
  }

  /** One entry of the saved list as a tab; null when its file can't be read and nothing unsaved is known. */
  async _savedTab(t) {
    // 0.3.0 kept the unsaved text of a file's tab in the list too; now it is a draft.
    const unsaved = this.config.crashDrafts && t.path && t.dirty && typeof t.content === "string" ? t : null;
    const own = (path = null) => ({
      id: `doc-${crypto.randomUUID()}`, restoredFrom: t.id, path, title: t.title || this.t(this.config.defaultTabTitle || "Untitled"),
      content: t.content || "", originalContent: t.originalContent || "", mode: t.mode || "code", dirty: t.dirty || false,
    });
    if (!t.path) return own();
    try {
      const isBinary = this.config.readEncoding === "base64" || this._isBinaryFile(t.path);
      const { text: content, format } = isBinary ? { text: await this.readDocumentFile(t.path, "base64") } : await this.readTextDocument(t.path);
      const formats = format ? { textFormat: format, diskFormat: format } : {};
      if (unsaved && unsaved.content !== content) {
        // The stamp of the text the changes were made to: a save asks when the file is another one now.
        const base = unsaved.originalContent ?? "";
        const lines = (text) => (format?.eol ? text.replace(/\r\n?/gu, "\n") : text);   // 0.3.0 kept the file's own line endings
        return { ...own(t.path), content: lines(unsaved.content), originalContent: lines(base), ...formats,
          ...(lines(base) === content ? {} : { stamp: { sha256: await sha256Of(new TextEncoder().encode(base)) } }) };
      }
      return { id: `doc-${crypto.randomUUID()}`, path: t.path, title: t.title, content, originalContent: content, mode: t.mode || "code", dirty: false, ...formats };
    } catch { return unsaved ? own() : null; }
  }

  /** Unsaved text in the saved list that no draft holds: from 0.3.0, or when a draft could not be stored. */
  _unsavedInSavedTabs() {
    if (!this.config.localStorageKey || !this.config.crashDrafts) return [];
    try {
      const { tabs } = JSON.parse(localStorage.getItem(this.config.localStorageKey)) || {};
      return Array.isArray(tabs) ? tabs.filter((t) => t?.dirty && !t.drafted && typeof t.content === "string" && t.content !== (t.originalContent || "")) : [];
    } catch { return []; }
  }

  /** Puts them behind the file this window was opened with, before the list is written again. */
  async _bringBackSavedTabs(entries) {
    for (const entry of entries) {
      const tab = await this._savedTab(entry);
      if (!tab?.dirty) continue;
      const open = tab.path && this.documentTabs.find((other) => other.path === tab.path && !other.dirty);
      if (!open) { this.documentTabs.push(tab); continue; }
      const { id, ...unsaved } = tab;
      Object.assign(open, unsaved);
      if (open.id === this.activeTabId) await this.mountEditor();
    }
    if (entries.length) { this._renderTabStrip(); this.scheduleSaveTabsState(); }
  }

  async restoreTabsState() {
    if (!this.config.localStorageKey) {
      this.newUntitledTab();
      return;
    }
    try {
      const raw = localStorage.getItem(this.config.localStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.tabs) && parsed.tabs.length > 0) {
          const loaded = (await Promise.all(parsed.tabs.map((t) => this._savedTab(t)))).filter(Boolean);

          if (loaded.length > 0) {
            this.documentTabs = loaded;
            const idx = Math.max(0, Math.min(parsed.activeIndex || 0, loaded.length - 1));
            this.activeTabId = this.documentTabs[idx].id;
            this._renderTabStrip();
            this.mountEditor();
            return;
          }
        }
      }
    } catch (e) {
      this.log.error("state restore failed:", e);
    }
    this.newUntitledTab();
  }

  async saveActiveFile() {
    const tab = this.currentTab;
    if (!tab) return;
    this.flushActiveEditorToTab();
    if (!tab.path) {
      return this.saveActiveFileAs();
    }
    return this.saveFile(tab);
  }

  /**
   * Saves one tab the way the person would: it is shown first, so its own editor is mounted, then
   * the app's own Save runs. True only when the tab is clean afterwards; on anything else that tab
   * stays in front with its content.
   */
  async saveTab(tab) {
    const previousId = this.activeTabId;
    if (previousId !== tab.id) this.selectTab(tab.id);
    await this.editorReady;
    if (this.currentTab !== tab) return false;
    const result = await this.saveActiveFile();
    const refused = result === false || result === null || result?.saved === false || result?.cancelled === true;
    if (refused || tab.dirty || !this.documentTabs.includes(tab)) return false;
    if (previousId !== tab.id && this.documentTabs.some((entry) => entry.id === previousId)) this.selectTab(previousId);
    return true;
  }

  async saveActiveFileAs() {
    const tab = this.currentTab;
    if (!tab) return;
    this.flushActiveEditorToTab();

    const selectedPath = await this.showFileSelectorDialog("save-file", this.config.supportedExtensions || [], tab.path ? {} : { suggestedName: tab.title });
    if (!selectedPath) return;
    if (this.currentTab !== tab) {
      throw Object.assign(new Error("Active document changed while choosing a save destination"), { code: "STALE_TARGET" });
    }

    const previous = { path: tab.path, title: tab.title };
    tab.path = selectedPath;
    tab.title = path.basename(selectedPath);
    this._renderTabStrip();
    let saved = false;
    try {
      saved = await this.saveFile(tab);
      return saved;
    } finally {
      if (saved !== true && tab.path === selectedPath) {
        Object.assign(tab, previous);
        this._renderTabStrip();
      }
    }
  }

  /** Writes a tab to its path. True only when the file holds the tab's content; otherwise the tab
   * keeps its content and stays unsaved, and `lastSaveProblem` says why in the person's language. */
  async saveFile(tab, { notifyOnError = true } = {}) {
    this.lastSaveProblem = null;
    this.lastSaveError = null;
    try {
      await this._captureActiveEditor();
      if (typeof tab.content !== "string") throw contractError("DOCUMENT_CONTENT_MISSING", "The document has no content to write");
      const content = tab.content;
      await this.writeDocumentFile(tab, content);
      // What was typed while the file was being written is newer than the file. (An async
      // serializer is not asked again: its output need not repeat byte for byte.)
      if (tab.id === this.activeTabId && typeof this.serializeEditorState === "function") {
        const now = this.serializeEditorState(tab);
        if (typeof now === "string") tab.content = now;
        else now?.catch?.(() => {});
      }
      tab.originalContent = content;
      tab.diskFormat = tab.textFormat;
      tab.dirty = tab.content !== content;
      this._renderTabStrip();
      this.scheduleSaveTabsState();
      return true;
    } catch (err) {
      this.log.error("saveFile failed:", err);
      this.lastSaveError = err;
      if (err?.code === "ENCODING_CANNOT_HOLD" && notifyOnError) {
        return (await this.offerUtf8(tab, err)) ? this.saveFile(tab, { notifyOnError }) : false;
      }
      this.lastSaveProblem = this.unsavedGuard.problemText(tab.title, err);
      if (notifyOnError) await this._alert(this.lastSaveProblem);
      return false;
    }
  }

  /** The write itself. The file service replaces the file whole, so a failed write leaves the old one. */
  async writeDocumentFile(tab, content) {
    await this.rpc("FileManagerRpc.writeFile", { filePath: tab.path, ...this.documentPayload(tab, content) });
  }

  async openFileSelector() {
    const p = await this.showFileSelectorDialog("open-file", this.config.supportedExtensions || []);
    if (p) await this.loadFile(p);
  }

  /**
   * Where the file picker opens when no file is open (user-home-persistence.md, User folders U6): the folder named by
   * config.defaultFolder ("documents", "pictures", "music", "videos", "downloads") from the shared resolver
   * (FileManagerRpc.getUserDirectories), so a renamed folder is followed; home when the app names none or it is unknown.
   */
  async defaultPickerFolder() {
    const key = this.config.defaultFolder;
    if (!key || typeof this.rpc !== "function") return "~";
    const dirs = await this.rpc("FileManagerRpc.getUserDirectories", {}).catch(() => null);
    const folder = dirs?.[key];
    return typeof folder === "string" && folder.startsWith("/") ? folder : "~";
  }

  /** The system file picker. For "save-file": `suggestedName` fills the name in, `defaultExtension` is
   * added to a name typed without an ending, and the picker asks before an existing file is replaced
   * (`askReplace: false` for an app that asks it itself). `filterGroups` replaces the app's type list. */
  async showFileSelectorDialog(mode, filters = [], { suggestedName, defaultExtension = this.config.defaultExtension, askReplace, filterGroups, title } = {}) {
    // Beside the document in front: its name is offered again when saving, only its folder when opening.
    // The folder always ends in "/": the picker takes a path with a dot for a file, one without for a folder,
    // which is wrong for "notes", "Makefile" and a folder such as "notes.old".
    const shown = this.currentTab?.path;
    const startPath = (shown && shown.slice(0, shown.lastIndexOf("/") + 1)) || `${(await this.defaultPickerFolder()).replace(/\/+$/u, "")}/`;
    // The app's own file types are offered for its own documents only. For anything else it asks for (a picture to insert)
    // they would hide every file that fits.
    const types = this.config.supportedExtensions || [];
    const ownDocuments = !filters.length || (filters.length === types.length && filters.every((ending) => types.includes(ending)));
    if (!ownDocuments) filterGroups ||= [];
    if (shown && mode === "save-file") suggestedName ||= shown.slice(shown.lastIndexOf("/") + 1);
    return this.transients.open({
      component:"resource_picker",lane:"modal",
      source:{appId:this.config.appId,windowInstanceId:new URLSearchParams(location.search).get("windowInstanceId"),coordinateSpace:"window"},
      anchor:{x:0,y:0,width:0,height:0},placement:"center",
      behavior:{keyboard:"exclusive",dismissOnEscape:true,dismissOnOutsideClick:false,dismissOnFocusLoss:false},
      props:{kind:"file",mode,filters,filterGroups:this.config.fileFilters||[],filterLabel:this.config.fileFilterLabel,allowAllFiles:this.config.allowAllFiles!==false,defaultFilterIndex:this.config.defaultFileFilterIndex||0,multiSelect:Boolean(this.config.multiSelectOpen),path:startPath,title:title||(mode==="save-file"?this.t("Save file"):this.t("Open file")),...(filterGroups?{filterGroups}:{}),...(mode==="save-file"?{...(suggestedName?{suggestedName}:{}),...(defaultExtension?{defaultExtension}:{}),...(askReplace===false?{askReplace}:{})}:{})}
    }).then(handle=>handle.closed).then(result=>{
      if(result?.action!=="confirm"){if(mode==="save-file")this.unsavedGuard?.dialogClosed(result);return null;}
      return this.config.multiSelectOpen ? (result.payload?.paths||[]) : (result.payload?.path||null);
    });
  }

  /** Answers "save" or "discard" when that button was pressed; anything else means keep the work. */
  _showUnsavedDialog(title, message, saveLabel, discardLabel, { items = [] } = {}) {
    return this.showDialog("choice", message, { title, isDestructive: true, humanOnly: true, ...(items.length ? { items } : {}), actions: [
      { id: "cancel", value: "cancel", label: this.t("Cancel") },
      { id: "discard", value: "discard", label: discardLabel, tone: "danger" },
      { id: "save", value: "save", label: saveLabel, primary: true }
    ] });
  }

  /** May this window close? Asks when something is unsaved. */
  handleAppRequestClose() { return this.unsavedGuard.confirmClose(); }

  async _alert(msg) {
    await this.alertDialog(msg);
  }

  /**
   * _printPreview — triggers the native WebKitGTK print dialog.
   * Clones contentEl HTML into a temporary hidden iframe, injects
   * optional printCSS (a <style> string), then calls print() on it.
   * The iframe is removed immediately after the dialog closes.
   *
   * @param {HTMLElement} contentEl  Element whose innerHTML to print.
   * @param {string}      [printCSS] Additional CSS rules scoped to print.
   */
  _printPreview(contentEl, printCSS = "") {
    const iframe = document.createElement("iframe");
    Object.assign(iframe.style, {
      position: "fixed", inset: "0", width: "0", height: "0",
      border: "none", visibility: "hidden"
    });
    document.body.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow.document;
    doc.open();
    doc.write(`<!DOCTYPE html><html><head><meta charset="utf-8">
      <style>
        body { margin: 16mm; font-family: sans-serif; font-size: 12pt; color: #000; background: #fff; }
        @media print { body { margin: 10mm; } }
        ${/* html-ok: the app's own print style sheet */ printCSS}
      </style>
    </head><body>${contentEl ? contentEl.innerHTML : ""}</body></html>`);
    doc.close();

    // A page without pictures is loaded by now and tells nobody again; one with pictures prints when they are there.
    const print = async () => {
      await doc.fonts?.ready;   // text printed before its font is there gets another one, and other line breaks
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      } finally {
        window.addEventListener("focus", () => iframe.remove(), { once: true });
        // Fallback: remove after 60 s in case focus event does not fire
        setTimeout(() => iframe.remove(), 60000);
      }
    };
    // print() stops this page until the print window is closed: whoever asked for it gets the answer first.
    const later = () => setTimeout(print, PRINT_AFTER_ANSWER_MS);
    if (doc.readyState === "complete") later(); else iframe.contentWindow.addEventListener("load", later, { once: true });
  }

  _base64ToArrayBuffer(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }

  _arrayBufferToBase64(buffer) {
    const chunks = [];
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0xffff;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
    }
    return btoa(chunks.join(""));
  }


}
