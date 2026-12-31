// Every plain control of Settings' pages, used the way a person does: found on its page, changed with the mouse and keyboard,
// read back from what the system stores (never from the window), still shown after Settings was closed, then put back.
// A new control is one line in CONTROLS. Not here, on purpose: what needs a password, a download, a second screen or a battery.
// Run: just test-app-script <instance> <uid> settings/tests/live/controls.live.mjs [page]
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const [, , uid, , only] = process.argv;
const app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });

// Where a value is stored: how it is read, and how the whole place is put back.
const group = (name) => ({ name, read: () => app.rpc("OSConfigurationRpc.getSettings", { name }), restore: (settings) => app.rpc("OSConfigurationRpc.saveSettings", { name, settings }) });
const place = (name, read, restore) => ({ name, read, restore });
const agent = place("assistant", async () => { const all = await app.rpc("AiAgentRpc.getAgentSettings"); return { ...all, standardVoiceEnabled: all.standardVoiceEnabled !== false }; }, ({ avatar, contextRetrieval, crossConversationMemory, arrangeWindows, webTools, notify, addressAs, systemPrompt, compaction, standardVoiceEnabled, wakeWord }) =>
  app.rpc("AiAgentRpc.saveAgentSettings", { settings: { avatar, contextRetrieval, crossConversationMemory, arrangeWindows, webTools, notify, addressAs, systemPrompt, compaction, standardVoiceEnabled, wakeWord } }));
const night = place("night light", () => app.rpc("SystemRpc.getNightLight"), async ({ on, warmth, schedule, from, until }) => {
  await app.rpc("SystemRpc.setNightLight", { warmth, schedule, from, until });
  await app.rpc("SystemRpc.setSystemControl", { type: "nightLight", value: on });
});
const input = place("pointer", () => app.rpc("OSConfigurationRpc.getInputDevicesState"), (settings) => app.rpc("OSConfigurationRpc.saveSettings", { name: "input-devices", settings }));
const loudness = place("loudness of kinds", () => app.rpc("AudioEngineRpc.getCategoryVolumes"), async (now) => { for (const [category, value] of Object.entries(now)) await app.rpc("AudioEngineRpc.setCategoryVolume", { category, value }); });
const audio = place("sound", () => app.rpc("OSConfigurationRpc.getAudioState"), ({ volume, muted, inputVolume, inputMuted }) => app.rpc("OSConfigurationRpc.saveSettings", { name: "audio", settings: { volume, muted, inputVolume, inputMuted } }));
const focus = place("focus", () => app.rpc("NotificationRpc.getFocus"), ({ active }) => app.rpc("NotificationRpc.setFocusMode", { mode: active?.id || active || "off" }));
const look = place("light or dark", () => app.rpc("OSConfigurationRpc.getAppearanceTheme"), ({ theme }) => app.rpc("OSConfigurationRpc.setAppearanceTheme", { mode: theme }));
const appearance = group("appearance"), access = group("accessibility"), behaviour = group("desktop-behavior"), sounds = group("sounds"), power = group("power"), index = group("file-index");
const locale = group("locale"), spaces = group("workspaces"), panel = group("panel"), search = group("omnisearch"), notices = group("notifications");

const PLAIN = [appearance, access, behaviour, sounds, power, index, locale, spaces, search, notices];
const key = (name, cls) => `.${cls}[data-key="${name}"]`;
const behaves = (id, name) => ["desktop-behavior", id, key(name, "window-behavior-toggle"), "check", behaviour, name];

