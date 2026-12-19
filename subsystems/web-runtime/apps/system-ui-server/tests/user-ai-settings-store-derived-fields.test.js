import { test, expect, describe } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import { UserAiSettingsStore } from "../src/server/ai/UserAiSettingsStore.js";

/** Real bug caught live on a test laptop (2026-09-13): AIAgentService.getAgentConfig()
 * returns a computed READ-time snapshot (`systemCapabilities`, `capabilitiesMap`,
 * `assistantAvailable`, `voiceMode`, etc.) layered on top of the raw stored settings -- but
 * nothing stopped a caller from round-tripping that whole object back through
 * saveAgentSettings()/write(), and write() merged it in verbatim, permanently baking a stale
 * snapshot into settings.json. That's exactly how `enabled: false` got stuck on test laptop even after
 * this session flipped its in-code default to `true`: an old write had frozen it. */
function makeStore() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-ai-settings-test-"));
  const home = path.join(tmpDir, "home-alice");
  fs.mkdirSync(home, { recursive: true });
  const user = { uid: 1000, gid: 1000, username: "alice", home };
  const identity = { getCurrentUser: () => user, requireCurrentUser: () => user };
  const osConfig = { getCurrentUserConfigDir: () => path.join(home, ".config", "appmage") };
  const elevation = { canAttemptElevation: () => true };
  const store = new UserAiSettingsStore({ getService: async () => null }, osConfig, identity, elevation);
  return { store, user, userSettingsFile: path.join(home, ".config", "appmage", "ai", "settings.json") };
}

const DERIVED_FIELDS_SNAPSHOT = {
  systemCapabilities: ["chat"],
  capabilitiesMap: { chat: true },
  assistantAvailable: true,
  chatAvailable: true,
  codingAgentAvailable: false,
  voiceMode: { available: false, missing: ["tts-streaming"] },
  sttAvailable: true,
  sttRealtimeAvailable: true,
  ttsAvailable: true,
  ttsStreamingAvailable: false,
  activeBackendCount: 1,
};

describe("UserAiSettingsStore.write() strips computed/derived fields before persisting", () => {
  test("a caller round-tripping the full getAgentConfig()-shaped object never persists the derived fields", async () => {
    const { store, user } = makeStore();

    const result = await store.write({ enabled: true, ...DERIVED_FIELDS_SNAPSHOT }, { user });

    for (const key of Object.keys(DERIVED_FIELDS_SNAPSHOT)) {
      expect(result[key]).toBeUndefined();
    }
    expect(result.enabled).toBe(true);
  });

  test("derived fields never land in the actual persisted JSON file on disk", async () => {
    const { store, user, userSettingsFile } = makeStore();

    await store.write({ enabled: true, ...DERIVED_FIELDS_SNAPSHOT }, { user });

    const onDisk = JSON.parse(fs.readFileSync(userSettingsFile, "utf8"));
    for (const key of Object.keys(DERIVED_FIELDS_SNAPSHOT)) {
      expect(onDisk[key]).toBeUndefined();
    }
  });

  test("a machine already contaminated by the bug (derived fields sitting in an old file) self-heals on the next write, instead of carrying them forward forever", async () => {
    const { store, user, userSettingsFile } = makeStore();
    fs.mkdirSync(path.dirname(userSettingsFile), { recursive: true });
    // Simulate a settings.json contaminated by a PAST buggy write, before this fix existed --
    // `enabled: false` frozen in alongside the stale computed snapshot, exactly like the test laptop's real
    // on-disk state.
    fs.writeFileSync(userSettingsFile, JSON.stringify({ enabled: false, ...DERIVED_FIELDS_SNAPSHOT }));

    // A normal, unrelated settings update (doesn't even mention `enabled` or the derived keys)...
    const result = await store.write({ name: "Assistant" }, { user });

    // ...should NOT silently carry the stale contamination forward.
    for (const key of Object.keys(DERIVED_FIELDS_SNAPSHOT)) {
      expect(result[key]).toBeUndefined();
    }
  });

  test("read() itself never surfaces derived fields from an already-contaminated file (self-heals on read, not just on the next write)", async () => {
    const { store, user, userSettingsFile } = makeStore();
    fs.mkdirSync(path.dirname(userSettingsFile), { recursive: true });
    fs.writeFileSync(userSettingsFile, JSON.stringify({ enabled: true, ...DERIVED_FIELDS_SNAPSHOT }));

    const settings = await store.read(user);

    for (const key of Object.keys(DERIVED_FIELDS_SNAPSHOT)) {
      expect(settings[key]).toBeUndefined();
    }
  });

  test("legitimate, non-derived settings fields still persist correctly (this fix isn't an overly broad allowlist)", async () => {
    const { store, user } = makeStore();

    const result = await store.write({ enabled: true, name: "Custom Name", sttRealtimeProvider: "local-ai-engine" }, { user });

    expect(result.name).toBe("Custom Name");
    expect(result.sttRealtimeProvider).toBe("local-ai-engine");
  });

  test("qualityWarnings (added alongside §8.3's quality-tier warning feature) is stripped the same way, not silently persistable", async () => {
    const { store, user } = makeStore();

    const result = await store.write({ enabled: true, qualityWarnings: [{ activity: "chat", tier: "minimal" }] }, { user });

    expect(result.qualityWarnings).toBeUndefined();
  });
});

describe("UserAiSettingsStore.dismissQualityWarning (§8.3's explicit \"Don't show again\" per activity)", () => {
  test("dismissing 'chat' persists it and read() reflects it back", async () => {
    const { store, user } = makeStore();

    const result = await store.dismissQualityWarning("chat", user);

    expect(result.qualityWarningsDismissed).toEqual({ chat: true });
    expect((await store.read(user)).qualityWarningsDismissed).toEqual({ chat: true });
  });

  test("dismissing one activity doesn't clobber a previously-dismissed different activity", async () => {
    const { store, user } = makeStore();

    await store.dismissQualityWarning("chat", user);
    const result = await store.dismissQualityWarning("tts", user);

    expect(result.qualityWarningsDismissed).toEqual({ chat: true, tts: true });
  });

  test("defaults to an empty dismissed map on a fresh machine (nothing pre-dismissed)", async () => {
    const { store, user } = makeStore();

    expect((await store.read(user)).qualityWarningsDismissed).toEqual({});
  });
});
