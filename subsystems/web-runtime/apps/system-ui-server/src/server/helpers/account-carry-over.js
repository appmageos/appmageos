// The AppMage Account sign-in carried from the live session into
// the installed system (First-Run Experience and Connectivity spec §1 "First login", §5).
//
// The installer writes one file into the new person's home while it is created at install time
// (appmage-installerd create_first_home_on_target -> appmage-userctl create, which gives homed a
// private skeleton directory on tmpfs holding it). It is owned by the person, 0600, and never in
// the provisioning directory. The home is on the encrypted var when the drive is encrypted; on an
// unencrypted install (portable USB, no TPM, opted out) the file is plain text on disk until the
// first login rotates the token and deletes it (coordinator, 2026-12-17: kept, so the installed
// system comes up fully connected; its join consent expires 24 h after it was given):
//
//   ~/.config/appmage/pending/appmage-account.json
//   { schemaVersion: 1, refreshToken?: "...", joinAtInstall?: true, portalUrl, account: { email, name, subscriptionId } }
//
// joinAtInstall: the person allowed "join the computer you install" when
// signing in in the live session; the first refresh here joins this computer as a new one of the
// account (OSPortal OAuthServer.joinAtFirstStart). Only meaningful with a refresh token.
//
// With refreshToken, AppMageAccountService.applyCarriedSignIn() imports it at first login (rotates
// it at the portal, saves it in the keyring, deletes the file). Without one (the person unticked
// "Keep me signed in", or the import failed) it is only a hint: the first login offers
// "Sign back in as <email>", and the file goes once they sign in or dismiss it. The path is also
// named in appmage_dbus_server/users.py (CARRY_OVER_RELATIVE); keep the two the same.
import os from "node:os";
import path from "node:path";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";

export const CARRY_OVER_RELATIVE = ".config/appmage/pending/appmage-account.json";
export const CARRY_OVER_SCHEMA = 1;

export const carriedSignInPath = (home = os.homedir()) => path.join(home, CARRY_OVER_RELATIVE);

const text = (value, max) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, max);
// The portal's refresh tokens are opaque URL-safe strings; anything else is not one.
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/u;

/** The account named in a carried file, without any secret: { email, name, subscriptionId }. */
export function accountHint(raw = {}) {
  const account = raw && typeof raw === "object" ? raw : {};
  const hint = { email: text(account.email, 200), name: text(account.name, 120), subscriptionId: text(account.subscriptionId, 120) };
  return hint.email || hint.name ? hint : null;
}

/**
 * The carried file, checked: { refreshToken|null, portalUrl, account } or null when there is none.
 * Throws { code: "CARRY_OVER_UNREADABLE" } (never with the file's text) when it can't be used.
 */
export async function readCarriedSignIn(file) {
  let raw;
  try { raw = await readFile(file, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw Object.assign(new Error("The carried sign-in could not be read."), { code: "CARRY_OVER_UNREADABLE" });
  }
  let data;
  try { data = JSON.parse(raw); } catch { data = null; }
  const account = accountHint(data?.account);
  if (!data || typeof data !== "object" || data.schemaVersion !== CARRY_OVER_SCHEMA || !account) {
    throw Object.assign(new Error("The carried sign-in is not in a form this system knows."), { code: "CARRY_OVER_UNREADABLE" });
  }
  const token = typeof data.refreshToken === "string" && TOKEN_RE.test(data.refreshToken) ? data.refreshToken : null;
  return { refreshToken: token, joinAtInstall: Boolean(token) && data.joinAtInstall === true, portalUrl: text(data.portalUrl, 300).replace(/\/+$/u, ""), account };
}

/** Replace the file with the hint only (no secret): written to a new 0600 file, then renamed over it. */
export async function writeSignBackInHint(file, { account, portalUrl = "" }) {
  const hint = accountHint(account);
  if (!hint) { await unlink(file).catch(() => {}); return null; }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ schemaVersion: CARRY_OVER_SCHEMA, portalUrl: text(portalUrl, 300), account: hint, signBackIn: true })}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try { await rename(temporary, file); } catch (error) { await unlink(temporary).catch(() => {}); throw error; }
  return hint;
}

export async function removeCarriedSignIn(file) {
  await unlink(file).catch((error) => { if (error.code !== "ENOENT") throw error; });
}
