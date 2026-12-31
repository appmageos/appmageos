import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { SYSTEM_TRUST, permissionGate, trustOf } from "../permissions/PermissionGate.js";
import { actorFrom, currentActor } from "../helpers/agent-actor.js";
import { notificationsFor } from "../ai/permissions/PrivateNotifications.js";

export default class NotificationRpc extends BaseRpc {
  static agentScope = "global";

  /** The notifications this caller may be shown; the Assistant's conversation may get fewer (PrivateNotifications.js). */
  async _for(service, context) {
    const agent = await this.appServer.getService("AIAgentService").catch(() => null);
    return notificationsFor(service.listNotifications(), { context, trailOf: (threadId) => agent?.trailOf?.(threadId) ?? null });
  }

  @rpcMethod({ destinations: { notif: "fetch" }, permission: "notifications", agent: false,
    risk: "local-write",
    description: "Show a notification. An installed app gives a title and a text; the rest is for the system's own pages.",
    schema: z.object({
      notif: z.any()
    })
  })
  async receiveNotification({ notif }, { identity } = {}) {
    const service = await this.appServer.getService("OSNotificationService");
    // An installed app notifies under its own name, and only with a title and a text.
    if (identity && trustOf(identity) !== SYSTEM_TRUST) {
      const appId = String(identity.appId);
      return service.addAppNotification({ id: appId, name: permissionGate.describe(appId)?.name }, { title: notif?.title, text: notif?.text ?? notif?.body });
    }
    return service.addNotification(notif);
  }

  @rpcMethod({ private: "notifications", permission: "system-only", everyday: true, risk: "read",
    description: "The notifications in the notification centre, newest first: each one's app, title, text, time and id. Answers what a notification said.",
    intents: ["what did the notification say", "read my notifications", "show my notifications", "any new notifications", "what did the bank notification say", "did I get a notification", "what alerts do I have"],
    schema: z.object({}).optional()
  })
  async list(_params, context) {
    const service = await this.appServer.getService("OSNotificationService");
    const { shown, left } = await this._for(service, context);
    return left ? { notifications: shown, ...left } : shown;
  }

