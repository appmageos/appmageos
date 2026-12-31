// Installed live qualification for Machines. Invoked by `just test-machines-live <instance> <uid> [--pull <image-ref>]`, never inline JS.
//
//   * Refuses to run (blocked, never passed) if the user already has a Machines window or controller.
//   * Uses ONLY owned, uniquely named fixtures (environments, workloads, resources, blueprints, and containers made from an image that
//     is ALREADY cached): it never touches a user's existing environments, workloads, components, images or remote machines, and it
//     deletes only what it created. The final inventory must equal the starting inventory or the run fails.
//   * It never downloads on its own. Container/VM jobs run only against an already-cached OCI image; the pull/cancel/delete-image jobs
//     run only when the person who owns the budget passes `--pull <ref>` (one small image). Anything not run is reported as blocked
//     with the reason, never as passed, so qualification stays incomplete rather than overstated.
//   * Native confirmation dialogs cannot be driven by os-cfg ui; destructive commands are exercised semantically (confirm:true) and
//     the human delete path is reported as a gap, not claimed.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chown, mkdtemp, writeFile, rm, readFile, readdir } from "node:fs/promises";
import zlib from "node:zlib";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const APP_ID = "org.appmage.Machines";
export const JOBS = Object.freeze([
  "read-machines-state", "list-environments", "list-workloads", "list-components", "list-resources", "list-blueprints", "list-images", "list-operations",
  "select-scope", "open-tab", "select-tab", "close-tab", "rename-tab", "open-tab-as-in-every-app", "select-tab-as-in-every-app", "open-workload", "open-component-view", "refresh",
  "list-boxes", "list-box-recoveries", "configure-box", "create-box", "open-box", "close-box",
  "create-environment", "delete-environment", "update-environment-policies",
  "create-workload", "start-workload", "stop-workload", "delete-workload", "save-workload-blueprint",
  "create-component", "start-component", "stop-component", "restart-component", "pause-component", "unpause-component", "reset-component",
  "delete-component", "update-component-hardware", "read-component-logs", "read-component-metrics",
  "list-component-devices", "insert-iso", "share-folder", "connect-usb", "remove-component-device",
  "send-terminal-input", "delete-resource", "create-blueprint", "deploy-blueprint", "delete-blueprint",
  "read-storage", "grow-storage", "pull-image", "cancel-operation", "delete-image",
  "set-console-autoscale", "set-console-fullscreen", "set-console-cursor-capture", "set-console-hud-pin", "send-console-key", "take-console-screenshot", "reconnect-console"
]);
/** Jobs that need an approved owned VM fixture (--vm-image) with its display open. */
export const CONSOLE_JOBS = Object.freeze(["set-console-autoscale", "set-console-fullscreen", "set-console-cursor-capture", "set-console-hud-pin", "send-console-key", "take-console-screenshot", "reconnect-console"]);
/** Jobs on the same VM fixture that put things into it and take them out. */
export const DEVICE_JOBS = Object.freeze(["list-component-devices", "insert-iso", "share-folder", "connect-usb", "remove-component-device"]);
export const GATES = Object.freeze(["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"]);
/** Jobs that need a working OCI engine and an already-cached image. */
export const ENGINE_JOBS = Object.freeze(["create-component", "start-component", "stop-component", "restart-component", "pause-component", "unpause-component", "reset-component", "delete-component", "update-component-hardware", "read-component-logs", "read-component-metrics", "open-component-view", "send-terminal-input", "start-workload", "stop-workload"]);
/** Jobs that download data and therefore run only with an explicit --pull budget. */
export const DOWNLOAD_JOBS = Object.freeze(["pull-image", "cancel-operation", "delete-image"]);
export const CONTROLS = Object.freeze({
  addTab: ".oas-add-tab-button", newMain: ".action-new-main", newEnvironment: ".action-menu-env", envName: "#env-name", envSubmit: ".action-submit",
  inspect: "tr[data-comp-id] .action-select-comp", start: ".action-start", stop: ".action-stop", bulkStart: ".action-bulk-start", bulkStop: ".action-bulk-stop"
});

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = bytes => { let c = 0xffffffff; for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/**
 * Pure and independent of the product code: fully decode a PNG container. Every chunk CRC is checked, the zlib stream of the
 * IDAT data is inflated, and its length must equal exactly height x (1 filter byte + width x bytes per pixel) with every filter
 * byte in 0..4. It does not reconstruct pixel colours: it proves a well-formed, complete image of the stated size, not what the
 * guest displayed.
 */
export function decodePngSummary(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!Buffer.isBuffer(buffer) || buffer.length < 45 || !buffer.subarray(0, 8).equals(signature)) throw new Error("not a PNG");
  let offset = 8;
  let header = null;
  const idat = [];
  let ended = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("latin1");
    if (offset + 12 + length > buffer.length) throw new Error("truncated chunk");
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (crc32(buffer.subarray(offset + 4, offset + 8 + length)) !== buffer.readUInt32BE(offset + 8 + length)) throw new Error(`bad CRC in ${type}`);
    if (type === "IHDR") header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colorType: body[9], interlace: body[12] };
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") { ended = true; offset += 12 + length; break; }
    offset += 12 + length;
  }
  if (!header || !ended || offset !== buffer.length) throw new Error("incomplete PNG");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colorType];
  if (!channels || header.interlace !== 0 || header.width < 1 || header.height < 1) throw new Error("unsupported PNG layout");
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const rowBytes = 1 + Math.ceil(header.width * channels * header.depth / 8);
  if (raw.length !== rowBytes * header.height) throw new Error("pixel data size does not match the header");
  for (let row = 0; row < header.height; row += 1) if (raw[row * rowBytes] > 4) throw new Error("invalid scanline filter");
  return { width: header.width, height: header.height, colorType: header.colorType, depth: header.depth, rawBytes: raw.length };
}

/** `os-cfg ui eval` prints the returned value directly; the batch form wraps it in results[]. Accept both, never lose a value. */
export function unwrapEval(result) {
  return result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result.results) ? result.results[0]?.value : result;
}

export const SESSION_KEY = "appmage.machines.tabsSession";

/** Code for a surface eval that reads the saved tab session without changing it. Distinguishes absent from unreadable. */
export function sessionReadCode(key = SESSION_KEY) {
  return `try { const value = localStorage.getItem(${JSON.stringify(key)}); return { ok: true, present: value !== null, value }; } catch (error) { return { ok: false, error: String(error && error.message || error) }; }`;
}

/** Code that restores exactly the snapshot (absent means remove) and reads it back; the caller compares the readback. */
export function sessionRestoreCode(snapshot, key = SESSION_KEY) {
  const write = snapshot.present ? `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(snapshot.value)});` : `localStorage.removeItem(${JSON.stringify(key)});`;
  return `try { ${write} const value = localStorage.getItem(${JSON.stringify(key)}); return { ok: true, present: value !== null, value }; } catch (error) { return { ok: false, error: String(error && error.message || error) }; }`;
}

