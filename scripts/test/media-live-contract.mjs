// Installed live qualification for Media. Invoked by `just test-media-live <instance> <uid> [synthetic]`, never inline JS.
//
// Fail-closed and self-cleaning:
//   * Preflight (read-only, before any window is launched or any setting is touched) refuses to run when user playback, an
//     existing Media window, or the system volume/mute state cannot be read and therefore cannot be guaranteed restored.
//   * It owns a fresh Media window (unique windowInstanceId) locked to an exact controllerInstanceId + generation.
//   * It snapshots the shared `appmage.media.*` browser storage and the real system volume/mute first, and restores both from
//     outside the app's own state, then verifies the restoration and observes the owned controller disconnect.
//   * It exercises real human input (DOM clicks, slider events and keyboard shortcuts) through file-based `os-cfg ui batch`
//     phases against that exact instance, then checks the shared production executor, app state AND independent backends.
//   * Passing evidence is written only after every cleanup step has succeeded. No network/radio source is ever opened.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const exec = promisify(execFile);
export const STORAGE_PREFIX = "appmage.media.";
export const IDLE_STATUSES = new Set(["idle", "stopped", "ended", "none", ""]);
export const HUMAN_SELECTORS = Object.freeze({
  playPause: ".media-btn-play-pause", shuffle: ".media-btn-shuffle", repeat: ".media-btn-repeat", mute: ".media-btn-volume",
  queue: ".media-btn-queue", rate: ".media-btn-rate", seek: ".media-seek-slider", volume: ".media-volume-slider"
});

// ---- pure decisions (unit-tested on the host in tests/media-qualification-gates.test.js) --------------------------------------
/** Refuses before ANY mutation. Every input is an independent read; an unreadable input is a refusal, never a guess. */
export function preflightDecision({ daemon, controls, mediaWindows, mediaControllers }) {
  const problems = [];
  if (!daemon || typeof daemon.status !== "string") problems.push("UNREADABLE_DAEMON_PLAYBACK: cannot prove nothing is playing");
  else if (!IDLE_STATUSES.has(daemon.status)) problems.push(`USER_PLAYBACK_ACTIVE: daemon playback is ${daemon.status}`);
  else if (daemon.track) problems.push("USER_TRACK_LOADED: daemon still holds a track that the fixture could replace");
  if (!Number.isFinite(controls?.volume) || typeof controls?.isMuted !== "boolean") problems.push("UNREADABLE_SYSTEM_VOLUME: system volume/mute cannot be restored if it cannot be read");
  if ((mediaWindows ?? []).length > 0) problems.push(`MEDIA_WINDOW_OPEN: ${(mediaWindows ?? []).length} existing Media window(s) share the playback daemon`);
  if ((mediaControllers ?? []).length > 0) problems.push(`MEDIA_CONTROLLER_CONNECTED: ${(mediaControllers ?? []).length} existing Media controller(s)`);
  return { safe: problems.length === 0, problems };
}

/** A test volume that is never louder than the user's, or null when no safely different value exists. */
export function chooseTestVolume(original) {
  if (!Number.isFinite(original) || original < 0.1) return null;
  const target = Math.max(0.05, Math.round(original * 50) / 100);
  return original - target >= 0.05 ? target : null;
}

/** Storage restoration plan: set what was there, remove what the fixture added. */
export function planStorageRestore(before, after) {
  const set = Object.entries(before).filter(([key, value]) => after[key] !== value);
  const remove = Object.keys(after).filter(key => !(key in before));
  return { set: Object.fromEntries(set), remove };
}

export function systemMatches(expected, actual, tolerance = 1) {
  return Number.isFinite(actual?.volume) && Math.abs(actual.volume - expected.volume) <= tolerance && actual.isMuted === expected.isMuted;
}