// page, job, control, what is done (check | an option to choose | "slide" | "press" | { type }), where it is stored, path
const CONTROLS = [
  ["appearance", "appearance-mode", "", "mode", look, "theme"],
  ["appearance", "appearance-accent", '.accent-swatch[data-color="#10B981"]', "press", appearance, "accent"],
  ["appearance", "appearance-icon-accent", '.icon-accent-swatch[data-color="#FB7185"]', "press", appearance, "iconAccent"],
  ["appearance", "appearance-contrast", "#appearance-contrast", "high", appearance, "contrast"],
  ["appearance", "appearance-solidify", "#appearance-solidify", "slide", appearance, "solidify"],
  ["appearance", "appearance-ui-font-size", "#typography-uiFontSize", { type: "15" }, appearance, "uiFontSize"],
  ["appearance", "appearance-content-font-size", "#typography-contentFontSize", { type: "17" }, appearance, "contentFontSize"],
  ["appearance", "appearance-terminal-font-size", "#typography-terminalFontSize", { type: "15" }, appearance, "terminalFontSize"],
  ["appearance", "appearance-ui-font", "#typography-uiFont", { type: "Noto Sans" }, appearance, "uiFont"],
  ["appearance", "appearance-content-font", "#typography-contentFont", { type: "Noto Sans" }, appearance, "contentFont"],
  ["appearance", "appearance-terminal-font", "#typography-terminalFont", { type: "Noto Sans Mono" }, appearance, "terminalFont"],
  ["display", "display-night-light", "#night-light-on", "check", night, "on"],
  ["display", "display-night-light-warmth", "#night-light-warmth", "slide", night, "warmth"],
  ["display", "display-night-light-times", "#night-light-schedule", "times", night, "schedule"],
  ["mouse-touchpad", "pointer-mouse-cursor-speed", "#mouse-speed-slider", "slide", input, "mouse_cursor_speed"],
  ["mouse-touchpad", "pointer-touchpad-cursor-speed", "#touchpad-speed-slider", "slide", input, "touchpad_cursor_speed"],
  ["mouse-touchpad", "pointer-touchpad-tap-to-click", "#touchpad-tap-checkbox", "check", input, "touchpad_tap_to_click"],
  ["mouse-touchpad", "pointer-touchpad-natural-scroll", "#touchpad-natural-checkbox", "check", input, "touchpad_natural_scroll"],
  ["mouse-touchpad", "pointer-touchpad-gestures", "#touchpad-gestures-checkbox", "check", input, "touchpad_gestures"],
  ["dock", "dock-layout-preset", "#select-preset-mode", "custom", panel, "presetMode"], // only then the page shows its own panels
  ["dock", "dock-panel-place", "#panel-autohide", "check", panel, "panels.0.autoHide"],
  ["workspaces", "workspaces-grid", "#workspaces-columns", "3", spaces, "columns"],
  ["workspaces", "workspaces-local-desktop", "#workspaces-localize-desktop", "check", spaces, "localizeDesktop"],
  ["workspaces", "workspaces-local-panels", "#workspaces-localize-panels", "check", spaces, "localizePanels"],
  ["workspaces", "workspaces-names", ".workspace-name-input", { type: "Reading" }, spaces, "names.0"],
  behaves("windows-snap-to-edges", "snapToEdges"), ["desktop-behavior", "windows-snap-grid", "#window-snap-grid", "coarse", behaviour, "snapGrid"],
  behaves("windows-isolate-workspaces", "isolateWorkspaces"), behaves("windows-remember-size", "rememberSize"), behaves("windows-remember-position", "rememberPosition"),
  behaves("windows-remember-workspace", "rememberWorkspace"), behaves("windows-reopen-apps-on-login", "reopenAppsOnLogin"), behaves("windows-remember-app-state", "rememberAppState"),
  ["desktop-behavior", "windows-frozen-app-wait-seconds", "#window-frozen-wait", "20", behaviour, "frozenAppWaitSeconds"],
  behaves("windows-frozen-shell-auto-reload", "frozenShellAutoReload"), behaves("windows-frozen-app-crash-report", "frozenAppCrashReport"),
  ["notifications", "notifications-focus-mode", "#focus-mode-select", "work", focus, "active"],
  ["notifications", "notifications-group-by-app", "#notifications-group-by-app", "on", notices, "groupByApp"],
  ["notifications", "notifications-wide-screens", "#notifications-wide-screens", "middle", notices, "wideScreens"],
  ["notifications", "notifications-ai-summaries", "#notifications-ai-summaries", "check", notices, "aiSummaries"],
  ["default-apps", "windows-mini-position", "#mini-position-select", "top-right", behaviour, "miniPosition"],
  ["default-apps", "windows-show-assistant-actions", "#show-assistant-actions", "check", behaviour, "showAssistantActions"],
  ["default-apps", "windows-keep-apps-ready", "#keep-apps-ready", "check", behaviour, "keepAppsReady"],
  ["audio", "sound-output-device", "#audio-sink-select", "another", audio, "defaultSinkId"],
  ["audio", "sound-input-device", "#audio-source-select", "another", audio, "defaultSourceId"],
  ["audio", "sound-input-volume", "#audio-input-volume-slider", "slide", audio, "inputVolume"],
  ["audio", "sound-output-volume", "#audio-volume-slider", "slide", audio, "volume"],
  ["audio", "sound-category-volume", "#cat-notif-slider", "slide", loudness, "notification"],
  ["audio", "sound-event-sounds", key("eventSounds", "system-sound-switch"), "check", sounds, "eventSounds"],
  ["audio", "sound-reduce-sounds", key("reduceSounds", "system-sound-switch"), "check", sounds, "reduceSounds"],
  ["locale", "date-time-use24h", "#clock-24h-checkbox", "check", locale, "use24h"],
  ["launcher-apps", "launcher-search-sources", '.provider-toggle[data-id="units"]', "check", search, "providers.units.enabled"],
  ["launcher-apps", "launcher-search-results", "#omnisearch-max-results", "another", search, "maxResults"],
  ["file-index", "file-search-show-hidden", "#file-index-hidden", "check", index, "showHidden"],
  ["file-index", "file-search-enabled", "#file-index-enabled", "check", index, "enabled"],
  ["file-index", "file-search-recent-files", "#file-index-recent", "check", index, "recentFiles"],
  ["power", "power-screen-off-minutes", "#power-screenOffMinutes", "30", power, "screenOffMinutes"],
  ["power", "power-power-button", "#power-powerButton", "nothing", power, "powerButton"],
  ["power", "power-lock-after-screen-off", key("lockAfterScreenOff", "power-toggle"), "check", power, "lockAfterScreenOff"],
  ["power", "power-keep-awake-remote", key("keepAwakeRemote", "power-toggle"), "check", power, "keepAwakeRemote"],
  ["power", "power-allow-suspend", key("allowSuspend", "power-toggle"), "check", power, "allowSuspend"],
  ["power", "power-suspend-on-ac-minutes", "#power-suspendOnAcMinutes", "60", power, "suspendOnAcMinutes"],
  ["power", "power-suspend-on-battery-minutes", "#power-suspendOnBatteryMinutes", "30", power, "suspendOnBatteryMinutes"],
  ["power", "power-lid-on-ac", "#power-lidOnAc", "nothing", power, "lidOnAc"],
  ["power", "power-lid-on-battery", "#power-lidOnBattery", "lock", power, "lidOnBattery"],
  ["power", "power-dim-when-idle", key("dimWhenIdle", "power-toggle"), "check", power, "dimWhenIdle"],
  ["power", "power-show-battery-percent", key("showBatteryPercent", "power-toggle"), "check", power, "showBatteryPercent"],
  ["power", "power-low-battery-warning", key("lowBatteryWarning", "power-toggle"), "check", power, "lowBatteryWarning"],
  ["power", "power-auto-power-saver", key("autoPowerSaver", "power-toggle"), "check", power, "autoPowerSaver"],
  ["avatar", "avatar-turn-on-off", "#av-enabled", "check", agent, "avatar.enabled"],
  ["avatar", "avatar-character", "#av-model", "appmage-halo", agent, "avatar.modelId"],
  ["avatar", "avatar-colours", "#av-theme", "appmage_classic", agent, "avatar.themeId"],
  ["avatar", "avatar-pattern", "#av-pattern", "racing", agent, "avatar.patternId"],
  ["avatar", "avatar-voice", "#av-voice", "nova", agent, "avatar.voice"],
  ["avatar", "avatar-wander", "#av-wander", "check", agent, "avatar.wanderEnabled"],
  ["avatar", "avatar-sound", "#av-sound", "check", agent, "avatar.soundEnabled"],
  ["avatar", "avatar-bubble", "#av-bubble", "check", agent, "avatar.bubbleEnabled"],
  ["avatar", "avatar-assistant-animates", "#av-assistant-animates", "check", agent, "avatar.assistantAnimates"],
  ["ai-agent", "ai-agent-find-context", "#aia-context-retrieval", "check", agent, "contextRetrieval"],
  ["ai-agent", "ai-agent-memory", "#aia-cross-memory", "check", agent, "crossConversationMemory"],
  ["ai-agent", "ai-agent-arrange-windows", "#aia-arrange-windows", "check", agent, "arrangeWindows"],
  ["ai-agent", "ai-agent-web-tools", "#aia-web-tools", "check", agent, "webTools.enabled"],
  ["ai-agent", "ai-agent-notifications", "#aia-notify-hold-locked", "check", agent, "notify.holdWhileLocked"],
  ["ai-agent", "ai-agent-address", "#aia-address-mode", "nickname", agent, "addressAs.mode"],
  ["ai-agent", "ai-agent-instructions", "#aia-prompt", { type: "Be brief." }, agent, "systemPrompt"],
  ["ai-agent", "ai-agent-conversation-length", "#aia-compact-max", { type: "150000" }, agent, "compaction.maxTokens"],
  ["ai-agent", "ai-agent-dictation-and-reading", "#aia-standard-voice-enabled", "check", agent, "standardVoiceEnabled"],
  ["ai-agent", "ai-agent-wake-word", "#aia-wakeword-enabled", "check", agent, "wakeWord.enabled"],
  ["accessibility", "accessibility-live-captions-source", "#a11y-captions-source", "another", access, "liveCaptionsSource"],
  // Last: a magnifying glass over the window and grey colours would be in the way of the others.
  ["accessibility", "accessibility-magnifier", "#a11y-magnifier", "check", access, "magnifier"],
  ["accessibility", "accessibility-magnifier-zoom", "#a11y-magnifier-zoom", "slide", access, "magnifierZoom"],
  ["accessibility", "accessibility-magnifier-follow", "#a11y-magnifier-follow", "focus", access, "magnifierFollow"],
  ["accessibility", "accessibility-magnifier-mode", "#a11y-magnifier-mode", "lens", access, "magnifierMode"],
  ["accessibility", "accessibility-magnifier-lens-size", "#a11y-magnifier-lens-size", "slide", access, "magnifierLensSize"],
  ["accessibility", "accessibility-color-filter", "#a11y-color-filter", "grayscale", access, "colorFilter"],
  ["accessibility", "accessibility-cursor-size", "#a11y-cursor-size", "large", access, "cursorSize"],
].filter(([page]) => !only || page === only);

