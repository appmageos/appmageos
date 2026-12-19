// The agent capability catalogue is built from the code by fixed rules.
import test from "node:test";
import assert from "node:assert/strict";
import { buildCatalogue, enforce, pairedGetter, commandCalls } from "../scripts/lib/agent-catalogue.mjs";

const rpc = (id, extra = {}) => ({ id, description: `Description of ${id} long enough`, risk: "read", schemaExpression: "z.object({})", ...extra });

test("a setter pairs with its getter by name", () => {
  const ids = new Set(["SystemRpc.setSystemControl", "SystemRpc.getSystemControls", "ThemeRpc.setThemeMode"]);
  assert.equal(pairedGetter("SystemRpc.setSystemControl", ids), "SystemRpc.getSystemControls");
  assert.equal(pairedGetter("ThemeRpc.setThemeMode", ids), null);
});

test("an RPC a command calls is hidden behind that command", () => {
  const command = { path: "controls set", description: "Change a quick setting", to: (a) => ({ rpc: "SystemRpc.setSystemControl", params: a }) };
  assert.deepEqual(commandCalls(command).rpcs, ["SystemRpc.setSystemControl"]);
  const c = buildCatalogue({
    rpcMethods: [rpc("SystemRpc.setSystemControl", { risk: "local-write" }), rpc("SystemRpc.getSystemControls")],
    commands: [command],
  });
  assert.equal(c.entries.find((e) => e.id === "rpc:SystemRpc.setSystemControl").hidden, "covered by cmd:controls set");
  const cmd = c.entries.find((e) => e.id === "cmd:controls set");
  assert.equal(cmd.risk, "local-write", "a command is as risky as what it calls");
  assert.equal(cmd.check, "SystemRpc.getSystemControls", "and checks with its RPC's getter");
});

test("a change with no way to check it is a problem; verifying itself or naming a check fixes it", () => {
  const c = buildCatalogue({ rpcMethods: [
    rpc("ThemeRpc.setThemeMode", { risk: "local-write" }),
    rpc("DesktopWindowRpc.windowAction", { risk: "local-write", verifies: true }),
    rpc("A.setX", { risk: "local-write", check: "A.readX" }),
    rpc("B.hideMe", { risk: "destructive", agent: false }),
  ] });
  assert.deepEqual(c.problems.map((p) => p.id), ["rpc:ThemeRpc.setThemeMode"]);
  assert.throws(() => enforce(c, ["rpc:ThemeRpc.setThemeMode"]), /a change with no check/);
  assert.doesNotThrow(() => enforce(c, ["rpc:DesktopWindowRpc.windowAction", "rpc:A.setX"]));
  assert.throws(() => enforce(c, ["rpc:Missing.method"]), /no such entry/);
});

test("app commands come from the app's own declarations, with the app named", () => {
  const c = buildCatalogue({ apps: [{ id: "org.appmage.Media", commands: [
    { id: "playback.open", kind: "feature-command", description: "Open a local path or network media URI and wait for playback", inputSchema: { type: "string" }, verification: true },
    { id: "app.menu.invoke", kind: "live-menu-fallback" },
  ] }] });
  const open = c.entries.find((e) => e.id === "app:org.appmage.Media:playback.open");
  assert.equal(open.app, "org.appmage.Media");
  assert.equal(open.verifies, true);
  assert.equal(c.entries.length, 1, "only typed feature commands become entries");
});

import { subjectGetter, schemaKeys, evidenceOf } from "../scripts/lib/agent-catalogue.mjs";

test("a change is read back with a read about the same thing, callable with its inputs", () => {
  const methods = [
    { id: "MediaRpc.createPlaylist", risk: "local-write", schemaExpression: "z.object({ name: z.string() })" },
    { id: "MediaRpc.listPlaylists", risk: "read", schemaExpression: "z.object({}).optional()" },
    { id: "CalendarRpc.deleteEvent", risk: "destructive", schemaExpression: "z.object({ eventId: z.string() })" },
    { id: "CalendarRpc.getEvent", risk: "read", schemaExpression: "z.object({ eventId: z.string() })" },
    { id: "CalendarRpc.searchEvents", risk: "read", schemaExpression: "z.object({ query: z.string() })" },
  ];
  assert.equal(subjectGetter(methods[0], methods), "MediaRpc.listPlaylists");
  assert.equal(subjectGetter(methods[2], methods), "CalendarRpc.getEvent");
  assert.equal(subjectGetter({ id: "CalendarRpc.createEvent", risk: "local-write", schemaExpression: "z.object({ title: z.string() })" }, methods), null,
    "getEvent needs an id the change doesn't have; searchEvents a query");
});

test("schema keys and which are optional", () => {
  assert.deepEqual(schemaKeys('z.object({ app: z.string().min(1), action: z.enum(["a"]), at: z.number().optional() })'),
    [{ key: "app", optional: false }, { key: "action", optional: false }, { key: "at", optional: true }]);
});

test("what a change's result proves, from its verb", () => {
  assert.equal(evidenceOf("sendMail"), "event");
  assert.equal(evidenceOf("reboot"), "event");
  assert.equal(evidenceOf("generateMusic"), "result");
  assert.equal(evidenceOf("setWallpaper"), null, "a setting must be read back");
});

test("blocked services and agent: false leave the catalogue; problems cover every visible change", () => {
  const c = buildCatalogue({
    rpcMethods: [
      { id: "AiAgentRpc.saveAgentSettings", description: "Save the Assistant's settings", risk: "local-write" },
      { id: "SurfaceHostRpc.createSlot", description: "Create a surface slot for a host", risk: "local-write", agent: false },
      { id: "ChatRpc.sendMessage", description: "Send a chat message to a conversation", risk: "outward" },
      { id: "WallpaperRpc.setWallpaper", description: "Set the desktop wallpaper image", risk: "local-write" },
    ],
    blocked: (id) => id.startsWith("AiAgentRpc."),
  });
  const byId = Object.fromEntries(c.entries.map((e) => [e.id, e]));
  assert.match(byId["rpc:AiAgentRpc.saveAgentSettings"].hidden, /blocked/);
  assert.equal(byId["rpc:SurfaceHostRpc.createSlot"].hidden, "agent: false");
  assert.equal(byId["rpc:ChatRpc.sendMessage"].evidence, "event");
  assert.deepEqual(c.problems.map((p) => p.id), ["rpc:WallpaperRpc.setWallpaper"]);
});
