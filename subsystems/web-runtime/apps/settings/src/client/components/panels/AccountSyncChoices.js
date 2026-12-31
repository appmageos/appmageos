// sync-p1: the person picks what syncs, at sign-in and later; and what came
// from their other computers waits for them here: apps to install, Wi-Fi networks to join, and
// Google or Microsoft accounts to finish signing in to (one tap per computer: OAuth tokens never
// travel). Rendered inside "Sync across your computers" (AccountSyncCard); markup only, the card
// binds the controls (data-sync-*) and calls AccountSyncRpc.
//
// Defaults: browser bookmarks and open tabs, settings, apps, online accounts and Wi-Fi on; history
// and copied text off (AccountSyncService.KINDS).
export const CHOICE_KINDS = [
  { kind: "bookmarks", label: "Browser bookmarks and open tabs", also: ["tabs"] },
  { kind: "history", label: "Browser history" },
  { category: "appearance", label: "Appearance" },
  { category: "keyboard", label: "Keyboard shortcuts" },
  { category: "desktop", label: "Desktop behaviour" },
  { category: "accessibility", label: "Accessibility" },
  { category: "notifications", label: "Notifications" },
  { category: "language", label: "Language and region" },
  { kind: "apps", label: "Apps" },
  { kind: "wifi", label: "Wi-Fi networks" },
  { kind: "accounts", label: "Online accounts" },
  { kind: "clipboard", label: "Copied text" },
];

const small = "font-size:var(--os-text-xs); color:var(--os-text-secondary);";

/** The screen after sign-in: one switch per category, then Start syncing. */
export function choicesHtml(card, s) {
  const t = (k, r) => card.t(k, r);
  const isOn = (c) => (c.kind ? Boolean(s.kinds?.[c.kind]) : s.categories?.[c.category] !== false);
  const rows = CHOICE_KINDS.filter((c) => !c.category || c.category in (s.categories || {})).map((c) => `
    <label style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding:5px 0; font-size:var(--os-text-sm);">
      <span>${t(c.label)}</span>
      <input type="checkbox" data-sync-choice="${c.kind ? `kind:${c.kind}` : `category:${c.category}`}" ${isOn(c) ? "checked" : ""} ${card.busy ? "disabled" : ""} aria-label="${t(c.label)}">
    </label>`).join("");
  return `
    <div data-testid="sync-choices" style="margin-top:8px;">
      <div style="font-size:var(--os-text-sm); font-weight:600;">${t("Choose what syncs to this computer")}</div>
      <div style="${small} margin-bottom:4px;">${t("Your saved setup comes to this computer, and changes here reach your other computers. Everything is locked with your own key before it leaves.")}</div>
      ${rows}
      <div style="display:flex; gap:8px; margin-top:8px; flex-wrap:wrap; align-items:center;">
        <button class="settings-btn settings-btn-primary" data-act="start-sync" ${card.busy ? "disabled" : ""}>${t("Start syncing")}</button>
        ${guideLinkHtml(card, s)}
      </div>
    </div>`;
}

export function guideLinkHtml(card, s) {
  return s.guideUrl ? `<button class="settings-btn" data-act="safety-guide" style="font-size:var(--os-text-xs);"><i class="bi bi-shield-lock" aria-hidden="true"></i> ${card.t("How sync keeps your data safe")}</button>` : "";
}

/** The values the screen chose, as AccountSyncRpc.set input. */
export function chosenInput(root) {
  const kinds = {};
  const categories = {};
  for (const el of root?.querySelectorAll?.("[data-sync-choice]") || []) {
    const [type, name] = String(el.dataset.syncChoice).split(":");
    if (type === "kind") {
      kinds[name] = Boolean(el.checked);
      for (const also of CHOICE_KINDS.find((c) => c.kind === name)?.also || []) kinds[also] = Boolean(el.checked);
    } else categories[name] = Boolean(el.checked);
  }
  return { on: true, chosen: true, kinds, categories };
}

