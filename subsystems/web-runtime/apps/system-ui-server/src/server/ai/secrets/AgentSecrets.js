// AgentSecrets -- the Assistant uses keyring secrets by name and never sees a value
// (design §20.5).
//
//   list      names, keyrings and kinds only (a locked keyring is listed as locked)
//   value     resolves a name for secret_type / secret_env; the value goes to the terminal,
//             never into a tool result, and is remembered for redaction in that conversation
//   generate  creates a random password server-side, stores it, returns the name only
//   redact    replaces every secret value (used in the conversation, or in any unlocked
//             keyring) in text bound for the model or the history with "••••"
//
// A locked keyring is opened only through the OS's own unlock prompt (KeyringService).
import crypto from "node:crypto";
import { siteOf } from "./SiteMatch.js";
import { isTypedRef, typedValue, typedValues } from "./TypedSecrets.js";

export const MASK = "••••";
const MIN_REDACT_LENGTH = 6; // shorter keyring values ("admin", "1234") would mangle ordinary text
const NAME_MAX = 120;

export class AgentSecrets {
  /** @param {{ keyring: () => Promise<object|null>, log?: object }} options */
  constructor({ keyring, log = null, clipboardText = null }) {
    this.keyring = keyring;
    this.log = log;
    // The clipboard's text, read for a fill or a keep only (never returned).
    this.clipboardText = clipboardText;
    this.usedByThread = new Map(); // threadId -> Set(value)
    this.createdByThread = new Map(); // threadId -> Set(lowercased name): secret_generate made it here
  }

  async _service() {
    const service = await this.keyring();
    if (!service?.getDatabases) throw Object.assign(new Error("The keyring is not available here."), { code: "KEYRING_UNAVAILABLE" });
    return service;
  }

  async _keyrings(service) {
    return (await service.getDatabases()).map((k) => ({ name: String(k.name || k.path), path: k.path, isDefault: k.isDefault === true, locked: k.locked === true }));
  }

  /** Names, keyrings and kinds; never a value. */
  async list(target = null, browserTarget = target) {
    const service = await this._service();
    const secrets = [];
    const locked = [];
    for (const keyring of await this._keyrings(service)) {
      if (keyring.locked) { locked.push(keyring.name); continue; }
      const result = await service.listCredentials({ path: keyring.path });
      if (!result?.success) throw new Error("Login metadata unavailable");
      for (const item of result.items || []) {
        const attrs = item.attributes || {};
        const profileId = attrs.browserProfileId ?? "default";
        if (target && (attrs.origin !== target.origin || profileId !== target.profileId)) continue;
        if (attrs.kind === "browser-password") {
          if (browserTarget?.origin !== attrs.origin || browserTarget?.profileId !== profileId) continue;
          if (!keyring.isDefault || !attrs.origin || (await siteOf(attrs.origin))?.origin !== attrs.origin) continue;
          secrets.push({ kind: attrs.kind, origin: attrs.origin, profileId, name: String(attrs.username || ""), username: String(attrs.username || ""),
            createdBy: attrs.createdBy === "org.appmage.Agent" ? attrs.createdBy : "org.appmage.Browser" });
        } else if (!target || attrs.type === "website login") {
          secrets.push({ name: item.label, keyring: keyring.name, kind: kindOf(item), ...accountOf(item) });
        }
      }
    }
    return { secrets, ...(locked.length ? { locked, hint: "Secrets in a locked keyring are found when you use them by name: the user unlocks it in the OS prompt." } : {}) };
  }

