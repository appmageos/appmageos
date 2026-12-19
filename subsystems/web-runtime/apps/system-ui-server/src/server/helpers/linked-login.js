// Which AppMage identity this local login is linked to, for the machine heartbeat (MageLink maps a
// member to their login here: access profiles, the computer page). Ids only: one file per login,
// /var/lib/appmage/linked-logins/<uid>.json = {portalUserId}, owned by that login (the directory is
// sticky and world-writable, like /tmp). The machine agent believes a file only when its owner is
// the uid in its name, so a login can speak only for itself. Written on sign-in, removed on
// sign-out (AppMageAccountService).
import { readdir, lstat, readFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import { writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

export const LINKED_LOGINS_DIR = "/var/lib/appmage/linked-logins";
export const PORTAL_USER_ID_RE = /^[A-Za-z0-9_.@-]{1,64}$/u; // as MageLink's remote-login.js
const MAX_LOGINS = 64;

export async function recordLinkedLogin(portalUserId, { dir = LINKED_LOGINS_DIR, uid = process.getuid() } = {}) {
  const id = String(portalUserId || "");
  if (!PORTAL_USER_ID_RE.test(id)) throw Object.assign(new Error("Not a portal user id."), { code: "BAD_PORTAL_USER_ID" });
  await mkdir(dir, { recursive: true }).catch(() => {});
  await writeJsonAtomic(path.join(dir, `${uid}.json`), { portalUserId: id }, { mode: 0o644 });
}

export async function forgetLinkedLogin({ dir = LINKED_LOGINS_DIR, uid = process.getuid() } = {}) {
  await rm(path.join(dir, `${uid}.json`), { force: true });
}

/** On the machine agent: [{uid, portalUserId}] from owner-checked regular files. */
export async function readLinkedLogins(dir = LINKED_LOGINS_DIR) {
  let names = [];
  try { names = await readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const m = /^(\d{1,10})\.json$/u.exec(name);
    if (!m || out.length >= MAX_LOGINS) continue;
    const uid = Number(m[1]);
    const file = path.join(dir, name);
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || info.uid !== uid || info.size > 4096) continue;
    try {
      const { portalUserId } = JSON.parse(await readFile(file, "utf8"));
      if (PORTAL_USER_ID_RE.test(String(portalUserId || ""))) out.push({ uid, portalUserId: String(portalUserId) });
    } catch { /* not ours */ }
  }
  return out;
}