export function humanBatches(selectors = HUMAN_SELECTORS) {
  const key = (selector, keyName, code, extra = {}) => ({ action: "key", selector, key: keyName, code, ...extra });
  return {
    inspect: Object.values(selectors).map(selector => ({ action: "inspect", selector })),
    shuffleClick: [{ action: "click", selector: selectors.shuffle }],
    repeatClick: [{ action: "click", selector: selectors.repeat }],
    queueClick: [{ action: "click", selector: selectors.queue }],
    muteClick: [{ action: "click", selector: selectors.mute }],
    muteKey: [key("body", "m", "KeyM")],
    volumeDownKey: [key("body", "ArrowDown", "ArrowDown")],
    volumeUpKey: [key("body", "ArrowUp", "ArrowUp")],
    playPauseClick: [{ action: "click", selector: selectors.playPause }],
    // " " would be turned into a click by the batch runner; "Spacebar" with code Space exercises the real shortcut manager.
    spaceKey: [key("body", "Spacebar", "Space")],
    rateClick: [{ action: "click", selector: selectors.rate }],
    seekSlider: seconds => [{ action: "eval", code: `const slider = document.querySelector(${JSON.stringify(selectors.seek)}); if (!slider) throw new Error('seek slider missing'); slider.value = String(${Number(seconds)}); slider.dispatchEvent(new Event('input', { bubbles: true })); slider.dispatchEvent(new Event('change', { bubbles: true })); return slider.value;` }]
  };
}

