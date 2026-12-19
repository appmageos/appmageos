// Settings › Assistant tells the truth about the three ways the Assistant gets
// its AI (AppMage Cloud: easiest, voice and chat, fast, fully capable; one's own AI account; on-device:
// chat only, no voice, slower, lower quality, large download, private and offline) and shows each
// AI window with its reset time.
import test from "node:test";
import assert from "node:assert/strict";
import AiAgentSettingsPanel from "../src/client/components/panels/AiAgentSettingsPanel.js";

function panel(backends = []) {
  const p = new AiAgentSettingsPanel();
  p.shell = { t: (k, params = {}) => Object.entries(params).reduce((s, [a, b]) => s.replaceAll(`{${a}}`, String(b)), k) };
  p._backends = backends;
  p._modelsConfig = { providers: {} };
  return p;
}

const cloud = (windows) => ({ id: "appmage-cloud", providerId: "appmage-cloud", cloud: { plan: "Free", pool: { used: 10, free: 100 }, windows } });

test("the three ways side by side (AppMage Cloud, own AI account, on-device); signed out offers the sign-in; on-device only opens AI Models", () => {
  const html = panel([])._renderAiChoice();
  for (const text of ["AppMage Cloud", "Easiest: voice and chat, free to start", "Fast and fully capable", "Your own AI account", "Bring your own key: Anthropic, Google Gemini, OpenAI, Deepgram and more.", "On-device", "Voice not recommended yet: still being improved", "Slower, lower quality", "Large download first", "Private, and works offline"]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /data-action="account-sign-in"/);
  assert.match(html, /data-action="ai-models"/);
  assert.match(html, /data-action="own-account"/, "one's own AI account is a real choice, not hidden");
  assert.doesNotMatch(html, /download-model|LocalModelsRpc/u, "never starts a download");
  assert.doesNotMatch(panel([cloud([])])._renderAiChoice(), /data-action="account-sign-in"/, "signed in: no sign-in button");
});

test("each AI window with how much is used and when it resets; the month without a reset time says none", () => {
  const p = panel();
  const html = p._renderCloudWindows([
    { id: "5h", percent: 85, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
    { id: "7d", percent: 40, resetsAt: "2026-12-21T08:00:00.000Z" },
    { id: "month", percent: 30, resetsAt: null },
  ]);
  assert.match(html, /This 5-hour window/);
  assert.match(html, /85% used · Resets at /);
  assert.match(html, /This week[\s\S]*40% used · Resets on /);
  assert.match(html, /This month[\s\S]*30% used<\/span>/);
  assert.equal(p._renderCloudWindows([]), "");
  // The AppMage Cloud card carries them.
  p._backends = [cloud([{ id: "5h", percent: 85, resetsAt: null }])];
  assert.match(p._renderAppMageCloud(), /aia-cloud-windows/);
});

test("an account skipped because its allowance is used up says so, not 'until it has credit again'", () => {
  const p = panel([{ id: "appmage-cloud", providerId: "appmage-cloud", name: "AppMage Cloud", health: "unavailable", unavailableReason: "AI allowance used up" }]);
  const html = p._renderAccountHealth();
  assert.match(html, /AI allowance used up/);
  assert.match(html, /until the allowance is back/);
  assert.doesNotMatch(html, />[^<]*credit[^<]*</);
});