  @rpcMethod({ permission: "system-only", check: "NotificationRpc.list", everyday: true,
    description: "Dismiss one notification by its id (from NotificationRpc.list).",
    intents: ["dismiss that notification", "clear the notification from the bank", "get rid of that alert"],
    schema: z.object({
      id: z.union([z.string(), z.number()])
    })
  })
  async dismiss({ id }) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.dismissNotification(id);
  }

  @rpcMethod({ permission: "system-only", check: "NotificationRpc.list", everyday: true,
    risk: "local-write",
    description: "Open a notification by its id (from NotificationRpc.list), as clicking it does: runs its default action, or opens the app that sent it at the right place (a mail notification opens that mail, a chat one the conversation), then clears it unless it stays (resident). The newest notification is the first one list returns.",
    intents: ["open my latest notification", "open that notification", "open the notification from mail", "show me what the notification was about", "go to the notification", "open the last alert"],
    schema: z.object({ id: z.union([z.string().min(1).max(256), z.number().finite()]) })
  })
  async open({ id }) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.activate(id);
  }

  @rpcMethod({ permission: "system-only",
    risk: "outward", sensitive: true, // what the button does is the notification's: call back, answer a question to the person
    description: "Invoke a structured action exposed by a trusted system notification.",
    schema: z.object({ id: z.union([z.string().min(1).max(256), z.number().finite()]), actionId: z.string().min(1).max(128) })
  })
  async invokeAction({ id, actionId }, context) {
    const service = await this.appServer.getService("OSNotificationService");
    // Pressed on one of the person's own surfaces, not sent by a program or a tool.
    const byPerson = context?.identity?.page === true && !currentActor() && !actorFrom(context?.actor);
    return service.invokeAction(id, actionId, { byPerson });
  }

  @rpcMethod({ permission: "system-only",
    description: "Send an inline reply from a notification that declares a replyTarget (e.g. a chat message).",
    schema: z.object({ id: z.union([z.string().min(1).max(256), z.number().finite()]), text: z.string().min(1).max(4000) })
  })
  async submitReply({ id, text }) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.submitReply(id, text);
  }

  @rpcMethod({ permission: "system-only", check: "NotificationRpc.list", everyday: true,
    description: "Clear all notifications from the notification centre.",
    intents: ["clear all notifications", "clear my notifications", "dismiss all alerts"],
    schema: z.object({ expectedIds: z.array(z.string().min(1).max(256)).max(50).optional() }).optional()
  })
  async clearAll({ expectedIds } = {}) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.clearAll(expectedIds);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    everyday: true,
    risk: "read",
    description: "The focus mode on now (Do Not Disturb, Work, Gaming or the person's own), why it is on (manual, schedule or auto) and until when; every mode with the apps and people it lets through, its schedule and automatic rules; and each app's notification priority (urgent, normal, quiet).",
    intents: ["what focus mode am I in", "check my focus", "which focus modes do I have", "am I in work mode", "who can reach me right now", "notification priority of an app"],
    schema: z.object({}).optional()
  })
  async getFocus() {
    const service = await this.appServer.getService("OSNotificationService");
    return service.getFocus();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    check: "NotificationRpc.getFocus",
    risk: "local-write",
    description: "Turn a focus mode on by id (dnd when none is named; work, gaming or a custom id from getFocus) or turn focus off with mode \"off\". minutes, or until (a time of day like \"15:00\" or \"3 pm\"), makes it last that long (off with minutes also pauses a schedule). only: people who still get through this time (contact names, a contact list such as Family, emails or numbers); nothing else does. Held notifications still go to the notification centre.",
    intents: ["turn on work mode", "start focus mode", "do not disturb for an hour", "gaming mode on", "turn off focus mode", "stop do not disturb", "I'm in a meeting for 30 minutes", "focus until lunch",
      "focus mode until 3, only family gets through", "do not disturb until 5 except my wife", "only let my family through",
      // 2026-12-07 run 170113, g.ctx.longer: a follow-up giving only the time.
      "only for the next 45 minutes", "just for an hour", "make it last 30 minutes"],
    schema: z.object({ mode: z.string().min(1).max(40).optional(), minutes: z.number().int().min(1).max(10080).optional(), until: z.string().min(1).max(40).optional(),
      only: z.array(z.string().min(1).max(320)).max(20).optional() })
  })
  async setFocusMode({ mode, minutes, until, only } = {}) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.setFocusMode({ mode, minutes, until, only });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    check: "NotificationRpc.getFocus",
    risk: "local-write",
    description: "Create or edit a focus mode: id, name, allowApps (app ids), allowPeople (contact names, emails or numbers), allowUrgent, an optional schedule {days 0-6 Sunday first, start HH:MM, end HH:MM} and auto {fullscreen, screenShare}. Pass the whole mode as getFocus lists it.",
    intents: ["make a reading focus mode", "let my mum through focus", "schedule quiet hours at night", "turn on gaming mode when a game is full screen", "allow calendar in work mode", "focus while sharing my screen"],
    schema: z.object({
      id: z.string().min(1).max(40), name: z.string().min(1).max(60), icon: z.string().max(40).optional(),
      allowApps: z.array(z.string().max(200)).max(200).optional(), allowPeople: z.array(z.string().max(320)).max(200).optional(),
      allowUrgent: z.boolean().optional(),
      schedule: z.object({ days: z.array(z.number().int().min(0).max(6)).max(7).optional(), start: z.string().max(5), end: z.string().max(5) }).nullable().optional(),
      auto: z.object({ fullscreen: z.boolean().optional(), screenShare: z.boolean().optional() }).optional()
    })
  })
  async saveFocusMode(definition) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.saveFocusMode(definition);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    check: "NotificationRpc.getFocus",
    risk: "local-write",
    description: "Delete a custom focus mode, or reset a built-in one (dnd, work, gaming) to how it shipped.",
    intents: ["delete my reading focus mode", "reset work mode", "remove a focus mode"],
    schema: z.object({ id: z.string().min(1).max(40) })
  })
  async deleteFocusMode({ id }) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.deleteFocusMode(id);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    check: "NotificationRpc.getFocus",
    risk: "local-write",
    description: "Set one app's notification priority by app id: urgent (gets through focus modes that allow urgent ones), normal, or quiet (never pops up or sounds, waits in the notification centre).",
    intents: ["make mail notifications quiet", "chat notifications are urgent", "stop app popups but keep them", "notification priority", "make an app's notifications important"],
    schema: z.object({ appId: z.string().min(1).max(200), priority: z.enum(["urgent", "normal", "quiet"]) })
  })
  async setAppPriority({ appId, priority }) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.setAppPriority(appId, priority);
  }

  @rpcMethod({ private: "notifications", permission: "system-only",
    risk: "read",
    description: "One line about the notifications from one app (by appId or appName), written by the background-work model. Cached until that app's notifications change. Sensitive notifications and apps left out of summaries are never sent; with summaries off (setting notifications.aiSummaries) or no model, returns counts instead (ai false, reason says why).",
    intents: ["what did I miss in chat", "sum up these messages", "summarize my mail notifications"],
    schema: z.object({ appId: z.string().max(200).optional(), appName: z.string().max(200).optional() })
  })
  async summarizeApp({ appId, appName } = {}, context) {
    const service = await this.appServer.getService("OSNotificationService");
    const { shown, left } = await this._for(service, context);
    const ofApp = (items) => items.filter((item) => (appId && item.appId === appId) || (appName && item.appName === appName)).length;
    if (left && ofApp(shown) < ofApp(service.listNotifications())) return { summary: "", ai: false, reason: "left-out", count: ofApp(service.listNotifications()), ...left };
    return service.summarizeApp({ appId, appName });
  }

  @rpcMethod({ private: "notifications", permission: "system-only",
    everyday: true,
    risk: "read",
    description: "What did I miss: one line over every notification in the notification centre (the same line the centre shows), plus counts per app. Written by the background-work model and cached until the notifications change; sensitive notifications and left-out apps are never sent. With summaries off or no model it returns the counts (ai false, reason says why) and the newest few notifications themselves (latest: app, title, text): answer from those.",
    intents: ["what did I miss", "summarize my notifications", "anything important in my notifications", "catch me up on notifications"],
    schema: z.object({}).optional()
  })
  async summarizeAll(_params, context) {
    const service = await this.appServer.getService("OSNotificationService");
    const { shown, left } = await this._for(service, context);
    return left ? { ...await service.summarizeAll({ items: shown, name: "asked" }), ...left } : service.summarizeAll();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    check: "NotificationRpc.summarizeAll",
    risk: "local-write",
    description: "Leave one app's notifications out of notification summaries (they are then never sent to a model), or put the app back (excluded false).",
    intents: ["don't summarize my bank notifications", "keep chat out of notification summaries", "summarize mail notifications again"],
    schema: z.object({ appId: z.string().min(1).max(200), excluded: z.boolean().default(true) })
  })
  async setSummaryExcluded({ appId, excluded = true }) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.setSummaryExcluded({ appId, excluded });
  }

  @rpcMethod({ returns: "own", permission: "system-only",
    risk: "read",
    description: "Get the canonical Do Not Disturb state (true while any focus mode is on).",
    schema: z.object({}).optional()
  })
  async getDndState() {
    const service = await this.appServer.getService("OSNotificationService");
    return { enabled: service.isDndEnabled() };
  }

  @rpcMethod({ returns: "own", permission: "system-only", check: "NotificationRpc.getDndState", intents: ["do not disturb", "silence notifications", "turn off notifications", "no notifications for now", "I need to focus", "notifications back on", "I want my notifications again", "let notifications through again", "show me notifications again"], 
    description: "Turn Do Not Disturb on or off with no end time (applies to notifications and incoming calls). For a while (\"for 45 minutes\", \"only for the next hour\", \"until lunch\") use NotificationRpc.setFocusMode with mode dnd and minutes.",
    schema: z.object({ enabled: z.boolean() })
  })
  async setDndEnabled({ enabled }) {
    const service = await this.appServer.getService("OSNotificationService");
    return service.setDndEnabled(enabled);
  }
}
