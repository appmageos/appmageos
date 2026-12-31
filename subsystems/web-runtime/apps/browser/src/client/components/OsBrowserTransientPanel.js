import { FormResubmissionPanel } from "./panels/FormResubmissionPanel.js";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { OmniboxPanel } from "./panels/OmniboxPanel.js";
import { FindPanel } from "./panels/FindPanel.js";
import { DownloadsPanel } from "./panels/DownloadsPanel.js";
import { SiteInfoPanel } from "./panels/SiteInfoPanel.js";
import { ClearDataPanel } from "./panels/ClearDataPanel.js";
import { SiteSettingsPanel } from "./panels/SiteSettingsPanel.js";
import { LoginDecisionPanel } from "./panels/LoginDecisionPanel.js";
import { PermissionPanel } from "./panels/PermissionPanel.js";
import { ScriptDialogPanel } from "./panels/ScriptDialogPanel.js";
import { AuthPanel } from "./panels/AuthPanel.js";
import { SettingsPanel } from "./panels/SettingsPanel.js";
import { HistoryPanel } from "./panels/HistoryPanel.js";
import { BookmarksManagerPanel } from "./panels/BookmarksManagerPanel.js";

/**
 * Cached renderer for browser-owned UI that must sit above the page WebView.
 * This class itself only owns the shared shell: activation lifecycle,
 * placement/sizing, and the interact()/finish() RPC bridge every panel kind
 * needs. Each panel *kind*'s actual rendering is its own class under
 * ./panels/ (previously ~9 unrelated render bodies + their own private
 * state all lived directly on this one class -- the same "multiple
 * responsibilities in one class" problem flagged on OsBrowserApp,
 * confirmed live 2026-08-26 as worth fixing here too: "clean separation is
 * a one off price for better maintainability").
 */
