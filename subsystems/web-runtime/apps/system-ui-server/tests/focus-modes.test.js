// Focus modes (allowed apps and people, schedules, automatic rules), per-app priority,
// the reply contract for chat and mail, summaries of a busy stack, and Assistant control.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { activeFocus, decide, inSchedule, listModes } from "../src/server/desktop/FocusModes.js";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import { EVERYDAY_RPCS } from "../src/server/ai/permissions/PermissionProfiles.js";

const at = (iso) => new Date(iso);

test("built-in modes: Do Not Disturb, Work and Gaming; a custom one joins them", () => {
  assert.deepEqual(listModes({}).map((m) => m.id), ["dnd", "work", "gaming"]);
  const modes = listModes({ focusModes: { reading: { name: "Reading", allowPeople: ["Mum"] }, work: { name: "Work", allowApps: [] } } });
  assert.deepEqual(modes.map((m) => m.id), ["dnd", "work", "gaming", "reading"]);
  assert.deepEqual(modes.find((m) => m.id === "work").allowApps, [], "an edit to a built-in applies");
});

test("schedules, overnight ones included, and which mode wins", () => {
  const night = { days: [1, 2, 3, 4, 5], start: "22:00", end: "07:00" };
  assert.equal(inSchedule(night, at("2026-12-07T23:30:00")), true, "Monday night");
  assert.equal(inSchedule(night, at("2026-12-08T06:00:00")), true, "Tuesday morning belongs to Monday's range");
  assert.equal(inSchedule(night, at("2026-12-07T06:00:00")), false, "Monday morning belongs to Sunday, not scheduled");
  assert.equal(inSchedule(night, at("2026-12-07T12:00:00")), false);
  const settings = { focusModes: { dnd: { name: "Do Not Disturb", schedule: night }, gaming: { name: "Gaming", auto: { fullscreen: true } } } };
  assert.equal(activeFocus(settings, at("2026-12-07T23:30:00")).source, "schedule");
  assert.equal(activeFocus({ ...settings, focusMode: "work" }, at("2026-12-07T23:30:00")).mode.id, "work", "a manual choice wins over a schedule");
  assert.equal(activeFocus({ ...settings, focusMode: "work", focusUntil: "2026-12-07T23:00:00" }, at("2026-12-07T23:30:00")).mode.id, "dnd", "an expired manual choice gives way");
  assert.equal(activeFocus({ ...settings, focusMode: "off", focusUntil: "2026-12-08T00:00:00" }, at("2026-12-07T23:30:00")).mode, null, "off for a while pauses the schedule");
  assert.equal(activeFocus(settings, at("2026-12-07T12:00:00"), { fullscreen: true }).mode.id, "gaming", "full screen turns Gaming on");
  assert.equal(activeFocus(settings, at("2026-12-07T12:00:00"), { fullscreen: false }).mode, null);
  assert.equal(activeFocus({ dndEnabled: true }).mode.id, "dnd", "the older switch still reads as Do Not Disturb");
});

test("who gets through: allowed apps and people, urgent apps, critical alerts; quiet apps never pop up", () => {
  const settings = { focusMode: "reading", focusModes: { reading: { name: "Reading", allowApps: ["org.appmage.Calendar"], allowPeople: ["Mum", "+44 7700 900123"], allowUrgent: true } },
    appPriority: { "org.appmage.Phone": "urgent", "org.appmage.News": "quiet" } };
  const d = (n) => decide(n, settings, at("2026-12-07T12:00:00"));
  assert.equal(d({ appId: "org.appmage.Chat", person: { name: "Bob" } }).toast, false, "held");
  assert.equal(d({ appId: "org.appmage.Chat", person: { name: "mum" } }).toast, true, "allowed person by name");
  assert.equal(d({ appId: "org.appmage.Chat", person: { address: "447700900123@s.whatsapp.net" } }).toast, true, "allowed person by number");
  assert.equal(d({ appId: "org.appmage.Calendar" }).toast, true, "allowed app");
  assert.equal(d({ appId: "org.appmage.Phone" }).toast, true, "urgent app");
  assert.equal(d({ appId: "org.appmage.Chat", urgency: "critical" }).toast, true, "critical alert");
  assert.equal(decide({ appId: "org.appmage.Phone" }, { ...settings, focusModes: { reading: { ...settings.focusModes.reading, allowUrgent: false } } }).toast, false, "a mode can hold urgent apps too");
  assert.deepEqual(decide({ appId: "org.appmage.News" }, { appPriority: settings.appPriority }), { toast: false, sound: false, reason: "quiet app", mode: null, priority: "quiet" });
});

