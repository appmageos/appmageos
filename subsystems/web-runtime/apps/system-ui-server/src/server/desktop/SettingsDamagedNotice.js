// Tells a person once, after sign-in, that a backup, sync plan, drive or storage account no longer runs because its
// settings could not be read. Root1 leaves a failed job for each (record_files.py). Translated at its source
// (serverText), like CacheClearedNotice.
export const DAMAGED_JOB = "storage.settings-damaged";

export function settingsDamagedNotice(task, t) {
  const kinds = {
    "backup-policies": ["backup", t("The settings of a backup could not be read, so it no longer runs. Set it up again. Earlier backups are kept.")],
    "sync-policies": ["sync", t("The settings of a folder sync could not be read, so it no longer runs. Set it up again. Your files are kept.")],
    "home-sync": ["sync", t("The settings of a folder sync could not be read, so it no longer runs. Set it up again. Your files are kept.")],
    drives: ["cloud-drives", t("The settings of a cloud drive could not be read, so it is no longer connected. Connect it again.")],
    accounts: ["cloud-drives", t("The settings of a cloud account could not be read, so its drives and backups no longer work. Connect it again.")],
  };
  const [tab, text] = kinds[task.metadata?.what] || [];
  return text ? { id: `settings-damaged-${task.id}`, title: t("Some settings were damaged"), text, appName: t("Settings"), appId: "org.appmage.Settings",
    icon: "exclamation-triangle", category: "system", urgency: "normal", target: { tab } } : null;
}

export async function notifySettingsDamaged({ appServer, notifications, translate, log }) {
  try {
    const jobs = await appServer.getService("RootJobService");
    const told = [];
    const tasks = (await jobs.listTasks()).filter(task => task.type === DAMAGED_JOB);
    if (!tasks.length) return;
    const t = await translate(appServer);
    for (const task of tasks) {
      const notice = settingsDamagedNotice(task, t);
      if (notice) await notifications.addNotification(notice);
      told.push(task.id);
    }
    await jobs.addDismissed(told);
  } catch (error) {
    log?.warn?.("Damaged settings notice failed", { error: error?.message });
  }
}
