// Somebody signed in with another AppMage Account while sync was on: it turned itself off
// (AccountSyncService.positionsOfThisAccount), and says so once, without popping up. The text goes through `t` at its source.

export const SYNC_OFF_FOR_ACCOUNT = "You signed in with another AppMage Account. Sync is off, so that your things don't go there unasked. Turn it on if you want them in this account.";

/** The notification. Pure. */
export function syncOffForAccountNotice(t) {
  return { id: "sync-off-for-account", title: t("Sync is off"),
    text: t("You signed in with another AppMage Account. Sync is off, so that your things don't go there unasked. Turn it on if you want them in this account."),
    appName: t("Sync"), appId: "org.appmage.Settings", icon: "arrow-repeat", category: "system", urgency: "low", toast: false, target: { tab: "appmage-account" } };
}