function serviceWith({ settings = {}, services = {} } = {}) {
  let stored = { ...settings };
  const emitted = [];
  const appServer = {
    getService: async (name) => services[name] || null,
    io: { emit: (event, data) => emitted.push([event, data]), to: () => ({ emit() {} }) },
  };
  const service = new OSNotificationService(appServer, {});
  service.contextManager = { get: () => "public" };
  service.configService = {
    getSettings: async () => ({ ...stored }),
    updateSettingsStrict: async (_name, update) => (stored = update({ ...stored })),
  };
  return { service, emitted, stored: () => stored };
}

test("why a restart was stopped pops up also over the app that it names", async () => {
  const { service } = serviceWith({ services: { DesktopWindowService: { isAppFocused: async () => true } } });
  const add = async (category) => { await service.addNotification({ title: "Restart", text: "x", appId: "org.appmage.Chat", category }); return service.notifications[0].toast; };
  assert.deepEqual([await add("general"), await add("session-end")], [false, true]);
});

test("the service applies the mode on now to each notification and keeps every one", async () => {
  const { service, emitted, stored } = serviceWith();
  const result = await service.setFocusMode({ mode: "work", minutes: 60 });
  assert.equal(result.active.id, "work");
  assert.equal(stored().focusMode, "work");
  assert.ok(stored().focusUntil, "an hour from now");
  assert.ok(emitted.some(([e, d]) => e === "focus-changed" && d.active.id === "work"));
  assert.equal(service.isDndEnabled(), true, "calls and sounds see a mode is on");
  const chat = await service.addNotification({ title: "Bob", text: "hi", appId: "org.appmage.Chat" });
  const mail = await service.addNotification({ title: "Boss", text: "report", appId: "org.appmage.Mail" });
  assert.equal(chat.toast, false);
  assert.equal(chat.focus.held, true);
  assert.equal(mail.toast, true, "Work lets Mail through");
  assert.equal(service.listNotifications().length, 2, "held ones stay in the centre");
  await service.setAppPriority("org.appmage.Chat", "quiet");
  await service.setFocusMode({ mode: "off" });
  assert.equal((await service.addNotification({ title: "x", appId: "org.appmage.Chat" })).toast, false, "quiet with no mode on");
  await service.setAppPriority("org.appmage.Chat", "normal");
  assert.deepEqual(stored().appPriority, {}, "normal is not stored");
  await assert.rejects(service.setFocusMode({ mode: "nope" }), { code: "TARGET_NOT_FOUND" });
});

test("custom modes are saved, and an incoming call from an allowed person still rings", async () => {
  const { service } = serviceWith();
  const saved = await service.saveFocusMode({ id: "reading", name: "Reading", allowPeople: ["Mum"], schedule: { days: [0, 6], start: "09:00", end: "11:00" } });
  assert.equal(saved.mode.id, "reading");
  await service.setFocusMode({ mode: "reading" });
  assert.equal(service.silencesCall({ name: "Mum" }), false);
  assert.equal(service.silencesCall({ name: "Sales" }), true);
  assert.equal((await service.deleteFocusMode("reading")).reset, false);
  assert.equal(service.focus.mode, null, "deleting the mode on turns focus off");
});

test("mail and chat replies go through the one reply contract", async () => {
  const replies = [];
  const { service } = serviceWith({ services: {
    UnifiedMailService: { quickReply: async (messageId, text) => { replies.push(["mail", messageId, text]); return { success: true }; } },
    UnifiedChatService: { quickReply: async (conversationId, text) => { replies.push(["chat", conversationId, text]); return { success: true }; } },
  } });
  const mail = await service.addNotification({ title: "Ann", appId: "org.appmage.Mail", replyTarget: { rpc: "MailRpc.quickReply", params: { messageId: "m1" } } });
  const chat = await service.addNotification({ title: "Bob", appId: "org.appmage.Chat", replyTarget: { rpc: "ChatRpc.quickReply", params: { conversationId: "c1" } } });
  await service.submitReply(mail.id, " thanks ");
  await service.submitReply(chat.id, "on my way");
  assert.deepEqual(replies, [["mail", "m1", "thanks"], ["chat", "c1", "on my way"]]);
  const rogue = await service.addNotification({ title: "x", replyTarget: { rpc: "MailRpc.deleteMessage", params: {} } });
  await assert.rejects(service.submitReply(rogue.id, "x"), /not allowed/u);
});