export class OsBrowserTransientPanel extends DesktopComponentBase {
  static styles = `
    .obtp {
      position: fixed;
      z-index: var(--os-z-overlay, 1070);
      min-inline-size: 280px;
      max-inline-size: min(560px, calc(100vw - 16px));
      max-block-size: min(75vh, 640px);
      overflow-y: auto;
      padding: 12px;
      border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.12)) !important;
      border-radius: var(--os-radius-lg, 20px);
      background: var(--os-surface-overlay, rgba(18, 20, 28, 0.96)) !important;
      backdrop-filter: var(--os-surface-overlay-blur, blur(24px)) saturate(140%);
      -webkit-backdrop-filter: var(--os-surface-overlay-blur, blur(24px)) saturate(140%);
      color: var(--os-text-primary, #ffffff);
      box-shadow: var(--os-shadow-lg, 0 24px 64px rgba(0,0,0,0.55));
      font-family: var(--os-font-ui, inherit);
      box-sizing: border-box;
      scrollbar-width: thin;
      animation: obtpIn var(--os-motion-duration-fast, var(--os-motion-duration-fast)) var(--os-motion-easing-standard, cubic-bezier(0.16, 1, 0.3, 1));
    }

    [data-bs-theme="light"] .obtp {
      background: var(--os-surface-overlay, rgba(255, 255, 255, 0.96)) !important;
      border-color: var(--os-border-color, rgba(0, 0, 0, 0.12)) !important;
      color: var(--os-text-primary, #0f172a);
      box-shadow: var(--os-shadow-lg, 0 24px 64px rgba(0, 0, 0, 0.18));
    }

    @keyframes obtpIn {
      from { opacity: 0; transform: scale(0.97) translateY(-4px); }
      to { opacity: 1; transform: scale(1) translateY(0); }
    }

    .obtp[hidden], .obtp [hidden] { display: none !important; }

    .obtp-scrim {
      position: fixed;
      inset: 0;
      z-index: calc(var(--os-z-overlay, 1070) - 1);
      background: color-mix(in srgb, var(--os-scrim-color) 45%, transparent);
      backdrop-filter: blur(4px);
      -webkit-backdrop-filter: blur(4px);
      animation: obtpFadeIn var(--os-motion-duration-fast, var(--os-motion-duration-fast)) var(--os-motion-easing-standard);
    }

    @keyframes obtpFadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    /* Common Card Rows */
    .obtp-row {
      display: flex;
      align-items: center;
      gap: 10px;
      inline-size: 100%;
      min-block-size: 36px;
      padding: 6px 10px;
      border: 0;
      border-radius: var(--os-radius-sm, 8px);
      background: transparent;
      color: inherit;
      text-align: start;
      box-sizing: border-box;
      transition: background var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard));
    }

    button.obtp-row:hover, button.obtp-row:focus-visible {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      outline: none;
    }

    button.obtp-row[data-selected="true"] {
      background: var(--os-active-bg, rgba(99, 102, 241, 0.2));
      color: var(--os-text-primary, #ffffff);
    }

    .obtp-row-main {
      flex: 1 1 auto;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: var(--os-text-sm, 13px);
      font-weight: var(--os-weight-medium, 500);
      color: var(--os-text-primary);
    }

    .obtp-row-hint {
      color: var(--os-text-muted, #94a3b8);
      font-size: var(--os-text-xs, 11.5px);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .obtp-toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      inline-size: 100%;
      box-sizing: border-box;
    }

    /* Inputs & Selects */
    .obtp-input {
      min-inline-size: 200px;
      block-size: 34px;
      padding: 6px 12px;
      border: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.14));
      border-radius: var(--os-radius-sm, 8px);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
      color: var(--os-text-primary, inherit);
      font-size: var(--os-text-sm, 13px);
      font-family: inherit;
      outline: none;
      box-sizing: border-box;
      transition: border-color var(--os-t-fast), box-shadow var(--os-t-fast);
    }

    [data-bs-theme="light"] .obtp-input {
      background: var(--os-surface-2, rgba(0, 0, 0, 0.04));
      border-color: var(--os-border-color, rgba(0, 0, 0, 0.14));
      color: var(--os-text-primary);
    }

    .obtp-input:focus {
      border-color: var(--os-accent, #6366f1);
      box-shadow: var(--os-focus-ring, 0 0 0 2px rgba(99, 102, 241, 0.35));
    }

    .obtp-select {
      margin-inline-start: auto;
      block-size: 32px;
      padding: 4px 10px;
      border: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.14));
      border-radius: var(--os-radius-sm, 8px);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
      color: var(--os-text-primary, inherit);
      font-size: var(--os-text-sm, 12.5px);
      font-family: inherit;
      outline: none;
      cursor: pointer;
      box-sizing: border-box;
      transition: border-color var(--os-t-fast), box-shadow var(--os-t-fast);
    }

    [data-bs-theme="light"] .obtp-select {
      background: var(--os-surface-2, rgba(0, 0, 0, 0.04));
      border-color: var(--os-border-color, rgba(0, 0, 0, 0.14));
      color: var(--os-text-primary);
    }

    .obtp-select:focus {
      border-color: var(--os-accent, #6366f1);
      box-shadow: var(--os-focus-ring, 0 0 0 2px rgba(99, 102, 241, 0.35));
    }

    /* Buttons */
    .obtp-btn {
      min-inline-size: 32px;
      block-size: 32px;
      padding: var(--os-btn-pad-sm, 0.25rem 0.75rem);
      border: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.14));
      border-radius: var(--os-radius-sm, 8px);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.08));
      color: var(--os-text-primary, inherit);
      font-size: var(--os-text-sm, 12.5px);
      font-weight: var(--os-weight-medium, 500);
      font-family: inherit;
      white-space: nowrap;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      box-sizing: border-box;
      transition: background var(--os-t-fast), color var(--os-t-fast), border-color var(--os-t-fast), transform var(--os-t-fast);
      outline: none;
    }

    [data-bs-theme="light"] .obtp-btn {
      background: var(--os-surface-2, rgba(0, 0, 0, 0.05));
      border-color: var(--os-border-color, rgba(0, 0, 0, 0.12));
      color: var(--os-text-primary);
    }

    .obtp-btn:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.16));
      color: var(--os-text-primary);
      transform: var(--os-lift-sm, translateY(-1px));
    }

    [data-bs-theme="light"] .obtp-btn:hover {
      background: color-mix(in srgb, var(--os-scrim-color) 9%, transparent);
    }

    .obtp-btn:focus-visible {
      box-shadow: var(--os-focus-ring, 0 0 0 2px rgba(99, 102, 241, 0.45));
    }

    .obtp-btn[aria-pressed="true"], .obtp-btn[data-selected="true"] {
      background: var(--os-accent, #6366f1) !important;
      color: var(--os-on-color) !important;
      border-color: var(--os-accent, #6366f1) !important;
      font-weight: var(--os-weight-semibold, 600);
      box-shadow: var(--os-shadow-sm, 0 2px 8px rgba(99, 102, 241, 0.35));
    }

    .obtp-title {
      font-size: var(--os-text-md, 15px);
      font-weight: var(--os-weight-semibold, 600);
      color: var(--os-text-primary);
      margin-block-end: 10px;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    /* Saved-login bubbles (LoginDecisionPanel). Theme tokens only. */
    .obtp:is([data-kind="login-decision"], [data-kind="resubmit"]) {
      padding: 0;
      overflow: visible;
      max-block-size: none;
      min-inline-size: 0;
      border-radius: var(--os-radius-lg, 16px);
      transform-origin: var(--obtp-caret-inline, 24px) 0;
    }
    :is([dir="rtl"], :dir(rtl)) .obtp:is([data-kind="login-decision"], [data-kind="resubmit"]) { transform-origin: calc(100% - var(--obtp-caret-inline, 24px)) 0; }
    .obtp:is([data-kind="login-decision"], [data-kind="resubmit"])[data-caret="up"]::before {
      content: "";
      position: absolute;
      inset-block-start: -7px;
      inset-inline-start: calc(var(--obtp-caret-inline, 24px) - 7px);
      inline-size: 12px;
      block-size: 12px;
      background: var(--os-surface-overlay);
      border-block-start: var(--os-border-width, 1px) solid var(--os-border-color);
      border-inline-start: var(--os-border-width, 1px) solid var(--os-border-color);
      border-start-start-radius: 3px;
      transform: rotate(45deg);
      clip-path: polygon(0 0, 100% 0, 0 100%);
      pointer-events: none;
    }
    :is([dir="rtl"], :dir(rtl)) .obtp:is([data-kind="login-decision"], [data-kind="resubmit"])[data-caret="up"]::before { transform: rotate(-45deg); clip-path: polygon(100% 0, 0 0, 100% 100%); }
    .obtp-login {
      display: flex;
      flex-direction: column;
      inline-size: min(360px, calc(100vw - 24px));
      padding: var(--os-space-4, 16px);
      gap: var(--os-space-3, 12px);
      box-sizing: border-box;
      outline: none;
    }
    .obtp-login-head { display: flex; align-items: center; gap: var(--os-space-3, 12px); min-inline-size: 0; }
    .obtp-login-heading { display: flex; flex-direction: column; gap: 2px; flex: 1 1 auto; min-inline-size: 0; }
    .obtp-login .obtp-login-title {
      margin: 0;
      font-size: var(--os-text-md, 15px);
      font-weight: var(--os-weight-semibold, 600);
      line-height: 1.3;
      overflow-wrap: anywhere;
    }
    .obtp-login-origin, .obtp-login-hint {
      margin: 0;
      color: var(--os-text-secondary);
      font-size: var(--os-text-xs, 12px);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .obtp-login-tile, .obtp-login-avatar {
      display: inline-grid;
      place-items: center;
      flex: none;
      inline-size: 36px;
      block-size: 36px;
      border-radius: var(--os-radius-md, 10px);
      background: var(--os-surface-2);
      border: var(--os-border-width, 1px) solid var(--os-border-color);
      color: var(--os-text-primary);
      font-size: var(--os-text-base, 14px);
      font-weight: var(--os-weight-semibold, 600);
      overflow: hidden;
      box-sizing: border-box;
    }
    .obtp-login-tile svg, .obtp-login-avatar svg { inline-size: 18px; block-size: 18px; }
    .obtp-login-favicon { inline-size: 20px; block-size: 20px; object-fit: contain; }
    .obtp-login-tile-accent { background: var(--os-active-bg); color: var(--os-accent); border-color: transparent; }
    .obtp-login-tile-warn { background: color-mix(in srgb, var(--os-warning) 18%, transparent); color: var(--os-warning); border-color: transparent; }
    .obtp-login-avatar { inline-size: 32px; block-size: 32px; border-radius: var(--os-radius-pill, 999px); background: var(--os-active-bg); color: var(--os-accent); border-color: transparent; font-size: var(--os-text-sm, 13px); transition: transform var(--os-t-fast); }
    .obtp-login-close {
      display: inline-grid;
      place-items: center;
      flex: none;
      align-self: flex-start;
      inline-size: 28px;
      block-size: 28px;
      padding: 0;
      border: 0;
      border-radius: var(--os-radius-pill, 999px);
      background: transparent;
      color: var(--os-text-secondary);
      cursor: pointer;
      transition: background var(--os-t-fast), color var(--os-t-fast), transform var(--os-t-fast);
    }
    .obtp-login-close svg { inline-size: 16px; block-size: 16px; }
    .obtp-login-close:hover { background: var(--os-hover-bg); color: var(--os-text-primary); }
    .obtp-login-close:active { transform: scale(0.92); }
    .obtp-login-body { display: flex; flex-direction: column; gap: var(--os-space-2, 8px); min-inline-size: 0; max-block-size: min(56vh, 440px); overflow-y: auto; scrollbar-width: thin; }
    .obtp-login-body:empty { display: none; }
    .obtp-login-credential {
      display: flex;
      flex-direction: column;
      margin: 0;
      border: var(--os-border-width, 1px) solid var(--os-border-color);
      border-radius: var(--os-radius-md, 12px);
      background: var(--os-surface-2);
      overflow: hidden;
    }
    .obtp-login-field { display: flex; align-items: center; gap: var(--os-space-3, 12px); padding: 10px 12px; }
    .obtp-login-field + .obtp-login-field { border-block-start: var(--os-border-width, 1px) solid var(--os-border-color); }
    .obtp-login-icon { display: inline-flex; flex: none; color: var(--os-text-secondary); }
    .obtp-login-icon svg { inline-size: 16px; block-size: 16px; }
    .obtp-login-pair { display: flex; flex-direction: column; gap: 1px; min-inline-size: 0; }
    .obtp-login-label { color: var(--os-text-secondary); font-size: var(--os-text-xs, 11.5px); }
    .obtp-login-value { margin: 0; font-size: var(--os-text-sm, 13px); font-weight: var(--os-weight-medium, 500); overflow-wrap: anywhere; color: var(--os-text-primary); }
    .obtp-login-value.obtp-login-empty { color: var(--os-text-secondary); font-style: italic; }
    .obtp-login-mask bdi { letter-spacing: 0.18em; }
    .obtp-login-note { margin: 0; color: var(--os-text-secondary); font-size: var(--os-text-xs, 12px); line-height: 1.45; }
    .obtp-login-list, .obtp-login-rows { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
    .obtp-login-account {
      position: relative;
      display: flex;
      align-items: center;
      gap: var(--os-space-3, 12px);
      min-block-size: 48px;
      padding: 6px 10px;
      border-radius: var(--os-radius-md, 10px);
      transition: background var(--os-t-fast);
    }
    .obtp-login-account-text { display: flex; flex-direction: column; gap: 1px; flex: 1 1 auto; min-inline-size: 0; }
    .obtp-login-username, .obtp-login-pick {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: var(--os-text-sm, 13px);
      font-weight: var(--os-weight-medium, 500);
      color: var(--os-text-primary);
    }
    .obtp-login-pick {
      padding: 0;
      border: 0;
      background: transparent;
      font-family: inherit;
      text-align: start;
      cursor: pointer;
      outline: none;
    }
    /* The whole row is the option's hit target. */
    .obtp-login-pick::after { content: ""; position: absolute; inset: 0; border-radius: inherit; }
    .obtp-login-option { cursor: pointer; }
    .obtp-login-option:hover, .obtp-login-entry > .obtp-login-account:hover { background: var(--os-hover-bg); }
    .obtp-login-option:hover .obtp-login-avatar { transform: scale(1.06); }
    .obtp-login-option:active { background: var(--os-active-bg); }
    .obtp-login-option:has(.obtp-login-pick:focus-visible) { background: var(--os-hover-bg); box-shadow: inset 0 0 0 2px var(--os-accent); }
    .obtp-login-meta { color: var(--os-text-secondary); font-size: var(--os-text-xs, 11.5px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .obtp-login-chevron { display: inline-flex; flex: none; color: var(--os-text-secondary); opacity: 0; transform: translateX(-4px); transition: opacity var(--os-t-fast), transform var(--os-t-fast); }
    .obtp-login-chevron svg { inline-size: 16px; block-size: 16px; }
    :is([dir="rtl"], :dir(rtl)) .obtp-login-chevron svg { transform: scaleX(-1); }
    .obtp-login-option:hover .obtp-login-chevron, .obtp-login-option:has(:focus-visible) .obtp-login-chevron,
    .obtp-login-use:hover .obtp-login-chevron, .obtp-login-use:focus-visible .obtp-login-chevron { opacity: 1; transform: none; }
    .obtp-login-group { display: flex; flex-direction: column; gap: 2px; }
    .obtp-login-group + .obtp-login-group { padding-block-start: var(--os-space-2, 8px); border-block-start: var(--os-border-width, 1px) solid var(--os-border-color); }
    .obtp-login-site {
      display: flex;
      align-items: center;
      gap: var(--os-space-2, 8px);
      margin: 0;
      padding: 4px 10px;
      font-size: var(--os-text-xs, 12px);
      font-weight: var(--os-weight-semibold, 600);
      color: var(--os-text-secondary);
      overflow: hidden;
    }
    .obtp-login-site bdi { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .obtp-login-site .obtp-login-tile { inline-size: 22px; block-size: 22px; border-radius: var(--os-radius-xs, 6px); font-size: var(--os-text-2xs, 10.5px); }
    .obtp-login-section-title { margin: 0; padding: 4px 10px; font-size: var(--os-text-xs, 12px); font-weight: var(--os-weight-semibold, 600); color: var(--os-text-secondary); }
    .obtp-login-empty-state { display: flex; flex-direction: column; align-items: center; gap: var(--os-space-2, 8px); padding: var(--os-space-5, 20px) var(--os-space-3, 12px); color: var(--os-text-secondary); text-align: center; font-size: var(--os-text-sm, 13px); }
    .obtp-login-empty-state p { margin: 0; }
    .obtp-login-empty-state svg { inline-size: 28px; block-size: 28px; }
    .obtp-login-assistant, .obtp-login-assistant-none { margin: 0 0 4px; margin-inline-start: 54px; font-size: var(--os-text-xs, 12px); color: var(--os-text-secondary); }
    .obtp-login-assistant-none { display: flex; align-items: center; gap: 6px; }
    .obtp-login-assistant-none svg, .obtp-login-assistant-summary svg { inline-size: 14px; block-size: 14px; flex: none; }
    .obtp-login-assistant-summary {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      margin-inline-start: -8px;
      border-radius: var(--os-radius-pill, 999px);
      list-style: none;
      cursor: pointer;
      transition: background var(--os-t-fast), color var(--os-t-fast);
      outline: none;
    }
    .obtp-login-assistant-summary::-webkit-details-marker { display: none; }
    .obtp-login-disclosure { display: inline-flex; transition: transform var(--os-t-fast); }
    .obtp-login-disclosure svg { inline-size: 14px; block-size: 14px; }
    .obtp-login-assistant[open] > .obtp-login-assistant-summary .obtp-login-disclosure { transform: rotate(180deg); }
    .obtp-login-assistant-summary:hover { background: var(--os-hover-bg); color: var(--os-text-primary); }
    .obtp-login-assistant-summary:focus-visible { box-shadow: var(--os-focus-ring); color: var(--os-text-primary); }
    .obtp-login-count { min-inline-size: 18px; padding: 0 5px; border-radius: var(--os-radius-pill, 999px); background: var(--os-surface-3, var(--os-surface-2)); color: var(--os-text-primary); font-size: var(--os-text-2xs, 10.5px); text-align: center; box-sizing: border-box; }
    .obtp-login-assistant-list { display: flex; flex-direction: column; gap: 2px; margin: 4px 0 0; padding: 0; list-style: none; animation: obtpFadeIn var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .obtp-login-use {
      display: flex;
      align-items: center;
      gap: var(--os-space-2, 8px);
      inline-size: 100%;
      padding: 5px 8px;
      border: 0;
      border-radius: var(--os-radius-sm, 8px);
      background: transparent;
      color: var(--os-text-primary);
      font-family: inherit;
      font-size: var(--os-text-xs, 12px);
      text-align: start;
      cursor: pointer;
      outline: none;
      transition: background var(--os-t-fast);
    }
    .obtp-login-use:hover { background: var(--os-hover-bg); }
    .obtp-login-use:active { background: var(--os-active-bg); }
    .obtp-login-use:focus-visible { box-shadow: inset 0 0 0 2px var(--os-accent); }
    .obtp-login-use-time { flex: 1 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .obtp-login-outcome { padding: 1px 8px; border-radius: var(--os-radius-pill, 999px); background: var(--os-surface-2); color: var(--os-text-primary); font-size: var(--os-text-2xs, 10.5px); font-weight: var(--os-weight-medium, 500); }
    .obtp-login-outcome[data-outcome="filled"] { background: color-mix(in srgb, var(--os-success) 18%, transparent); }
    .obtp-login-outcome[data-outcome="failed"] { background: color-mix(in srgb, var(--os-danger) 18%, transparent); }
    .obtp-login-actions.obtp-actions { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: var(--os-space-2, 8px); padding: 0; }
    .obtp-login-actions-start, .obtp-login-actions-end { display: flex; flex-wrap: wrap; align-items: center; gap: var(--os-space-2, 8px); }
    .obtp-login-actions-end { margin-inline-start: auto; justify-content: flex-end; }
    .obtp-login-actions-start:empty { display: none; }
    .obtp-login .obtp-btn { block-size: 34px; padding: 0 16px; border-radius: var(--os-radius-sm, 8px); }
    .obtp-login .obtp-btn:active { transform: scale(0.97); }
    .obtp-login .obtp-btn:focus-visible, .obtp-login-close:focus-visible, .obtp-login-pick:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 2px; }
    .obtp-login .obtp-btn-primary, .obtp-login .obtp-btn-danger {
      background: var(--os-accent);
      border-color: var(--os-accent);
      color: var(--os-text-on-accent, var(--os-on-color));
      font-weight: var(--os-weight-semibold, 600);
      box-shadow: var(--os-shadow-sm);
    }
    .obtp-login .obtp-btn-danger { background: var(--os-danger); border-color: var(--os-danger); color: var(--os-on-color); }
    .obtp-login .obtp-btn-primary:hover, .obtp-login .obtp-btn-danger:hover { filter: brightness(1.08); color: var(--os-text-on-accent, var(--os-on-color)); }
    [data-bs-theme="light"] .obtp-login .obtp-btn-primary:hover { background: var(--os-accent); }
    [data-bs-theme="light"] .obtp-login .obtp-btn-danger:hover { background: var(--os-danger); }
    .obtp-login .obtp-btn-link, .obtp-login .obtp-btn-danger-ghost { border-color: transparent; background: transparent; color: var(--os-text-secondary); padding: 0 10px; }
    .obtp-login .obtp-btn-link:hover { background: var(--os-hover-bg); color: var(--os-text-primary); }
    .obtp-login .obtp-btn-danger-ghost { block-size: 30px; color: color-mix(in srgb, var(--os-danger) 70%, var(--os-text-primary)); }
    .obtp-login .obtp-btn-danger-ghost svg { inline-size: 14px; block-size: 14px; }
    .obtp-login .obtp-btn-danger-ghost:hover { background: color-mix(in srgb, var(--os-danger) 14%, transparent); color: color-mix(in srgb, var(--os-danger) 70%, var(--os-text-primary)); }
    .obtp-login-never .obtp-btn-link { justify-content: flex-start; inline-size: 100%; block-size: auto; min-block-size: 34px; padding: 6px 10px; white-space: normal; text-align: start; color: var(--os-accent); }
    /* Form resubmission bubble (FormResubmissionPanel): same card, warning tile, Cancel as the default. */
    .obtp-resubmit { inline-size: min(340px, calc(100vw - 24px)); }
    .obtp-resubmit .obtp-login-head { align-items: flex-start; }
    .obtp-resubmit .obtp-login-tile-warn { animation: obtpResubmitPulse var(--os-motion-duration-normal, 320ms) var(--os-motion-easing-standard) both; }
    .obtp-resubmit-origin { font-weight: var(--os-weight-medium, 500); }
    .obtp-resubmit-note { font-size: var(--os-text-sm, 13px); color: var(--os-text-secondary); text-wrap: pretty; }
    .obtp-resubmit-actions { display: flex; inline-size: 100%; }
    .obtp-resubmit-actions [data-resubmit-action="resubmit"] { order: 1; }
    .obtp-resubmit-actions [data-resubmit-action="cancel"] { order: 2; }
    .obtp-resubmit .obtp-btn-secondary { background: transparent; border-color: var(--os-border-color); color: var(--os-text-primary); }
    .obtp-resubmit .obtp-btn-secondary:hover { background: color-mix(in srgb, var(--os-warning) 14%, transparent); border-color: color-mix(in srgb, var(--os-warning) 45%, var(--os-border-color)); color: var(--os-text-primary); }
    .obtp-resubmit .obtp-btn-secondary:active { background: color-mix(in srgb, var(--os-warning) 22%, transparent); }
    .obtp-resubmit .obtp-btn-primary:active { filter: brightness(0.94); }
    @keyframes obtpResubmitPulse {
      from { transform: scale(0.8); opacity: 0; }
      to { transform: scale(1); opacity: 1; }
    }
    @media (max-width: 380px) {
      .obtp-login { padding: var(--os-space-3, 12px); }
      .obtp-login-actions-end { inline-size: 100%; }
      .obtp-login-actions-end .obtp-btn { flex: 1 1 0; }
      .obtp-login-assistant, .obtp-login-assistant-none { margin-inline-start: 10px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .obtp:is([data-kind="login-decision"], [data-kind="resubmit"]), .obtp-login *, .obtp-login *::after { animation: none !important; transition: none !important; }
    }

    .obtp-actions {
      display: flex;
      justify-content: flex-end;
      align-items: center;
      gap: 8px;
      padding-block-start: 12px;
    }

    .obtp-link {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 8px;
      border: 0;
      border-radius: var(--os-radius-sm, 6px);
      background: transparent;
      color: var(--os-accent, #6366f1);
      font-size: var(--os-text-sm, 12.5px);
      font-weight: var(--os-weight-medium, 500);
      font-family: inherit;
      cursor: pointer;
      text-decoration: none;
      transition: background var(--os-t-fast), color var(--os-t-fast);
      outline: none;
    }

    .obtp-link:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      text-decoration: none;
    }

    .obtp-link:focus-visible {
      box-shadow: var(--os-focus-ring);
    }

    /* Segmented Control */
    .obtp-segmented-control {
      display: inline-flex;
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
      border: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-pill, 9999px);
      padding: 2px;
      gap: 2px;
    }

    .obtp-segmented-btn {
      border: 0;
      background: transparent;
      color: var(--os-text-secondary, rgba(255, 255, 255, 0.7));
      font-size: var(--os-text-xs, 11.5px);
      font-weight: var(--os-weight-medium, 500);
      padding: 3px 10px;
      border-radius: var(--os-radius-pill, 9999px);
      cursor: pointer;
      transition: all var(--os-t-fast);
      outline: none;
    }

    .obtp-segmented-btn:hover {
      color: var(--os-text-primary);
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
    }

    .obtp-segmented-btn[data-selected="true"] {
      background: var(--os-accent, #6366f1);
      color: var(--os-on-color);
      font-weight: var(--os-weight-semibold, 600);
      box-shadow: var(--os-shadow-sm);
    }

    /* Prompt / Anchored Dialog Specializations */
    .obtp[data-kind="permission"], .obtp[data-kind="site-info"], .obtp[data-kind="script-dialog"],
    .obtp[data-kind="clear-data"], .obtp[data-kind="auth"] {
      min-inline-size: 320px;
      max-inline-size: min(440px, calc(100vw - 32px));
      padding: 16px 18px;
      border-radius: var(--os-radius-lg, 18px);
    }

    .obtp[data-kind="permission"] .obtp-title, .obtp[data-kind="site-info"] .obtp-title, .obtp[data-kind="script-dialog"] .obtp-title,
    .obtp[data-kind="clear-data"] .obtp-title, .obtp[data-kind="auth"] .obtp-title {
      font-size: var(--os-text-base, 14.5px);
      margin-block-end: 8px;
    }

    .obtp[data-kind="permission"] .obtp-actions, .obtp[data-kind="site-info"] .obtp-actions, .obtp[data-kind="script-dialog"] .obtp-actions,
    .obtp[data-kind="clear-data"] .obtp-actions, .obtp[data-kind="auth"] .obtp-actions {
      padding-block-start: 14px;
      gap: 10px;
    }

    .obtp[data-kind="permission"] .obtp-btn, .obtp[data-kind="site-info"] .obtp-btn, .obtp[data-kind="script-dialog"] .obtp-btn,
    .obtp[data-kind="clear-data"] .obtp-btn, .obtp[data-kind="auth"] .obtp-btn {
      block-size: 34px;
      padding: 0 16px;
      border-radius: var(--os-radius-sm, 8px);
    }

    .obtp[data-kind="permission"] .obtp-btn:last-child, .obtp[data-kind="script-dialog"] .obtp-btn:last-child,
    .obtp[data-kind="clear-data"] .obtp-btn:last-child, .obtp[data-kind="auth"] .obtp-btn:last-child {
      background: var(--os-accent, #6366f1) !important;
      color: var(--os-on-color) !important;
      border-color: var(--os-accent, #6366f1) !important;
      font-weight: var(--os-weight-semibold, 600);
      box-shadow: var(--os-shadow-sm, 0 2px 8px rgba(99, 102, 241, 0.35));
    }

    .obtp[data-kind="permission"] .obtp-btn:last-child:hover, .obtp[data-kind="script-dialog"] .obtp-btn:last-child:hover,
    .obtp[data-kind="clear-data"] .obtp-btn:last-child:hover, .obtp[data-kind="auth"] .obtp-btn:last-child:hover {
      filter: brightness(1.1);
      transform: var(--os-lift-sm);
    }

    .obtp[data-kind="site-info"] .obtp-permissions-list {
      margin-block-start: 10px;
      border-block-start: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.1));
      padding-block-start: 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .obtp[data-kind="site-info"] .obtp-row {
      padding: 6px 8px;
      border-radius: var(--os-radius-sm);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.04));
    }

    /* True Modal Overlays */
    .obtp[data-kind="script-dialog"], .obtp[data-kind="clear-data"], .obtp[data-kind="auth"] {
      min-inline-size: 380px;
      max-inline-size: min(480px, calc(100vw - 32px));
      padding: 20px 24px;
      border-radius: var(--os-radius-lg, 20px);
      box-shadow: var(--os-shadow-lg, 0 24px 64px rgba(0,0,0,0.65));
    }

    .obtp[data-kind="site-settings"], .obtp[data-kind="settings"] {
      min-inline-size: min(440px, calc(100vw - 16px));
      max-inline-size: min(600px, calc(100vw - 32px));
      padding: 20px 22px;
      border-radius: var(--os-radius-lg, 20px);
      box-shadow: var(--os-shadow-lg);
    }

    .obtp[data-kind="history"], .obtp[data-kind="bookmarks-manager"] {
      min-inline-size: min(480px, calc(100vw - 16px));
      max-inline-size: min(720px, calc(100vw - 32px));
      max-block-size: min(78vh, 660px);
      padding: 20px 22px;
      border-radius: var(--os-radius-lg, 20px);
      box-shadow: var(--os-shadow-lg);
    }

    .obtp-site-section {
      border-block-start: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.1));
      padding-block: 12px;
      border-radius: var(--os-radius-sm, 8px);
    }
    .obtp-site-section:first-of-type { border-block-start: 0; }
    .obtp-site-section[data-focused="true"] {
      background: var(--os-active-bg, rgba(99, 102, 241, 0.12));
      padding-inline: 10px;
      margin-inline: -10px;
      box-shadow: inset 0 0 0 1px var(--os-accent, #6366f1);
      border-radius: var(--os-radius-sm);
    }

    .obtp-site-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-block-end: 6px;
    }

    .obtp-site-origin {
      font-weight: var(--os-weight-semibold, 600);
      font-size: var(--os-text-sm, 13px);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--os-text-primary);
    }

    .obtp[data-kind="downloads"] {
      min-inline-size: 360px;
      max-inline-size: min(480px, calc(100vw - 32px));
      padding: 16px 18px;
    }

    .obtp-progress {
      block-size: 6px;
      background: var(--os-surface-3, rgba(255, 255, 255, 0.1));
      border-radius: var(--os-radius-pill, 9999px);
      overflow: hidden;
      margin-block: 4px;
    }
    .obtp-progress > i {
      display: block;
      block-size: 100%;
      background: var(--os-accent, #6366f1);
      border-radius: var(--os-radius-pill, 9999px);
      transition: inline-size var(--os-t-base, var(--os-motion-duration-base) var(--os-motion-easing-standard));
    }

    /* Checkbox Rows */
    .obtp-check-row {
      display: flex;
      align-items: center;
      gap: 10px;
      inline-size: 100%;
      min-block-size: 36px;
      padding: 8px 10px;
      border-radius: var(--os-radius-sm, 8px);
      background: var(--os-surface-2, rgba(255, 255, 255, 0.04));
      border: var(--os-border-width, 1px) solid transparent;
      cursor: pointer;
      box-sizing: border-box;
      transition: background var(--os-t-fast), border-color var(--os-t-fast);
      margin-block-end: 6px;
    }

    .obtp-check-row:hover {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      border-color: var(--os-border-color);
    }

    .obtp-check-row[data-disabled="true"] {
      cursor: default;
      opacity: 0.5;
    }

    .obtp-checkbox {
      accent-color: var(--os-accent, #6366f1);
      inline-size: 16px;
      block-size: 16px;
      flex: none;
      cursor: pointer;
    }

    .obtp-check-text {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
      overflow: hidden;
    }
    .obtp-check-text .obtp-row-main { white-space: normal; }

    .obtp-failed {
      padding: 4px 8px 10px;
      font-size: var(--os-text-sm, 13px);
      color: var(--bs-danger, #ef4444);
    }

    .obtp-failed .obtp-actions { padding: 8px 0 0; }
    .obtp-failed .obtp-btn-danger { background: var(--os-danger) !important; border-color: var(--os-danger) !important; color: var(--os-on-color) !important; }

    /* Clearing Spinner */
    .obtp-clearing {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 12px;
      padding: 24px 12px;
      font-size: var(--os-text-sm, 13px);
      font-weight: var(--os-weight-medium, 500);
      color: var(--os-text-primary);
    }

    .obtp-spinner {
      font-size: calc(var(--os-text-base) * 1.429);
      color: var(--os-accent, #6366f1);
      animation: obtp-spin 0.8s linear infinite;
    }

    .obtp-clearing-icon {
      font-size: calc(var(--os-text-base) * 1.429);
      color: var(--bs-success, #10b981);
    }

    @keyframes obtp-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
  `;