  async loginSummary(target, names = new Map()) {
    const service = await this._service();
    const logins = [];
    const counts = new Map();
    const profileName = id => names.get(id) || (id === "default" ? "Default" : "another profile");
    for (const database of await this._keyrings(service)) {
      if (database.locked) continue;
      const result = await service.listCredentials({ path: database.path });
      if (!result?.success) throw new Error("Unavailable metadata");
      for (const { attributes: a } of result.items || []) {
        if (a?.origin !== target.origin || !a.username ||
            (a.kind === "browser-password" ? !database.isDefault : a.type !== "website login")) continue;
        const id = a.browserProfileId ?? "default";
        if (id === target.profileId) logins.push({ username: String(a.username) });
        else counts.set(id, (counts.get(id) || 0) + 1);
      }
    }
    return { profile: profileName(target.profileId), logins,
      otherProfiles: logins.length ? [] : [...counts].map(([id, count]) => ({ name: profileName(id), count })) };
  }

  /** Metadata only. Keep the lookup token separate from the display username:
   * a saved username can itself be "clipboard" or look like a typed reference. */
  async prepareFill(args, intent, userText) {
    const name = String(args?.name ?? "").trim() || undefined;
    if (isTypedRef(name) || name?.toLowerCase() === "clipboard") return null;
    const page = await siteOf(intent.origin);
    if (!page) throw Object.assign(new Error("Select a secure page."), { code: "INVALID_SITE" });
    const website = { origin: page.origin, site: page.site, profileId: intent.profileId, userText };
    const { item, keyring } = await this._resolve(name, { website, keyring: args?.keyring, metadataOnly: true, noPrompt: true });
    if (item.attributes?.origin !== intent.origin || !(item.attributes.kind === "browser-password" ||
        item.attributes.type === "website login")) return null;
    const username = String(item.attributes?.username ?? "");
    return { username, id: item.id, path: keyring.path, label: item.label };
  }

  async recordRefusal({ threadId, name, keyring, intent, userText, outcome }) {
    if (intent?.origin && intent.account?.id && intent.account.path) {
      await this.recordUse({ id: intent.account.id, path: intent.account.path, threadId, origin: intent.origin, outcome });
      return;
    }
    if (!intent?.origin || !intent.profileId || !name || /^typed-|^clipboard$/iu.test(name)) return;
    try {
      const page = await siteOf(intent.origin);
      if (!page || page.origin !== intent.origin) return;
      const website = { origin: page.origin, site: page.site, profileId: intent.profileId, userText };
      const found = await this._resolve(name, { keyring, website, metadataOnly: true, noPrompt: true });
      const item = found.item;
      if (item?.attributes?.origin !== intent.origin || !item.id) return;
      if (item.attributes.kind !== "browser-password" && item.attributes.type !== "website login") return;
      await this.recordUse({ id: item.id, path: found.keyring.path, threadId, origin: page.origin, outcome });
    } catch { /* An unresolved or locked item has only the thread entry. */ }
  }

  async recordUse(entry) {
    // The page may already have received the fill. Never repeat it on a history write failure.
    try {
      if (await (await this.keyring()).recordAssistantUse?.(entry)) return;
    } catch { /* keep storage errors out of the conversation */ }
    this.log?.warn?.("Assistant login history unavailable");
  }