/** What came from the person's other computers and waits for them here. */
export function waitingHtml(card, s) {
  const t = (k, r) => card.t(k, r);
  const esc = (v) => card.esc(v);
  const apps = s.offered?.apps || [];
  const wifi = s.offered?.wifi || [];
  const signIn = s.offered?.accounts?.signIn || [];
  const parts = [];
  if (s.kinds?.apps) parts.push(`
    <label style="display:flex; align-items:center; gap:6px; ${small} padding:0 0 4px 16px;"><input type="checkbox" data-sync-auto="apps" ${s.auto?.apps ? "checked" : ""} ${card.busy ? "disabled" : ""}> ${t("Install my apps here automatically")}</label>`);
  if (apps.length) parts.push(`
    <div class="oa-chip" data-testid="sync-apps" style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:6px;">
      <i class="bi bi-grid" aria-hidden="true"></i>
      <span style="flex:1; min-width:12rem;">${t("Apps from your other computers: {apps}", { apps: apps.map((a) => esc(a.name || a.appId)).join(", ") })}</span>
      <button class="settings-btn" data-act="install-apps" ${card.busy ? "disabled" : ""}>${t("Install")}</button>
    </div>`);
  if (s.kinds?.wifi) parts.push(`
    <label style="display:flex; align-items:center; gap:6px; ${small} padding:0 0 4px 16px;"><input type="checkbox" data-act="wifi-auto" data-human-only ${s.auto?.wifi ? "checked" : ""} ${card.busy ? "disabled" : ""}> ${t("Join my saved Wi-Fi networks here automatically")}</label>`);
  // Joining a network with its synced password is the person's consent, per network.
  for (const n of wifi) parts.push(`
    <div class="oa-chip" data-testid="sync-wifi" data-human-only style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:6px;">
      <i class="bi bi-wifi" aria-hidden="true"></i>
      <span style="flex:1; min-width:12rem;">${t("Wi-Fi from your other computers: {network}", { network: `<strong>${esc(n.ssid)}</strong>` })}${n.hidden ? ` <span style="${small}">${t("(hidden)")}</span>` : ""}</span>
      <button class="settings-btn" data-act="join-wifi" data-ssid="${esc(n.ssid)}" ${card.busy ? "disabled" : ""}>${t("Join")}</button>
    </div>`);
  for (const a of signIn) parts.push(`
    <div class="oa-chip" data-testid="sync-signin" style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:6px;">
      <i class="bi bi-person-badge" aria-hidden="true"></i>
      <span style="flex:1; min-width:12rem;">${esc(a.label || a.providerId)}${a.username ? ` · <span data-i18n-skip>${esc(a.username)}</span>` : ""}
        <span style="${small} display:block;">${t("Signing in once on each computer keeps each one separately revocable.")}</span></span>
      <button class="settings-btn settings-btn-primary" data-act="finish-signin" data-provider="${esc(a.providerId)}" ${card.busy ? "disabled" : ""}>${t("Tap to finish signing in")}</button>
    </div>`);
  return parts.join("");
}

export function usageHtml(card, s) {
  if (!s.usage || typeof s.usage.bytes !== "number") return "";
  const mb = (n) => (n / (1024 * 1024)).toFixed(n < 1024 * 1024 ? 2 : 1);
  return `<div data-testid="sync-usage" style="${small} margin-top:6px;">${s.usage.quotaBytes
    ? card.t("Synced data uses {used} MB of your {quota} MB cloud storage.", { used: mb(s.usage.bytes), quota: mb(s.usage.quotaBytes) })
    : card.t("Synced data uses {used} MB of your cloud storage.", { used: mb(s.usage.bytes) })}</div>`;
}

/**
 * A new computer unlocks sync one of two ways: approve it on a device that
 * already syncs (a computer, or the MageLink phone app once approved) by comparing six digits,
 * or type the recovery code. No sync passphrase in 0.3.
 */