const at = (value, path) => path.split(".").reduce((now, part) => now?.[part], value);
const look1 = async (code) => (await app.person([{ action: "eval", code }]))[0];
const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
const page = (id) => app.person([{ action: "click", selector: `.sidebar-btn[data-tab="${id}"]` }, { action: "wait", selector: `.sidebar-btn.active[data-tab="${id}"]`, timeout: 15_000 }]);
/** What the page shows for a control now: a switch, a field's words, or whether a choice is marked. */
const shows = (selector) => look1(`const e = ${q(selector)}; return !e ? null : e.type === "checkbox" ? e.checked : "value" in e && e.tagName !== "BUTTON" ? e.value : e.classList.contains("active");`);
/** Why a control can't be used here, in the page's own state; null when it can. A closed section is opened first. */
const absent = async (selector) => {
  const section = await look1(`const e = ${q(selector)}?.closest(".settings-accordion-group:not(.expanded)"); return e?.dataset.section ?? null;`);
  if (section) await app.person([{ action: "click", selector: `.settings-accordion-group[data-section="${section}"] .settings-accordion-title` }, { action: "sleep", ms: 500 }]);
  await app.until(() => look1(`return Boolean(${q(selector)});`), "", 6_000).catch(() => null);
  return look1(`const e = ${q(selector)}; return !e ? "This machine's page doesn't show it" : e.tagName === "SELECT" && [...e.options].filter((o) => o.value && !o.disabled).length < 2 ? "This machine offers only one choice" : e.id === "audio-input-volume-slider" && !document.querySelector("#audio-source-select option[value]:not([value='']):not([disabled])") ? "This machine has no microphone" : e.disabled ? "It is switched off on this machine: something it needs isn't there" : null;`);
};

