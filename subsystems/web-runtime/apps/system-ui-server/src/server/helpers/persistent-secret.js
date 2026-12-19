import fs from "fs";
import path from "path";
import crypto from "crypto";
import { appmageStateDir } from "./user-data-paths.js";

/**
 * Loads a per-user signing secret from disk, generating and persisting one
 * on first use. Without this, services that mint their own random secret in
 * memory at startup (the previous pattern here) invalidate every
 * already-issued token on every restart of the backend process --
 * including tokens held by the long-lived native shell, which does not
 * itself restart alongside the backend. That silently broke the shell's
 * ability to reconnect (its cached session token could no longer be
 * validated), which looked like "apps stop launching" until a full
 * relogin minted a fresh token through a brand new shell process.
 *
 * Stored in the session's own state folder (appmageStateDir(): inside the
 * person's home since 0.3, so an encrypted home encrypts it; the greeter's
 * /var store otherwise -- user-home-persistence.md section 1b). The per-user
 * backend process creates and reads it directly.
 */
export function loadOrCreatePersistentSecret(uid, filename) {
  const dir = appmageStateDir();
  const filePath = path.join(dir, filename);
  try {
    const existing = fs.readFileSync(filePath, "utf8").trim();
    if (existing) return existing;
  } catch {}

  const secret = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, secret, { mode: 0o600 });
  } catch {
    // Fall through and use the in-memory secret for this run even if it
    // couldn't be persisted -- still correct for the current process
    // lifetime, just loses the cross-restart benefit.
  }
  return secret;
}