  /** The item named `name` (exact label, case-insensitive), unlocking through the OS prompt. */
  async _resolve(name, { keyring: only = null, noPrompt = false, website = null, metadataOnly = false } = {}) {
    const bySite = website && name === undefined;
    const wanted = bySite ? "" : cleanName(name);
    const service = await this._service();
    const keyrings = (await this._keyrings(service)).filter((k) => website || !only || k.name.toLowerCase() === String(only).toLowerCase());
    if (!keyrings.length) throw Object.assign(new Error(`No keyring named "${only}".`), { code: "KEYRING_NOT_FOUND" });
    const matches = [];
    // "my Corpus Shop password" names a website login by its site's name, not always
    // its exact label ("Corpus Shop account"). Website logins only: a name that is part of one
    // label, or is its site, finds it when nothing has the exact name.
    const near = [];
    const accounts = [];
    const lower = wanted.toLowerCase();
    const search = async (k) => {
      const result = metadataOnly ? await service.listCredentials({ path: k.path }) : await service.getSecrets({ path: k.path });
      if (metadataOnly && !result?.success) throw new Error("Login metadata unavailable");
      const { items = [] } = result;
      for (const item of items) {
        const attrs = item.attributes || {};
        if (attrs.kind === "browser-password" && (!website || !k.isDefault)) continue;
        if (website && (attrs.browserProfileId ?? "default") !== website.profileId) continue;
        if (website && attrs.origin === website.origin && (attrs.kind === "browser-password" || attrs.site === website.site)) {
          accounts.push({ item, keyring: k });
        }
        if (only && k.name.toLowerCase() !== String(only).toLowerCase()) continue;
        const label = String(item.label).toLowerCase();
        if (label === lower) matches.push({ item, keyring: k });
        else if (website && attrs.origin === website.origin &&
          String(attrs.username || "").toLowerCase() === lower) near.push({ item, keyring: k });
        else if (!website && item.attributes?.type === "website login" && lower.length >= 3
          && (label.includes(lower) || String(item.attributes?.site || "").toLowerCase() === lower)) near.push({ item, keyring: k });
      }
    };
    for (const k of keyrings.filter((x) => !x.locked)) await search(k);
    if (!matches.length && !noPrompt) {
      // Only then ask the user to unlock: the OS's own prompt, never typed by the Assistant.
      for (const k of keyrings.filter((x) => x.locked)) {
        if (await service.promptUnlock?.({ name: k.name, path: k.path })) await search(k);
        if (matches.length) break;
      }
    }
    if (bySite && accounts.length < 2) {
      if (accounts.length === 1 && (!only || accounts[0].keyring.name === only)) return accounts[0];
      throw Object.assign(new Error("No matching saved login available for this profile and site."), { code: "SECRET_NOT_FOUND" });
    }
    if (accounts.length > 1) {
      // Never trust an account suggested by the model or the page. Match whole
      // names in the person's own task, including addresses and dotted names.
      const username = row => String(row.item.attributes.username || "").trim();
      const named = accounts.filter(row => {
        const value = username(row);
        if (!value) return false;
        const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
        return new RegExp(`(?:^|[^\\p{L}\\p{N}_.+@-])${escaped}(?![\\p{L}\\p{N}_.+@-])`, "u").test(website.userText);
      });
      const choices = [...new Set(accounts.map(username).filter(Boolean))];
      if (metadataOnly && !bySite && !matches.length && !near.length) {
        throw Object.assign(new Error("No matching saved login. Saved usernames: " + JSON.stringify(choices)), { code: "SECRET_NOT_FOUND" });
      }
      const candidates = bySite ? accounts : matches.length ? matches : near;
      if (named.length !== 1 || !candidates.some(row => row.item === named[0].item && row.keyring === named[0].keyring)) {
        throw Object.assign(new Error("Ask the person which username to use: " + JSON.stringify(choices)),
          { code: "ACCOUNT_CHOICE_REQUIRED" });
      }
      return named[0];
    }
    if (!matches.length && near.length === 1) return near[0];
    if (!matches.length && near.length > 1) throw Object.assign(new Error(`Several saved logins match "${wanted}": ${near.map((m) => `"${m.item.label}"`).join(", ")}; give the exact name.`), { code: "SECRET_AMBIGUOUS" });
    if (!matches.length) throw Object.assign(new Error(`No secret named "${wanted}" (secret_list lists them; a locked keyring stays locked until the user unlocks it).`), { code: "SECRET_NOT_FOUND" });
    if (matches.length > 1) throw Object.assign(new Error(`"${wanted}" is in several keyrings (${matches.map((m) => m.keyring.name).join(", ")}); give keyring.`), { code: "SECRET_AMBIGUOUS" });
    return matches[0];
  }