  constructor(config = {}) {
    super(config);
    this.applyStyles("OsBrowserTransientPanel-style", this.constructor.styles);
    this._panels = {
      omnibox: new OmniboxPanel(this),
      find: new FindPanel(this),
      downloads: new DownloadsPanel(this),
      "site-info": new SiteInfoPanel(this),
      "clear-data": new ClearDataPanel(this),
      "site-settings": new SiteSettingsPanel(this),
      "login-decision": new LoginDecisionPanel(this),
      permission: new PermissionPanel(this),
      resubmit: new FormResubmissionPanel(this),
      "script-dialog": new ScriptDialogPanel(this),
      auth: new AuthPanel(this),
      settings: new SettingsPanel(this),
      history: new HistoryPanel(this),
      "bookmarks-manager": new BookmarksManagerPanel(this)
    };
  }

  async render() {
    const wrapper = this.el("div");
    this.scrim = this.el("div", "obtp-scrim");
    this.scrim.hidden = true;
    this.container = this.el("section", "obtp");
    this.container.hidden = true;
    wrapper.append(this.scrim, this.container);
    return wrapper;
  }

  static OMNIBOX_GAP = 4;

  static MODAL_KINDS = new Set(["script-dialog", "clear-data", "auth", "site-settings", "settings", "history", "bookmarks-manager"]);

