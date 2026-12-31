// sync-p1 (account-sync.md "What follows the person"): the person's apps, online accounts and
// Wi-Fi as sync records, encrypted with the person's sync key like every other kind. One adapter
// per kind turns what this login holds into records ({id, data}) and takes in what came from the
// person's other computers. The engine (SyncEngine) settles order and conflicts; the adapters only
// decide what a record carries and what applying it means here.
//
// - Apps: Store app ids only, never app data. A new computer offers them (or installs them when
//   the person chose "install automatically") through the Store's verified install path.
//   Uninstalling here takes the app off the person's list; it never uninstalls elsewhere. An app that
//   is switched off here stays on the list and isn't offered.
// - Online accounts: password, app-password and API-key accounts carry their credentials, so they
//   work at once. OAuth accounts (Google, Microsoft) never carry a token: several providers revoke
//   a whole token family when a refresh token is reused, and each device must stay separately
//   revocable. They arrive pre-filled as "Tap to finish signing in". Device-linked sessions
//   (WhatsApp, Signal, Telegram) and CLI sign-ins stay on the computer that made them.
// - Wi-Fi: saved WPA-Personal and open networks. The passphrase is the one the person typed on
//   this computer (kept in their keyring; iwd never gives it back). Enterprise (802.1X) networks
//   stay here: they use per-device identities and certificates. A network from another computer
//   is joined with its synced secret when the person allows it (per network, or "join
//   automatically" for the category); a hidden network is never probed for automatically.
import { createHash } from "node:crypto";

const idOf = (prefix, value) => `${prefix}-${createHash("sha256").update(String(value)).digest("hex").slice(0, 24)}`;

// ── apps ──
export const APP_KINDS = new Set(["app", "web"]);

export function appsAdapter({ store }) {
  return {
    kind: "apps",
    async local() {
      const installed = await store.installed();
      return Object.entries(installed || {})
        .filter(([, app]) => APP_KINDS.has(app?.kind) && !app?.disabled)
        .map(([appId, app]) => ({ id: appId, data: { appId, name: String(app.name || appId).slice(0, 120), kind: app.kind } }));
    },
    /** The account's apps not installed here: installed now when `auto`, otherwise offered. */
    async apply(items, { auto = false, here = [] } = {}) {
      const have = new Set([...here.map((i) => i.id), ...Object.keys((await store.installed()) || {})]);
      const missing = items.filter((i) => !have.has(i.id) && /^[A-Za-z0-9._-]{1,128}$/u.test(i.id));
      const offered = [];
      const installed = [];
      for (const item of missing) {
        if (!auto) { offered.push({ appId: item.id, name: item.data?.name || item.id }); continue; }
        try {
          // The Store's own path: verified package, store key; an app asking for permissions
          // waits for the person (acceptPermissions names none), so it is offered instead.
          await store.install({ appId: item.id, acceptPermissions: [] });
          installed.push(item.id);
        } catch (error) {
          offered.push({ appId: item.id, name: item.data?.name || item.id, reason: error.code || "INSTALL_FAILED" });
        }
      }
      return { offered, installed };
    },
  };
}

// ── online accounts ──
const CARRIES_SECRET = new Set(["credentials", "api_key"]);
const STAYS_HERE_TYPES = new Set(["qr_pairing", "phone_code"]);

/** How an online account follows the person: "secret" | "sign-in" (OAuth, no token) | null (stays here). */
export function accountRule(account, provider = null) {
  const mode = String(account?.authMode || provider?.authMode || "credentials");
  const type = String(provider?.authType || account?.authType || "");
  if (mode === "cli_session" || STAYS_HERE_TYPES.has(type)) return null;
  if (mode === "oauth2" || type === "oauth2") return "sign-in";
  return CARRIES_SECRET.has(mode) ? "secret" : null;
}

