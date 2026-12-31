// CliGroup.js builds os-cfg's commander commands from the same specs as the os tool's packs
//. These parse real command lines through commander and check what os-cfg would call:
// the RPC and its parameters for a CLI-shape command, the registry's input for a pack-shape one,
// and that a one-sided command is only on its own side.
import test from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import { z } from "zod";
import { asksAgain, checkCliGroup, defineCliGroup, registerCliGroups } from "../src/server/ai/commands/cli/CliGroup.js";
import { leftOutCommands } from "../src/server/ai/commands/cli/leftOut.js";
import { cliPack } from "../src/server/ai/commands/cli/index.js";
import { STUDIO_CLI } from "../src/server/ai/commands/cli/studio.js";
import { MACHINES_CLI } from "../src/server/ai/commands/cli/machines.js";
import { ACCOUNTS_CLI } from "../src/server/ai/commands/cli/accounts.js";
import { AUTOMATE_CLI } from "../src/server/ai/commands/cli/automate.js";
import { effectOf, targetOf } from "../src/server/ai/commands/effects.js";
import { APP_CLI } from "../src/server/ai/commands/cli/app.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { matchRules } from "../src/server/ai/permissions/PermissionProfiles.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";
import { rpcFor } from "../src/server/ai/commands/cli/CliGroup.js";

const STUDIO_TOOLS = { "studio shoot": () => {}, "studio prep": () => {}, "studio restore": () => {}, "studio commands": () => {} };

async function cli(groups, argv, actions = {}) {
  const calls = [];
  const program = new Command().exitOverride();
  registerCliGroups(program, groups, {
    run: async (spec, method, params, options, path, { group }) => { calls.push({ path, method, params, rpc: rpcFor(group, spec, params) }); },
    resolve: async (path, input) => { calls.push({ path, input }); },
    actions: groups.includes(STUDIO_CLI) ? { ...STUDIO_TOOLS, ...actions } : actions,
  });
  await program.parseAsync(["node", "os-cfg", ...argv]);
  return calls[0];
}

test("os-cfg studio commands send the parameters the hand-written ones did", async () => {
  const stage = await cli([STUDIO_CLI], ["studio", "stage", "p", "--clip", "c", "--tilt", "1,2,3", "--colors", "#111", "#222", "--still", "--silver", "--padding", "0.1", "--apply"]);
  assert.equal(stage.method, "stage");
  assert.deepEqual(stage.params, { project: "p", clip: "c", apply: true,
    stage: { backdrop: { colors: ["#111", "#222"], drift: false }, deviceColor: "silver", padding: 0.1, tilt: { x: 1, y: 2, z: 3 } } });
  const region = await cli([STUDIO_CLI], ["studio", "region", "add", "p", "r1", "--kind", "music", "--from", "scene:intro", "--to", "clip:c1@end+0.5", "--set", "level=-18", "plate=none", "--if-revision", "abc"]);
  assert.deepEqual(region.params, { project: "p", ifRevision: "abc",
    region: { id: "r1", kind: "music", from: { scene: "intro" }, to: { clip: "c1", edge: "end", offset: 0.5 }, set: { level: -18, plate: "none" } } });
  const zoom = await cli([STUDIO_CLI], ["studio", "autozoom", "p", "--clip", "c", "--off", "3-5.5,8-9", "--no-blur"]);
  assert.deepEqual(zoom.params, { project: "p", clip: "c", off: [{ from: 3, to: 5.5 }, { from: 8, to: 9 }], motionBlur: false });
  const ramp = await cli([STUDIO_CLI], ["studio", "ramp", "p", "--asset", "t1", "--ranges", "12.5-31:6,typing-done:4", "--ease", "0.5"]);
  assert.deepEqual(ramp.params.ramps, [{ from: 12.5, to: 31, rate: 6, ease: 0.5 }, { from: { mark: "typing" }, to: { mark: "done" }, rate: 4, ease: 0.5 }]);
  const capture = await cli([STUDIO_CLI], ["studio", "capture", "start", "p", "--audio", "mic", "desktop", "--fps", "30"]);
  assert.deepEqual(capture.params, { project: "p", audio: ["mic", "desktop"], fps: 30 });
  const mark = await cli([STUDIO_CLI], ["studio", "capture", "mark", "--data", "{\"rect\":{\"x\":1}}"]);
  assert.deepEqual(mark.params, { kind: "note", data: { rect: { x: 1 } } });
  await assert.rejects(cli([STUDIO_CLI], ["studio", "preview-lan", "maybe"]), /on or off/u);
});