  activate(request = {}) {
    this.request = request;
    const kind = request.props?.kind || "";
    this._panels[kind]?.resetTransientState?.(request.props, request.generation);
    this.container.dataset.kind = kind;
    this.container.toggleAttribute("data-human-only", ["login-decision", "permission", "resubmit", "auth", "script-dialog", "clear-data", "site-settings"].includes(kind));
    this.container.hidden = false;
    this.scrim.hidden = !OsBrowserTransientPanel.MODAL_KINDS.has(kind);
    this._renderProps(request.props || {});
    // Safety net: confirmed live 2026-08-26 that a props/kind mismatch bug
    // (an inner "kind" field silently clobbering this panel's own kind via
    // object spread -- see _openPermissionPanel/_openScriptDialogPanel)
    // left this panel activated with zero rendered content. For most
    // transient kinds that's just a visual glitch, but "permission" and
    // "script-dialog" open with keyboard:"exclusive" and
    // dismissOnOutsideClick:false, so an empty render there means an
    // invisible, unclosable modal grab on this single shared desktop-wide
    // overlay surface -- blocking every other app window, not just the
    // browser, with no way out except Escape (which the user has no reason
    // to try against something that looks like a frozen browser). Force-
    // close instead of leaving that possible.
    if (!this.container.children.length) {
      this.log.error("activate() produced an empty panel for kind:", request.props?.kind, "-- force-closing instead of leaving an unclosable modal grab.");
      this.scrim.hidden = true;
      this.finish("render-error");
      return;
    }
    requestAnimationFrame(() => this._place(request));
  }