// Token-free by construction (sync-p1 review): what a record may hold comes from the provider's
// own metadata, never from whatever the stored account happens to contain. config keeps only the
// provider's non-secret form fields; credentials only its form fields (what the person typed);
// services only the provider's supported services, each with `enabled` and `syncIntervalMinutes`.
// A name that looks like a token is refused even if a provider declared it. A sign-in (OAuth)
// record carries no config and no credentials at all.
const TOKEN_LIKE = /token|refresh|oauth|session|cookie|bearer|assertion|code_?verifier/iu;
const SERVICE_FIELDS = { enabled: "boolean", syncIntervalMinutes: "number" };
const primitive = (v) => ["string", "number", "boolean"].includes(typeof v) && (typeof v !== "string" || v.length <= 2048);

function formFields(provider) {
  let fields = [];
  try { fields = provider?.getAuthSpec?.()?.fields || []; } catch { fields = []; }
  return fields.filter((f) => f?.name && !TOKEN_LIKE.test(f.name));
}

function pick(source, names) {
  const out = {};
  if (!source || typeof source !== "object") return out;
  for (const name of names) if (Object.hasOwn(source, name) && primitive(source[name])) out[name] = source[name];
  return out;
}

function allowedServices(services, provider) {
  const out = {};
  for (const name of provider?.supportedServices || []) {
    const s = services?.[name];
    if (!s || typeof s !== "object") continue;
    const kept = {};
    for (const [field, type] of Object.entries(SERVICE_FIELDS)) if (typeof s[field] === type) kept[field] = s[field];
    if (Object.keys(kept).length) out[name] = kept;
  }
  return out;
}

const accountData = (account, rule, credentials, provider) => {
  const fields = formFields(provider);
  return {
    providerId: String(account.providerId || ""),
    label: String(account.label || "").slice(0, 120),
    username: String(account.username || "").slice(0, 200),
    displayName: String(account.displayName || "").slice(0, 120),
    services: allowedServices(account.services, provider),
    rule,
    ...(rule === "secret" ? {
      config: pick(account.config, fields.filter((f) => f.type !== "password").map((f) => f.name)),
      credentials: pick(credentials, fields.map((f) => f.name)),
    } : {}),
  };
};

export function accountsAdapter({ accounts, providerOf = () => null }) {
  return {
    kind: "accounts",
    /** False while a stored list can't be read: an account that shows up later wasn't added again. */
    whole: () => accounts.accountListWhole?.() !== false,
    async local() {
      const list = await accounts.listAccounts();
      const out = [];
      for (const account of list || []) {
        if (!account?.id || account.scope === "device") continue;
        const provider = providerOf(account.providerId);
        // No provider metadata here: nothing to allow-list from, so nothing is sent.
        if (!provider) continue;
        const rule = accountRule(account, provider);
        if (!rule) continue;
        let credentials = null;
        if (rule === "secret") {
          try { credentials = await accounts.getCredentials(account.id); } catch (error) {
            // A locked keyring: skip the round (retried later) rather than send the account without
            // its secret, or leave it out (which would read as a delete).
            throw Object.assign(new Error("Your keyring is locked, so online accounts can't sync yet."), { code: "SYNC_KEYRING_LOCKED", cause: error.code || error.message });
          }
        }
        const data = accountData(account, rule, credentials, provider);
        // A secret account without its secret would replace a working copy elsewhere: not sent.
        if (rule === "secret" && !Object.keys(data.credentials).length) continue;
        out.push({ id: String(account.id), data });
      }
      return out;
    },
    /** Accounts from the person's other computers: added at once (with their secret), or waiting for a sign-in. */
    async apply(items, { here = [] } = {}) {
      const have = new Set(here.map((i) => i.id));
      const added = [];
      const signIn = [];
      const failed = [];
      for (const { id, data } of items) {
        // "here" and not in `here`: local() had to leave it out, and what is on this computer stays as it is.
        if (have.has(id) || !data?.providerId || accounts.accountState?.(id) === "here") continue;
        const rule = accountRule({ authMode: data.rule === "sign-in" ? "oauth2" : undefined, ...data }, providerOf(data.providerId));
        if (rule === "sign-in" || data.rule === "sign-in") { signIn.push({ id, providerId: data.providerId, label: data.label, username: data.username }); continue; }
        if (rule !== "secret" || !data.credentials) continue;
        try {
          await accounts.addAccount({ id, providerId: data.providerId, label: data.label, username: data.username, displayName: data.displayName, services: data.services, config: data.config, credentials: data.credentials });
          added.push(id);
        } catch (error) {
          failed.push({ id, providerId: data.providerId, label: data.label, reason: error.code || "ADD_FAILED" });
        }
      }
      return { added, signIn, failed };
    },
  };
}

