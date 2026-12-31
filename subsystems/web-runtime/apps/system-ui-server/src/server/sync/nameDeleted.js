/** The sync between the person's computers deletes only what is named (sync-never-deletes-by-mistake.md rule 6). */
export async function nameDeleted(appServer, kind, ids, log = null) {
  try { await (await appServer?.getService?.("AccountSyncService"))?.noteDeleted?.(kind, ids); } catch (error) {
    log?.warn?.("The deletion was not noted for sync; it can come back from the account", { kind, code: error?.code });
  }
}