export function unlockHtml(card, s) {
  const t = (k, r) => card.t(k, r);
  const option = (icon, title, text, button) => `
    <div class="oa-chip" style="display:flex; align-items:flex-start; gap:10px; margin-top:6px;">
      <i class="bi ${icon}" aria-hidden="true" style="margin-top:2px;"></i>
      <div style="flex:1; min-width:12rem;"><div style="font-weight:600; font-size:var(--os-text-sm);">${title}</div><div style="${small}">${text}</div></div>
      ${button}
    </div>`;
  return `
    <div data-testid="sync-unlock" style="margin-top:8px;">
      <div style="font-size:var(--os-text-sm); font-weight:600;">${t("Unlock sync on this computer")}</div>
      ${s.keyStale ? `<div data-testid="sync-key-stale" role="status" style="${small}"><i class="bi bi-exclamation-circle" aria-hidden="true"></i> ${t("This computer's sync key is out of date: your sync key changed on another device. Bring the current key here; the old one stays until the new one is checked.")}</div>` : ""}
      <div style="${small}">${t("Your synced data is locked with your own key. Bring the key to this computer one of two ways.")}</div>
      ${s.keyRequestError && !s.waitingForKey ? `<div data-testid="sync-request-failed" role="alert" style="${small} color:var(--os-danger, var(--bs-danger)); margin-top:6px;"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i> ${t("Couldn't ask your other devices. Check your connection and try again.")}</div>` : ""}
      ${s.waitingForKey ? "" : option("bi-phone", t("Approve on another device"),
        t("On a computer that already syncs, or the AppMage Link app on your phone, allow this computer when both show the same six-digit code."),
        `<button class="settings-btn settings-btn-primary" data-act="ask" data-human-only ${card.busy ? "disabled" : ""}>${s.keyRequestError ? t("Try again") : t("Approve on another device")}</button>`)}
      ${option("bi-key", t("Use your recovery code"), t("The recovery code you saved when you first turned sync on. No other device needed."),
        card.entering ? "" : `<button class="settings-btn" data-act="enter-code" ${card.busy ? "disabled" : ""}>${t("Use your recovery code")}</button>`)}
    </div>`;
}

/** Setup makes sure the recovery code is saved: shown once at first sync, with Copy and Print. */
export function recoveryHtml(card, s) {
  // Never for a stale key: its code no longer unlocks anything.
  if (!(s.on && s.hasKey && !s.keyStale && !s.recoverySaved)) return "";
  const t = (k, r) => card.t(k, r);
  return `<div class="oa-chip" data-testid="sync-recovery" data-human-only style="display:block; margin-top:8px;">
    <div style="font-weight:600; font-size:var(--os-text-sm);"><i class="bi bi-key" aria-hidden="true"></i> ${t("Save your recovery code")}</div>
    <div style="${small}">${t("If you lose every device that syncs and this code, your synced data can't be recovered: we can't unlock it for you. Your computer and your files are not affected, and you can start sync over.")}</div>
    ${card.recoveryCode ? `<div data-testid="recovery-code" data-secret style="font-family:var(--os-font-mono, monospace); font-size:var(--os-text-base); margin:6px 0; user-select:all;">${card.esc(card.recoveryCode)}</div>` : ""}
    <div style="display:flex; gap:8px; flex-wrap:wrap;">
      <button class="settings-btn" data-act="copy-recovery" ${card.busy || !card.recoveryCode ? "disabled" : ""}><i class="bi bi-clipboard" aria-hidden="true"></i> ${t("Copy")}</button>
      <button class="settings-btn" data-act="print-recovery" ${card.busy || !card.recoveryCode ? "disabled" : ""}><i class="bi bi-printer" aria-hidden="true"></i> ${t("Print")}</button>
      <button class="settings-btn settings-btn-primary" data-act="recovery-saved" data-human-only ${card.busy ? "disabled" : ""}>${t("I've saved it")}</button>
    </div></div>`;
}

