// Quick Settings › AppMage Account — the tile's subtitle and the "Your devices" list of
// its detail view, from AppMageAccountRpc.devices (system-ui-server helpers/account-devices.js).
// Pure functions: OsQuickSettings owns the state, the commands and the bindings; this only words
// and draws what the backend reported. An action appears only when the backend lists it.
const KIND_ICON = { computer: "bi-pc-display", phone: "bi-phone", browser: "bi-globe2", device: "bi-cpu" };

/**
 * Joined or not and signed in or out, short (ACCOUNT-leave 2026-12-08: signed out, this tile kept
 * counting devices as if nothing had changed). From the backend's accountState.
 */
const SHORT_STATE = {
  "joined-signed-out": "Joined · signed out",
  "signed-in-not-joined": "Signed in · not joined",
  "not-joined": "Not joined",
};
export function accountStateShort(state, t) {
  const words = SHORT_STATE[state?.state];
  return words ? t(words) : null;
}

/** The sentence for the detail view: "This computer is joined to <account>; you're signed out." */
export function accountStateSentence(state, t) {
  if (!state?.state) return "";
  const account = state.account || t("an AppMage Account");
  const words = {
    "joined-signed-in": "This computer is joined to {account}; you're signed in.",
    "joined-signed-in-other": "This computer is joined to {account}; you're signed in with a login from another account (personal use only).",
    "joined-signed-out": "This computer is joined to {account}; you're signed out.",
    "signed-in-not-joined": "You're signed in; this computer isn't joined to an account.",
    "not-joined": "This computer isn't joined to an AppMage Account, and you're signed out.",
  }[state.state];
  return words ? t(words, { account }) : String(state.summary || "");
}

/** The tile's second line: how many devices are online, or why there is no list (null: not loaded yet). */
export function accountTileSubtitle(devices, t) {
  if (!devices) return null;
  const short = accountStateShort(devices.accountState, t);
  if (short) return short;
  if (!devices.signedIn && !devices.joined) return t("Not signed in");
  const online = Number(devices.online) || 0;
  return online === 1 ? t("1 device online") : t("{count} devices online", { count: online });
}

/** "5 min ago" in the page's language (Intl), or a date for older ones. */
export function lastSeenWhen(value, { now = Date.now(), lang = "en" } = {}) {
  const at = new Date(value || 0).getTime();
  if (!at) return null;
  const seconds = Math.round((at - now) / 1000);
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  const abs = Math.abs(seconds);
  if (abs < 60) return rtf.format(0, "second");
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(seconds / 3600), "hour");
  if (abs < 7 * 86400) return rtf.format(Math.round(seconds / 86400), "day");
  return new Intl.DateTimeFormat(lang, { dateStyle: "medium" }).format(new Date(at));
}

/** The words under a device's name: online and how, battery, or when it was last seen. */
export function deviceStatusParts(device, t, opts = {}) {
  const parts = [];
  if (device.online) {
    parts.push(device.current ? t("This computer") : t("Online"));
    if (device.link === "direct") parts.push(t("Direct"));
    else if (device.link === "relayed") parts.push(t("Relayed"));
    if (device.connectedHere) parts.push(t("Connected to this computer"));
  } else {
    const when = lastSeenWhen(device.lastSeen, opts);
    parts.push(when ? t("Offline · last seen {when}", { when }) : t("Offline"));
  }
  if (device.battery && Number.isFinite(device.battery.percent)) {
    parts.push(device.battery.charging ? t("{percent}% charging", { percent: device.battery.percent }) : t("{percent}% battery", { percent: device.battery.percent }));
  }
  return parts;
}

export function deviceIcon(device) { return KIND_ICON[device?.kind] || KIND_ICON.device; }

