export function latestTerminalTasks(tasks = []) {
  const latest = new Map();
  for (const task of tasks) {
    if (!task?.appId || !["completed", "failed", "cancelled"].includes(task.status)) continue;
    const key = `${task.providerId || ""}:${task.appId}`;
    const previous = latest.get(key);
    if (!previous || Number(task.endTime || task.startTime || 0) >= Number(previous.endTime || previous.startTime || 0)) latest.set(key, task);
  }
  return [...latest.values()];
}

export function canLaunchCatalogRecord(app) {
  if (app?.contentType === "container") return Boolean(app.installed && app.running && app.capabilities?.launch === true);
  if ((app?.contentType || "app") !== "app") return false;
  if (typeof app?.capabilities?.launch === "boolean") return app.capabilities.launch;
  return Boolean(app?.installed);
}