// ---- guest-side machinery ---------------------------------------------------------------------------------------------------
async function main() {
  const uid = process.argv[2];
  const mode = process.argv[3] || "none";
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  assert.ok(["synthetic", "none"].includes(mode), "Fixture mode must be 'synthetic' or omitted: this fixture never plays user files");
  const instance = `media-test-${crypto.randomUUID()}`;
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-media-test-"));
  const backupFile = path.join(directory, "storage-backup.json");
  const outcomes = [];
  const cleanup = [];
  const created = { playlists: [] };
  let target;
  let storageBefore;
  let storageTarget;
  let storageOrigin;
  let systemBefore;
  let failed = null;

  async function cli(args, { allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (cause) {
      let parsed;
      try { parsed = JSON.parse(cause.stdout); } catch { /* not JSON */ }
      if (allowFailure && parsed) return parsed;
      const step = parsed?.results?.find(item => item.ok === false);
      const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
      error.code = step?.code || parsed?.code;
      throw error;
    }
  }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, { timeout = 5000, interval = 150, message = "condition" } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}`);
      await sleep(interval);
    }
  }
  async function command(id, value = {}) {
    const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
    const result = semanticResult(response, target, id);
    outcomes.push({ id, verified: result.verification });
    return result.data;
  }
  const read = async (id, input = {}) => (await command("app.state.read", { id, input })).value;
  const daemon = () => rpc("AudioEngineRpc.getPlaybackState");
  const system = async () => { const controls = await rpc("SystemRpc.getSystemControls"); return { volume: controls?.volume, isMuted: controls?.isMuted }; };
  const surfaces = () => cli(["ui", "surfaces"]);
  async function storageDiagnostic(name, code) {
    const file = path.join(directory, `${name}.json`);
    const guarded = `
      if (window.__appmageUiController?.instanceId !== ${JSON.stringify(storageTarget.controllerInstanceId)}
        || window.__appmageUiController?.generation !== ${JSON.stringify(storageTarget.generation)}) throw new Error('STALE_TARGET');
      ${code}`;
    await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code: guarded }] }), { mode: 0o600 });
    const result = await cli(["ui", "batch", file, "--surface", storageTarget.controllerInstanceId]);
    assert.equal(result.ok, true, "storage witness batch failed");
    assert.equal(result.generation, storageTarget.generation, "STALE_TARGET: storage witness changed");
    assert.equal(result.results?.[0]?.ok, true, "storage witness refused the operation");
    return result.results[0].value;
  }
  async function diagnostic(name, code) {
    const file = path.join(directory, `${name}.js`);
    await writeFile(file, code);
    const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
    if (!result?.results) return result;
    assert.equal(result.generation, target.generation, "STALE_TARGET: generation changed");
    assert.equal(result.results[0]?.ok, true, `diagnostic ${name} failed`);
    return result.results[0].value;
  }
  /** One file-based batch phase against the exact owned instance. Every step outcome is asserted, not just the top-level ok. */
  async function batch(name, steps) {
    const file = path.join(directory, `${name}.json`);
    await writeFile(file, JSON.stringify({ steps }));
    const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
    assert.equal(result.ok, true, `batch ${name} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
    assert.equal(result.generation, target.generation, `STALE_TARGET: batch ${name} ran against another generation`);
    assert.ok(result.results.every(step => step.ok === true), `batch ${name} had a failing step`);
    outcomes.push({ id: `human:${name}`, steps: result.results.length });
    return result.results.map(step => step.value);
  }

  try {
    // ---- 1. preflight: read-only, fail closed, nothing launched or changed yet ------------------------------------------------
    const [daemonState, controls, windows, existing] = await Promise.all([
      daemon().catch(() => null), system().catch(() => null), rpc("DesktopWindowRpc.listWindows").catch(() => null), surfaces().catch(() => null)
    ]);
    const decision = preflightDecision({
      daemon: daemonState, controls,
      mediaWindows: Array.isArray(windows) ? windows.filter(item => item.appId === "org.appmage.Media") : [{ unreadable: true }],
      mediaControllers: Array.isArray(existing) ? existing.filter(item => item.appId === "org.appmage.Media") : [{ unreadable: true }]
    });
    if (!decision.safe) {
      const error = new Error(`Refusing to run the Media fixture: ${decision.problems.join("; ")}`);
      error.code = "UNSAFE_TO_MUTATE";
      throw error;
    }
    systemBefore = controls;

    const witnesses = existing.filter(item => item.surface === "desktop" && item.readinessPhase === "ready");
    assert.equal(witnesses.length, 1, "exact ready desktop storage witness required");
    storageTarget = Object.fromEntries(["controllerInstanceId", "generation"].map(key => [key, witnesses[0][key]]));
    const snapshot = await storageDiagnostic("snapshot", `
      const out = {};
      for (let index = 0; index < localStorage.length; index++) { const key = localStorage.key(index); if (key.startsWith(${JSON.stringify(STORAGE_PREFIX)})) out[key] = localStorage.getItem(key); }
      return { values: out, origin: location.origin };`);
    storageBefore = snapshot.values;
    storageOrigin = snapshot.origin;
    assert.ok(Buffer.byteLength(JSON.stringify(storageBefore)) <= 1024 * 1024, "Media snapshot exceeds fixture budget");
    await writeFile(backupFile, JSON.stringify({ note: "persisted appmage.media.* storage before launch; recovery data", storageBefore, systemBefore }), { mode: 0o600, flag: "wx" });
    cleanup.push("storage");

    // ---- 2. launch an owned fresh window and lock the exact incarnation ---------------------------------------------------------
    await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Media", startupIntent: "new", windowInstanceId: instance });
    const readyBy = Date.now() + 20000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === "org.appmage.Media" && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: fixture Media window");
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, "Owned Media window must become operationally ready");
    cleanup.push("window");

    // ---- 3. snapshot the shared persisted settings BEFORE any state is changed -------------------------------------------------
    const origin = await diagnostic("owned-window", `
      const components = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsMediaApp');
      if (components.length !== 1) throw new Error('Expected exactly one OsMediaApp in the owned window');
      if (new URLSearchParams(location.search).get('windowInstanceId') !== ${JSON.stringify(instance)}) throw new Error('STALE_TARGET: not the owned window');
      return location.origin;`);
    assert.equal(origin, storageOrigin, "Media and storage witness must share the exact origin");

    // The window restores the saved session on open (volume and mute are system controls): record whether opening it changed them.
    const systemAfterLaunch = await system();
    outcomes.push({ id: "observation:launch-changed-system-controls", changed: !systemMatches(systemBefore, systemAfterLaunch, 0), before: systemBefore, after: systemAfterLaunch });

    // ---- 4. live DOM inspection BEFORE any human-input phase (selectors are validated, not assumed) ---------------------------
    const batches = humanBatches();
    const inspected = await batch("inspect", batches.inspect);
    for (const [index, state] of inspected.entries()) assert.ok(state && state.visible !== false && state.disabled !== true, `Human control missing, hidden or disabled: ${Object.values(HUMAN_SELECTORS)[index]}`);
    const counts = await diagnostic("counts", `return ${JSON.stringify(Object.values(HUMAN_SELECTORS))}.map(selector => document.querySelectorAll(selector).length);`);
    assert.deepEqual(counts, Object.values(HUMAN_SELECTORS).map(() => 1), "Each human control selector must match exactly one element");

    // ---- 5. semantic workspace phase (no network, no radio) --------------------------------------------------------------------
    const originalWorkspace = await read("workspace.state");
    for (const view of ["music", "video", "playlists", "queue", "home"]) {
      await command("workspace.view.select", view);
      assert.equal((await read("workspace.content")).view, view);
    }
    await command("workspace.music.select", "albums");
    assert.equal((await read("workspace.state")).musicSubview, "albums");
    await command("workspace.detail.close");

    // ---- 6. human parity: workspace + transport buttons through real DOM clicks ------------------------------------------------
    await batch("queue-open", batches.queueClick);
    await until(async () => (await read("workspace.state")).view === "queue", { message: "queue view after human click" });
    await batch("queue-close", batches.queueClick);
    await until(async () => (await read("workspace.state")).view === "home", { message: "home view after second human click" });
    const shuffleBefore = (await read("playback.state")).shuffle;
    await batch("shuffle-click", batches.shuffleClick);
    await until(async () => (await read("playback.state")).shuffle === !shuffleBefore, { message: "shuffle toggled by human click" });
    await batch("shuffle-restore", batches.shuffleClick);
    await until(async () => (await read("playback.state")).shuffle === shuffleBefore, { message: "shuffle restored" });
    const repeatBefore = (await read("playback.state")).repeatMode;
    const repeatSeen = [repeatBefore];
    for (let click = 0; click < 3; click++) {
      await batch(`repeat-click-${click}`, batches.repeatClick);
      await until(async () => (await read("playback.state")).repeatMode !== repeatSeen.at(-1), { message: "repeat cycled by human click" });
      repeatSeen.push((await read("playback.state")).repeatMode);
    }
    assert.equal(repeatSeen.at(-1), repeatBefore, "three repeat clicks cycle off/all/one and return to the start");
    assert.equal(new Set(repeatSeen).size, 3);

    // ---- 7. volume and mute: system controls are shared with the whole OS, so every change is independently read and restored ----
    const testVolume = chooseTestVolume(systemBefore.volume / 100);
    if (testVolume === null) outcomes.push({ id: "volume", skipped: "system volume too low to change without risking a louder result" });
    else {
      await command("playback.volume.set", testVolume);
      await until(async () => Math.abs((await system()).volume - Math.round(testVolume * 100)) <= 1, { timeout: 5000, message: "system volume to follow playback.volume.set" });
      await batch("volume-down-key", batches.volumeDownKey);
      await until(async () => (await read("playback.state")).volume < testVolume - 0.01, { message: "volume lowered by the keyboard shortcut" });
      await batch("volume-up-key", batches.volumeUpKey);
      await until(async () => Math.abs((await read("playback.state")).volume - testVolume) <= 0.011, { message: "volume returned by the keyboard shortcut" });
    }
    await batch("mute-click", batches.muteClick);
    await until(async () => (await read("playback.state")).muted === !systemBefore.isMuted && (await system()).isMuted === !systemBefore.isMuted, { timeout: 5000, message: "mute applied to app AND system by human click" });
    await batch("mute-key", batches.muteKey);
    await until(async () => (await read("playback.state")).muted === systemBefore.isMuted && (await system()).isMuted === systemBefore.isMuted, { timeout: 5000, message: "mute restored by the keyboard shortcut" });
    const beforeModified = await read("playback.state");
    await batch("modified-transport-ignored", [{ action: "key", selector: "body", key: "ArrowUp", code: "ArrowUp", ctrl: true }]);
    assert.equal((await read("playback.state")).volume, beforeModified.volume, "Ctrl+ArrowUp must not change Media volume");

    // ---- 8. playback with a synthetic, owned fixture only ---------------------------------------------------------------------
    if (mode === "synthetic") {
      const fixture = path.join(directory, "contract-test.wav");
      const samples = 48000 * 20;
      const wav = Buffer.alloc(44 + samples * 2);
      wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
      wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
      wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
      for (let index = 0; index < samples; index++) wav.writeInt16LE(Math.round(Math.sin(index * 2 * Math.PI * 440 / 48000) * 1200), 44 + index * 2);
      await writeFile(fixture, wav, { mode: 0o644 });
      await exec("chmod", ["755", directory]);   // the session runtime reads the fixture as the logged-in user, not root
      cleanup.push("playback");
      await command("playback.open", fixture);
      await until(async () => (await daemon()).status === "playing" && (await read("playback.state")).status === "playing", { message: "app and decoder both playing" });
      await batch("playpause-pause", batches.playPauseClick);
      await until(async () => (await daemon()).status === "paused" && (await read("playback.state")).status === "paused", { message: "human pause acknowledged by the decoder" });
      await batch("playpause-play", batches.playPauseClick);
      await until(async () => (await daemon()).status === "playing", { message: "human play acknowledged by the decoder" });
      await batch("space-pause", batches.spaceKey);
      await until(async () => (await daemon()).status === "paused", { message: "Space shortcut paused the decoder" });
      await batch("seek-slider", batches.seekSlider(5));
      await until(async () => Math.abs((await daemon()).position - 5) < 0.6, { timeout: 5000, message: "slider seek reaching the decoder" });
      assert.ok((await daemon()).duration >= 19, "Decoder must discover the WAV duration");
      await batch("rate-click", batches.rateClick);
      await until(async () => (await daemon()).playbackRate === 1.25, { message: "rate button reaching the decoder (1.0 -> 1.25)" });
      await command("playback.rate.set", 1);
      await until(async () => (await daemon()).playbackRate === 1, { message: "rate restored" });
      // owned playlist: every id is recorded for cleanup; no network source is involved
      const playlist = await rpc("MediaRpc.createPlaylist", { name: `Contract test ${Date.now()}`, description: "Temporary automated qualification fixture" });
      assert.equal(typeof playlist.id, "string");
      created.playlists.push(playlist.id);
      await command("workspace.refresh");
      const sidebar = await diagnostic("playlist-sidebar", `
        const buttons = [...document.querySelectorAll('.media-nav-playlist-item')];
        const button = buttons.find(node => node.getAttribute('data-playlist-id') === ${JSON.stringify(playlist.id)});
        return { found: Boolean(button), title: button?.querySelector('.media-truncate')?.textContent };`);
      assert.equal(sidebar.found, true, "explicit refresh must include the created playlist in the sidebar");
      assert.equal(sidebar.title, playlist.name);
      await rpc("MediaRpc.addPlaylistItem", { playlistId: playlist.id, sourceUri: fixture, title: "Contract tone" });
      const populated = await rpc("MediaRpc.getPlaylist", { id: playlist.id });
      assert.equal(populated.items.length, 1);
      await command("workspace.view.select", "playlists");
      await command("workspace.playlist.select", playlist.id);
      assert.equal((await read("workspace.state")).selectedRecord.id, playlist.id);
      const exported = await rpc("MediaRpc.exportPlaylistM3u", { id: playlist.id });
      assert.ok(String(exported).includes(fixture));
      await command("workspace.detail.close");
      const queueNow = await read("queue.state");
      if (queueNow.total === 0) {
        await command("queue.append", [fixture, fixture]);
        let queue = await read("queue.state");
        await command("queue.move", { index: 0, to: 1, revision: queue.revision });
        await assert.rejects(command("queue.remove", { index: 0, revision: queue.revision }), error => /STALE_QUEUE/u.test(`${error.code} ${error.message}`));
        queue = await read("queue.state");
        await command("queue.remove", { index: 1, revision: queue.revision });
        await command("queue.clear");
        assert.equal((await read("queue.state")).total, 0);
      } else outcomes.push({ id: "queue", skipped: `restored user queue of ${queueNow.total} item(s) is not mutated` });
    } else outcomes.push({ id: "playback", skipped: "no synthetic fixture requested: no audio is played and no daemon state changes" });
    const events = await command("app.events.read", {});
    assert.ok(events.events.some(event => event.stateId === "workspace.state"));
    outcomes.push({ id: "initial-view", view: originalWorkspace.view });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    // ---- 9. cleanup, in order; any failure here fails the run and suppresses passing evidence ------------------------------------
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    if (cleanup.includes("playback")) {
      await attempt("stop playback", async () => { await rpc("AudioEngineRpc.stopTrack"); await until(async () => IDLE_STATUSES.has((await daemon()).status), { timeout: 5000, message: "decoder idle after stopTrack" }); });
    }
    for (const id of created.playlists) {
      await attempt(`delete playlist ${id}`, async () => {
        await rpc("MediaRpc.deletePlaylist", { id });
        assert.ok(!(await rpc("MediaRpc.listPlaylists")).some(item => item.id === id), "playlist still listed");
        await command("workspace.refresh");
        assert.equal(await diagnostic("sidebar-deleted", `return [...document.querySelectorAll('.media-nav-playlist-item')].some(node => node.getAttribute('data-playlist-id') === ${JSON.stringify(id)});`), false);
      });
    }
    if (cleanup.includes("storage") && storageBefore && target) {
      await attempt("restore storage and close window", async () => {
        // The window's own close handler saves session state; run it FIRST, then restore the exact original strings, and mark the
        // component closed so nothing can write afterwards. Everything happens inside the owned, id-checked window.
        const result = await diagnostic("restore", `
          if (new URLSearchParams(location.search).get('windowInstanceId') !== ${JSON.stringify(instance)}) throw new Error('STALE_TARGET: cleanup');
          const component = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsMediaApp');
          if (!component) throw new Error('OsMediaApp not found for cleanup');
          component._handleWindowClose();
          const before = ${JSON.stringify(storageBefore)};
          const present = [];
          for (let index = 0; index < localStorage.length; index++) { const key = localStorage.key(index); if (key.startsWith(${JSON.stringify(STORAGE_PREFIX)})) present.push(key); }
          for (const key of present) if (!(key in before)) localStorage.removeItem(key);
          for (const [key, value] of Object.entries(before)) localStorage.setItem(key, value);
          component._mediaClosed = true;
          const after = {};
          for (let index = 0; index < localStorage.length; index++) { const key = localStorage.key(index); if (key.startsWith(${JSON.stringify(STORAGE_PREFIX)})) after[key] = localStorage.getItem(key); }
          return after;`);
        assert.deepEqual(result, storageBefore, "Persisted Media settings were not restored exactly");
        assert.deepEqual(planStorageRestore(storageBefore, result), { set: {}, remove: [] });
      });
    }
    if (target) {
      await attempt("owned controller disconnect", () => closeOwnedAppFixture({ appId: "org.appmage.Media", windowInstanceId: instance,
        listWindows: () => rpc("DesktopWindowRpc.listWindows"), surfaces, rpc }));
    }
    if (storageBefore) {
      await attempt("verify pre-launch storage", async () => {
        const after = await storageDiagnostic("storage-readback", `
          const out = {};
          for (let index = 0; index < localStorage.length; index++) { const key = localStorage.key(index); if (key.startsWith(${JSON.stringify(STORAGE_PREFIX)})) out[key] = localStorage.getItem(key); }
          return out;`);
        assert.deepEqual(after, storageBefore, "Pre-launch Media settings changed");
      });
    }
    if (systemBefore) {
      await attempt("restore system volume and mute", async () => {
        const now = await system();
        if (!systemMatches(systemBefore, now, 0)) {
          if (now.volume !== systemBefore.volume) await rpc("SystemRpc.setSystemControl", { type: "volume", value: systemBefore.volume });
          if (now.isMuted !== systemBefore.isMuted) await rpc("SystemRpc.setSystemControl", { type: "mute", value: systemBefore.isMuted });
        }
        await until(async () => systemMatches(systemBefore, await system(), 1), { timeout: 6000, message: "system volume/mute to match the original" });
      });
    }
    if (problems.length === 0) await attempt("remove fixture directory", () => rm(directory, { recursive: true, force: true }));
    if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, recoveryFile: storageBefore ? backupFile : null, failure: failed?.message ?? null })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, cleanedUp: true })}\n`);
    } else {
      // Passing evidence exists only here: after every cleanup step above succeeded.
      const skipped = new Set(outcomes.filter(item => item.skipped).map(item => item.id));
      const jobs = ["mute-button", "repeat-button", "shuffle-button", ...(skipped.has("volume") ? [] : ["volume-step"]), ...(skipped.has("playback") || skipped.has("queue") ? [] : ["play-pause-button"])];
      const qualification = { exactTarget: true, cleanup: true, jobs, gates: ["semantic", "human-binding", "verification", "cleanup"] };
      process.stdout.write(`${JSON.stringify({ passed: true, target: { appId: target.appId, windowInstanceId: target.windowInstanceId, controllerInstanceId: target.controllerInstanceId, generation: target.generation }, mode, outcomes, qualification })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
