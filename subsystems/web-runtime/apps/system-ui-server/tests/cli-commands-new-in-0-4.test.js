// The os-cfg and `os` commands that came with 0.4: a typed line reaches the method it stands for, with exactly these inputs,
// and gives the same from os-cfg as from the Assistant. A renamed input or method shows here, not at a person's desk.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Command } from "commander";
import { registerCliGroups, rpcFor } from "../src/server/ai/commands/cli/CliGroup.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { currentMonitors } from "../src/client/core/DisplayArrangement.js";
import { describeMonitors } from "../src/server/desktop/MonitorArrangement.js";
import { ACCOUNTS_CLI } from "../src/server/ai/commands/cli/accounts.js";
import { APP_CLI } from "../src/server/ai/commands/cli/app.js";
import { CALENDAR_CLI } from "../src/server/ai/commands/cli/calendar.js";
import { CHAT_CLI } from "../src/server/ai/commands/cli/chat.js";
import { CONTACTS_CLI } from "../src/server/ai/commands/cli/contacts.js";
import { CONTROLS_CLI } from "../src/server/ai/commands/cli/controls.js";
import { DISK_CLI } from "../src/server/ai/commands/cli/disk.js";
import { MACHINES_CLI } from "../src/server/ai/commands/cli/machines.js";
import { MONITORS_CLI } from "../src/server/ai/commands/cli/monitors.js";
import { POWER_CLI } from "../src/server/ai/commands/cli/power.js";
import { STUDIO_CLI } from "../src/server/ai/commands/cli/studio.js";

