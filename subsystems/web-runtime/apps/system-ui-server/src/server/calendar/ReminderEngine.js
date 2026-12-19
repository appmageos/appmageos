import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

export class ReminderEngine extends BaseClass {
  constructor(storage, appServer = null) {
    super(appServer);
    this.storage = storage;
    this.activeTimers = new Map(); // reminderKey -> timeoutId
    this.checkInterval = null;
    this.lookaheadHours = 24;
    this.privacyMode = "full"; // "full" | "title_only" | "hide_on_lock"
  }

  start() {
    this.reschedule().catch(err => this.log.warn("reminder reschedule error:", err.message));
    // Re-check periodically every 15 minutes to schedule next lookahead batch
    this.checkInterval = setInterval(() => this.reschedule().catch(err => this.log.warn("reminder reschedule error:", err.message)), 15 * 60 * 1000);
    if (this.checkInterval.unref) this.checkInterval.unref();
  }

  stop() {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    this.clearAllTimers();
  }

  clearAllTimers() {
    for (const timerId of this.activeTimers.values()) {
      clearTimeout(timerId);
    }
    this.activeTimers.clear();
  }

  async reschedule() {
    this.clearAllTimers();
    const now = new Date();
    const lookahead = new Date(now.getTime() + this.lookaheadHours * 60 * 60 * 1000);

    const pending = await this.storage.getPendingReminders(now.toISOString(), lookahead.toISOString());

    for (const item of pending) {
      const eventStartMs = new Date(item.startAtUtc).getTime();
      const triggerMs = eventStartMs - (item.reminderMinutesBefore * 60 * 1000);
      const delayMs = Math.max(0, triggerMs - now.getTime());

      // Safe max timeout in Node is ~24.8 days (2^31 - 1 ms)
      if (delayMs < 2147483647) {
        const key = `${item.id}_${item.reminderId || item.reminderMinutesBefore}`;
        const timerId = setTimeout(() => {
          this._fireNotification(item);
          this.activeTimers.delete(key);
        }, delayMs);

        if (timerId.unref) timerId.unref();
        this.activeTimers.set(key, timerId);
      }
    }
  }

  async _fireNotification(eventItem) {
    try {
      const notifService = await this.appServer?.getService?.("OSNotificationService") ||
        await this.appServer?.getService?.("NotificationService");

      let title = eventItem.title || "Calendar Event";
      // A reminder (calendar remind) notifies at its own time: "now", not "starts in 0 minutes".
      let text = eventItem.reminderMinutesBefore > 0 ? `Starts in ${eventItem.reminderMinutesBefore} minutes` : "Reminder";
      if (eventItem.location) {
        text += ` at ${eventItem.location}`;
      }

      if (this.privacyMode === "title_only") {
        text = "Event starting soon";
      }

      if (notifService?.addNotification) {
        await notifService.addNotification({
          title,
          text,
          appName: "Calendar",
          icon: "appmage-calendar",
          appId: "org.appmage.Calendar",
          category: "calendar",
          priority: "high",
          actionPayload: {
            eventId: eventItem.id,
            conferenceUrl: eventItem.conference?.joinUrl || null
          }
        });
      } else {
        this.log.info(`Event Reminder: "${title}" - ${text}`);
      }
    } catch (err) {
      this.log.warn("Error firing notification:", err.message);
    }
  }
}
