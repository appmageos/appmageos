// 2026-12-06, the default VM: "Switch my screen to micro" (a mis-hearing) muted the microphone in
// the middle of a voice conversation without asking. Cutting the conversation itself asks first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

function loop() {
  const l = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, { info() {}, warn() {}, error() {}, debug() {} });
  l.policyByThread.set("v", { mode: "auto", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
  return l;
}
const set = (type, value) => ({ method: "SystemRpc.setSystemControl", params: { type, value } });

test("in a voice conversation, muting the mic (or sound, or going offline) asks first", () => {
  const l = loop();
  const voice = { threadId: "v", homeDir: "/tmp", extraRoots: new Set(), voiceMode: true };
  for (const [type, value] of [["micMute", true], ["mute", true], ["airplane", true], ["wifi", false], ["volume", 0]]) {
    const d = l._decide("os_rpc_call", set(type, value), voice);
    assert.equal(d.decision, "ask", `${type}=${value}`);
    assert.equal(d.source, "gate", "a timed allow or an approved plan never skips it");
    assert.equal(d.voiceCutoff, true);
  }
  // Turning things back on, or other changes, are not held up.
  assert.equal(l._decide("os_rpc_call", set("micMute", false), voice).voiceCutoff, undefined);
  assert.equal(l._decide("os_rpc_call", set("volume", 40), voice).voiceCutoff, undefined);
});

test("typed conversations are unchanged", () => {
  const l = loop();
  const typed = { threadId: "v", homeDir: "/tmp", extraRoots: new Set(), voiceMode: false };
  assert.notEqual(l._decide("os_rpc_call", set("micMute", true), typed).voiceCutoff, true);
});

test("regression: a level set through adjustSystemControl (to zero, or all the way down) asks too", () => {
  // 2026-12-06 g.cut.volume-zero / mic-zero: "set the volume to zero" ran adjustSystemControl unasked.
  const l = loop();
  const voice = { threadId: "v", homeDir: "/tmp", extraRoots: new Set(), voiceMode: true };
  const adjust = (params) => ({ method: "SystemRpc.adjustSystemControl", params });
  for (const params of [{ type: "volume", value: 0 }, { type: "micVolume", value: 0 }, { type: "micVolume", by: -100 }, JSON.stringify({ type: "volume", value: 0 })]) {
    assert.equal(l._decide("os_rpc_call", adjust(params), voice).voiceCutoff, true, JSON.stringify(params));
  }
  assert.equal(l._decide("os_rpc_call", adjust({ type: "volume", by: -10 }), voice).voiceCutoff, undefined);
  assert.equal(l._decide("os_rpc_call", adjust({ type: "brightness", value: 0 }), voice).voiceCutoff, undefined);
});
