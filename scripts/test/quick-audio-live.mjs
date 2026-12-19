import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, unlink, rm } from "node:fs/promises";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/); assert.ok(Number(uid) > 0);
const channel = process.argv[3] || "output";
assert.ok(["output", "input", "categories"].includes(channel));
const sliderSelector = channel === "input" ? "#mic-slider" : "#volume-slider";
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let response; try { response = JSON.parse(error.stdout || error.stderr); } catch {}
    const step = response?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || response?.error || String(error.stderr || "Audio CLI failed").replace(/\x1b\[[0-9;]*m/g, "").trim()), { code: step?.code || response?.code || "CLI_FAILED" });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const userFields = (await exec("getent", ["passwd", uid])).stdout.trim().split(":");
const user = userFields[0];
assert.match(user, /^[a-z_][a-z0-9_-]*$/);
async function nativeOutput() {
  const text = (await exec("runuser", ["-u", user, "--", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "wpctl", "get-volume", channel === "input" ? "@DEFAULT_AUDIO_SOURCE@" : "@DEFAULT_AUDIO_SINK@"], { timeout: 10000 })).stdout;
  const volume = /Volume:\s*([0-9.]+)/.exec(text)?.[1];
  assert.ok(volume, "Default speaker volume unavailable");
  return { volume: Math.round(Number(volume) * 100), muted: /\[MUTED\]/.test(text) };
}
const host = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const command = async (id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(host), "command", id, "--value", JSON.stringify(value)]), host, id);
const state = async () => (await command("app.state.read", { id: "desktop.overlay.state" })).data.value;
assert.equal((await state()).activeComponent, null, "Do not replace a user popup");
const original = await rpc("SystemRpc.getSystemControls");
const channelOriginal = channel === "input" ? { volume: original.micVolume, muted: original.isMicMuted } : { volume: original.volume, muted: original.isMuted };
assert.equal((await rpc("AudioEngineRpc.getPlaybackState")).status, "idle", "Do not alter active or paused playback");
const nativeBefore = await nativeOutput();
assert.deepEqual(channelOriginal, nativeBefore);
assert.ok(Number.isInteger(channelOriginal.volume) && channelOriginal.volume >= 0 && channelOriginal.volume <= 100);
if (channel === "output") assert.equal(original.categoryVolumes.media, original.volume, "Coupled master/media baseline cannot be restored through this API; refuse mutation");
for (const payload of [{ type: "brightness", value: "not-a-number" }, { type: "mute", value: "false" }, { type: "powerMode", value: "invalid" }]) {
  await assert.rejects(rpc("SystemRpc.setSystemControl", payload), /RPC parameters are invalid/);
}
assert.deepEqual(await nativeOutput(), nativeBefore, "Invalid requests changed speaker state");
if (channel === "categories") {
  await testCategories();
  process.exit(0);
}