const kept = new Map(), changed = [];
const keep = async (store) => {
  if (kept.has(store.name)) return;
  const before = await store.read(); kept.set(store.name, before);
  app.cleanup(async () => {
    await store.restore(before);
    await app.until(async () => { const now = await store.read(); return CONTROLS.every(([, , , , other, path]) => other.name !== store.name || JSON.stringify(at(now, path)) === JSON.stringify(at(before, path))); }, `${store.name} was not put back`, 10_000);
  });
};

async function use([, id, selector, how, store, path]) {
  await keep(store);
  const before = at(await store.read(), path);
  let control = selector, steps;
  if (how === "mode") { control = `.theme-btn[data-mode="${before === "dark" ? "light" : "dark"}"]`; steps = [{ action: "click", selector: control }]; }
  else if (how === "press") steps = [{ action: "click", selector }];
  else if (how === "check") steps = [{ action: "check", selector, value: !(await shows(selector)) }];
  else if (how === "slide") { const up = await look1(`const e = ${q(selector)}; return Number(e.value) < Number(e.max);`); steps = [{ action: "click", selector }, { action: "key", selector, key: up ? "ArrowRight" : "ArrowLeft" }]; }
  else if (how.type) steps = [{ action: "clear", selector }, { action: "type", selector, value: how.type }, { action: "key", selector, key: "Tab" }];
  else { const now = await shows(selector); const other = how === "another" ? now : how, value = now !== other ? how : await look1(`return [...${q(selector)}.options].find((o) => o.value && !o.disabled && o.value !== ${JSON.stringify(other)}).value;`); steps = [{ action: "select", selector, value }]; }
  await app.person(steps);
  await app.until(async () => JSON.stringify(at(await store.read(), path)) !== JSON.stringify(before), `${store.name}: ${path} is still ${JSON.stringify(before)}`, 12_000);
  changed.push({ id, control, store, path, before, stored: at(await store.read(), path), shown: await shows(control) });
}

