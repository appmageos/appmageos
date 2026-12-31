// Tells the person when the sync kept what another of their computers had lost and gave it back to the account
// (account-sync.md "Older computers"). Whoever deleted all that on purpose reads here how to do it. Translated at
// its source (serverText), like SettingsDamagedNotice.

/** The notification for one kind of data and the computer that had lost it. Pure. */
export function syncGaveBackNotice({ kind, device, name }, t) {
  const computer = name || t("Another of your computers");
  const text = {
    bookmarks: () => t("{computer} seems to have lost its bookmarks. They were kept and put back. If you deleted them yourself, delete them again here.", { computer }),
    apps: () => t("{computer} seems to have lost its list of apps. It was kept and put back. If you uninstalled them yourself, uninstall them again here.", { computer }),
    wifi: () => t("{computer} seems to have lost its Wi-Fi networks. They were kept and put back. If you removed them yourself, remove them again here.", { computer }),
    accounts: () => t("{computer} seems to have lost its online accounts. They were kept and put back. If you removed them yourself, remove them again here.", { computer }),
    settings: () => t("{computer} seems to have lost some settings. They were kept and put back.", { computer }),
  }[kind]?.();
  return text ? { id: `sync-gave-back-${kind}-${device}`, title: t("Sync put lost data back"), text, appName: t("Sync"), appId: "org.appmage.Settings",
    icon: "arrow-repeat", category: "system", urgency: "normal", target: { tab: "appmage-account" } } : null;
}