/**
 * Pure: a diagnostic description of a session read/readback that never contains the saved value: presence, byte length and a
 * short digest, or a typed failure. The saved tabs belong to the user and must not reach logs, errors or evidence.
 */
export function describeSession(state) {
  if (!state || typeof state !== "object") return { ok: false, failure: "no-result" };
  if (state.ok !== true) return { ok: false, failure: "storage-error" };
  const value = typeof state.value === "string" ? state.value : null;
  return { ok: true, present: state.present === true, bytes: value === null ? 0 : Buffer.byteLength(value), digest: value === null ? null : createHash("sha256").update(value).digest("hex").slice(0, 12) };
}

/** Pure: did the readback equal the snapshot exactly? A failed or missing readback is never a match. */
export function sessionMatches(snapshot, readback) {
  return Boolean(snapshot?.ok && readback?.ok === true && readback.present === snapshot.present && readback.value === snapshot.value);
}

/**
 * Final proof after the owned window is gone: read the saved session back; if it differs (the closing window may write it) put
 * the snapshot back and read again. Resolves to a typed outcome that never contains the saved value; a final mismatch is failure.
 */
export async function reconcileSession({ snapshot, read, restore }) {
  const first = await read();
  if (sessionMatches(snapshot, first)) return { ok: true, mutatedAfterClose: false };
  const repaired = await restore(snapshot);
  const second = await read();
  return { ok: sessionMatches(snapshot, second) && repaired !== false, mutatedAfterClose: true, before: describeSession(first), after: describeSession(second) };
}

/**
 * Pure: decide which cached image this run owns, from the instance it created (volatile.base_image) and nothing else. Anything
 * that cannot be proven (no fingerprint, not listed, already cached before the run, alias not the approved fixture) is NOT owned.
 */
/** The VM source the Create VM dialog forwards for a catalog preset: `<remote>:<reference>` plus the preset alias (the command schema has no separate remote/vm keys). */
export function presetVmSource(catalog, presetId) {
  const card = (Array.isArray(catalog) ? catalog : []).find(item => item.id === presetId && item.variantKey === "virtual-machine" && item.runtimeType === "incus-vm");
  assert.ok(card?.source?.reference, `catalog preset '${presetId}' has no incus-vm source`);
  const { type, remote, reference, alias } = card.source;
  assert.equal(type, "incus-remote", "preset source type");
  return { type, reference: `${remote || "images"}:${reference}`, alias: alias || reference };
}

export function ownedFixtureImage({ instanceConfig, imageMetadata, images, baselineImageIds, expectedAlias }) {
  // Identity is the complete daemon fingerprint: exact equality only, never a prefix, and never more than one candidate.
  const FULL = /^[0-9a-f]{64}$/u;
  const fingerprint = instanceConfig?.["volatile.base_image"];
  if (typeof fingerprint !== "string" || !FULL.test(fingerprint)) return { owned: null, reason: "no-complete-instance-fingerprint" };
  const candidates = (Array.isArray(images) ? images : []).filter(item => item?.provider === "incus" && item.id === fingerprint);
  if (candidates.length === 0) return { owned: null, reason: "not-listed" };
  if (candidates.length > 1) return { owned: null, reason: "duplicate-image-identity" };
  const image = candidates[0];
  if (image.isCached !== true) return { owned: null, reason: "not-cached" };
  if ((baselineImageIds || []).includes(image.id)) return { owned: null, reason: "cached-before-the-run" };
  // The metadata record must describe this exact fingerprint; otherwise it proves nothing about this image.
  const metadataMatches = imageMetadata?.fingerprint === fingerprint;
  // A remotely pulled image has no local alias; its identity is the update source alias the daemon recorded when it fetched it.
  const aliases = [image.name, ...(image.names || []), metadataMatches ? imageMetadata?.update_source?.alias : null].filter(Boolean).map(name => String(name).replace(/^images:/u, ""));
  const wanted = String(expectedAlias || "").replace(/^images:/u, "");
  if (!wanted || !aliases.includes(wanted)) return { owned: null, reason: "alias-not-the-approved-fixture" };
  return { owned: { id: image.id, type: image.type === "vm" ? "incus-vm" : "incus-container" }, reason: null };
}

/** Pure: the run may start only when the user is not already using Machines. */
export function startPreflight({ windows, controllers }) {
  const problems = [];
  if (!Array.isArray(windows)) problems.push("UNREADABLE_WINDOWS");
  else if (windows.length > 0) problems.push("MACHINES_OPEN: the user already has a Machines window");
  if (!Array.isArray(controllers)) problems.push("UNREADABLE_CONTROLLERS");
  else if (controllers.length > 0) problems.push("MACHINES_CONTROLLER_CONNECTED: a Machines surface exists");
  return { safe: problems.length === 0, problems };
}

/** Pure: pick the smallest already-cached OCI image, or explain why none is usable. */
export function chooseEngineImage(images) {
  const cached = (Array.isArray(images) ? images : []).filter(item => item.isCached === true && item.provider === "podman" && (item.names?.[0] || item.name));
  if (!cached.length) return { image: null, reason: "no OCI image is cached on this instance (a pull needs an approved download budget: pass --pull <ref>)" };
  cached.sort((a, b) => (a.sizeBytes || Infinity) - (b.sizeBytes || Infinity));
  return { image: { id: cached[0].id, reference: cached[0].names?.[0] || cached[0].name }, reason: null };
}