test("os-cfg machines keeps its short names and calls each subgroup's own RPC class", async () => {
  const list = await cli([MACHINES_CLI], ["machines", "env", "list"]);
  assert.deepEqual([list.rpc, list.params], ["MachinesEnvironmentRpc.list", { scope: "user" }]);
  const stop = await cli([MACHINES_CLI], ["machines", "wl", "stop", "w1", "-f", "--scope", "device"]);
  assert.deepEqual([stop.rpc, stop.params], ["MachinesWorkloadRpc.stop", { id: "w1", force: true, scope: "device", answerWithinMs: 10_000 }]);
  const vm = await cli([MACHINES_CLI], ["machines", "comp", "create", "e1", "w1", "box", "incus-vm", "debian/13", "--memory", "4GiB", "--cores", "2", "--ephemeral"]);
  assert.deepEqual([vm.rpc, vm.params], ["MachinesComponentRpc.create", { environmentId: "e1", workloadId: "w1", name: "box", runtimeType: "incus-vm",
    source: { type: "local", alias: "debian/13", reference: "debian/13", remote: "images", vm: true }, hardware: { memory: { sizeString: "4GiB" }, cpu: { cores: 2 } },
    ephemeral: true, scope: "user", answerWithinMs: 10_000 }]);
  const pod = await cli([MACHINES_CLI], ["machines", "component", "create", "e1", "w1", "web", "podman-container", "nginx"]);
  assert.deepEqual(pod.params.source, { type: "oci", reference: "nginx" });
  const op = await cli([MACHINES_CLI], ["machines", "op", "cancel", "o1"]);
  assert.equal(op.rpc, "MachinesOperationRpc.cancel");
});

test("an accounts view reads the account and answers the same part on both sides; credentials stay cli-only", async () => {
  const account = { id: "a1", providerId: "google", label: "Work", health: "connected", authMode: "oauth2", scope: "device", ownerId: "u1",
    services: { mail: { enabled: true } }, agentAccess: { enabled: true, services: ["mail"] } };
  const reads = [];
  const readRpc = async (method, params) => { reads.push(method); return method === "AccountRpc.getAccount" ? (params.accountId === "a1" ? account : null) : { healthy: true }; };
  const registry = createCommandRegistry();
  const status = await registry.resolve({ cmd: "accounts status a1" }, { readRpc });
  assert.deepEqual(status.result, { id: "a1", providerId: "google", label: "Work", health: "connected", connection: null, paused: false, lastSyncTime: null, updatedAt: null, statusMessage: null });
  assert.deepEqual((await registry.resolve({ cmd: "accounts services list a1" }, { readRpc })).result, { mail: { enabled: true } });
  assert.deepEqual((await registry.resolve({ cmd: "accounts assignments list a1" }, { readRpc })).result.assignedScope, "all_local_users");
  assert.equal((await registry.resolve({ cmd: "accounts status nope" }, { readRpc })).result.code, "NOT_FOUND");
  const oauth = await registry.resolve({ cmd: "accounts authenticate a1" }, { readRpc });
  assert.deepEqual(oauth.ops, [{ tool: "os_rpc_call", args: { method: "AccountRpc.startOAuthFlow", params: { providerId: "google" } } }]);
  // os-cfg parses the same command line to the same input.
  const viaCli = await cli([ACCOUNTS_CLI], ["accounts", "status", "a1"], { "accounts add": () => {}, "accounts provision": () => {}, "accounts agent-use enable": () => {}, "accounts agent-use disable": () => {} });
  assert.deepEqual(viaCli, { path: "accounts status", input: { id: "a1" } });
  for (const path of ["accounts add", "accounts provision", "accounts agent-use enable", "accounts agent-use disable"]) assert.ok(!registry.commands.has(path), path);
});

test("a file an os command reads is held to the Assistant's file rules (never the keyring)", async () => {
  const registry = createCommandRegistry();
  const out = await registry.resolve({ cmd: "projects attachment add default k ~/.config/appmage/keyring/default.db --media-type application/octet-stream" }, { homeDir: "/home/u" });
  assert.equal(out.result?.code, "SECRET_STORE");
  assert.equal((await registry.resolve({ cmd: "projects attachment add default d /dev/sda --media-type application/octet-stream" }, { homeDir: "/home/u" })).result?.code, "EXCLUDED");
});