  /** The value for a terminal (never returned to the model); remembered for redaction. */
  async value(threadId, name, options = {}) {
    const { item } = await this._resolve(name, options);
    if (item.attributes?.type === "website login" || item.attributes?.kind === "browser-password") {
      throw Object.assign(new Error("Use the saved login on its website."), { code: "WEBSITE_ONLY" });
    }
    if (!isPersonsPassword(item)) {
      throw Object.assign(new Error(`"${item.label}" belongs to an app or an account of this computer; the Assistant can use only passwords the person saved in Wallet or it made itself.`), { code: "SECRET_NOT_FOR_ASSISTANT" });
    }
    const value = String(item.secret ?? "");
    if (!value) throw Object.assign(new Error(`The secret "${item.label}" is empty.`), { code: "SECRET_EMPTY" });
    const used = this.usedByThread.get(threadId) || new Set();
    used.add(value);
    this.usedByThread.set(threadId, used);
    this.log?.info?.("AgentSecrets: secret used", { threadId, name: item.label });
    return value;
  }

  /**
   * Creates a random password and stores it; returns its name only. With `site` (the sign-up
   * page) it is a website login bound to that site (secret_fill fills it nowhere else) and is
   * the record of the account: site, username, created date -- never the value.
   */
  /** A value this conversation used, so any echo of it is masked. */
  _remember(threadId, value) {
    const used = this.usedByThread.get(threadId) || new Set();
    used.add(value);
    this.usedByThread.set(threadId, used);
  }

  async generate(threadId, { name, length = 24, symbols = true, keyring = null, site = null, username = null, from = null, profileId = "default", verifyPage = null } = {}) {
    const label = cleanName(name);
    const where = site ? await siteOf(site) : null;
    if (site && !where) throw Object.assign(new Error(`"${site}" is not a web address a password can be saved for (https, or http on this machine). Give the page's address (browser.page.read shows it), not an email.`), { code: "INVALID_SITE" });
    const size = Math.max(12, Math.min(Math.round(Number(length) || 24), 128));
    const service = await this._service();
    const keyrings = await this._keyrings(service);
    if (where && (typeof username !== "string" || !username.trim() || username.length > 200)) {
      throw Object.assign(new Error("Provide a username for this website login."), { code: "USERNAME_REQUIRED" });
    }
    const defaults = keyrings.filter(k => k.isDefault);
    const target = where ? (defaults.length === 1 ? defaults[0] : null)
      : keyring ? keyrings.find(k => k.name.toLowerCase() === String(keyring).toLowerCase()) : defaults[0] || keyrings[0];
    if (!target) throw Object.assign(new Error(keyring ? `No keyring named "${keyring}".` : "There is no keyring."), { code: "KEYRING_NOT_FOUND" });
    if (target.locked && !(await service.promptUnlock?.({ name: target.name, path: target.path }))) {
      throw Object.assign(new Error(`The keyring "${target.name}" is locked and was not unlocked.`), { code: "KEYRING_LOCKED" });
    }
    const { items = [] } = await service.getSecrets({ path: target.path });
    if (where && username && items.some(({ attributes: a }) =>
      (a?.kind === "browser-password" || a?.type === "website login") &&
      a.origin === where.origin && (a.browserProfileId ?? "default") === profileId &&
      a.username === String(username).slice(0, 200))) {
      throw Object.assign(new Error("This account already has a saved login."), { code: "SECRET_EXISTS" });
    }
    if (items.some((i) => String(i.label).toLowerCase() === label.toLowerCase())) {
      throw Object.assign(new Error(`A secret named "${label}" already exists in "${target.name}"; pick another name.`), { code: "SECRET_EXISTS" });
    }
    // `secrets keep`: the person's own password (a typed reference, or the clipboard's
    // text read here) saved instead of a new one.
    const kept = from ? (isTypedRef(from) ? typedValue(from) : (from === "clipboard" ? await this.clipboardText?.() : null)) : null;
    if (from && !kept) throw Object.assign(new Error(`Nothing to keep under "${from}" (a typed password reference, or "clipboard" holding text).`), { code: "TYPED_EXPIRED" });
    const value = kept || randomPassword(size, symbols !== false);
    const attributes = where
      ? { type: "website login", site: where.site, origin: where.origin, ...(profileId === "default" ? {} : { browserProfileId: profileId }), ...(username ? { username: String(username).slice(0, 200) } : {}), createdBy: "org.appmage.Agent" }
      : { type: "password", createdBy: "org.appmage.Agent" };
    if (where && verifyPage && !await verifyPage()) throw Object.assign(new Error("The sign-up page changed."), { code: "NAVIGATED" });
    const id = crypto.randomUUID();
    const saved = await service.saveSecret({ path: target.path, item: { id, label, secret: value, attributes } });
    if (saved?.success === false) throw Object.assign(new Error(saved.error || "The keyring did not save it."), { code: "SECRET_SAVE_FAILED" });
    if (where) await this.recordUse({ path: target.path, id, threadId, origin: where.origin, outcome: "generated" });
    const used = this.usedByThread.get(threadId) || new Set();
    used.add(value);
    this.usedByThread.set(threadId, used);
    const created = this.createdByThread.get(threadId) || new Set();
    created.add(label.toLowerCase());
    this.createdByThread.set(threadId, created);
    this.log?.info?.("AgentSecrets: password generated and stored", { threadId, name: label, keyring: target.name, length: size });
    return { name: label, keyring: target.name, length: kept ? undefined : size, stored: true, ...(kept ? { kept: true } : {}), ...(where ? { site: where.site, ...(username ? { username: String(username).slice(0, 200) } : {}) } : {}) };
  }

