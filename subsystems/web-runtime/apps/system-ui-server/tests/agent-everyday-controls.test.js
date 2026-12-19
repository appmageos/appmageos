// Everyday controls the user asks for directly run without an approval card in the Default
// profile (assisted mode), whether called as an RPC or as the same os-cfg command; other
// local changes still ask.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILT_IN_PROFILES, normalizeProfile, EVERYDAY_RPCS } from "../src/server/ai/permissions/PermissionProfiles.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";

const profile = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const decide = (toolName, args, risk) => decidePermission({ toolName, args, scope: { homeDir: "/home/u" }, operationRisk: { risk }, policy: { profile, mode: "assisted" } }).decision;

test("screen recording and wallpaper changes run without asking in Default", () => {
  for (const method of ["SystemRpc.startScreencast", "SystemRpc.stopScreencast", "WallpaperRpc.changeDesktopWallpaper"]) {
    assert.ok(EVERYDAY_RPCS.includes(method));
    assert.equal(decide("os_rpc_call", { method, params: {} }, "local-write"), "allow", method);
    assert.equal(decide("run_shell_command", { command: `os-cfg rpc call ${method} '{}' --uid 1000` }, "local-write"), "allow", `os-cfg ${method}`);
  }
});

test("other local changes still ask", () => {
  assert.equal(decide("os_rpc_call", { method: "SystemRpc.setHostname", params: { hostname: "x" } }, "local-write"), "ask");
  assert.equal(decide("os_rpc_call", { method: "SystemRpc.setWifiPower", params: { on: false } }, "local-write"), "ask");
});

test("a conversation's older copy of Default gains the rules Default ships now, keeping its own", async () => {
  const { withCurrentBuiltInRules } = await import("../src/server/ai/permissions/PermissionProfiles.js");
  const old = { ...profile, sourceId: "default", rules: [
    ...profile.rules.filter((r) => !EVERYDAY_RPCS.some((m) => r.pattern.includes(m))),
    { kind: "rpc", pattern: "WallpaperRpc.changeDesktopWallpaper", action: "ask" }, // the user's own change wins
    { kind: "command", pattern: "make *", action: "allow" }, // a remembered rule stays
  ] };
  const now = withCurrentBuiltInRules(old);
  const policy = { profile: now, mode: "assisted" };
  const d = (method) => decidePermission({ toolName: "os_rpc_call", args: { method }, scope: { homeDir: "/home/u" }, operationRisk: { risk: "local-write" }, policy }).decision;
  assert.equal(d("SystemRpc.startScreencast"), "allow");
  assert.equal(d("WallpaperRpc.changeDesktopWallpaper"), "ask");
  assert.ok(now.rules.some((r) => r.pattern === "make *"));
  const custom = { ...old, sourceId: "my-profile" };
  assert.equal(withCurrentBuiltInRules(custom), custom, "a user's own profile is never changed");
});

test("checking whether a program is installed is a read (command -v, type, which)", () => {
  assert.equal(decide("run_shell_command", { command: "command -v ffmpeg; command -v pw-record; which arecord" }, null), "allow");
  assert.equal(decide("run_shell_command", { command: "command ffmpeg -i x" }, null), "ask", "command without -v runs the program");
});

test("recording the user's voice, screen or webcam runs without asking (Studio capture)", () => {
  for (const method of ["StudioRpc.captureStart", "StudioRpc.captureStop"]) assert.equal(decide("os_rpc_call", { method, params: { video: "none", audio: "mic" } }, "local-write"), "allow", method);
  assert.equal(decide("run_shell_command", { command: "os-cfg studio capture start voice-notes --video none --audio mic" }, "local-write"), "allow");
  assert.equal(decide("run_shell_command", { command: "os-cfg studio capture stop" }, "local-write"), "allow");
});

test("sed -n that only prints is a read; sed that edits, writes or runs is not", () => {
  assert.equal(decide("run_shell_command", { command: "sed -n '1,240p' /usr/share/appmage/x.js" }, null), "allow");
  assert.equal(decide("run_shell_command", { command: "sed -n '/start/,/end/p' a.txt | head" }, null), "allow");
  assert.equal(decide("run_shell_command", { command: "sed -n -e '5p' a.txt" }, null), "allow");
  for (const command of ["sed -i 's/a/b/' a.txt", "sed -n -i '1p' a.txt", "sed -n 'w /home/u/.bashrc' a.txt", "sed -n '1e touch /tmp/x' a.txt", "sed -n 's/a/b/w out.txt' a.txt", "sed -n -f script.sed a.txt"]) {
    assert.notEqual(decide("run_shell_command", { command }, null), "allow", command);
  }
});

test("waiting (sleep) is harmless and runs without asking", () => {
  assert.equal(decide("run_shell_command", { command: "sleep 5" }, null), "allow");
  assert.notEqual(decide("run_shell_command", { command: "sleep 5; rm -rf ~/x" }, null), "allow");
});

test("os-cfg record and wallpaper change are everyday commands", () => {
  for (const command of ["os-cfg record start --voice", "os-cfg record start --mic", "os-cfg record stop", "os-cfg wallpaper change"]) assert.equal(decide("run_shell_command", { command }, "local-write"), "allow", command);
});

test("opening an app, or a file in its app, runs without asking", () => {
  assert.equal(decide("os_rpc_call", { method: "DesktopAppRegistryRpc.openFile", params: { filePath: "/home/u/Documents/Budget.docx" } }, "local-write"), "allow");
  assert.equal(decide("os_rpc_call", { method: "DesktopAppRegistryRpc.launchApp", params: { appId: "org.appmage.Office" } }, "local-write"), "allow");
});