test("a path is a property of its input: undeclared ones are refused, declared ones go to the profile's file rules", async () => {
  const group = (input) => ({ namespace: "x", description: "X", rpcClass: "X", commands: { a: { description: "Reads a thing", risk: "read", rpc: "a", params: () => ({}), ...input } } });
  assert.throws(() => checkCliGroup(group({ args: ["file"] })), /names a file or folder/u);
  assert.throws(() => checkCliGroup(group({ options: [{ flag: "--body-file <path>", description: "B" }] })), /names a file or folder/u);
  assert.throws(() => checkCliGroup(group({ args: [{ name: "file", path: "maybe" }] })), /path is read, write/u);
  // A path read without being declared is refused in the os tool, never read.
  const sneaky = defineCliGroup({ namespace: "y", description: "Y", rpcClass: "Y", commands: { a: { description: "Reads a thing", risk: "read", options: [{ flag: "--name <n>", description: "N" }],
    rpc: "a", params: (a, ctx) => ({ file: ctx.path(a.name) }) } } });
  const pack = cliPack(sneaky);
  assert.equal((await pack.commands.a.to({ name: "~/.ssh/id_rsa" }, { homeDir: "/home/u" })).result.code, "UNDECLARED_PATH");

  const registry = createCommandRegistry();
  const out = await registry.resolve({ cmd: "studio import p ~/.ssh/id_ed25519 --license own" }, { homeDir: "/home/u" });
  const op = out.ops[0];
  assert.deepEqual(op.args.paths, { read: ["/home/u/.ssh/id_ed25519"], write: [] });
  const profile = { id: "p", name: "P", rules: [{ kind: "fileRead", pattern: "~/.ssh/id_*", action: "ask" }, { kind: "fileWrite", pattern: "~/Secret/**", action: "deny" }] };
  const asked = decidePermission({ toolName: op.tool, args: op.args, scope: { homeDir: "/home/u" }, operationRisk: { risk: "local-write" }, policy: { profile, mode: "auto" } });
  assert.deepEqual([asked.decision, asked.everyTime], ["ask", true], "a protected file asks each time, even in auto");
  const folder = await registry.resolve({ cmd: "projects folder associate default s ~/Secret" }, { homeDir: "/home/u" });
  assert.equal(matchRules(profile, folder.ops[0].tool, folder.ops[0].args, { homeDir: "/home/u" })?.action, "deny");
  // The Assistant signs its own changes; it cannot name another actor.
  const signed = await registry.resolve({ cmd: "projects task move default t1 done" }, { homeDir: "/home/u", threadId: "th1" });
  assert.equal(signed.ops[0].args.params.options.actor, "assistant:th1");
  assert.equal((await registry.resolve({ cmd: "projects task move default t1 done --actor alex" }, { homeDir: "/home/u", threadId: "th1" })).result?.code, "INVALID_ARGS");
  // Recording the screen and sharing a preview are never "changes to the video" (its resource grant).
  const { resourceMethodsOf } = await import("../src/server/ai/commands/cli/CliGroup.js");
  const covered = Object.keys(resourceMethodsOf(STUDIO_CLI).methods);
  for (const m of ["StudioRpc.captureStart", "StudioRpc.previewShare", "StudioRpc.previewLanSet"]) assert.ok(!covered.includes(m), m);
  assert.ok(covered.includes("StudioRpc.captureIndex") && covered.includes("StudioRpc.stage"));
    // A render key is not a path; a render file is.
  const key = await registry.resolve({ cmd: "studio qa p --render final-1080p" }, { homeDir: "/home/u" });
  assert.equal(key.ops[0].args.paths, undefined);
});

test("automate run goes through the Assistant's plan-bound actions tool; os-cfg calls the RPC", async () => {
  const registry = createCommandRegistry();
  const plan = { planId: "p1", digest: "d" };
  const inline = await registry.resolve({ cmd: "automate run", args: { planFile: JSON.stringify({ operation: "automate.plan", ok: true, data: plan }) } }, { homeDir: "/home/u" });
  assert.deepEqual(inline.ops, [{ tool: "actions", args: { operation: "run", plan } }]);
  const list = await cli([AUTOMATE_CLI], ["automate", "list", "--kind", "action"]);
  assert.deepEqual([list.rpc, list.params], ["AutomationRpc.list", { options: { kind: "action", limit: 10 } }]);
  assert.ok(!registry.commands.has("app run"), "the actions commands live in automate only");
  // A plan file is a declared read: it goes with the run to the profile's file rules.
  const profile = { id: "p", name: "P", rules: [{ kind: "fileRead", pattern: "~/Private/**", action: "deny" }] };
  const filed = registry.commands.get("automate run");
  assert.ok(filed);
  assert.equal(matchRules(profile, "actions", { operation: "run", plan, paths: { read: ["/home/u/Private/plan.json"], write: [] } }, { homeDir: "/home/u" })?.action, "deny");
});

