// The installer's time zone: the shared picker (OsTimezonePicker, also used by Settings › Date &
// Time) with the installer's ids, and the guess shown before the person chooses. The value written
// to profile.timezone is always an IANA zone name.
import { renderTimezonePicker as renderSharedPicker, attachTimezonePicker, suggestTimezone, suggestTimezoneFor, cachedTimezoneTable, timezonePlace } from "@appmage/app-sdk/timezone-picker";
import { t } from "./i18n.js";
import { suggestInstallerFormats } from "./FormatsPicker.js";

export { timezonePlace };

/** The time zone field of the Language, region and time page: a select-like button with the
 *  place and its local time that opens the search in place. "Suggested" is next to the page's own
 *  label (labelledBy), not in the field. */
export function renderTimezonePicker(selectedZone, { suggested = false, suggestedFrom = "", labelledBy = "" } = {}) {
  return renderSharedPicker(selectedZone, {
    idPrefix: "installer-timezone", name: "timezone", popup: true, field: true, labelledBy, suggested, suggestedFrom,
    emptyLabel: t("Choose your time zone"),
    className: "installer-region-picker", summaryClass: "installer-timezone-current", t,
  });
}

/** Wire the picker; onChange(zone) runs in the same event as the click or Enter that chose it. */
export function attachTimezonePickerEvents(root, onChange, { rpc = null, suggestion = "" } = {}) {
  return attachTimezonePicker(root, { onChange, rpc, t, suggestion });
}

/**
 * Until the person picks a zone (app.timezoneChosen), profile.timezone follows the best guess: the
 * live system's zone when it is not UTC, else where the computer roughly is (app.geo, from
 * SystemRpc.guessLocation: Ubuntu's location lookup, asked only while online). Language or
 * keyboard alone is too weak to preselect: profile.timezone stays "" (the
 * field says "Choose your time zone", Review blocks the install) and that guess only goes first in
 * the picker's list (app.timezoneHint). Sets app.timezoneSuggested for the "Suggested" mark
 * (geo only), and moves unchosen formats with the zone (suggestInstallerFormats).
 * Synchronous once the zone table is loaded, so a caller that renders right after sees the guess.
 * Returns true when profile.timezone changed.
 */
export function suggestInstallerTimezone(app, current = undefined) {
  if (app.timezoneChosen) { suggestInstallerFormats(app); return false; }
  if (current !== undefined) app.systemTimezone = current || "";
  const input = { current: app.systemTimezone || "", locale: app.profile.language, keyboard: app.profile.keyboard, geo: app.geo || null };
  const apply = guess => {
    if (app.timezoneChosen) return false;
    const strong = guess.source === "system" || guess.source === "geo";
    const zone = strong ? guess.zone : "";
    const changed = app.profile.timezone !== zone;
    app.profile.timezone = zone;
    app.timezoneHint = guess.source === "none" ? "" : guess.zone;
    app.timezoneSuggested = guess.source === "geo";
    app.timezoneSuggestedFrom = guess.source;
    suggestInstallerFormats(app);
    return changed;
  };
  const rows = cachedTimezoneTable();
  if (rows) return apply(suggestTimezone({ ...input, rows }));
  return suggestTimezoneFor({ ...input, rpc: (method, params) => app.rpc(method, params) }).then(apply);
}

/**
 * Where the computer roughly is (SystemRpc.guessLocation), asked when the installer opens and
 * again when the network comes back. The session server sends the lookup only while the
 * connectivity signal is `available`, once a boot; offline it answers null at once. With an answer
 * the unchosen zone and formats move to it. Returns true when there is a new answer.
 */
export async function loadInstallerGeo(app) {
  if (app.geo || app._geoAsking) return false;
  app._geoAsking = true;
  let geo = null;
  try { geo = await app.rpc("SystemRpc.guessLocation", {}); } catch (error) { app.log?.debug?.("installer.geo", { code: error?.code }); }
  finally { app._geoAsking = false; }
  if (!geo || typeof geo.timezone !== "string" || !geo.timezone) return false;
  app.geo = { timezone: geo.timezone, countryCode: typeof geo.countryCode === "string" ? geo.countryCode : "" };
  await suggestInstallerTimezone(app);
  return true;
}

/**
 * The open search list of a time zone or formats field floats over the page:
 * fixed to the window, at least as wide as the field (320 px or more, kept inside the window),
 * below the field, or above it when there is more room there, with its own scroll. It never
 * stretches the page or is cut off by it. Returns where it went, or null when no list is open.
 */
export function placeRegionList(host, win = globalThis) {
  const search = host?.querySelector?.(".installer-region-picker .os-tz-search:not([hidden])");
  const list = search?.querySelector?.(".os-tz-list");
  if (!list || list.hidden) return null;
  const field = search.querySelector(".os-tz-field") || search;
  const box = field.getBoundingClientRect();
  const margin = 8, gap = 4, wanted = 340;
  const viewW = win.innerWidth || 0, viewH = win.innerHeight || 0;
  const width = Math.min(Math.max(box.width, 320), viewW - 2 * margin);
  const rtl = win.getComputedStyle?.(field)?.direction === "rtl";
  const left = Math.min(Math.max(rtl ? box.right - width : box.left, margin), viewW - width - margin);
  const below = viewH - box.bottom - gap - margin, above = box.top - gap - margin;
  const up = below < Math.min(wanted, 220) && above > below;
  const style = list.style;
  Object.assign(style, { position: "fixed", insetInlineStart: "auto", insetInlineEnd: "auto", insetBlockStart: "auto", insetBlockEnd: "auto",
    left: `${Math.round(left)}px`, inlineSize: `${Math.round(width)}px`, maxBlockSize: `${Math.max(120, Math.round(Math.min(wanted, up ? above : below)))}px`, zIndex: "1000" });
  if (up) { style.top = "auto"; style.bottom = `${Math.round(viewH - box.top + gap)}px`; }
  else { style.bottom = "auto"; style.top = `${Math.round(box.bottom + gap)}px`; }
  // An ancestor that is mid-animation (a transform) moves "fixed" with it: correct by what it moved.
  const placed = list.getBoundingClientRect();
  const dx = placed.left - left, dy = up ? placed.bottom - (box.top - gap) : placed.top - (box.bottom + gap);
  if (Math.abs(dx) > 0.5) style.left = `${Math.round(left - dx)}px`;
  if (Math.abs(dy) > 0.5) { if (up) style.bottom = `${Math.round(viewH - box.top + gap + dy)}px`; else style.top = `${Math.round(box.bottom + gap - dy)}px`; }
  list.dataset.placement = up ? "above" : "below";
  return { up, left: Math.round(left), width: Math.round(width) };
}
