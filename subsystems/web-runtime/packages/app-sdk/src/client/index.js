// Browser delivery uses the existing public shared-module URLs, never server code.
export { ComponentBase } from "/core/ComponentBase.js";
export { DesktopComponentBase } from "/components/DesktopComponentBase.js";
export { OsWindowManager } from "/components/OsWindowManager.js";
export { OsAppShellBase } from "/components/app-shell/OsAppShellBase.js";
export { command, state } from "/core/ComponentCapabilities.js";
export { contractError } from "/core/ApplicationContract.js";
export { escapeHtml, renderUntrusted, remoteImageHtml, ownPicture, loadSanitizer, loadUntrustedRenderer, safeLink } from "/core/Security.js";
export { bindingTakesTextKey, fieldOwnsKey, textFieldOf } from "/core/TextFieldKeys.js";
export { path } from "/helpers/path.js";
export { Logger } from "/core/Logger.js";
export { SimpleEventEmitter } from "/core/SimpleEventEmitter.js";
export { TitlebarControls } from "/components/app-shell/TitlebarControls.js";
export { updateTelemetryChart, destroyTelemetryCharts } from "/components/charts/OsTelemetryChart.js";
export { TerminalSessionAccess } from "/components/terminal/TerminalSessionAccess.js";
export * as fileTypes from "/core/FileTypes.js";
export { LiveDocumentWatch, mergeText, textChanges, changedRanges, flashRects, createChangeBar, Debouncer, LIVE_DOCUMENT_STYLES } from "/core/LiveDocument.js";