test("the Mail and Chat services declare a reply target and who it is from", async () => {
  const src = (p) => readFile(new URL(`../src/server/services/${p}`, import.meta.url), "utf8");
  const mail = await src("UnifiedMailService.js");
  assert.match(mail, /replyTarget: \{ rpc: "MailRpc\.quickReply"/u);
  assert.match(mail, /async quickReply\(messageId, text\)/u);
  assert.match(mail, /person: \{ name: message\.from/u);
  assert.match(await src("UnifiedChatService.js"), /person: \{ name: saved\?\.senderName/u);
});

test("Mail quick reply answers the sender in the same thread", async () => {
  const { default: UnifiedMailService } = await import("../src/server/services/UnifiedMailService.js");
  const mail = Object.create(UnifiedMailService.prototype);
  mail.getMessage = async () => ({ id: "m1", accountId: "acc", threadId: "t1", subject: "Lunch", from: { name: "Ann", address: "ann@example.com" }, messageIdHeader: "<a@x>" });
  let draft = null;
  mail.sendMail = async (d) => { draft = d; return { success: false, queued: true }; };
  const result = await mail.quickReply("m1", "Yes!");
  assert.deepEqual([draft.accountId, draft.to[0].address, draft.subject, draft.bodyText, draft.inReplyTo, draft.threadId], ["acc", "ann@example.com", "Re: Lunch", "Yes!", "<a@x>", "t1"]);
  assert.equal(result.success, true, "queued in the outbox still counts as sent");
});

// The summary itself (background model, cache, privacy, fallbacks) is covered in
// notification-summaries.test.js.

test("the Assistant reads and switches focus without asking; editing who gets through asks", async () => {
  const src = await readFile(new URL("../src/server/rpc/NotificationRpc.js", import.meta.url), "utf8");
  for (const method of ["getFocus", "setFocusMode", "saveFocusMode", "deleteFocusMode", "setAppPriority", "summarizeApp"]) {
    assert.match(src, new RegExp(`async ${method}\\(`, "u"), `${method} exists`);
  }
  assert.match(src, /everyday: true,\s*risk: "read",\s*description: "The focus mode on now/u);
  assert.ok(EVERYDAY_RPCS.includes("NotificationRpc.getFocus") && EVERYDAY_RPCS.includes("NotificationRpc.setFocusMode"));
  assert.ok(!EVERYDAY_RPCS.includes("NotificationRpc.saveFocusMode") && !EVERYDAY_RPCS.includes("NotificationRpc.setAppPriority"));
});

test("a settings read that fails keeps the focus mode that is on (the minute timer once turned a hand-set Do Not Disturb off)", async () => {
  const { default: OSNotificationService } = await import("../src/server/services/OSNotificationService.js");
  const svc = Object.create(OSNotificationService.prototype);
  let fail = false;
  svc.appServer = { io: { emit() {} }, getService: async () => { throw new Error("none"); } };
  svc.log = { warn() {} };
  svc.configService = { getSettings: async () => { if (fail) throw new Error("busy"); return { focusMode: "dnd", dndEnabled: true }; } };
  await svc.refreshFocus();
  assert.equal(svc.isDndEnabled(), true);
  fail = true;
  await svc.refreshFocus();
  assert.equal(svc.isDndEnabled(), true);
});

test("the minute focus timer reads settings as the session's owner, and a session with no owner warns once (VM manual, 2026-12-17)", async () => {
  const { default: OSNotificationService } = await import("../src/server/services/OSNotificationService.js");
  const svc = Object.create(OSNotificationService.prototype);
  const warnings = [];
  let owner = false;
  svc.appServer = { io: { emit() {} }, getService: async () => { throw new Error("none"); } };
  svc.log = { warn: (msg) => warnings.push(msg), debug() {} };
  svc.configService = {
    runAsSessionOwner: async (fn) => { owner = true; try { return await fn(); } finally { owner = false; } },
    getSettings: async () => { if (!owner) throw new Error("Authenticated OS user context is required."); return { focusMode: "dnd", dndEnabled: true }; },
  };
  await svc.refreshFocus();
  assert.equal(svc.isDndEnabled(), true, "read as the owner, outside any request");
  assert.equal(warnings.length, 0);

  svc.configService.runAsSessionOwner = (fn) => fn(); // greeter/root: no owner to run as
  for (let i = 0; i < 5; i += 1) await svc.refreshFocus();
  assert.equal(warnings.length, 1, "the same failure every minute is logged once");
});

test("presentation mode holds every notification over what is chosen, and choosing off ends it", async () => {
  const { default: OSNotificationService } = await import("../src/server/services/OSNotificationService.js");
  assert.equal(activeFocus({ focusMode: "work" }, new Date(), { presenting: true }).source, "presentation");
  assert.equal(activeFocus({ focusMode: "work" }, new Date(), { presenting: true }).mode.id, "dnd");
  const svc = Object.create(OSNotificationService.prototype);
  let stored = {};
  const power = { presenting: true, setPresentation: async (on) => { power.presenting = on; } };
  svc.appServer = { io: { emit() {} }, getService: async (name) => { if (name === "PowerService") return power; throw new Error("none"); } };
  svc.log = { warn() {}, debug() {} };
  svc.configService = { getSettings: async () => stored, updateSettingsStrict: async (_n, update) => { stored = await update(stored); return stored; } };
  await svc.refreshFocus();
  assert.equal(svc.isDndEnabled(), true);
  await svc.setFocusMode({ mode: "off" });
  assert.equal(power.presenting, false);
  assert.equal(svc.isDndEnabled(), false);
});
