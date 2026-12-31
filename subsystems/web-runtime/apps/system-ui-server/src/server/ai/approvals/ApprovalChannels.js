// The built-in approval channels. See ApprovalRouter for the channel interface.
//
// ThreadCardChannel   -- the Assistant window: socket events the thread card listens to.
//                        Answers come back through AiAgentRpc.resumeToolApproval.
// NotificationChannel -- a persistent desktop notification with Approve / Deny actions.
//                        Answers come back through the notification allowlist
//                        (AiAgentRpc.answerApproval), from the user's own session.
// Both run inside the user's session server, so the session transport has already
// authenticated whoever answers.
import { notShownWhole } from "./ApprovalRouter.js";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";

export class ThreadCardChannel {
  constructor(getIo) {
    this.id = "thread";
    this.getIo = getIo;
  }

  deliver(request) {
    this.getIo()?.emit("agent:approval-request", request);
  }

  resolved(request) {
    this.getIo()?.emit("agent:approval-resolved", request);
  }
}

/** What a notification adds when it can't show everything: it can only be denied there. */
const WINDOW_ONLY = {
  own: "This changes what the Assistant may do. Open the Assistant to answer it.",
  files: "A file this command uses changed while you were deciding. Open the Assistant to check it again.",
  unchecked: "This description could not be checked. Open the Assistant to see exactly what runs.",
  cut: "This is not everything. Open the Assistant to see it in full and approve it.",
};

const OUTCOME_TITLES = {
  approved: "Assistant action approved",
  denied: "Assistant action denied",
  expired: "Assistant request expired",
  interrupted: "Assistant request closed",
};

export class NotificationChannel extends BaseClass {
  /** @param {() => Promise<object|null>} getNotifications resolves OSNotificationService */
  constructor(getNotifications, appServer = null) {
    super(appServer);
    this.id = "notification";
    this.getNotifications = getNotifications;
  }

  static notificationId(request) {
    return `agent-approval-${request.id}`;
  }

  async deliver(request) {
    const notifications = await this.getNotifications();
    if (!notifications) return;
    const why = notShownWhole(request);
    const high = request.sensitive || ["privileged", "destructive", "outward"].includes(request.risk);
    await notifications.addNotification({
      id: NotificationChannel.notificationId(request),
      title: "Assistant needs your approval",
      // A command as administrator is approved in the Assistant, which asks for the
      // password with the system dialog; here it can only be denied.
      text: [request.description || request.toolName, why ? WINDOW_ONLY[why] : request.elevation ? "Open the Assistant to approve it with your password." : null].filter(Boolean).join("\n"),
      appName: "Assistant",
      appId: "org.appmage.Agent",
      category: "agent-approval",
      urgency: high ? "critical" : "normal",
      persistent: true,
      data: { threadId: request.threadId, approvalId: request.id },
      actions: [
        ...(request.elevation || why ? [] : [{ id: "approve", label: request.onceOnly && !request.folderYes ? "Run once" : "Approve", rpc: "AiAgentRpc.answerApproval", params: { approvalId: request.id, approved: true } }]),
        { id: "deny", label: request.onceOnly && !request.folderYes ? "Don't run" : "Deny", rpc: "AiAgentRpc.answerApproval", params: { approvalId: request.id, approved: false } },
      ],
    });
  }

  /** Replaces the request with its outcome, kept in the notification center without a toast. */
  async resolved(request) {
    const notifications = await this.getNotifications();
    if (!notifications) return;
    const id = NotificationChannel.notificationId(request);
    if (notifications.listNotifications?.().some((n) => String(n.id) === id)) notifications.dismissNotification(id);
    await notifications.addNotification({
      id: `${id}-outcome`,
      title: OUTCOME_TITLES[request.status] || "Assistant request answered",
      text: request.reason ? `${request.description} — ${request.reason}` : request.description,
      appName: "Assistant",
      appId: "org.appmage.Agent",
      category: "agent-approval",
      urgency: "low",
      toast: false,
      data: { threadId: request.threadId, approvalId: request.id, status: request.status, channel: request.channel },
    });
  }
}