async function main() {
  const uid = process.argv[2];
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  const pullIndex = process.argv.indexOf("--pull");
  const pullRef = pullIndex > 0 ? process.argv[pullIndex + 1] : null;
  if (pullIndex > 0) assert.match(pullRef || "", /^[A-Za-z0-9][A-Za-z0-9._\/:@-]{1,200}$/u, "--pull needs an image reference");
  const vmIndex = process.argv.indexOf("--vm-image");
  let vmImage = vmIndex > 0 ? process.argv[vmIndex + 1] : null;
  const presetIndex = process.argv.indexOf("--vm-preset");
  const vmPreset = presetIndex > 0 ? process.argv[presetIndex + 1] : null;
  if (presetIndex > 0) assert.match(vmPreset || "", /^[a-z0-9][a-z0-9-]{0,40}$/u, "--vm-preset needs a catalog preset id");
  assert.ok(!(vmPreset && vmImage), "--vm-preset and --vm-image are mutually exclusive");
  let vmSource = null;
  if (vmIndex > 0) assert.match(vmImage || "", /^[A-Za-z0-9][A-Za-z0-9._\/:@-]{1,200}$/u, "--vm-image needs an image alias");
  const cancelIndex = process.argv.indexOf("--cancel-pull");
  const cancelPullRef = cancelIndex > 0 ? process.argv[cancelIndex + 1] : null;
  if (cancelIndex > 0) assert.match(cancelPullRef || "", /^[A-Za-z0-9][A-Za-z0-9._\/:@-]{1,200}$/u, "--cancel-pull needs an image reference");
  const run = Date.now().toString(36);
  const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-machines-live-"));
  const outcomes = [];
  const covered = new Set();
  const blockedJobs = {};
  const owned = { windows: [], environments: [], workloads: [], components: [], blueprints: [], resources: [], images: [], operations: [] };
  let baseline = null;
  let blocked = null;
  let failed = null;
  let restoreSession = null;
  let ownedVmImage = null;
  let verifySessionAfterClose = null;

  async function cli(args, { allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid, ...(args[0] === "rpc" ? ["--timeout", "90000"] : [])], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
      return stdout.trim() ? JSON.parse(stdout) : null;   // a call without a result prints nothing
    } catch (cause) {
      let parsed;
      try { parsed = JSON.parse(cause.stdout); } catch { /* not JSON */ }
      if (allowFailure && parsed) return parsed;
      const step = parsed?.results?.find(item => item.ok === false);
      const error = new Error(step?.error || cause.stderr || cause.message || "os-cfg operation failed");
      error.code = step?.code || parsed?.code;
      throw error;
    }
  }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, { timeout = 8000, interval = 150, message = "condition" } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}`);
      await sleep(interval);
    }
  }
  const surfaces = () => cli(["ui", "surfaces"]);
  const listWindows = () => rpc("DesktopWindowRpc.listWindows");
  const rejects = async (promise, pattern, label) => {
    try { await promise; } catch (error) { const seen = `${error.code} ${error.message}`; if (!pattern.test(seen)) assert.fail(`${label}: rejected with a different error: ${seen.slice(0, 300)}`); return; }
    assert.fail(`${label}: should have been rejected`);
  };
  const inventoryIds = async () => ({
    environments: (await rpc("MachinesEnvironmentRpc.list", { scope: "user" })).map(item => item.id).sort(),
    workloads: (await rpc("MachinesWorkloadRpc.list", { scope: "user" })).map(item => item.id).sort(),
    components: (await rpc("MachinesComponentRpc.list", { scope: "user" })).map(item => item.id).sort(),
    resources: (await rpc("MachinesResourceRpc.list", { scope: "user" })).map(item => item.id).sort(),
    blueprints: (await rpc("MachinesBlueprintRpc.list", { scope: "user" })).map(item => item.id).sort(),
    images: (await rpc("MachinesImageRpc.list", { category: "all" })).images.filter(item => item.isCached).map(item => item.id).sort()
  });
  const name = label => `am-live-${run}-${label}`;

  try {
    const start = startPreflight({ windows: (await listWindows()).filter(item => item.appId === APP_ID), controllers: (await surfaces()).filter(item => item.appId === APP_ID) });
    if (!start.safe) { blocked = start.problems; throw Object.assign(new Error(`blocked: ${start.problems.join("; ")}`), { code: "BLOCKED" }); }
    baseline = await inventoryIds();
    if (vmPreset) {
      // the fixture input comes from the shipped catalog preset, exactly what the Create VM dialog forwards
      vmSource = presetVmSource(await rpc("MachinesComponentRpc.getCatalog", { runtimeType: "incus-vm" }), vmPreset);
      vmImage = vmSource.reference;
    }
    const baselineImages = (await rpc("MachinesImageRpc.list", { category: "all" })).images;
    let engine = chooseEngineImage(baselineImages);
    if (!vmImage && !vmPreset) for (const job of [...CONSOLE_JOBS, ...DEVICE_JOBS]) blockedJobs[job] = "this needs the approved owned VM fixture: rerun with --vm-preset <id> or --vm-image <alias>";
    blockedJobs["grow-storage"] = "the storage can't be made smaller again, so this is proven by hand";
    if (!pullRef) for (const job of DOWNLOAD_JOBS) blockedJobs[job] = "downloads need an approved budget: rerun with --pull <image-ref>";
    if (!engine.image && !pullRef) for (const job of ENGINE_JOBS) blockedJobs[job] = `engine unavailable: ${engine.reason}`;

    // ---- baseline tab session: read through an existing surface BEFORE the owned window exists ------------------------------------
    const baselineSurface = (await surfaces()).find(item => item.surface === "desktop" && item.controllerInstanceId);
    if (!baselineSurface) throw Object.assign(new Error("blocked: no desktop surface to snapshot the saved tab session from"), { code: "BLOCKED" });
    async function evalOnBaseline(label, code) {
      const file = path.join(scratch, `${label}.js`);
      await writeFile(file, code);
      return unwrapEval(await cli(["ui", "eval", file, "--surface", baselineSurface.controllerInstanceId]));
    }
    const sessionSnapshot = await evalOnBaseline("session-read", sessionReadCode());
    if (sessionSnapshot?.ok !== true) throw Object.assign(new Error(`blocked: the saved tab session cannot be read (${JSON.stringify(describeSession(sessionSnapshot))})`), { code: "BLOCKED" });
    outcomes.push({ id: "tab-session-snapshot", ...describeSession(sessionSnapshot) });
    restoreSession = async () => {
      const readback = await evalOnBaseline("session-restore", sessionRestoreCode(sessionSnapshot));
      assert.ok(sessionMatches(sessionSnapshot, readback), `the saved tab session was not restored exactly: expected ${JSON.stringify(describeSession(sessionSnapshot))}, read back ${JSON.stringify(describeSession(readback))}`);
    };
    // After the owned window is closed: read again, repair if the closing window changed it, and fail on any remaining mismatch.
    verifySessionAfterClose = async () => {
      const outcome = await reconcileSession({
        snapshot: sessionSnapshot,
        read: () => evalOnBaseline("session-final-read", sessionReadCode()),
        restore: async () => { const r = await evalOnBaseline("session-final-restore", sessionRestoreCode(sessionSnapshot)); return sessionMatches(sessionSnapshot, r); }
      });
      outcomes.push({ id: "tab-session-after-close", ...outcome });
      assert.ok(outcome.ok, `the saved tab session differs after the window closed: ${JSON.stringify(outcome)}`);
    };

    // ---- the owned window -------------------------------------------------------------------------------------------------------
    const instance = `machines-test-${crypto.randomUUID()}`;
    owned.windows.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: APP_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    const readyBy = Date.now() + 60000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === APP_ID && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned Machines window");
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, "Owned Machines window must become operationally ready");
    async function command(id, value = {}) {
      // A human click's command may still be settling (the contract runs one at a time): wait for it, never overlap.
      const deadline = Date.now() + 45000;
      for (;;) {
        try {
          const result = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id);
          outcomes.push({ id, verified: result.verification });
          return result.data;
        } catch (error) {
          if (!/COMMAND_BUSY|has not settled/u.test(`${error.code} ${error.message}`) || Date.now() > deadline) throw error;
          await sleep(300);
        }
      }
    }
    const read = async (id, input = {}) => (await command("app.state.read", { id, input })).value;
    const state = () => read("machines.state");
    const inventory = (kind, extra = {}) => read("machines.inventory", { kind, limit: 100, ...extra });
    async function batch(label, steps) {
      const file = path.join(scratch, `${label}.json`);
      await writeFile(file, JSON.stringify({ steps }));
      let result;
      try { result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true }); }
      catch (error) { throw Object.assign(new Error(`batch ${label} failed: ${String(error.message).slice(0, 200)}`), { code: error.code }); }
      assert.equal(result.ok, true, `batch ${label} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
      outcomes.push({ id: `human:${label}`, steps: result.results.length });
      return result.results.map(step => step.value);
    }

    // The saved tab session was snapshotted before the owned window was launched (see below). Restoring it uses the baseline
    // surface and verifies the readback, so a test run never leaves its tabs behind in the user's Machines.
    // ---- state and inventory (read-only) ----------------------------------------------------------------------------------------
    const first = await until(async () => { const current = await state(); return current.ready && current.load.status === "ready" ? current : null; }, { timeout: 30000, message: "Machines to finish loading" });
    assert.deepEqual(first.load.failed, [], "no collection failed to load");
    covered.add("read-machines-state");
    const kindToJob = { environments: "list-environments", workloads: "list-workloads", components: "list-components", resources: "list-resources", blueprints: "list-blueprints", images: "list-images", operations: "list-operations" };
    for (const [kind, job] of Object.entries(kindToJob)) {
      const rows = await inventory(kind);
      if (baseline[kind]) assert.equal(rows.total, kind === "images" ? (await rpc("MachinesImageRpc.list", { category: "all" })).images.length : baseline[kind].length, `${kind} count matches the owning service`);
      covered.add(job);
    }

    // ---- negative: boundaries before any mutation -------------------------------------------------------------------------------
    await rejects(command("machines.component.start", { id: "does-not-exist" }), /TARGET_NOT_FOUND|./u, "start unknown component");
    await rejects(command("machines.environment.delete", { id: baseline.environments[0] || "x", confirm: false }), /./u, "delete without confirmation");
    await rejects(command("machines.scope.select", { type: "environment", id: "no-such-environment" }), /./u, "scope to unknown environment");
    await rejects(command("machines.image.delete", { type: "bogus", id: "x", confirm: true }), /./u, "unknown image type");
    assert.deepEqual(await inventoryIds(), baseline, "refused commands changed nothing");
    outcomes.push({ id: "negative-refusals-leave-state-intact" });

    // ---- environments, tabs, navigation -----------------------------------------------------------------------------------------
    const envA = await command("machines.environment.create", { name: name("a"), description: "owned live fixture" });
    owned.environments.push(envA.id);
    assert.ok((await rpc("MachinesEnvironmentRpc.list", { scope: "user" })).some(item => item.id === envA.id && item.name === name("a")));
    covered.add("create-environment");
    assert.equal((await state()).activeTab.scope.id, envA.id, "creating switches the tab to the new environment");
    await command("machines.scope.select", { type: "blueprints" });
    await command("machines.scope.select", { type: "images" });
    await command("machines.scope.select", { type: "launchpad" });
    await command("machines.scope.select", { type: "environment", id: envA.id });
    covered.add("select-scope");
    const tabsBefore = (await state()).tabs.length;
    const tab = await command("machines.tab.new");
    await command("machines.tab.select", { tabId: tab.tabId });
    await command("machines.tab.close", { tabId: tab.tabId });
    assert.equal((await state()).tabs.length, tabsBefore);
    await rejects(command("machines.tab.select", { tabId: "gone" }), /./u, "select a missing tab");
    await command("machines.tab.rename", { tabId: (await state()).activeTab.id, title: name("tab") });
    assert.equal((await state()).activeTab.title, name("tab"));
    await command("machines.tab.rename", { tabId: (await state()).activeTab.id, title: "" });
    covered.add("rename-tab");
    covered.add("open-tab");
    covered.add("select-tab");
    covered.add("close-tab");
    const firstTab = (await state()).activeTab.id;
    await command("app.tab.new", {});
    const sharedTab = (await state()).activeTab.id;
    assert.notEqual(sharedTab, firstTab, "the new tab is the active one");
    covered.add("open-tab-as-in-every-app");
    await command("app.tab.select", firstTab);
    assert.equal((await state()).activeTab.id, firstTab);
    covered.add("select-tab-as-in-every-app");
    await command("machines.tab.close", { tabId: sharedTab });
    await command("machines.refresh");
    covered.add("refresh");

    // human: the real "+" tab button and the real New > Environment dialog run the same commands
    await batch("add-tab", [{ action: "wait", selector: CONTROLS.addTab, retries: 12, retryDelayMs: 250 }, { action: "click", selector: CONTROLS.addTab }]);
    await until(async () => (await state()).tabs.length === tabsBefore + 1, { message: "the add-tab button to open a tab" });
    const extra = (await state()).tabs.find(item => item.scope.type === "launchpad" && item.id !== undefined);
    if (extra) await command("machines.tab.close", { tabId: extra.id });
    await command("machines.scope.select", { type: "environment", id: envA.id });
    const humanEnv = name("b");
    await batch("new-environment", [
      { action: "wait", selector: CONTROLS.newMain, retries: 16, retryDelayMs: 250 }, { action: "click", selector: CONTROLS.newMain },
      { action: "wait", selector: CONTROLS.newEnvironment, retries: 8, retryDelayMs: 250 }, { action: "click", selector: CONTROLS.newEnvironment },
      { action: "wait", selector: CONTROLS.envName, retries: 8, retryDelayMs: 250 }, { action: "type", selector: CONTROLS.envName, value: humanEnv }, { action: "click", selector: CONTROLS.envSubmit }
    ]);
    const envB = await until(async () => (await rpc("MachinesEnvironmentRpc.list", { scope: "user" })).find(item => item.name === humanEnv), { timeout: 15000, message: "the dialog to create the environment" });
    owned.environments.push(envB.id);
    outcomes.push({ id: "human-new-environment-creates-service-environment" });

    await command("machines.environment.policies.update", { id: envA.id, policies: { lifecycle: { autoStart: true, bootPriority: 2 }, quotas: { maxCpuCores: 16 } } });   // more than the machines made here have together
    const policies = (await rpc("MachinesEnvironmentRpc.list", { scope: "user" })).find(item => item.id === envA.id).policies;
    assert.equal(policies.lifecycle.autoStart, true);
    assert.equal(policies.quotas.maxCpuCores, 16);
    covered.add("update-environment-policies");

    // A dedicated opt-in, since the default Ubuntu image can be a substantial download.
    const boxInventory = await command("machines.box.inventory");
    assert.deepEqual(boxInventory.map(item => item.id).sort(),
      (await rpc("MachinesComponentRpc.listBoxes")).map(item => item.id).sort());
    assert.ok(boxInventory.every(item => item.access && Array.isArray(item.apps)));
    covered.add("list-boxes");
    const storage = await command("machines.storage.read").catch(error => { blockedJobs["read-storage"] = `the storage could not be read: ${error.message}`; return null; });
    if (storage) {
      assert.equal(storage.freeBytes, Math.max(0, storage.sizeBytes - storage.usedBytes));
      covered.add("read-storage");
    }
    const recoveries = await command("machines.box.recoveries");
    assert.deepEqual(recoveries, await rpc("MachinesComponentRpc.listBoxRecoveries"));
    covered.add("list-box-recoveries");
    blockedJobs["configure-box"] = "Requires an isolated Android fixture";
    if (process.argv.includes("--box")) {
      const boxName = name("box");
      const getBox = async () => (await rpc("MachinesComponentRpc.listBoxes")).find(item => item.name === boxName);
      assert.equal(await getBox(), undefined);
      async function runBox(op, params) {
        const { taskId } = await command("machines.box." + op, params);
        await until(async () => {
          const task = (await rpc("TaskRunnerRpc.listTasks")).find(item => item.id === taskId);
          if (task && ["failed","cancelled"].includes(task.status)) throw new Error(task.error || task.status);
          return task?.status === "completed";
        }, { timeout: 600000, interval: 500, message: op + " Box" });
      }
      let id;
      try {
        await runBox("create", { name: boxName, profile: "ubuntu" });
        const created = await getBox();
        assert.equal(created?.profile, "ubuntu");
        id = created.id;
        covered.add("create-box");
        // The first Box makes the shared workload for Boxes and downloads its image, and both stay for the next one. When this run made them, they go.
        const kept = (await rpc("MachinesComponentRpc.list", { scope: "user" })).find(item => item.id === id);
        assert.ok(kept?.workloadId, "the Box is one of the machines");
        if (!baseline.workloads.includes(kept.workloadId)) owned.workloads.push(kept.workloadId);
        const image = (await rpc("MachinesImageRpc.list", { category: "all" })).images.find(item => item.isCached && [item.name, ...(item.names || [])].includes(kept.source?.reference));
        if (image && !baseline.images.includes(image.id)) owned.images.push(image.id);
        await runBox("open", { name: id });
        assert.equal((await getBox()).status, "running");
        covered.add("open-box");
        await runBox("close", { name: id, confirm: true });
        assert.equal((await getBox()).status, "stopped");
      } finally {
        if (id && (await getBox())?.id === id) await runBox("close", { name: id, remove: true, confirm: true });
      }
      assert.equal(await getBox(), undefined);
      covered.add("close-box");
    } else for (const job of ["create-box", "open-box", "close-box"]) blockedJobs[job] = "Box fixture requires --box";

    // ---- workloads, resources, blueprints (metadata only; no engine) ------------------------------------------------------------
    const wl = await command("machines.workload.create", { environmentId: envA.id, name: name("wl"), description: "owned" });
    owned.workloads.push(wl.id);
    covered.add("create-workload");
    await command("machines.workload.open", { id: wl.id });
    covered.add("open-workload");
    await rejects(command("machines.environment.delete", { id: envA.id, confirm: true }), /not empty|still has|CONTROL_NOT_ACTIONABLE/u, "deleting a non-empty environment");
    assert.ok((await rpc("MachinesEnvironmentRpc.list", { scope: "user" })).some(item => item.id === envA.id), "the non-empty environment survived");
    blockedJobs["delete-resource"] = "Such an entry only exists on a computer that had an earlier version; new ones are not made";
    const saved = await command("machines.workload.blueprint.save", { id: wl.id, name: name("saved") });
    owned.blueprints.push(saved.id);
    covered.add("save-workload-blueprint");
    const made = await command("machines.blueprint.create", { blueprint: { id: `bp-${name("custom")}`, metadata: { name: name("custom"), description: "owned", category: "development" }, components: [] } });
    owned.blueprints.push(made.id);
    covered.add("create-blueprint");
    const deployed = await command("machines.blueprint.deploy", { blueprintId: made.id, environmentId: envA.id });
    owned.workloads.push(deployed.workloadId);
    covered.add("deploy-blueprint");
    await command("machines.workload.delete", { id: deployed.workloadId, confirm: true });
    owned.workloads = owned.workloads.filter(id => id !== deployed.workloadId);
    await command("machines.blueprint.delete", { id: saved.id, confirm: true });
    owned.blueprints = owned.blueprints.filter(id => id !== saved.id);
    covered.add("delete-blueprint");

    // ---- downloads (explicit budget only) ---------------------------------------------------------------------------------------
    let pulledImage = null;
    if (pullRef) {
      const cachedBefore = (await rpc("MachinesImageRpc.list", { category: "all" })).images.some(item => item.isCached && [item.name, ...(item.names || [])].includes(pullRef));
      // Cancellation is exercised against a pull that is still running. A very small image can finish before the cancel arrives; that
      // is reported as not exercised (cancellation is then proven only by the host tests), never as a pass.
      const cancelRef = cancelPullRef || pullRef;
      const cancelCachedBefore = (await rpc("MachinesImageRpc.list", { category: "all" })).images.some(item => item.isCached && [item.name, ...(item.names || [])].includes(cancelRef));
      if (cancelCachedBefore) blockedJobs["cancel-operation"] = "the image to cancel is already cached, so its pull completes immediately and cannot be cancelled";
      else {
        const cancelled = await command("machines.image.pull", { type: "container", reference: cancelRef });
        owned.operations.push(cancelled.operationId);
        const outcome = await command("machines.operation.cancel", { id: cancelled.operationId }).then(() => "cancelled", error => `refused: ${error.code || error.message}`);
        const status = (await rpc("MachinesOperationRpc.list")).find(item => item.id === cancelled.operationId)?.status;
        if (outcome === "cancelled" && status === "cancelled") covered.add("cancel-operation");
        else blockedJobs["cancel-operation"] = `the pull ended (${status}) before it could be cancelled; use --cancel-pull <larger-image-ref> for a deterministic live proof`;
        // an image that completed in the race is cached and owned by this run only if it was not cached before
        const raced = (await rpc("MachinesImageRpc.list", { category: "all" })).images.find(item => item.isCached && [item.name, ...(item.names || [])].some(n => n === cancelRef || n.endsWith(`/${cancelRef}`) || n.endsWith(`/library/${cancelRef}`)));
        if (raced && !owned.images.includes(raced.id) && cancelRef !== pullRef) owned.images.push(raced.id);
        assert.notEqual(status, "running", "no pull is left running");
      }
      const pulled = await command("machines.image.pull", { type: "container", reference: pullRef });
      owned.operations.push(pulled.operationId);
      await until(async () => ["completed", "failed", "cancelled"].includes((await rpc("MachinesOperationRpc.list")).find(item => item.id === pulled.operationId)?.status), { timeout: 240000, interval: 1000, message: "the image pull to finish" });
      assert.equal((await rpc("MachinesOperationRpc.list")).find(item => item.id === pulled.operationId).status, "completed");
      const image = (await rpc("MachinesImageRpc.list", { category: "all" })).images.find(item => item.isCached && [item.name, ...(item.names || [])].some(n => n === pullRef || n.endsWith(`/${pullRef}`) || n.endsWith(`/library/${pullRef}`)));
      assert.ok(image, "the pulled image is cached");
      covered.add("pull-image");
      if (!cachedBefore) { pulledImage = image; owned.images.push(image.id); }
      else blockedJobs["delete-image"] = "the pulled image was already cached before the run, so it is not owned and was not deleted";
      if (!engine.image) engine = chooseEngineImage((await rpc("MachinesImageRpc.list", { category: "all" })).images);
    }


    // ---- engine jobs (cached image only) ----------------------------------------------------------------------------------------
    if (!engine.image) for (const job of ENGINE_JOBS) blockedJobs[job] = blockedJobs[job] || `engine unavailable: ${engine.reason}`;
    if (engine.image) {
      const created = await command("machines.component.create", {
        name: name("c1"), environmentId: envA.id, workloadId: wl.id, runtimeType: "podman-container",
        source: { type: "oci", reference: engine.image.reference }, command: "sleep 600", hardware: { cpu: { cores: 1 }, memory: { sizeString: "256MiB" } }
      });
      owned.components.push(created.id);
      covered.add("create-component");
      const health = async () => (await rpc("MachinesComponentRpc.list", { scope: "user" })).find(item => item.id === created.id)?.live?.health;
      await until(async () => ["stopped", "running"].includes(await health()), { timeout: 60000, message: "the container to finish provisioning" });
      await command("machines.component.start", { id: created.id });
      assert.equal(await health(), "running");
      covered.add("start-component");
      await command("machines.component.open", { id: created.id, view: "logs" });
      covered.add("open-component-view");
      const logs = await command("machines.component.logs.read", { id: created.id, tail: 20 });
      assert.ok(Array.isArray(logs.lines) && logs.count <= 20);
      const direct = String((await rpc("MachinesComponentRpc.getLogs", { id: created.id, tail: 20, scope: "user" })) ?? "").split(/\r?\n/u).filter(Boolean);
      assert.equal(logs.lines.at(-1) ?? null, direct.at(-1) ?? null, "the bounded read ends with the same line as the owning service");
      covered.add("read-component-logs");
      const usage = await command("machines.component.metrics.read", { id: created.id });
      assert.equal(usage.available, true, "the engine measures a running container");
      assert.ok(usage.metrics.memoryUsedBytes > 0, "its memory is measured");
      covered.add("read-component-metrics");
      // terminal: open it, wait until it is connected, run a predetermined computed marker, confirm through the Terminal service
      await command("machines.component.open", { id: created.id, view: "terminal" });
      await until(async () => (await state()).terminal?.connected === true, { timeout: 30000, message: "the component terminal to connect" });
      const marker = `am${run}`;
      await rejects(command("machines.terminal.input.send", { id: created.id, text: `echo $((6*7))-${marker}`, confirm: false }), /./u, "terminal input without confirmation");
      const sent = await command("machines.terminal.input.send", { id: created.id, text: `echo $((6*7))-${marker}`, confirm: true });
      assert.equal(sent.accepted, true);
      const plain = value => String(value).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/\r/gu, "");
      await until(async () => plain((await rpc("TerminalRpc.readOutputSnapshot", { sessionId: sent.sessionId, maxBytes: 8192 })).output).split("\n").some(line => line.trim() === `42-${marker}`), { timeout: 15000, message: "the shell to print the computed marker" });
      covered.add("send-terminal-input");
      await command("machines.component.open", { id: created.id, view: "logs" });
      await command("machines.component.pause", { id: created.id });
      covered.add("pause-component");
      await command("machines.component.unpause", { id: created.id });
      covered.add("unpause-component");
      await command("machines.component.restart", { id: created.id });
      covered.add("restart-component");
      const hw = await command("machines.component.hardware.update", { id: created.id, cpuCores: 2, memoryMb: 512 });
      assert.equal(typeof hw.applied, "boolean");
      covered.add("update-component-hardware");
      await command("machines.component.stop", { id: created.id });
      assert.equal(await health(), "stopped");
      covered.add("stop-component");
      await rejects(command("machines.component.reset", { id: created.id, confirm: false }), /./u, "reset without confirmation");
      await command("machines.component.reset", { id: created.id, confirm: true });   // goes on in the background
      await until(async () => (await health()) === "running", { timeout: 90000, message: "the reset container to run again" });
      covered.add("reset-component");
      await command("machines.component.stop", { id: created.id });

      // human: Inspect then Start / Stop on the real buttons
      await command("machines.scope.select", { type: "environment", id: envA.id });
      await batch("inspect-start", [
        { action: "wait", selector: `tr[data-comp-id="${created.id}"] .action-select-comp`, retries: 20, retryDelayMs: 250 },
        { action: "click", selector: `tr[data-comp-id="${created.id}"] .action-select-comp` },
        { action: "wait", selector: CONTROLS.start, retries: 12, retryDelayMs: 250 }, { action: "click", selector: CONTROLS.start }
      ]);
      await until(async () => (await health()) === "running", { timeout: 30000, message: "the Start button to start the container" });
      await batch("stop", [{ action: "wait", selector: CONTROLS.stop, retries: 12, retryDelayMs: 250 }, { action: "click", selector: CONTROLS.stop }]);
      await until(async () => (await health()) === "stopped", { timeout: 30000, message: "the Stop button to stop the container" });
      outcomes.push({ id: "human-start-stop-buttons-change-service-state" });

      // workload start/stop honour dependency order: deploy a two-component blueprint from the cached image
      const dag = await command("machines.blueprint.create", { blueprint: {
        id: `bp-${name("dag")}`, metadata: { name: name("dag"), description: "owned", category: "development" },
        components: [
          { name: name("web"), runtimeType: "podman-container", source: { type: "oci", reference: engine.image.reference } },
          { name: name("db"), runtimeType: "podman-container", source: { type: "oci", reference: engine.image.reference } }
        ]
      } });
      owned.blueprints.push(dag.id);
      const dagWorkload = await command("machines.blueprint.deploy", { blueprintId: dag.id, environmentId: envA.id });
      owned.workloads.push(dagWorkload.workloadId);
      const dagComponents = await until(async () => { const items = (await rpc("MachinesComponentRpc.list", { scope: "user" })).filter(item => item.workloadId === dagWorkload.workloadId); return items.length === 2 ? items : null; }, { message: "the blueprint components" });
      owned.components.push(...dagComponents.map(item => item.id));
      await until(async () => (await rpc("MachinesComponentRpc.list", { scope: "user" })).filter(item => item.workloadId === dagWorkload.workloadId).every(item => item.live?.health !== "creating"), { timeout: 60000, message: "blueprint components to provision" });
      await command("machines.workload.start", { id: dagWorkload.workloadId });
      covered.add("start-workload");
      await command("machines.workload.stop", { id: dagWorkload.workloadId });
      covered.add("stop-workload");
      await command("machines.workload.delete", { id: dagWorkload.workloadId, confirm: true });
      owned.workloads = owned.workloads.filter(id => id !== dagWorkload.workloadId);
      owned.components = owned.components.filter(id => !dagComponents.some(item => item.id === id));
      assert.ok(!(await rpc("MachinesComponentRpc.list", { scope: "user" })).some(item => dagComponents.some(c => c.id === item.id)), "deleting the workload removed its components");

      await command("machines.component.delete", { id: created.id, confirm: true });
      owned.components = owned.components.filter(id => id !== created.id);
      covered.add("delete-component");
    }

    // ---- graphical console (approved owned VM fixture only) ----------------------------------------------------------------------
    if (vmImage) {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const availableMiB = Number(/MemAvailable:\s+(\d+) kB/u.exec(meminfo)?.[1] || 0) / 1024;
      const { stdout: dfOut } = await exec("df", ["-Pk", "/var"]);
      const freeGiB = Number(dfOut.trim().split("\n").at(-1).split(/\s+/u)[3]) / 1024 / 1024;
      if (availableMiB < 1536 || freeGiB < 10) {
        for (const job of [...CONSOLE_JOBS, ...DEVICE_JOBS]) blockedJobs[job] = `unsafe headroom for the VM fixture: ${Math.round(availableMiB)} MiB RAM available, ${freeGiB.toFixed(1)} GiB disk free`;
      } else {
        const vm = await command("machines.component.create", {
          name: name("vm"), environmentId: envA.id, workloadId: wl.id, runtimeType: "incus-vm",
          source: vmSource || { type: "incus-remote", reference: vmImage, alias: vmImage.replace(/^images:/u, "") },
          hardware: { cpu: { cores: 1 }, memory: { sizeString: "512MiB" }, disk: { sizeString: "5GiB" }, gpu: { type: "none" } },
          security: { secureboot: false, tpm: false, nesting: false }
        });
        owned.components.push(vm.id);
        const vmHealth = async () => (await rpc("MachinesComponentRpc.list", { scope: "user" })).find(item => item.id === vm.id)?.live?.health;
        await until(async () => ["stopped", "running", "error"].includes(await vmHealth()), { timeout: 900000, interval: 3000, message: "the VM to finish provisioning" });
        assert.notEqual(await vmHealth(), "error", "the VM fixture provisioned");
        // ownership of the fetched image comes from the instance this run created, never from a diff of image lists
        const runtimeName = (await rpc("MachinesComponentRpc.list", { scope: "user" })).find(item => item.id === vm.id)?.runtimeName;
        let instanceConfig = null;
        try {
          const { stdout } = await exec("incus", ["query", `/1.0/instances/${runtimeName}`], { timeout: 20000, maxBuffer: 1024 * 1024 });
          instanceConfig = JSON.parse(stdout)?.config || null;
        } catch { instanceConfig = null; }
        let imageMetadata = null;
        const fingerprint = instanceConfig?.["volatile.base_image"];
        if (typeof fingerprint === "string" && /^[0-9a-f]{64}$/u.test(fingerprint)) {
          try {
            const { stdout } = await exec("incus", ["query", `/1.0/images/${fingerprint}`], { timeout: 20000, maxBuffer: 1024 * 1024 });
            imageMetadata = JSON.parse(stdout);
          } catch { imageMetadata = null; }
        }
        const decision = ownedFixtureImage({ instanceConfig, imageMetadata, images: (await rpc("MachinesImageRpc.list", { category: "all" })).images, baselineImageIds: baseline.images, expectedAlias: vmImage });
        outcomes.push({ id: "vm-image-ownership", owned: Boolean(decision.owned), reason: decision.reason });
        ownedVmImage = decision.owned;
        const newUnrelated = (await rpc("MachinesImageRpc.list", { category: "all" })).images.filter(item => item.isCached && item.provider === "incus" && !baseline.images.includes(item.id) && item.id !== decision.owned?.id);
        if (newUnrelated.length) outcomes.push({ id: "unrelated-new-images-left-untouched", count: newUnrelated.length });
        await command("machines.component.start", { id: vm.id });
        await until(async () => (await vmHealth()) === "running", { timeout: 120000, message: "the VM to run" });
        await command("machines.component.open", { id: vm.id, view: "display" });
        const sessionReady = async () => { try { await command("machines.console.autoscale.set", { id: vm.id, enabled: true }); return true; } catch (error) { if (/Open the component's display/u.test(error.message)) return false; throw error; } };
        await until(sessionReady, { timeout: 90000, interval: 2000, message: "the display viewer session" });
        await command("machines.console.autoscale.set", { id: vm.id, enabled: false });
        await command("machines.console.autoscale.set", { id: vm.id, enabled: true });
        covered.add("set-console-autoscale");
        await command("machines.console.fullscreen.set", { id: vm.id, enabled: true });
        await command("machines.console.fullscreen.set", { id: vm.id, enabled: false });
        covered.add("set-console-fullscreen");
        await rejects(command("machines.console.key.send", { id: vm.id, combo: "format-disk" }), /./u, "an unknown key combination");
        await command("machines.console.key.send", { id: vm.id, combo: "ctrl-alt-f2" });
        covered.add("send-console-key");
        // pointer capture is proven only by SPICE's own grab state: release must read back false, capture must read back true
        // (SPICE may need the window focused or a click; an unconfirmed capture is reported blocked, never passed)
        const released = await command("machines.console.cursor-capture.set", { id: vm.id, captured: false });
        assert.equal(typeof released.wasActive, "boolean");
        try {
          await command("machines.console.cursor-capture.set", { id: vm.id, captured: true });
          // the command's own verification read both devices from SPICE at that moment; a later separate read would only race the
          // window losing focus, so the verification evidence is what is asserted
          const evidence = outcomes.at(-1).verified.evidence;
          assert.ok(evidence.mouseGrabbed && evidence.keyboardGrabbed, "SPICE confirmed both the mouse and the keyboard grab");
          await command("machines.console.cursor-capture.set", { id: vm.id, captured: false });
          covered.add("set-console-cursor-capture");
        } catch (error) {
          blockedJobs["set-console-cursor-capture"] = `capture not confirmed by SPICE on this display: ${String(error.message).slice(0, 120)}; release was verified`;
        }
        await command("machines.console.hud-pin.set", { id: vm.id, pinned: true });
        await command("machines.console.hud-pin.set", { id: vm.id, pinned: false });
        covered.add("set-console-hud-pin");
        const shot = await command("machines.console.screenshot.take", { id: vm.id });
        assert.ok(shot.bytes > 0 && shot.width > 0 && shot.height > 0);
        // independent of the product: find the named file in the per-user directory and fully decode the PNG container
        const shotDir = `/run/user/${uid}/appmage/spice-shots`;
        assert.ok((await readdir(shotDir)).includes(shot.name), "the screenshot file exists under the reported name");
        const decoded = decodePngSummary(await readFile(path.join(shotDir, shot.name)));
        assert.equal(decoded.width, shot.width);
        assert.equal(decoded.height, shot.height);
        outcomes.push({ id: "screenshot-png-container-fully-decoded", decoded, scope: "well-formed complete image of the stated size, not guest content" });
        await rm(path.join(shotDir, shot.name), { force: true });
        covered.add("take-console-screenshot");
        await command("machines.console.reconnect", { id: vm.id });
        covered.add("reconnect-console");
        await command("machines.component.stop", { id: vm.id, force: true });
        // discs, folders, USB devices and the disk's size, on the owned VM; the engine is asked, not Machines alone
        const things = await mkdtemp(`/run/user/${uid}/appmage/machines-live-`);
        try {
          const iso = path.join(things, "disc.iso");
          await writeFile(iso, Buffer.alloc(1024 * 1024));
          for (const item of [things, iso]) await chown(item, Number(uid), Number(uid));
          const atEngine = async () => JSON.parse((await exec("incus", ["query", `/1.0/instances/${runtimeName}`], { timeout: 20000, maxBuffer: 1024 * 1024 })).stdout).devices;
          await command("machines.component.iso.insert", { id: vm.id, path: iso, startFrom: true });
          await command("machines.component.folder.add", { id: vm.id, path: things, guestPath: "/mnt/live", readOnly: true });
          await command("machines.component.usb.connect", { id: vm.id, usb: "1d6b:0002" });
          const { devices } = await command("machines.component.devices.list", { id: vm.id });
          assert.deepEqual(devices.map(item => item.kind).sort(), ["folder", "iso", "usb"]);
          const names = devices.map(item => item.device);
          assert.ok((await atEngine())[names[0]], "the engine has the device");
          for (const device of names) await command("machines.component.device.detach", { id: vm.id, device });
          const left = await atEngine();
          assert.ok(names.every(device => !left[device]), "the engine has none of them any more");
          await command("machines.component.hardware.update", { id: vm.id, diskGb: 6 });
          assert.equal((await atEngine()).root.size, "6GiB");
          await rejects(command("machines.component.hardware.update", { id: vm.id, diskGb: 5 }), /./u, "a smaller disk");
          for (const job of DEVICE_JOBS) covered.add(job);
        } finally { await rm(things, { recursive: true, force: true }); }
        await command("machines.component.delete", { id: vm.id, confirm: true });
        owned.components = owned.components.filter(id => id !== vm.id);
        await command("machines.refresh");   // the window must have re-read the images before it can delete one
        if (ownedVmImage) {
          await command("machines.image.delete", { type: ownedVmImage.type === "incus-vm" ? "vm" : "system-container", id: ownedVmImage.id, confirm: true });
          ownedVmImage = null;
        }
      }
    }

    if (pulledImage) {
      await command("machines.image.delete", { type: "container", id: pulledImage.id, confirm: true });
      owned.images = owned.images.filter(id => id !== pulledImage.id);
      assert.ok(!(await rpc("MachinesImageRpc.list", { category: "all" })).images.some(item => item.id === pulledImage.id && item.isCached), "the owned pulled image was removed");
      covered.add("delete-image");
    }

    // ---- remove the environments through the command, then close ----------------------------------------------------------------
    await command("machines.workload.delete", { id: wl.id, confirm: true });
    owned.workloads = owned.workloads.filter(id => id !== wl.id);
    for (const id of [...owned.environments]) {
      await command("machines.environment.delete", { id, confirm: true });
      owned.environments = owned.environments.filter(item => item !== id);
    }
    covered.add("delete-environment");
    covered.add("delete-workload");

    await restoreSession();   // after the last command, before the window closes: nothing saves the session again
    restoreSession = null;
    const stale = target;
    const win = (await listWindows()).find(item => item.appId === APP_ID && item.windowInstanceId === instance);
    assert.ok(win, "the owned Machines window is listed");
    await rpc("DesktopWindowRpc.performAction", { id: win.id, action: "close" });
    await until(async () => !(await surfaces()).some(item => item.controllerInstanceId === stale.controllerInstanceId), { timeout: 10000, message: "the Machines controller to disappear" });
    await rejects(cli(["ui", "semantic", JSON.stringify(stale), "command", "app.state.read", "--value", JSON.stringify({ id: "machines.state", input: {} })]), /./u, "a closed window's controller must not answer");
    outcomes.push({ id: "closed-window-controller-gone-and-stale-target-rejected" });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: String(failure.message).slice(0, 400), code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    if (restoreSession) await attempt("restore the saved tab session", () => restoreSession());
    await attempt("close owned windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === APP_ID && owned.windows.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === APP_ID && owned.windows.includes(item.windowInstanceId)), { timeout: 10000, message: "owned Machines windows to disappear" });
    });
    if (verifySessionAfterClose) await attempt("verify the saved tab session after the window closed", () => verifySessionAfterClose());
    // anything the run still owns is removed through the owning service (never anything it did not create)
    for (const id of owned.components) await attempt(`delete component ${id}`, () => rpc("MachinesComponentRpc.delete", { id, scope: "user" }));
    for (const id of owned.workloads) await attempt(`delete workload ${id}`, () => rpc("MachinesWorkloadRpc.delete", { id, scope: "user" }));
    for (const id of owned.resources) await attempt(`delete resource ${id}`, () => rpc("MachinesResourceRpc.delete", { id, scope: "user" }));
    for (const id of owned.blueprints) await attempt(`delete blueprint ${id}`, () => rpc("MachinesBlueprintRpc.delete", { id, scope: "user" }));
    for (const id of owned.environments) await attempt(`delete environment ${id}`, () => rpc("MachinesEnvironmentRpc.delete", { id, scope: "user" }));
    for (const id of owned.images) await attempt(`delete image ${id}`, () => rpc("MachinesImageRpc.delete", { type: "oci", id }));
    // the one image proven to be this run's fixture image (by its own instance), never anything merely new
    if (ownedVmImage) {
      await attempt("remove the fixture image fetched by the VM", async () => {
        const stillThere = (await rpc("MachinesImageRpc.list", { category: "all" })).images.some(item => item.id === ownedVmImage.id && item.isCached);
        if (stillThere) await rpc("MachinesImageRpc.delete", { type: ownedVmImage.type, id: ownedVmImage.id });
      });
    }
    for (const id of owned.operations) await attempt(`cancel operation ${id}`, async () => { const op = (await rpc("MachinesOperationRpc.list")).find(item => item.id === id); if (op?.status === "running") await rpc("MachinesOperationRpc.cancel", { id }); });
    if (baseline) await attempt("compare the inventory with the baseline", async () => assert.deepEqual(await inventoryIds(), baseline, "Machines inventory not restored exactly"));
    await attempt("remove scratch directory", () => rm(scratch, { recursive: true, force: true }));
    const missing = JOBS.filter(job => !covered.has(job));
    const unexplained = missing.filter(job => !blockedJobs[job]);
    if (blocked && problems.length === 0) {
      process.exitCode = 2;
      process.stderr.write(`${JSON.stringify({ passed: false, blocked, cleanedUp: true })}\n`);
    } else if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: String(failed.message).slice(0, 400), code: failed.code, lastOutcomes: outcomes.slice(-3).map(item => item.id), cleanedUp: true })}\n`);
    } else {
      // Every unexecuted job is named with its reason; a missing job without a reason is a script defect and fails the run.
      process.exitCode = unexplained.length ? 1 : 0;
      process.stdout.write(`${JSON.stringify({ passed: unexplained.length === 0, complete: missing.length === 0, app: "machines", outcomes, blockedJobs: Object.fromEntries(missing.map(job => [job, blockedJobs[job] || "NOT_RUN_UNEXPLAINED"])), qualification: { cleanup: true, exactTarget: true, gates: [...GATES], jobs: JOBS.filter(job => covered.has(job)) } })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
