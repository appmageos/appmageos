// A voice button that can't work yet can be pressed: it says what voice needs and offers the way there.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent, settle } from "./fixtures/agent-window.js";

const NO_ACCOUNT = { enabled: true, readiness: { chat: true, voice: false, reason: "local-only", voiceMessage: "Voice needs your AppMage Account.", voiceAction: "account-sign-in" }, sttAvailable: false, sttRealtimeAvailable: false, voiceMode: { available: false, missing: ["stt-realtime", "tts-streaming"] } };

async function pressed(settings, button) {
  const w = await openAgent({ server: (method) => (method === "AiAgentRpc.getAgentSettings" ? settings : undefined) });
  try {
    const asked = [];
    w.app.confirmDialog = async (message, options) => { asked.push([message, options.labels.primary]); return true; };
    const el = w.app.composer[button];
    assert.equal(el.disabled, false, "it can be pressed");
    assert.doesNotMatch(el.title, /Deepgram|STT|provider/);
    el.click();
    await settle();
    return { asked, opened: w.calls.filter(([method]) => method === "DesktopAppRegistryRpc.launchApp").map(([, params]) => params.tab), title: el.title };
  } finally { w.close(); }
}

test("both voice buttons say what voice needs and open the sign-in", async () => {
  for (const button of ["voiceModeBtn", "micBtn"]) {
    const { asked, opened, title } = await pressed(NO_ACCOUNT, button);
    assert.deepEqual(asked.map(([message]) => message), ["Voice needs your AppMage Account."], button);
    assert.deepEqual(opened, ["appmage-account"]);
    assert.match(title, /isn't ready yet/);
  }
});

test("dictation turned off in Settings says that, not that an account is missing", async () => {
  const { asked, opened } = await pressed({ ...NO_ACCOUNT, readiness: { chat: true, voice: true }, standardVoiceEnabled: false }, "micBtn");
  assert.match(asked[0][0], /turned off in Settings/);
  assert.deepEqual(opened, ["ai-agent"]);
});
