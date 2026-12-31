// The desktop channel of the notification router: an OS notification. Trusted (the
// session transport authenticates whoever answers its actions) and local (focus modes and quiet
// hours are applied by OSNotificationService itself, which holds the toast but keeps the entry).
// Approvals keep the approval card (Approve / Deny actions, outcome note); questions, results and
// messages are plain notifications that open their conversation.
import { NotificationChannel } from "../approvals/ApprovalChannels.js";

const TITLES = { question: "The Assistant has a question", result: "The Assistant finished", message: "Message from the Assistant" };

export class DesktopChannel {
  /** @param {() => Promise<object|null>} getNotifications resolves OSNotificationService */
  constructor(getNotifications, appServer = null) {
    this.id = "desktop";
    // What the person sees, for the Assistant to say ("desktop" read as "in our chat": 2026-12-06).
    this.label = "a desktop notification (a banner with Allow/Deny, kept in the notification center); while you look at that conversation, its card there instead";
    this.trusted = true;
    this.local = true;
    this.getNotifications = getNotifications;
    this.approvals = new NotificationChannel(getNotifications, appServer);
  }

  static notificationId(item) {
    return `agent-${item.kind}-${item.id}`;
  }

  async deliver(item) {
    if (item.kind === "approval" && item.request) return this.approvals.deliver(item.request);
    const notifications = await this.getNotifications();
    if (!notifications) return;
    await notifications.addNotification({
      id: DesktopChannel.notificationId(item),
      title: String(item.title || TITLES[item.kind] || "Assistant").slice(0, 120),
      text: String(item.text || "").slice(0, 600),
      appName: "Assistant",
      appId: "org.appmage.Agent",
      category: `agent-${item.kind}`,
      urgency: item.urgency === "urgent" ? "critical" : "normal",
      persistent: item.kind === "question",
      data: { threadId: item.threadId, notifyId: item.id, kind: item.kind },
    });
  }

  /** Answered elsewhere or seen: the request card becomes its outcome; anything else goes. */
  async withdraw(item, outcome = {}) {
    if (item.kind === "approval" && item.request) return this.approvals.resolved(outcome.request || { ...item.request, status: outcome.status || "interrupted" });
    const notifications = await this.getNotifications();
    const id = DesktopChannel.notificationId(item);
    if (notifications?.listNotifications?.().some((n) => String(n.id) === id)) notifications.dismissNotification(id);
  }
}

/** ApprovalRouter's channel for everything outside the conversation: hands each request to the
 * notification router (presence, escalation, trust) and closes it there once answered, so the
 * first answer withdraws it from every channel it reached. */
export class RoutedApprovalChannel {
  /** @param {(request: object) => string|null} [deviceOf] the device whose turn asks, null for one started at the computer */
  constructor(getRouter, deviceOf = () => null) {
    this.deviceOf = deviceOf;
    this.id = "notification";
    this.getRouter = getRouter;
  }

  async deliver(request) {
    const high = request.sensitive || ["privileged", "destructive", "outward"].includes(request.risk);
    await this.getRouter().route({
      id: request.id, kind: "approval", threadId: request.rootThreadId || request.threadId,
      // Administrator actions are approved only where the password dialog can be shown.
      sensitive: Boolean(request.sensitive || request.elevation), urgency: high ? "urgent" : "normal",
      title: "Assistant needs your approval", text: request.description || request.toolName, request, deviceId: this.deviceOf(request),
    });
  }

  async resolved(request) {
    await this.getRouter().close(request.id, { status: request.status, channel: request.channel, request });
  }
}