// ── Wi-Fi ──
export const WIFI_SYNCED_TYPES = new Set(["psk", "open"]);
export const wifiId = (ssid) => idOf("wifi", ssid);

/**
 * secrets: { load(): {[ssid]: {type, secret, hidden}}, save(map) } in the person's keyring.
 * network: NetworkService (getKnownNetworks, getOrderedNetworks, connectWifi, connectHiddenWifi, getWifiStatus).
 */
export function wifiAdapter({ network, secrets }) {
  let read = false;
  return {
    kind: "wifi",
    /** False when the Wi-Fi service didn't answer: a network that shows up later wasn't added again. */
    whole: () => read,
    async local() {
      const known = await network.getKnownNetworks().then((list) => { read = true; return list; }, () => { read = false; return []; });
      const saved = (await secrets.load()) || {};
      const out = [];
      for (const n of known) {
        const type = String(n.type || "");
        if (!n.ssid || !WIFI_SYNCED_TYPES.has(type)) continue; // 802.1X stays here
        const secret = type === "psk" ? saved[n.ssid]?.secret : null;
        if (type === "psk" && !secret) continue; // typed before sync-p1, or elsewhere: nothing to send
        out.push({ id: wifiId(n.ssid), data: { ssid: String(n.ssid), type, hidden: Boolean(n.hidden), ...(secret ? { secret } : {}) } });
      }
      return out;
    },
    /** Networks from the person's other computers: their secrets kept here, ready to join. */
    async apply(items, { here = [], auto = false } = {}) {
      const have = new Set(here.map((i) => i.data?.ssid));
      const saved = (await secrets.load()) || {};
      let changed = false;
      const offered = [];
      for (const { data } of items) {
        if (!data?.ssid || !WIFI_SYNCED_TYPES.has(data.type) || have.has(data.ssid)) continue;
        if (data.type === "psk" && data.secret && saved[data.ssid]?.secret !== data.secret) {
          saved[data.ssid] = { type: data.type, secret: String(data.secret), hidden: Boolean(data.hidden), synced: true };
          changed = true;
        }
        offered.push({ ssid: data.ssid, type: data.type, hidden: Boolean(data.hidden) });
      }
      if (changed) await secrets.save(saved);
      const joined = auto ? await this.joinVisible(offered) : null;
      return { offered: offered.filter((o) => o.ssid !== joined), joined };
    },
    /** "Join automatically": one visible, non-hidden synced network while Wi-Fi is not connected. */
    async joinVisible(offered) {
      if (!offered.length) return null;
      const status = await network.getWifiStatus().catch(() => null);
      if (!status || status.connected || status.enabled === false) return null;
      const visible = (await network.getOrderedNetworks(false).catch(() => [])) || [];
      const pick = offered.find((o) => !o.hidden && visible.some((n) => n.ssid === o.ssid && n.type === o.type));
      if (!pick) return null;
      return (await this.join(pick.ssid).catch(() => null)) ? pick.ssid : null;
    },
    /** Join one synced network (the person allowed it). */
    async join(ssid) {
      const saved = (await secrets.load()) || {};
      const entry = saved[ssid];
      if (!entry) throw Object.assign(new Error(`${ssid} is not one of your synced networks.`), { code: "WIFI_NOT_SYNCED" });
      const password = entry.type === "psk" ? entry.secret : undefined;
      const result = entry.hidden ? await network.connectHiddenWifi({ ssid, password }) : await network.connectWifi({ ssid, password, security: entry.type });
      return result?.success !== false;
    },
  };
}