try {
  let open = null;
  await app.openFromLauncher();
  app.notRun("Live captions", { job: ["accessibility-live-captions", "accessibility-live-captions-source"], way: "person" }, "They need the speech-to-text service, which costs money");
  for (const line of CONTROLS) {
    const [id, job, selector] = line;
    if (open !== id) { await page(id); open = id; }
    const why = selector && await absent(selector);
    if (why) { app.notRun(`${job} with its control on the page`, { job, way: "person" }, why); continue; }
    await app.test(`${job} with its control on the page`, { job, way: "person" }, () => use(line));
    const [, , , , store, path] = line, used = changed.find((item) => item.id === job);
    // A typeface may have any name (one that isn't there falls back), so only the others can be wrong.
    if (used && PLAIN.includes(store) && !path.includes(".") && !/Font$/u.test(path)) await app.test(`${job}: a value that can't be is not kept`, { job, way: "failure" }, async () => {
      await app.rpc("OSConfigurationRpc.setSetting", { group: store.name, key: path, value: "appmage-no-such-value" }).catch(() => {});
      assert.deepEqual(at(await store.read(), path), used.stored);
    });
  }
  // Not by the launcher this time: the panel may hide itself now, and a magnifying glass lies over the screen.
  await app.close();
  await app.rpc("DesktopAppRegistryRpc.launchApp", { id: app.appId });
  app.target = await app.until(async () => {
    const found = await app.cli(["ui", "resolve", "--app-id", app.appId, "--command", "app.menu.invoke"]);
    return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map((key) => [key, found[key]]));
  }, "Settings did not open again");
  open = null;
  for (const [id, job] of CONTROLS) {
    const was = changed.find((item) => item.id === job);
    if (!was) continue;
    await app.test(`${job} is still so after Settings was closed`, { job, way: "reopen" }, async () => {
      if (open !== id) { open = null; await page(id); open = id; }
      await absent(was.control);
      assert.deepEqual(at(await was.store.read(), was.path), was.stored, "stored");
      await app.until(async () => (await shows(was.control)) === was.shown, `The page doesn't show ${JSON.stringify(was.shown)}`, 8_000);
    });
  }
  // The Assistant's own settings are one command; it puts back what the person had.
  for (const { id: job, path, before } of changed.filter((item) => item.store === agent)) await app.test(`${job} by command`, { job, way: "assistant" }, async () => {
    const [top, inner] = path.split("."), value = inner ? { ...(await agent.read())[top], [inner]: before } : before;
    await app.rpc("AiAgentRpc.saveAgentSettings", { settings: { [top]: value } });
    assert.deepEqual(at(await agent.read(), path), before);
  });
} finally { await app.finish(); }