  /**
   * The value to fill into `pageUrl`, only if the secret is a website login saved for that site.
   * Remembered for redaction like any used value; never returned to the model.
   */
  async fillValue(threadId, name, pageUrl, options = {}) {
    // A password the person gave in their own words, kept under a reference when it
    // arrived; it is filled on the page they are on (they approve the fill), never shown.
    const fromClipboard = String(name || "").trim().toLowerCase() === "clipboard";
    if (isTypedRef(name) || fromClipboard) {
      // "clipboard": what the person copied, read here and never returned or logged.
      const value = fromClipboard ? await this.clipboardText?.() : typedValue(name);
      if (!value && fromClipboard) throw Object.assign(new Error("The clipboard holds no single line of text to paste as a password."), { code: "CLIPBOARD_EMPTY" });
      if (!value) throw Object.assign(new Error(`"${name}" is no longer kept (references last this session). Ask the person to give it again.`), { code: "TYPED_EXPIRED" });
      const page = await siteOf(pageUrl);
      if (!page) throw Object.assign(new Error("The page is not a web page a password can be filled on (https, or http on this machine)."), { code: "INVALID_SITE" });
      this._remember(threadId, value);
      return { value, site: page.site, label: fromClipboard ? "clipboard" : name, typed: true };
    }
    const page = await siteOf(pageUrl);
    if (!page) throw Object.assign(new Error("A secure website is required."), { code: "INVALID_SITE" });
    const website = { profileId: options.profileId, origin: page.origin, site: page.site, userText: String(options.userText || "") };
    if (!website.profileId) throw Object.assign(new Error("An active Browser profile is required."), { code: "NO_PROFILE" });
    const { item, keyring } = await this._resolve(name, { keyring: options.keyring, website });
    const expected = options.expectedAccount;
    if (expected && (expected.id !== item.id || expected.path !== keyring.path ||
        expected.label !== item.label || expected.username !== String(item.attributes?.username ?? ""))) {
      throw Object.assign(new Error("The saved login changed. Ask again."), { code: "ACCOUNT_CHANGED" });
    }
    const attrs = item.attributes || {};
    if (!attrs.site && attrs.kind !== "browser-password") {
      throw Object.assign(new Error("This item is not a website login."), { code: "SECRET_NO_SITE" });
    }
    if (attrs.origin !== page.origin || (attrs.site && attrs.site !== page.site)) {
      throw Object.assign(new Error("The saved login belongs to another origin."), { code: "SITE_MISMATCH" });
    }
    const value = String(item.secret ?? "");
    if (!value) throw Object.assign(new Error("The saved login is empty."), { code: "SECRET_EMPTY" });
    this._remember(threadId, value);
    return { value, site: page.site, label: item.label, itemId: item.id, keyringPath: keyring.path };

  }