test("app: App Center and store commands are one definition; a state view answers the same on both sides", async () => {
  const registry = createCommandRegistry();
  const state = { providers: [{ id: "flatpak" }], repositories: [{ provider: "flatpak", id: "flathub" }, { provider: "waydroid", id: "fdroid" }] };
  const readRpc = async (method) => (method === "AppCenterRpc.getState" ? state : null);
  const repos = await registry.resolve({ cmd: "app repo list", args: { provider: "waydroid" } }, { homeDir: "/home/u", readRpc });
  assert.deepEqual(repos.result, [{ provider: "waydroid", id: "fdroid" }]);
  const plan = await registry.resolve({ cmd: "app plan", args: { provider: "flatpak", appId: "org.gnome.Calculator" } }, { homeDir: "/home/u" });
  assert.deepEqual(plan.ops.map((o) => [o.args.method, o.args.params]), [["AppCenterRpc.planInstall", { provider: "flatpak", appId: "org.gnome.Calculator" }]]);
  const update = await cli([APP_CLI], ["app", "update"]);
  assert.deepEqual([update.rpc, update.params], ["AppCenterRpc.update", { provider: "flatpak" }]);
  const open = await cli([APP_CLI], ["app", "open", "org.appmage.Contacts"]);
  assert.deepEqual([open.rpc, open.params], ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Contacts" }]);
  const disable = await cli([APP_CLI], ["app", "repo", "disable", "flatpak", "flathub"]);
  assert.deepEqual(disable.params, { provider: "flatpak", id: "flathub", enabled: false });
  const rate = await cli([APP_CLI], ["app", "store", "rate", "local.me.Water", "--rating", "5"]);
  assert.deepEqual([rate.rpc, rate.params], ["AppStoreRpc.review", { appId: "local.me.Water", rating: 5 }]);
  assert.equal(registry.commands.get("app store rate").risk, "outward");
  assert.equal(effectOf("app store rate", { appId: "local.me.Water" }), "outward");
  assert.equal(targetOf("app store rate", { appId: "local.me.Water" }), "app:local.me.Water");
});

test("local administration (login, users, subsystems, reload, memory) is os-cfg's alone, each with its reason", async () => {
  const { AUTOLOGIN_CLI, USER_CLI, SUBSYSTEM_CLI, RELOAD_CLI, MEM_CLI } = await import("../src/server/ai/commands/cli/local-admin.js");
  const registry = createCommandRegistry();
  for (const group of [AUTOLOGIN_CLI, USER_CLI, SUBSYSTEM_CLI, RELOAD_CLI, MEM_CLI]) {
    for (const [name, spec] of Object.entries(group.commands)) {
      assert.equal(spec.surface, "cli-only", `${group.namespace} ${name}`);
      assert.ok(spec.reason.length >= 12);
      assert.ok(!registry.commands.has(`${group.namespace} ${name}`.trim()), `${group.namespace} ${name} is not an os command`);
    }
  }
  const seen = [];
  const stubs = Object.fromEntries(Object.keys(USER_CLI.commands).map((n) => [`user ${n}`, () => {}]));
  await cli([USER_CLI], ["user", "create", "ana", "--password-stdin", "--admin"], { ...stubs, "user create": ({ args, options }) => seen.push([args, options.admin]) });
  // The password is never an argument (stdin only). Homes have no encryption or size of their own
  // (disk-encryption-and-home-storage.md §5.5): no --no-encrypt or --home-size.
  assert.deepEqual(seen, [[["ana"], true]]);
  assert.equal(USER_CLI.commands.create.args.includes("password"), false);
  const flags = USER_CLI.commands.create.options.map((option) => option.flag).join(" ");
  assert.doesNotMatch(flags, /--no-encrypt|--home-size/);
});

test("ui targets/resolve/act and rpc call are one command each: the Assistant's guarded tools, os-cfg's session socket", async () => {
  const { UI_CLI } = await import("../src/server/ai/commands/cli/ui.js");
  const { RPC_CLI } = await import("../src/server/ai/commands/cli/rpc.js");
  const registry = createCommandRegistry();
  const act = await registry.resolve({ cmd: "ui act", args: { target: "org.appmage.Office", kind: "command", id: "office.writer.export-pdf" } }, { homeDir: "/home/u" });
  assert.deepEqual(act.ops, [{ tool: "os_semantic_ui", args: { target: { app: "org.appmage.Office" }, kind: "command", id: "office.writer.export-pdf" } }]);
  const call = await registry.resolve({ cmd: "rpc call", args: { method: "WallpaperRpc.getWallpapers" } }, { homeDir: "/home/u" });
  assert.deepEqual(call.ops, [{ tool: "os_rpc_call", args: { method: "WallpaperRpc.getWallpapers", params: {} } }]);
  // os-cfg's own flags (a session --uid, a timeout) are never the Assistant's input.
  const uid = await registry.resolve({ cmd: "rpc call", args: { method: "WallpaperRpc.getWallpapers", uid: "0" } }, { homeDir: "/home/u" });
  assert.ok(!uid.ops || !JSON.stringify(uid.ops).includes('"uid"'));
  assert.ok(registry.commands.has("ui arrange") && !registry.commands.has("ui eval") && !registry.commands.has("ui batch") && !registry.commands.has("rpc shell"));
  const stubs = Object.fromEntries([...Object.entries(UI_CLI.commands), ...Object.entries(RPC_CLI.commands)]
    .filter(([, spec]) => spec.surface !== "assistant-only").map(([n, spec]) => [`${spec === RPC_CLI.commands[n] ? "rpc" : "ui"} ${n}`, () => {}]));
  const seen = [];
  const record = ({ args, options }) => seen.push([args, options.operation, options.uid]);
  await cli([UI_CLI, RPC_CLI], ["ui", "semantic", "{\"app\":\"x\"}", "control", "c.id", "--operation", "set", "--uid", "1000"], { ...stubs, "ui act": record });
  await cli([UI_CLI, RPC_CLI], ["ui", "act", "{}", "command", "k"], { ...stubs, "ui act": record });
  assert.deepEqual(seen.map(([a, o]) => [a, o]), [[["{\"app\":\"x\"}", "control", "c.id"], "set"], [["{}", "command", "k"], undefined]]);
  assert.equal(seen[0][2], "1000");
});

test("contacts: one definition; os-cfg gains message, the Assistant gains list, sources and sync", async () => {
  const { CONTACTS_CLI } = await import("../src/server/ai/commands/cli/contacts.js");
  const registry = createCommandRegistry();
  for (const name of ["list", "sources", "sync", "resync", "search", "message"]) assert.ok(registry.commands.has(`contacts ${name}`), name);
  const create = await cli([CONTACTS_CLI], ["contacts", "create", "Priya Raman", "-p", "+1555", "-o", "Acme"]);
  assert.deepEqual([create.rpc, create.params], ["ContactsRpc.createContact",
    { displayName: "Priya Raman", phones: [{ value: "+1555", label: "mobile" }], emails: [], organizations: [{ name: "Acme" }], notes: [] }]);
  const list = await cli([CONTACTS_CLI], ["contacts", "list", "--starred", "--list", "l1"]);
  assert.deepEqual(list.params, { starred: true, listId: "l1" });
  const search = await registry.resolve({ cmd: "contacts search", args: { query: "priya" } }, { homeDir: "/home/u" });
  assert.deepEqual(search.ops[0].args, { method: "ContactsRpc.searchContacts", params: { query: "priya", limit: 10 } });
  const message = await cli([CONTACTS_CLI], ["contacts", "message", "Priya", "hi", "--attachments", "a.pdf"]);
  assert.equal(message.path, "contacts message");
  assert.equal(effectOf("contacts message", {}), "outward");
  assert.equal(targetOf("contacts delete", { contactId: "c1" }), "contacts:c1");
});

test("calendar: one definition; os-cfg's short flags keep their inputs' names, and a time is never made up", async () => {
  const { CALENDAR_CLI } = await import("../src/server/ai/commands/cli/calendar.js");
  const create = await cli([CALENDAR_CLI], ["calendar", "create", "Dentist", "-s", "2026-12-08T10:00", "-c", "cal-1", "-d", "Checkup"]);
  assert.deepEqual([create.path, create.input], ["calendar create", { title: "Dentist", start: "2026-12-08T10:00", calendarId: "cal-1", description: "Checkup" }]);
  const update = await cli([CALENDAR_CLI], ["calendar", "update", "e42", "-t", "Lunch"]);
  assert.deepEqual(update.input, { eventId: "e42", title: "Lunch", scope: "event" });
  const upcoming = await cli([CALENDAR_CLI], ["calendar", "upcoming"]);
  assert.deepEqual(upcoming.input, { limit: 10 });
  const registry = createCommandRegistry();
  const made = await registry.resolve({ cmd: "calendar create", args: create.input }, { homeDir: "/home/u" });
  assert.equal(made.ops[0].args.params.calendarId, "cal-1");
  assert.equal(made.ops[0].args.params.startAtUtc, new Date("2026-12-08T10:00").toISOString());
  const untimed = await registry.resolve({ cmd: "calendar create", args: { title: "Dentist" } }, { homeDir: "/home/u" });
  assert.ok(!untimed.ops?.length, "no start: nothing is created");
  for (const name of ["sync", "delete-cal", "remind", "tomorrow"]) assert.ok(registry.commands.has(`calendar ${name}`), name);
  assert.equal(targetOf("calendar respond", { eventId: "e1" }), "calendar:event:e1");
  assert.equal(effectOf("calendar respond", {}), "outward");
});

test("chat and media: one definition each; reads are reads, and media status is what plays now", async () => {
  const { CHAT_CLI } = await import("../src/server/ai/commands/cli/chat.js");
  const { MEDIA_CLI } = await import("../src/server/ai/commands/cli/media.js");
  const list = await cli([CHAT_CLI], ["chat", "list", "-u", "-s", "wa-1"]);
  assert.deepEqual(list.input, { unread: true, source: "wa-1" });
  const registry = createCommandRegistry();
  const chats = await registry.resolve({ cmd: "chat list", args: list.input }, { homeDir: "/home/u" });
  assert.deepEqual(chats.ops[0].args, { method: "ChatRpc.getConversations", params: { unreadOnly: true, isArchived: false, sourceId: "wa-1" } });
  for (const name of ["list", "messages", "search"]) assert.equal(CHAT_CLI.commands[name].risk, "read", name);
  assert.equal(CHAT_CLI.commands.send.risk, "outward");
  assert.ok(registry.commands.has("chat resync") && registry.commands.has("media scan"));
  const status = await registry.resolve({ cmd: "media status", args: {} }, { homeDir: "/home/u" });
  assert.equal(status.ops[0].args.method, "MediaPlaybackRpc.nowPlaying");
  const history = await cli([MEDIA_CLI], ["media", "history"]);
  assert.equal(history.path, "media history");
  assert.equal(effectOf("media pause", {}), "change");
});

test("record and wallpaper: one definition; os-cfg's rest-of-words description is the Assistant's match", async () => {
  const { WALLPAPER_CLI } = await import("../src/server/ai/commands/cli/wallpaper.js");
  const { RECORD_CLI } = await import("../src/server/ai/commands/cli/record.js");
  const change = await cli([WALLPAPER_CLI], ["wallpaper", "change", "calm", "dark"]);
  assert.deepEqual(change.input, { match: "calm dark" });
  const find = await cli([WALLPAPER_CLI], ["wallpaper", "find", "blue", "--online"]);
  assert.deepEqual(find.input, { match: "blue", online: true, limit: 24 });
  const registry = createCommandRegistry();
  const found = await registry.resolve({ cmd: "wallpaper find", args: find.input }, { homeDir: "/home/u" });
  assert.deepEqual(found.ops[0].args, { method: "WallpaperRpc.findWallpapers", params: { match: "blue", online: true, limit: 24 } });
  const paused = await registry.resolve({ cmd: "record pause", args: {} }, { homeDir: "/home/u", readRpc: async () => ({ state: "recording", recordingId: "r1" }) });
  assert.deepEqual(paused.ops[0].args, { method: "SystemRpc.pauseScreencast", params: { recordingId: "r1" } });
  const stop = await cli([RECORD_CLI], ["record", "stop"]);
  assert.equal(stop.path, "record stop");
  assert.equal(targetOf("wallpaper change", {}), "settings:wallpaper.desktop");
});

test("avatar: os-cfg's commands are the Assistant's, through its avatar_control tool", async () => {
  const { AVATAR_CLI } = await import("../src/server/ai/commands/cli/avatar.js");
  const registry = createCommandRegistry();
  assert.ok(!registry.commands.has("avatar do"));
  const say = await registry.resolve({ cmd: "avatar say", args: { text: "Hello there" } }, { homeDir: "/home/u" });
  assert.deepEqual(say.ops, [{ tool: "avatar_control", args: { action: "speak", text: "Hello there" } }]);
  const move = await registry.resolve({ cmd: "avatar move", args: { x: "0.2", y: "0.8", duration: "900" } }, { homeDir: "/home/u" });
  assert.deepEqual(move.ops[0].args, { action: "moveTo", x: 0.2, y: 0.8, durationMs: 900 });
  const seen = [];
  const actions = Object.fromEntries(Object.keys(AVATAR_CLI.commands).map((n) => [`avatar ${n}`, ({ params, options }) => seen.push([params, options.wait])]));
  await cli([AVATAR_CLI], ["avatar", "say", "Hi", "all", "--wait"], actions);
  await cli([AVATAR_CLI], ["avatar", "gesture", "point", "--at", "0.1,0.9"], actions);
  assert.deepEqual(seen, [[{ action: "speak", text: "Hi all" }, true], [{ action: "gesture", gesture: "point", x: 0.1, y: 0.9 }, undefined]]);
});

test("system facts and docs list/show are shared; os-cfg's file readers are its own, each with its reason", async () => {
  const { SYSTEM_CLI, COMMANDS_CLI, CONTRACTS_CLI, DOCS_CLI } = await import("../src/server/ai/commands/cli/discovery.js");
  const registry = createCommandRegistry();
  const facts = await registry.resolve({ cmd: "system facts", args: {} }, { homeDir: "/home/u" });
  assert.deepEqual(facts.ops, [{ tool: "os_discover", args: { operation: "facts" } }]);
  const show = await registry.resolve({ cmd: "docs show", args: { topic: "agent.studio" } }, { homeDir: "/home/u" });
  assert.deepEqual(show.ops, [{ tool: "os_discover", args: { operation: "docs_get", reference: "agent.studio" } }]);
  assert.ok(!registry.commands.has("docs facts") && !registry.commands.has("contracts search") && !registry.commands.has("docs search"));
  for (const group of [COMMANDS_CLI, CONTRACTS_CLI]) for (const spec of Object.values(group.commands)) assert.equal(spec.surface, "cli-only");
  const seen = [];
  const stubs = Object.fromEntries(Object.keys(DOCS_CLI.commands).map((n) => [`docs ${n}`, ({ args }) => seen.push(args)]));
  await cli([DOCS_CLI, SYSTEM_CLI], ["docs", "show", "agent.data"], { ...stubs, "system facts": () => {} });
  assert.deepEqual(seen, [["agent.data"]]);
});

test("workflow and thread: one definition; os-cfg's actions still read files, with the same flags", async () => {
  const { WORKFLOW_CLI, THREAD_CLI } = await import("../src/server/ai/commands/cli/workflow.js");
  const registry = createCommandRegistry();
  const run = await registry.resolve({ cmd: "workflow run", args: { id: "file-invoices", waitMs: 100 } }, { homeDir: "/home/u" });
  assert.deepEqual(run.ops[0].args, { method: "WorkflowRpc.run", params: { id: "file-invoices", waitMs: 100 } });
  const seen = [];
  const stubs = Object.fromEntries([...Object.keys(WORKFLOW_CLI.commands).map((n) => `workflow ${n}`), ...Object.keys(THREAD_CLI.commands).map((n) => `thread ${n}`)]
    .map((path) => [path, ({ args, options }) => seen.push([path, args, options])]));
  await cli([WORKFLOW_CLI, THREAD_CLI], ["workflow", "run", "show", "run-1", "--full"], stubs);
  await cli([WORKFLOW_CLI, THREAD_CLI], ["workflow", "run", "w1", "--wait-ms", "500"], stubs);
  await cli([WORKFLOW_CLI, THREAD_CLI], ["workflow", "create", "./w.json", "--replace"], stubs);
  assert.deepEqual(seen.map(([p, a]) => [p, a]), [["workflow run show", ["run-1"]], ["workflow run", ["w1"]], ["workflow create", ["./w.json"]]]);
  assert.equal(seen[0][2].full, true);
  assert.equal(seen[1][2].waitMs, "500");
  assert.equal(seen[2][2].replace, true);
  assert.equal(WORKFLOW_CLI.commands.delete.risk, "destructive");
  assert.equal(effectOf("workflow run", { id: "w" }), "destructive");
});

test("create: one definition; os-cfg runs the creation and store commands, the Assistant reads the creator contracts", async () => {
  const { CREATE_CLI } = await import("../src/server/ai/commands/cli/create.js");
  const registry = createCommandRegistry();
  const caps = await registry.resolve({ cmd: "create capabilities", args: {} }, { homeDir: "/home/u" });
  assert.deepEqual(caps.ops[0].args, { method: "CreatorRpc.capabilities", params: {} });
  const seen = [];
  const stubs = Object.fromEntries(Object.keys(CREATE_CLI.commands).map((n) => [`create ${n}`, ({ args, options }) => seen.push([n, args, options])]));
  await cli([CREATE_CLI], ["create", "context", "design", "--project", "p1"], stubs);
  await cli([CREATE_CLI], ["create", "check", "widget-pomodoro"], stubs);
  assert.deepEqual(seen.map(([n, a]) => [n, a]), [["context", ["design"]], ["check", ["widget-pomodoro"]]]);
  assert.equal(seen[0][2].project, "p1");
  assert.equal(CREATE_CLI.commands.delete.risk, "destructive");
  assert.equal(CREATE_CLI.commands.publish.risk, "outward");
});

test("agent and web: the Assistant's own commands stay its own, os-cfg's permission profiles stay the person's, web is one group", async () => {
  const { AGENT_CLI, WEB_CLI } = await import("../src/server/ai/commands/cli/agent.js");
  const registry = createCommandRegistry();
  for (const name of ["profiles list", "profiles save", "profiles set-default", "thread set-profile", "thread set-mode"]) {
    assert.equal(AGENT_CLI.commands[name].surface, "cli-only");
    assert.ok(!registry.commands.has(`agent ${name}`));
  }
  const search = await registry.resolve({ cmd: "web search", args: { query: "trains" } }, { homeDir: "/home/u" });
  assert.deepEqual(search.ops, [{ tool: "web_search", args: { query: "trains" } }]);
  const seen = [];
  const stubs = Object.fromEntries([...Object.keys(AGENT_CLI.commands).map((n) => `agent ${n}`), ...Object.keys(WEB_CLI.commands).map((n) => `web ${n}`)]
    .filter((path) => !/^agent (spawn|report|subagents (message|followup|wait|interrupt|update)|triggers create|permissions )/.test(path))
    .map((path) => [path, ({ input }) => seen.push([path, input.query ?? input.url ?? input.agentId])]));
  await cli([AGENT_CLI, WEB_CLI], ["web", "search", "train", "strike"], stubs);
  await cli([AGENT_CLI, WEB_CLI], ["agent", "web", "fetch", "https://example.org/a"], stubs);
  await cli([AGENT_CLI, WEB_CLI], ["agent", "subagents", "resume", "a1", "skip", "it"], stubs);
  assert.deepEqual(seen, [["web search", ["train", "strike"]], ["web fetch", "https://example.org/a"], ["agent subagents resume", "a1"]]);
});

test("nothing in the os tool grants the Assistant a permission or changes its profile or run mode", async () => {
  const { isAssistantSelfService } = await import("../src/core/agent-self-services.js");
  const registry = createCommandRegistry();
  // Its permissions commands only read or ask the person.
  const asks = new Set(["permissions_status", "check_permission", "request_permissions", "request_sandbox_access"]);
  for (const [path, args] of [["agent permissions status", {}], ["agent permissions check", { tool: "os", args: { cmd: "x" } }], ["agent permissions check", {}],
    ["agent permissions request", { reason: "r", items: [{ tool: "os", args: {}, why: "w" }] }], ["agent permissions sandbox", { kind: "host", target: "a.example", reason: "r" }]]) {
    const { ops } = await registry.resolve({ cmd: path, args }, { homeDir: "/home/u" });
    for (const op of ops) assert.ok(asks.has(op.tool), `${path} -> ${op.tool}`);
  }
  // Profiles and modes ask the person on a card each time, whichever command carries them (asks-person.test.js); a single
  // category and the computer's policy stay out of reach.
  for (const method of ["saveThreadPermissionOverride", "saveGlobalPermissionPolicy"]) {
    assert.equal(isAssistantSelfService(`AiAgentRpc.${method}`), true, method);
  }
  // No command resolves to one: try each with no input (those needing input refuse).
  for (const path of registry.commands.keys()) {
    let ops = [];
    try { ops = (await registry.resolve({ cmd: path, args: {} }, { homeDir: "/home/u", readRpc: async () => ({}) }))?.ops || []; } catch { continue; }
    for (const op of ops) if (op.tool === "os_rpc_call") assert.ok(!/^AiAgentRpc\.(set|save|delete|duplicate)\w*(Permission|RunMode)/.test(op.args.method), `${path} -> ${op.args.method}`);
  }
});

test("the Assistant's own groups stay its own; account, device and the quick settings are os-cfg's too", async () => {
  const { CLI_GROUPS } = await import("../src/server/ai/commands/cli/groups.js");
  const group = (ns) => CLI_GROUPS.find((g) => g.namespace === ns);
  // Files, the terminal, the voice call, memory, secrets and root: no os-cfg path around their own gates.
  for (const ns of ["files", "shell", "voice", "memory", "secrets", "admin"]) {
    for (const [name, spec] of Object.entries(group(ns).commands)) assert.equal(spec.surface, "assistant-only", `${ns} ${name}`);
  }
  assert.equal(group("device").commands.ask.surface, "assistant-only");
  const program = new Command().exitOverride();
  registerCliGroups(program, CLI_GROUPS.filter((g) => ["files", "shell", "secrets", "account", "device", "controls"].includes(g.namespace)), { run: async () => {}, resolve: async () => {} });
  assert.deepEqual(program.commands.map((c) => c.name()).sort(), ["account", "controls", "device"]);
  const set = await cli([group("controls")], ["controls", "set", "volume", "40"]);
  assert.deepEqual(set, { path: "controls set", input: { type: "volume", value: "40" } });
  const send = await cli([group("device")], ["device", "send", "Buy milk"]);
  assert.deepEqual(send, { path: "device send", input: { text: "Buy milk" } });
  const registry = createCommandRegistry();
  const status = await registry.resolve({ cmd: "account status", args: {} }, { homeDir: "/home/u" });
  assert.equal(status.ops[0].args.method, "AppMageAccountRpc.status");
  assert.equal(group("admin").commands.run.risk, "privileged");
});

test("a cli-only command runs os-cfg's own action and is not in the os tool", async () => {
  const seen = [];
  await cli([STUDIO_CLI], ["studio", "restore"], {
    "studio shoot": () => {}, "studio prep": () => {}, "studio commands": () => {},
    "studio restore": ({ options }) => { seen.push(options); },
  });
  assert.equal(seen.length, 1);
  assert.ok(!cliPack(STUDIO_CLI).commands.restore);
  registerCliGroups(new Command(), [defineCliGroup({ namespace: "noaction", description: "X", commands: { a: { description: "Has no action", risk: "read", surface: "cli-only", reason: "only a terminal can do this" } } })], { actions: {} });
  assert.match(leftOutCommands().find((item) => item.path === "noaction a").reason, /cli-only: os-cfg must supply its action/u);
});

test("a pack-shape command takes the same inputs on os-cfg, and an assistant-only one is not there", async () => {
  const group = defineCliGroup({
    namespace: "demo",
    description: "Demo",
    commands: {
      send: { description: "Send a demo message", allowance: asksAgain("a demo of one message"), args: z.object({ to: z.string(), text: z.string(), urgent: z.boolean().optional(), tags: z.array(z.string()).optional(), meta: z.object({ a: z.number() }).optional() }),
        positional: ["to", "text"], to: (a) => ({ rpc: "DemoRpc.send", params: a }) },
      mine: { description: "Only in a thread", allowance: asksAgain("a demo of one message"), surface: "assistant-only", reason: "Acts on the Assistant thread that runs it.", to: () => ({ tool: "x" }) },
    },
  });
  const sent = await cli([group], ["demo", "send", "ana", "hello", "--urgent", "--tags", "a,b", "--meta", "{\"a\":1}"]);
  assert.deepEqual(sent, { path: "demo send", input: { to: "ana", text: "hello", urgent: true, tags: "a,b", meta: { a: 1 } } });
  const program = new Command();
  registerCliGroups(program, [group], { run() {}, resolve() {}, actions: {} });
  assert.deepEqual(program.commands[0].commands.map((c) => c.name()), ["send"]);
  assert.deepEqual(Object.keys(cliPack(group).commands).sort(), ["mine", "send"]);
  assert.throws(() => checkCliGroup({ namespace: "x", description: "X", commands: { a: { description: "A", surface: "cli-only", risk: "read" } } }), /say why/u);
  assert.throws(() => checkCliGroup({ namespace: "x", description: "X", commands: { a: { description: "Hold", risk: "read", rpc: "a", params: () => ({}) } }, rpcClass: "X" }), /at least 12 characters/u);
});

test("Box settings send one explicit change and revocation stays distinct from omission", async () => {
  const configure = (...args) => cli([MACHINES_CLI], ["machines", "box", "configure", "tools", ...args]);
  assert.deepEqual((await configure("--project", "demo")).params, { name: "tools", project: "demo" });
  assert.deepEqual((await configure("--clear-project")).params, { name: "tools", project: null });
  assert.deepEqual((await configure("--lifecycle", "balanced")).params, { name: "tools", lifecycle: "balanced" });
  await assert.rejects(configure("--project", "demo", "--clear-project"), /one Box setting/);
});