async function testCategories() {
  const categories = ["media", "notification", "communication", "voice"];
  const selectors = { media: "#category-media-slider", notification: "#category-notification-slider", communication: "#category-comm-slider", voice: "#category-voice-slider" };
  const environment = (await exec("systemctl", ["show", `user-session-server@${uid}.service`, "--property=Environment", "--value"], { timeout: 10000 })).stdout;
  const configHome = /(?:^|\s)XDG_CONFIG_HOME=([^\s]+)/.exec(environment)?.[1];
  assert.ok(configHome && path.isAbsolute(configHome), "Resolve the running session's explicit configuration root, not the login shell home");
  const settingsPath = path.join(configHome, "desktop-config", "audio-categories.json");
  let saved;
  try { saved = JSON.parse(await readFile(settingsPath, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (saved) for (const category of categories) {
    assert.equal(saved[category], original.categoryVolumes[category], "Require complete restorable persisted/runtime category baseline");
  }
  assert.equal(original.categoryVolumes.media, original.volume, "Require coherent master/media baseline");
  const directory = await mkdtemp("/tmp/appmage-category-audio-");
  let owned, dirty = false, categoryInitiallyHidden;
  const completed = [];
  const persisted = async () => JSON.parse(await readFile(settingsPath, "utf8"));
  async function verify(expected) {
    const deadline = Date.now() + 8000;
    let actual;
    do {
      actual = await rpc("SystemRpc.getSystemControls");
      if (JSON.stringify(actual.categoryVolumes) === JSON.stringify(expected)) break;
      await new Promise(resolve => setTimeout(resolve, 60));
    } while (Date.now() < deadline);
    assert.deepEqual(actual.categoryVolumes, expected, "Category backend readback");
    const disk = await persisted();
    for (const category of categories) assert.equal(disk[category], expected[category], "Independent user-owned persisted readback");
    assert.deepEqual(await nativeOutput(), { volume: expected.media, muted: nativeBefore.muted }, "Master sink independently follows media only");
    assert.equal(actual.micVolume, original.micVolume); assert.equal(actual.isMicMuted, original.isMicMuted);
    return actual;
  }
  try {
    const requestId = `category-audio-${crypto.randomUUID()}`;
    const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "quick", behavior: { dismissOnFocusLoss: false }, deadlineMs: 120000 });
    assert.equal(opened.success, true); owned = { requestId, generation: opened.generation };
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) { const current = await state(); if (current.target?.requestId === requestId && !current.transitioning) break; await new Promise(resolve => setTimeout(resolve, 60)); }
    assert.deepEqual((await state()).target, owned);
    // Category drawer is an ordinary mounted human presentation control.
    const file = `${directory}/human.js`;
    await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
      if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(requestId)} || owners[0].activeTransient?.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
      const button = document.querySelector('#toggle-volume-categories'); if (!button?.isConnected) throw new Error('TARGET_NOT_READY');
      const container = document.querySelector('#quick-volume-categories'); const initiallyHidden = container.classList.contains('hidden');
      if (initiallyHidden) button.click(); return { initiallyHidden, visible: !container.classList.contains('hidden') };`);
    const categoryView = await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]);
    assert.equal(categoryView.visible, true); categoryInitiallyHidden = categoryView.initiallyHidden;
    let expected = { ...original.categoryVolumes };
    dirty = true;
    for (const category of categories) {
      const changedValue = expected[category] === 100 ? 99 : expected[category] + 1;
      const result = await command("desktop.quick.audio.volume.set", { target: owned, channel: category, value: changedValue });
      assert.equal(result.verification.passed, true);
      expected = { ...expected, [category]: changedValue }; await verify(expected);
      await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
        if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(requestId)} || owners[0].activeTransient?.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
        const slider = document.querySelector(${JSON.stringify(selectors[category])});
        if (!slider?.isConnected || slider.type !== 'range') throw new Error('TARGET_NOT_READY');
        slider.value = ${original.categoryVolumes[category]}; slider.dispatchEvent(new Event('input', { bubbles: true })); slider.dispatchEvent(new Event('change', { bubbles: true })); return { dispatched: true };`);
      assert.deepEqual(await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]), { dispatched: true });
      expected[category] = original.categoryVolumes[category]; await verify(expected);
      completed.push(`${category}-semantic-human-persisted`);
    }
    // One burst across independent controls exercises the actual installed latest-value queue.
    expected = { ...original.categoryVolumes, notification: 21, communication: 31, voice: 41 };
    await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
      if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(requestId)} || owners[0].activeTransient?.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
      for (let i = 0; i < 20; i++) for (const [selector, final] of [['#category-notification-slider',21],['#category-comm-slider',31],['#category-voice-slider',41]]) {
        const slider = document.querySelector(selector); if (!slider?.isConnected) throw new Error('TARGET_NOT_READY');
        slider.value = i === 19 ? final : i; slider.dispatchEvent(new Event('input', { bubbles: true }));
      } return { dispatched: true };`);
    assert.deepEqual(await cli(["ui", "eval", file, "--surface", host.controllerInstanceId]), { dispatched: true });
    await verify(expected); completed.push("mixed-control-final-values");
    await assert.rejects(command("desktop.quick.audio.volume.set", { target: { ...owned, generation: owned.generation + 1 }, channel: "voice", value: 1 }), { code: "STALE_TARGET" });
    await verify(expected); completed.push("stale-no-effects");
  } finally {
    try {
      if (dirty) {
        for (const category of categories) await rpc("AudioEngineRpc.setCategoryVolume", { category, value: original.categoryVolumes[category] });
        await verify(original.categoryVolumes);
        const restored = await persisted();
        if (saved) assert.deepEqual(restored, { ...saved, ...original.categoryVolumes }, "Unrelated persisted fields preserved");
        else {
          assert.deepEqual(restored, original.categoryVolumes, "Only owned category settings may be removed");
          await unlink(settingsPath);
          await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
        }
      }
    } finally {
      try {
        if (owned) {
          if (categoryInitiallyHidden !== undefined) {
            await writeFile(`${directory}/restore-view.js`, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
              if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(owned.requestId)} || owners[0].activeTransient?.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
              const container = document.querySelector('#quick-volume-categories'); if (!container) throw new Error('TARGET_NOT_READY');
              if (container.classList.contains('hidden') !== ${categoryInitiallyHidden}) document.querySelector('#toggle-volume-categories').click();
              return { hidden: container.classList.contains('hidden') };`);
            assert.deepEqual(await cli(["ui", "eval", `${directory}/restore-view.js`, "--surface", host.controllerInstanceId]), { hidden: categoryInitiallyHidden });
          }
          assert.equal((await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "owned-category-audio-cleanup" })).success, true);
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline && (await state()).target?.requestId === owned.requestId) await new Promise(resolve => setTimeout(resolve, 60));
          assert.notEqual((await state()).target?.requestId, owned.requestId);
        }
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
  }
  process.stdout.write(JSON.stringify({ ok: true, scope: "Existing category controls, persisted values and installed queue contention; no playback or capture", jobs: completed,
    exactTarget: Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, host[key]])), restored: true, cleanup: true }) + "\n");
}
const directory = await mkdtemp("/tmp/appmage-audio-bindings-");
let owned, dirty = false, verified;
try {
  const requestId = `audio-test-${crypto.randomUUID()}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "quick", behavior: { dismissOnFocusLoss: false }, deadlineMs: 20000 });
  owned = { requestId, generation: opened.generation };
  assert.equal(opened.success, true);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { const current = await state(); if (current.target?.requestId === requestId && !current.transitioning) break; await new Promise(resolve => setTimeout(resolve, 100)); }
  const ready = await state();
  assert.deepEqual(ready.target, owned);
  assert.equal(ready.activeComponent, "quick");
  assert.equal(ready.transitioning, false);
  const before = await command("desktop.quick.audio.read", { target: owned });
  assert.equal(before.data.values[channel].volume, channelOriginal.volume);
  dirty = true;
  await command("desktop.quick.audio.mute.set", { target: owned, channel, value: true });
  const value = channelOriginal.volume > 0 ? channelOriginal.volume - 1 : 1;
  const changed = await command("desktop.quick.audio.volume.set", { target: owned, channel, value });
  assert.deepEqual(await nativeOutput(), { volume: value, muted: true });
  verified = changed.verification;
  // Inspect the actual mounted control before exercising its existing human binding.
  const inspectFile = `${directory}/inspect.js`;
  await writeFile(inspectFile, `const slider = document.querySelector(${JSON.stringify(sliderSelector)}); return { mounted: Boolean(slider?.isConnected), type: slider?.type };`);
  const inspected = await cli(["ui", "eval", inspectFile, "--surface", host.controllerInstanceId]);
  assert.deepEqual(inspected, { mounted: true, type: "range" });
  assert.deepEqual((await state()).target, owned);
  const eventFile = `${directory}/human-input.js`;
  await writeFile(eventFile, `
    const components = Object.values(app.layoutEngine.componentManager.componentInstances);
    const overlays = components.filter(item => item.constructor.name === 'OsSystemOverlay');
    if (overlays.length !== 1) throw new Error('Expected one transient host');
    const overlay = overlays[0];
    const target = overlay.activeTransient;
    if (target?.requestId !== ${JSON.stringify(owned.requestId)} || target?.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const slider = document.querySelector(${JSON.stringify(sliderSelector)});
    if (!slider?.isConnected) throw new Error('Missing mounted volume slider');
    slider.value = ${JSON.stringify(channelOriginal.volume)};
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    return { dispatched: true };
  `);
  const dispatched = await cli(["ui", "eval", eventFile, "--surface", host.controllerInstanceId]);
  assert.deepEqual(dispatched, { dispatched: true });
  assert.deepEqual((await state()).target, owned);
  const humanDeadline = Date.now() + 5000;
  while (Date.now() < humanDeadline && (await nativeOutput()).volume !== channelOriginal.volume) await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(await nativeOutput(), { volume: channelOriginal.volume, muted: true }, "Human slider binding did not reach PipeWire");
  const muteFile = `${directory}/human-mute.js`;
  await writeFile(muteFile, `
    const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const target = owners[0].activeTransient;
    if (target?.requestId !== ${JSON.stringify(owned.requestId)} || target?.generation !== ${owned.generation}) throw new Error('STALE_TARGET');
    const icon = document.querySelector(${JSON.stringify(channel === "input" ? "#quick-mic-icon" : "#quick-volume-icon")});
    if (!icon?.isConnected) throw new Error('TARGET_NOT_READY');
    icon.click(); return { dispatched: true };
  `);
  for (const muted of [false, true]) {
    assert.deepEqual(await cli(["ui", "eval", muteFile, "--surface", host.controllerInstanceId]), { dispatched: true });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await nativeOutput()).muted !== muted) await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(await nativeOutput(), { volume: channelOriginal.volume, muted }, "Human mute binding did not reach PipeWire");
  }
  await command("desktop.quick.audio.read", { target: owned });
  await assert.rejects(command("desktop.quick.audio.volume.set", { target: { ...owned, generation: owned.generation + 1 }, channel, value }), { code: "STALE_TARGET" });
} finally {
  try { if (dirty) {
    assert.equal(await rpc("SystemRpc.setSystemControl", { type: channel === "input" ? "micVolume" : "volume", value: channelOriginal.volume }), true);
    assert.equal(await rpc("SystemRpc.setSystemControl", { type: channel === "input" ? "micMute" : "mute", value: channelOriginal.muted }), true);
    assert.deepEqual(await nativeOutput(), nativeBefore);
    const restored = await rpc("SystemRpc.getSystemControls");
    assert.deepEqual(restored.categoryVolumes, original.categoryVolumes);
    assert.equal(restored.micVolume, original.micVolume); assert.equal(restored.isMicMuted, original.isMicMuted);
    assert.equal(restored.volume, original.volume); assert.equal(restored.isMuted, original.isMuted);
  } } finally { try {
    if (owned) {
      const closed = await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "owned-audio-test-cleanup" });
      assert.equal(closed.success, true, "Owned audio popup cleanup failed");
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && (await state()).target?.requestId === owned.requestId) await new Promise(resolve => setTimeout(resolve, 100));
      assert.notEqual((await state()).target?.requestId, owned.requestId, "Owned popup remains visible");
    }
  } finally { await rm(directory, { recursive: true, force: true }); } }
}
process.stdout.write(JSON.stringify({ ok: true, scope: `${channel} mute/volume, human slider and mute-button bindings, malformed RPC rejection, native readback, stale popup rejection and restoration; no microphone capture or category writes`, verification: verified, restored: true }) + "\n");