  /** The site a secret is saved for, without a value (for the approval card). */
  async siteFor(name, options = {}) {
    try { const { item } = await this._resolve(name, { ...options, noPrompt: true }); return item.attributes?.site || null; } catch { return null; }
  }

  /** Every value to hide from this conversation: those it used, and all unlocked keyrings'. */
  async _values(threadId) {
    const values = new Set([...(this.usedByThread.get(threadId) || []), ...typedValues()]);
    try {
      const service = await this.keyring();
      for (const db of service?.unlockedDatabases?.values?.() || []) {
        for (const item of db?.items || []) if (item?.secret) values.add(String(item.secret));
      }
    } catch { /* keyring unavailable: the used values still apply */ }
    return [...values].filter((v) => v.length >= MIN_REDACT_LENGTH).sort((a, b) => b.length - a.length);
  }

  /** `text` with every secret value replaced, as is and in the common ways to write it. */
  async redact(threadId, text) {
    if (typeof text !== "string" || !text) return text;
    let out = text;
    for (const value of await this._values(threadId)) {
      for (const form of writtenForms(value)) {
        if (form && out.includes(form)) out = out.split(form).join(MASK);
      }
    }
    return out;
  }

  /** Whether this conversation created the secret (secret_generate): using it asks nothing more. */
  createdIn(threadId, name) { return this.createdByThread.get(threadId)?.has(String(name ?? "").trim().toLowerCase()) === true; }

  forget(threadId) { this.usedByThread.delete(threadId); this.createdByThread.delete(threadId); }
}

function cleanName(name) {
  const label = String(name ?? "").trim();
  if (!label || label.length > NAME_MAX || /[\u0000-\u001f]/u.test(label)) throw Object.assign(new Error(`A secret name must be 1-${NAME_MAX} printable characters.`), { code: "INVALID_SECRET_NAME" });
  return label;
}

/** The account record a website login carries: never the value. */
function accountOf(item) {
  const a = item?.attributes || {};
  const out = {};
  if (a.site) out.site = String(a.site);
  if (a.username || a.user) out.username = String(a.username || a.user);
  if (item?.created) out.created = new Date(item.created).toISOString().slice(0, 10);
  return out;
}

// What a person can write on an item in Wallet. Anything else on it was put there by the program that owns it
// (a sign-in, a provider key, a signing key, an app's secret, another program's item).
const PERSONS_ATTRIBUTES = new Set(["username", "user", "url", "website", "notes"]);
export function isPersonsPassword(item) {
  const attributes = item?.attributes || {};
  if (attributes.type === "password") return true;
  return Object.keys(attributes).every((key) => PERSONS_ATTRIBUTES.has(key));
}

function writtenForms(value) {
  const bytes = Buffer.from(value, "utf8");
  const base64 = bytes.toString("base64").replace(/=+$/u, "");
  return new Set([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), base64, base64.replaceAll("+", "-").replaceAll("/", "_"),
    bytes.toString("hex"), bytes.toString("hex").toUpperCase(), [...value].reverse().join("")]);
}

function kindOf(item) {
  const a = item?.attributes || {};
  return String(a.type || a.kind || (a.url || a.origin ? "website login" : "password"));
}

function randomPassword(length, symbols) {
  const alphabet = `ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789${symbols ? "-_.:!@#%+=" : ""}`;
  let out = "";
  while (out.length < length) {
    for (const byte of crypto.randomBytes(length * 2)) {
      if (byte < 256 - (256 % alphabet.length)) out += alphabet[byte % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}