const GROUPS = [ACCOUNTS_CLI, APP_CLI, CALENDAR_CLI, CHAT_CLI, CONTACTS_CLI, CONTROLS_CLI, DISK_CLI, MACHINES_CLI, MONITORS_CLI, POWER_CLI, STUDIO_CLI];
const registry = createCommandRegistry();
const words = (line) => (line.match(/"[^"]*"|\S+/gu) || []).map((w) => w.replace(/^"|"$/gu, ""));

const screen = (name, more) => ({ name, enabled: true, currentMode: "1920x1080", currentRefresh: 60, position: "0,0", scale: 1, transform: "normal", modes: [{ mode: "1920x1080", refresh: 60 }], ...more });
const SCREENS = [screen("eDP-1"), screen("HDMI-A-1", { position: "1920,0" })];
/** A computer with a laptop screen and one more. */
const CTX = { homeDir: "/home/u", readRpc: async (method) => { assert.equal(method, "OSConfigurationRpc.getMonitors"); return { monitors: describeMonitors(SCREENS, currentMonitors(SCREENS, [])) }; } };

/** What os-cfg would call for the line. */
async function typed(line) {
  const program = new Command().exitOverride().configureOutput({ writeErr() {} }), group = GROUPS.find((g) => g.namespace === words(line)[0]);
  const calls = [], none = () => {};
  registerCliGroups(program, [group], {
    run: async (spec, method, params, _options, _path, { group: g }) => { calls.push({ rpc: rpcFor(g, spec, params), params }); },
    resolve: async (path, input) => { const command = registry.commands.get(path), out = await command.to(command.args?.parse(input) ?? input, CTX); calls.push({ rpc: out.rpc, params: out.params }); },
    actions: { "studio shoot": none, "studio prep": none, "studio restore": none, "studio commands": none },
  });
  await program.parseAsync(["node", "os-cfg", ...words(line)]);
  return calls[0];
}
/** What the Assistant's `os` tool calls for it. */
async function asked(line) {
  const out = await registry.resolve({ cmd: line }, CTX);
  assert.ok(out.ops?.length === 1, `${line}: ${JSON.stringify(out).slice(0, 300)}`);
  const { actor, ...params } = out.ops[0].args.params;
  if (actor !== undefined) assert.match(actor, /^assistant:/u); // Studio's history names who changed a video
  return { rpc: out.ops[0].args.method, params };
}

const LINES = [
  ["accounts sync a1 --service mail", "AccountRpc.syncNow", { accountId: "a1", serviceType: "mail" }],
  ["app auto-updates", "AppCenterRpc.getAutomaticUpdates", {}],
  ["app auto-updates set off", "AppCenterRpc.setAutomaticUpdates", { enabled: false }],
  ["app auto-updates set on flatpak org.gnome.Calculator", "AppCenterRpc.setAutomaticUpdates", { enabled: true, provider: "flatpak", appId: "org.gnome.Calculator" }],
  ["calendar conflicts", "CalendarRpc.listConflicts", {}],
  ["calendar resolve-conflict c1 local", "CalendarRpc.resolveConflict", { conflictId: "c1", resolution: "local" }],
  ["calendar sync-questions", "CalendarRpc.listSyncQuestions", {}],
  ["calendar answer-sync cal1 keep-here", "CalendarRpc.answerSyncQuestion", { calendarId: "cal1", choice: "keep-here" }],
  ["calendar not-uploaded", "CalendarRpc.listFailedUploads", {}],
  ["calendar retry-upload e1", "CalendarRpc.retryUploads", { eventId: "e1" }],
  ["chat status", "ChatRpc.getSources", {}],
  ["chat unsent room1", "ChatRpc.getUnsentMessages", { conversationId: "room1" }],
  ["chat retry m1", "ChatRpc.retryMessage", { messageId: "m1", sendAgain: false }],
  ["chat retry m1 --send-again", "ChatRpc.retryMessage", { messageId: "m1", sendAgain: true }],
  ["chat mute conv-9 --for 8h", "ChatRpc.setConversationMuted", { conversationId: "conv-9", isMuted: true, muteFor: "8h", muteUntil: undefined }],
  ["chat unmute conv-9", "ChatRpc.setConversationMuted", { conversationId: "conv-9", isMuted: false }],
  ["chat unread conv-9", "ChatRpc.markConversationUnread", { conversationId: "conv-9" }],
  ["chat delete-message m1", "ChatRpc.deleteMessage", { messageId: "m1", onlyForMe: false }],
  ["chat delete-message m1 --only-me", "ChatRpc.deleteMessage", { messageId: "m1", onlyForMe: true }],
  ["chat clear conv-9", "ChatRpc.clearConversation", { conversationId: "conv-9" }],
  ["chat delete conv-9", "ChatRpc.deleteConversation", { conversationId: "conv-9" }],
  ["contacts read-file /home/u/a.vcf", "ContactsRpc.readVcardFile", { filePath: "/home/u/a.vcf" }],
  ["contacts import /home/u/a.vcf", "ContactsRpc.importVcardFile", { filePath: "/home/u/a.vcf" }],
  ["contacts export /home/u/a.vcf", "ContactsRpc.exportVcardFile", { filePath: "/home/u/a.vcf" }],
  ["contacts decide c1 keep", "ContactsRpc.decideChange", { contactId: "c1", choice: "keep" }],
  ["contacts decide-source s1 keep-here", "ContactsRpc.decideSource", { sourceId: "s1", choice: "keep-here" }],
  ["contacts duplicates", "ContactsRpc.findDuplicates", {}],
  ["contacts keep-apart c1 c2", "ContactsRpc.keepApart", { contactIds: ["c1", "c2"] }],
  ["controls keyboard", "OSConfigurationRpc.getActiveKeyboard", {}],
  ["controls keyboard-switch next", "OSConfigurationRpc.switchKeyboardLayout", { next: true }],
  ["controls keyboard-switch us", "OSConfigurationRpc.switchKeyboardLayout", { layout: "us" }],
  ["controls keyboard-layouts us,in(tam) alt-shift", "OSConfigurationRpc.setKeyboardLayouts", { layouts: [{ layout: "us" }, { layout: "in", variant: "tam" }], switchKey: "alt-shift" }],
  ["controls night-light --warmth 3000 --schedule times --from 21:00 --until 06:30", "SystemRpc.setNightLight", { warmth: 3000, schedule: "times", from: "21:00", until: "06:30" }],
  ["disk removable", "RemovableMediaRpc.list", {}],
  ["disk open \"Holiday photos\"", "RemovableMediaRpc.open", { disk: "Holiday photos" }],
  ["disk eject \"Holiday photos\"", "RemovableMediaRpc.eject", { disk: "Holiday photos" }],
  ["machines component close-ports k1", "MachinesComponentRpc.closePorts", { id: "k1", scope: "user", answerWithinMs: 10_000 }],
  ["machines component reset k1", "MachinesComponentRpc.reset", { id: "k1", background: true, scope: "user" }],
  ["machines component hardware k1 --cores 2 --memory 4GiB --disk 40GiB", "MachinesComponentRpc.updateHardware", { id: "k1", hardware: { cpu: { cores: 2 }, memory: { sizeString: "4GiB" }, disk: { sizeString: "40GiB" } }, scope: "user", answerWithinMs: 10_000 }],
  ["machines component devices k1", "MachinesComponentRpc.listDevices", { id: "k1", scope: "user" }],
  ["machines component insert-iso k1 /home/u/linux.iso --start-from", "MachinesComponentRpc.insertIso", { id: "k1", path: "/home/u/linux.iso", startFrom: true, scope: "user", answerWithinMs: 10_000 }],
  ["machines component share-folder k1 /home/u/Projects /mnt/projects", "MachinesComponentRpc.shareFolder", { id: "k1", path: "/home/u/Projects", guestPath: "/mnt/projects", scope: "user", answerWithinMs: 10_000 }],
  ["machines component connect-usb k1 1050:0407", "MachinesComponentRpc.connectUsb", { id: "k1", usb: "1050:0407", scope: "user", answerWithinMs: 10_000 }],
  ["machines component remove-device k1 install_media", "MachinesComponentRpc.removeDevice", { id: "k1", device: "install_media", scope: "user", answerWithinMs: 10_000 }],
  ["machines storage show", "MachinesResourceRpc.getStorage", {}],
  ["machines storage grow 40", "MachinesResourceRpc.growStorage", { sizeGb: 40, answerWithinMs: 10_000 }],
  ["monitors list", "OSConfigurationRpc.getMonitors", {}],
  ["monitors mode mirror", "OSConfigurationRpc.setDisplayMode", { mode: "mirror" }],
  ["monitors set second --side left --of main", "OSConfigurationRpc.setMonitor", { monitor: "second", side: "left", of: "main" }],
  ["monitors panels second none", "OSConfigurationRpc.setMonitorPanels", { monitor: "HDMI-A-1", panels: "none" }],
  ["monitors picture external --brightness 60", "OSConfigurationRpc.setMonitorPicture", { monitor: "HDMI-A-1", brightness: 60 }],
  ["power present on", "PowerRpc.setPresentation", { on: true }],
  ["power present off", "PowerRpc.setPresentation", { on: false }],
  ["studio rename trip \"Our trip\"", "StudioRpc.projectPatch", { project: "trip", ops: [{ op: "replace", path: "/document/title", value: "Our trip" }], note: "rename" }],
  ["studio duplicate trip trip-2 --title \"Short trip\"", "StudioRpc.projectDuplicate", { project: "trip", id: "trip-2", title: "Short trip" }],
  ["studio delete trip", "StudioRpc.projectDelete", { project: "trip" }],
  ["studio render-delete trip wide-1080", "StudioRpc.renderDelete", { project: "trip", key: "wide-1080" }],
  ["studio render-anyway trip --reason \"The still end is meant\"", "StudioRpc.renderStart", { project: "trip", qaOverride: { reason: "The still end is meant" } }],
  ["studio render-save trip --render r1 --folder /home/u/Desktop", "StudioRpc.renderSave", { project: "trip", key: "r1", folder: "/home/u/Desktop" }],
];

test("each new command calls the method it stands for with these inputs, the same from os-cfg and from the Assistant", async () => {
  const wrong = [];
  for (const [line, rpc, params] of LINES) for (const [side, call] of [["os-cfg", typed], ["os tool", asked]]) {
    try { assert.deepEqual(await call(line), { rpc, params }); } catch (error) { wrong.push(`${side} ${line}: ${error.actual ? JSON.stringify(error.actual) : error.message.slice(0, 300)}`); }
  }
  const methods = new Set(JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8")).entries.map((e) => e.id));
  for (const [line, rpc] of LINES) if (!methods.has(`rpc:${rpc}`)) wrong.push(`${line}: there is no ${rpc}`);
  assert.deepEqual(wrong, []);
});

test("automatic app updates change only for a clear on or off, and for one app only with its source", async () => {
  for (const [line, told] of [["app auto-updates set maybe", /on or off/u], ["app auto-updates set off flatpak", /provider and the app id/u]]) {
    for (const call of [typed, asked]) await assert.rejects(call(line), told, line);
  }
});