/** The "Your devices" section of the AppMage Account detail view. */
export function devicesSectionHtml(view, { t, esc, loading = false, error = null, lang = "en", now = Date.now() } = {}) {
  const head = `<div class="quick-devices-heading"><span>${esc(t("Your devices"))}</span>${view ? `<small>${esc(t("{online} of {total} online", { online: view.online || 0, total: view.total || 0 }))}</small>` : ""}</div>`;
  if (!view) {
    const text = error ? t("Couldn't load your devices.") : t("Loading your devices…");
    return `${head}<div class="quick-devices-note" role="status">${esc(text)}</div>`;
  }
  if (!view.signedIn) {
    // Joined but signed out still lists this computer; say why the others are missing.
    if (!view.joined) return `${head}<div class="quick-devices-note">${esc(t("Sign in to your AppMage Account to see your devices."))}</div>`;
  }
  const rows = (view.devices || []).map((device) => {
    const status = deviceStatusParts(device, t, { lang, now }).join(" · ");
    const remote = (device.actions || []).includes("remote-desktop")
      ? `<button class="quick-device-action" type="button" data-device-action="remote-desktop" data-device-id="${esc(device.id)}" title="${esc(t("Remote desktop"))}" aria-label="${esc(t("Remote desktop to {name}", { name: device.name }))}"><i class="bi bi-display"></i></button>`
      : "";
    return `<div class="quick-device-row" data-device-id="${esc(device.id)}" data-online="${device.online ? "true" : "false"}" data-i18n-skip>
      <span class="quick-device-icon"><i class="bi ${deviceIcon(device)}"></i><span class="quick-device-dot" aria-hidden="true"></span></span>
      <span class="quick-device-text"><span class="quick-device-name">${esc(device.name)}</span><small>${esc(status)}</small></span>
      ${remote}
    </div>`;
  }).join("");
  const partial = !view.signedIn
    ? `<div class="quick-devices-note">${esc(t("Sign in to your AppMage Account to see your other devices."))}</div>`
    : view.sources?.computers === "this-computer"
    ? `<div class="quick-devices-note">${esc(t("Other computers on the account aren't listed for this sign-in."))}</div>` : "";
  const empty = !rows ? `<div class="quick-devices-note">${esc(t("No devices on this account yet."))}</div>` : "";
  return `${head}<div class="quick-devices-list" ${loading ? 'aria-busy="true"' : ""}>${rows}</div>${empty}${partial}`;
}

export const devicesStyles = `
  .quick-devices-heading { display:flex; align-items:baseline; justify-content:space-between; gap:var(--os-space-2); padding-block:var(--os-space-2) var(--os-space-1); padding-inline:16px; border-block-start:1px solid var(--os-border-color,var(--bs-border-color)); font-size:var(--os-text-xs); font-weight:700; }
  .quick-devices-heading small { color:var(--os-text-muted,var(--bs-secondary-color)); font-size:var(--os-text-2xs); font-weight:500; }
  .quick-devices-list { display:grid; }
  .quick-devices-note { padding-block:var(--os-space-1) var(--os-space-2); padding-inline:16px; color:var(--os-text-muted,var(--bs-secondary-color)); font-size:var(--os-text-2xs); }
  .quick-device-row { display:flex; align-items:center; gap:10px; padding-block:8px; padding-inline:16px; font-size:var(--os-text-sm); min-inline-size:0; transition:background var(--os-motion-duration-fast); }
  .quick-device-row:hover { background:color-mix(in srgb,var(--bs-body-color) 6%,transparent); }
  .quick-device-icon { position:relative; display:grid; place-items:center; inline-size:30px; block-size:30px; flex-shrink:0; border-radius:var(--os-radius-sm); background:color-mix(in srgb,var(--bs-body-color) 8%,transparent); }
  .quick-device-dot { position:absolute; inset-block-end:-2px; inset-inline-end:-2px; inline-size:10px; block-size:10px; border-radius:50%; border:2px solid var(--os-surface-1,var(--bs-body-bg)); background:var(--bs-secondary-color); }
  .quick-device-row[data-online="true"] .quick-device-dot { background:var(--os-success,var(--bs-success)); }
  .quick-device-row[data-online="false"] .quick-device-name { opacity:.75; }
  .quick-device-text { display:grid; flex:1; min-inline-size:0; }
  .quick-device-name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .quick-device-text small { color:var(--os-text-muted,var(--bs-secondary-color)); font-size:var(--os-text-2xs); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .quick-device-action { display:grid; place-items:center; inline-size:32px; block-size:32px; flex-shrink:0; border:none; border-radius:50%; background:color-mix(in srgb,var(--bs-body-color) 8%,transparent); color:inherit; cursor:pointer; transition:background var(--os-motion-duration-fast),transform var(--os-motion-duration-fast); outline:none; }
  .quick-device-action:hover { background:color-mix(in srgb,var(--os-accent,var(--bs-primary)) 18%,transparent); }
  .quick-device-action:active { transform:scale(.92); }
  .quick-device-action:focus-visible { outline:2px solid var(--os-accent,var(--bs-primary)); outline-offset:-2px; }
  .quick-device-action[disabled] { opacity:.5; cursor:default; }
`;