  deactivate() {
    this.container.hidden = true;
    this.scrim.hidden = true;
    delete this.container.dataset.kind;
    delete this.container.dataset.caret;
    this.container.style.removeProperty("--obtp-caret-inline");
    this.container.style.removeProperty("inline-size");
    this.container.style.removeProperty("max-inline-size");
    this.container.replaceChildren();
    this.request = null;
  }

  async interact(action, payload = null) {
    if (!this.request) return;
    await this.rpc("DesktopWindowRpc.interactTransientSurface", {
      requestId: this.request.requestId, generation: this.request.generation, action, payload
    });
  }

  async finish(action, payload = null) {
    if (!this.request) return;
    await this.rpc("DesktopWindowRpc.triggerTransientAction", {
      requestId: this.request.requestId, generation: this.request.generation, action, payload
    });
  }

  _renderProps(props) {
    if (this.container.children.length && this._panels[props.kind]?.update?.(props)) return;
    this.container.replaceChildren();
    try {
      this._panels[props.kind]?.render(props);
    } catch (err) {
      this.log.error("_renderProps threw for kind", props.kind, err);
    }
  }

  _place(request) {
    const anchor = request.resolvedAnchor || {};
    if (request.props?.kind === "omnibox") {
      const width = Math.max(280, Math.min(Number(anchor.width) || 0, innerWidth - 16));
      this.container.style.inlineSize = `${width}px`;
      this.container.style.maxInlineSize = "none";
    } else {
      this.container.style.removeProperty("inline-size");
      this.container.style.removeProperty("max-inline-size");
    }
    const rect = this.container.getBoundingClientRect();
    let x = Number(anchor.x) || 0;
    // The suggestions hang just under the address field, as the in-page list did (`.oba-suggestions`).
    const gap = request.props?.kind === "omnibox" ? OsBrowserTransientPanel.OMNIBOX_GAP : 0;
    let y = (Number(anchor.y) || 0) + (Number(anchor.height) || 0) + gap;
    if (request.placement?.endsWith("end")) x += (Number(anchor.width) || 0) - rect.width;
    if (request.placement === "center") { x = (innerWidth - rect.width) / 2; y = (innerHeight - rect.height) / 2; }
    // Physical `left`/`top`, not the logical `insetInlineStart`/`insetBlockStart`
    // -- confirmed live 2026-08-26 ("permission overlay positioning is not
    // correct in arabic") that `x`/`anchor.x`/`innerWidth` here are already
    // physical screen coordinates (identical regardless of document
    // direction), so assigning them to a *logical* property flips which
    // physical edge they anchor from under `dir="rtl"`, placing the panel
    // on the wrong side/off-screen. Physical properties avoid that flip
    // entirely since there's nothing here that's actually direction-aware.
    if (["login-decision", "resubmit"].includes(request.props?.kind)) return this._placeLogin(anchor, rect, request.placement);
    this.container.style.left = `${Math.max(8, Math.min(x, innerWidth - rect.width - 8))}px`;
    this.container.style.top = `${Math.max(8, Math.min(y, innerHeight - rect.height - 8))}px`;
  }

