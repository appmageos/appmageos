// "Storage is almost full" as a notification: the one low-disk notice (system-monitor-widgets.md, One resource monitor).
// It follows the one storage model (SystemMetricsService.onStorage, helpers/storage-space.js) and
// its one threshold, the same one the root-side safety valve uses (appmage_cache_policy.py).
// Shown once when the data pool becomes low; taken away when it is no longer low, so a stale one
// never sits in the centre. The notice after the valve cleared caches (CacheClearedNotice.js) is a
// different event and stays separate.

export const LOW_SPACE_NOTICE_ID = "storage-low-space";

function formatBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = Math.max(0, Number(bytes) || 0), unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

/** The notification record (texts translated by `t`). */
export function lowSpaceNotice(t, model) {
  return {
    id: LOW_SPACE_NOTICE_ID,
    title: t("Storage is almost full"),
    text: t("Only {size} is left for your files and apps. Open Storage to see what uses the space.", { size: formatBytes(model?.data?.availableBytes) }),
    appName: t("Settings"), appId: "org.appmage.Settings", icon: "exclamation-triangle", category: "system", urgency: "critical",
    target: { tab: "storage-analyzer" },
  };
}

export class LowSpaceNotice {
  /**
   * @param {object} o
   * @param {{ onStorage(cb): Function, getStorage(): Promise<object> }} o.metrics SystemMetricsService
   * @param {{ addNotification(n): Promise, dismissNotification(id): void, notifications?: object[] }} o.notifications
   * @param {() => Promise<(key: string, vars?: object) => string>} o.translate
   */
  constructor({ metrics, notifications, translate, log = null }) {
    this.metrics = metrics;
    this.notifications = notifications;
    this.translate = translate;
    this.log = log;
    this.low = false;
    this.unsubscribe = null;
  }

  start() {
    if (this.unsubscribe || !this.metrics?.onStorage) return this;
    this.unsubscribe = this.metrics.onStorage((model) => { this.accept(model).catch(() => {}); });
    Promise.resolve(this.metrics.getStorage?.()).then((model) => model && this.accept(model)).catch(() => {});
    return this;
  }

  stop() {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  async accept(model) {
    const low = Boolean(model?.lowSpace?.low);
    if (low === this.low) return false;
    this.low = low;
    if (!low) {
      const shown = (this.notifications.notifications || []).some((item) => String(item.id) === LOW_SPACE_NOTICE_ID);
      if (shown) {
        try { this.notifications.dismissNotification(LOW_SPACE_NOTICE_ID); } catch {}
      }
      return true;
    }
    const t = await this.translate();
    await this.notifications.addNotification(lowSpaceNotice(t, model))
      .catch((error) => this.log?.warn?.("Low space notice failed", { error: error?.message }));
    return true;
  }
}
