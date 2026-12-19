// The notification after the low-space safety valve emptied caches (since
// 2026-12-17; appmage_cache_policy.py low_space). The valve runs as root before anyone's apps
// start and records what it cleared in /run/appmage/cache-cleared.json; each person is told once,
// at their next sign-in, how much space was freed and for whom. Translated at its source
// (serverText), like HomeDataNotice.
import path from "node:path";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { appmageStateDir } from "../helpers/user-data-paths.js";

export const CLEARED_STATE = "/run/appmage/cache-cleared.json";

function formatBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = Math.max(0, Number(bytes) || 0), unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

/** The notification for the entries newer than `since`, or null when there is nothing new. */
export function cacheClearedNotice(entries, since, t, ownUid) {
  const fresh = (Array.isArray(entries) ? entries : []).filter(e => Number(e?.at) > since);
  if (!fresh.length) return null;
  const freed = fresh.reduce((sum, e) => sum + (Number(e.freed) || 0), 0);
  const names = [...new Set(fresh.map(e => (Number(e.uid) === ownUid ? t("you") : (e.name || String(e.uid)))))];
  return {
    notice: {
      id: "cache-cleared-low-space",
      title: t("The disk was almost full"),
      text: t("To keep this computer working, {size} of app caches was cleared for: {people}. Apps rebuild their caches as they are used.",
        { size: formatBytes(freed), people: names.join(", ") }),
      appName: t("Settings"), appId: "org.appmage.Settings", icon: "exclamation-triangle", category: "system", urgency: "normal",
      // A click opens Settings at the storage view, where the caches are listed.
      target: { tab: "storage-analyzer" },
    },
    latest: Math.max(...fresh.map(e => Number(e.at) || 0)),
  };
}

export async function notifyCacheCleared({ appServer, notifications, translate, env = process.env, log,
  statePath = CLEARED_STATE, uid = process.getuid?.() }) {
  let entries;
  try { entries = JSON.parse(await readFile(statePath, "utf8"))?.cleared; }
  catch { return null; }
  const seenFile = path.join(appmageStateDir(env), "cache-cleared-seen.json");
  let since = 0;
  try { since = Number(JSON.parse(await readFile(seenFile, "utf8"))?.at) || 0; } catch {}
  const built = cacheClearedNotice(entries, since, await translate(appServer), uid);
  if (!built) return null;
  await notifications.addNotification(built.notice).catch((error) => log?.warn?.("Cache cleared notice failed", { error: error?.message }));
  try {
    await mkdir(path.dirname(seenFile), { recursive: true });
    await writeFile(`${seenFile}.tmp`, JSON.stringify({ at: built.latest }));
    await rename(`${seenFile}.tmp`, seenFile);
  } catch (error) {
    log?.warn?.("Cache cleared notice state not saved", { error: error?.message });
  }
  return built.notice;
}