  /**
   * Saved-login bubbles hang under their anchor (the address bar's site
   * badge) with a caret pointing at it, like a browser's password bubble.
   * "start" follows the reading direction, so in RTL the bubble's right edge
   * lines up with the badge. The caret is hidden whenever clamping had to
   * move the bubble off its anchor's row.
   */
  _placeLogin(anchor, rect, placement = "bottom-start") {
    const gap = 10;
    const ax = Number(anchor.x) || 0;
    const aw = Number(anchor.width) || 0;
    const rtl = getComputedStyle(this.container).direction === "rtl";
    const alignEnd = placement.endsWith("end") !== rtl;
    let x = alignEnd ? ax + aw - rect.width : ax;
    if (aw && aw < 48) x += alignEnd ? 12 : -12;
    const left = Math.max(8, Math.min(x, innerWidth - rect.width - 8));
    const wantTop = (Number(anchor.y) || 0) + (Number(anchor.height) || 0) + gap;
    const top = Math.max(8, Math.min(wantTop, innerHeight - rect.height - 8));
    this.container.style.left = `${left}px`;
    this.container.style.top = `${top}px`;
    const caret = Math.max(18, Math.min(ax + aw / 2 - left, rect.width - 18));
    this.container.style.setProperty("--obtp-caret-inline", `${rtl ? rect.width - caret : caret}px`);
    if (top === wantTop && aw) this.container.dataset.caret = "up";
    else delete this.container.dataset.caret;
  }
}