/** "Show recovery code" later: behind the person's own login password. */
export function passwordHtml(card) {
  if (!card.askingPassword) return "";
  const t = (k, r) => card.t(k, r);
  return `<div data-testid="sync-code-password" style="display:flex; gap:8px; margin-top:8px; flex-wrap:wrap;">
    <input type="password" id="sync-code-password" class="settings-input" autocomplete="current-password" aria-label="${t("Your password")}" placeholder="${t("Your password")}" style="flex:1; min-width:12rem;">
    <button class="settings-btn settings-btn-primary" data-act="reveal-code" data-human-only ${card.busy ? "disabled" : ""}>${t("Show recovery code")}</button>
  </div>`;
}

/**
 * Print only the code, from a hidden frame (not the Settings window). The frame, and the code in
 * it, is removed as soon as printing ends (afterprint), or after a minute at the latest.
 */
export function printRecoveryCode(card, code, doc = document) {
  const frame = doc.createElement("iframe");
  frame.style.cssText = "position:fixed; width:0; height:0; border:0; inset-inline-start:-9999px;";
  doc.body.appendChild(frame);
  let timer = null;
  const cleanup = () => { clearTimeout(timer); frame.remove(); };
  const inner = frame.contentDocument;
  const title = card.t("AppMage sync recovery code");
  inner.open();
  inner.write(`<!DOCTYPE html><html><head><title>${card.esc(title)}</title></head><body style="font-family:sans-serif; padding:32px;">
    <h1 style="font-size:20px;">${card.esc(title)}</h1>
    <p style="font-family:monospace; font-size:22px; letter-spacing:1px;">${card.esc(code)}</p>
    <p>${card.esc(card.t("Keep this somewhere safe. It unlocks your synced data on a new computer."))}</p></body></html>`);
  inner.close();
  frame.contentWindow.addEventListener?.("afterprint", cleanup, { once: true });
  timer = setTimeout(cleanup, 60_000);
  frame.contentWindow.focus?.();
  frame.contentWindow.print();
  return cleanup;
}

/**
 * "Computers I sync to": every device that holds the sync key. Remove (the person's own) sends a
 * new key to the others; the removed one can no longer read what syncs. Report lost comes with
 * branch secure-p1 (AccountSyncService.removeComputer reason "lost" + onComputerLost hook).
 */
export function computersHtml(card, s) {
  const list = card.computers || [];
  if (!(s.on && s.hasKey) || !list.length) return "";
  const t = (k, r) => card.t(k, r);
  const rows = list.map((c) => `
    <div data-testid="sync-computer" style="display:flex; align-items:center; gap:8px; padding:4px 0; font-size:var(--os-text-sm);">
      <i class="bi ${c.kind === "phone" ? "bi-phone" : "bi-pc-display"}" aria-hidden="true"></i>
      <span style="flex:1; min-width:10rem;"><span data-i18n-skip>${card.esc(c.name || c.id)}</span>${c.here ? ` <span style="${small}">${t("(this computer)")}</span>` : ""}
        <span style="${small} display:block;">${t("Last seen: {when}", { when: card.esc(card.when(c.lastSeen ? new Date(c.lastSeen).toISOString() : null)) })}</span></span>
      ${c.here ? "" : `<button class="settings-btn" data-act="remove-computer" data-human-only data-computer="${card.esc(c.id)}" data-name="${card.esc(c.name || c.id)}" ${card.busy ? "disabled" : ""}>${t("Remove")}</button>`}
    </div>`).join("");
  return `<div data-testid="sync-computers" style="margin-top:10px;">
    <div style="font-size:var(--os-text-sm); font-weight:600;">${t("Computers I sync to")}</div>${rows}</div>`;
}
