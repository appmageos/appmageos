// Installed live qualification for Wallet. Invoked by `just test-wallet-live <instance> <uid>`, never inline JS.
//
//   * Refuses to run (blocked, never passed) if the user already has a Wallet window or controller.
//   * Never touches the default keyring or any user credential. It creates ONE synthetic keyring under /var/tmp with its own
//     synthetic passphrase, two synthetic credentials, and removes the keyring reference and files on exit.
//   * Owns one fresh Wallet window locked to an exact controllerInstanceId + generation.
//   * Secrets and passphrases must never appear in any command result, state, error or evidence: the script asserts the markers absent.
//   * The native delete-confirmation dialog cannot be driven by os-cfg ui (no controller in dialogs), so the human Delete click is
//     NOT exercised; the semantic delete-credential job is verified instead and the gap is reported.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, chown } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const APP_ID = "org.appmage.Wallet";
export const JOBS = Object.freeze(["list-databases", "select-database", "lock-database", "search-credentials", "list-credentials", "delete-credential", "add-database-reference", "remove-database-reference", "request-unlock", "request-create-database", "request-compose-credential", "read-request-outcome", "request-reveal-secret", "request-copy-credential", "request-open-credential-url"]);
export const GATES = Object.freeze(["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"]);
export const CONTROLS = Object.freeze({ search: ".osa-wallet-search-input", lock: ".btn-lock-db-action", card: ".osa-wallet-card", removeDb: ".btn-remove-db", unlockInput: ".unlock-passphrase", unlockButton: ".btn-unlock-db", dbName: ".db-name", dbPath: ".db-path", dbPass: ".db-passphrase", dbConfirm: ".db-confirm", dialogSave: ".btn-save-dialog", dialogCancel: ".btn-close-dialog", secLabel: ".sec-label", secUser: ".sec-username", secSecret: ".sec-secret", approve: ".osa-wallet-approval .btn-approve", deny: ".osa-wallet-approval .btn-deny" });

/** Pure: the run may start only when the user is not already using Wallet. */
export function startPreflight({ windows, controllers }) {
  const problems = [];
  if (!Array.isArray(windows)) problems.push("UNREADABLE_WINDOWS");
  else if (windows.length > 0) problems.push("WALLET_OPEN: the user already has a Wallet window");
  if (!Array.isArray(controllers)) problems.push("UNREADABLE_CONTROLLERS");
  else if (controllers.length > 0) problems.push("WALLET_CONTROLLER_CONNECTED: a Wallet surface exists");
  return { safe: problems.length === 0, problems };
}

/** Present only the owned native incarnation before asking a person to act. */
export async function presentOwnedWindow(rpc, instance) {
  const matches = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === APP_ID && item.windowInstanceId === instance);
  assert.equal(matches.length, 1, "exactly one owned native Wallet window must exist");
  const window = matches[0];
  assert.ok(window.id && window.nativeIncarnation, "owned window must have a native incarnation");
  for (const action of ["unminimize", "activate"]) await rpc("DesktopWindowRpc.performAction", { id: window.id, expectedIncarnation: window.nativeIncarnation, action });
}

/**
 * Human-assisted positive proof of the copy approval request (`bun wallet-live-contract.mjs <uid> human-copy`).
 * A synthetic Allow click carries no browser user activation, so WebKit refuses the clipboard write; a real person must press Allow.
 * The user's own clipboard is saved to a 0600 file first, replaced only by the synthetic password, compared by hash with wl-paste
 * (the value is never printed), and restored byte-for-byte, with the restoration verified by hash. Everything else is the owned
 * synthetic fixture of the normal run.
 */
async function humanCopy(uid) {
  const run = Date.now().toString(36);
  const fixtureDir = `/var/tmp/appmage-wallet-live-${run}`;
  const dbPath = `${fixtureDir}/fixture.db`;
  const clipFile = `/var/tmp/appmage-wallet-clipboard-${run}.bin`;
  const readyFile = "/var/tmp/appmage-wallet-human-ready";
  const PASS = `synthetic-pass-${run}-${crypto.randomUUID()}`;
  const SECRET = `synthetic-clipboard-secret-${crypto.randomUUID()}`;
  const owned = { windows: [], keyring: false, dir: false, clip: null };
  const sha = value => createHash("sha256").update(value).digest("hex");
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const user = (await exec("id", ["-nu", uid])).stdout.trim();
  const wl = async (tool, args = [], { input, binary = false } = {}) => {
    const child = exec("runuser", ["-u", user, "--", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "WAYLAND_DISPLAY=wayland-1", tool, ...args], { encoding: binary ? "buffer" : "utf8", timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
    if (input !== undefined) child.child.stdin.end(input);
    return (await child).stdout;
  };
  async function cli(args) { const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 }); return JSON.parse(stdout); }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const problems = [];
  const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
  let outcome = { passed: false };
  try {
    const open = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === APP_ID);
    if (open.length) { outcome = { passed: false, blocked: "WALLET_OPEN: the user already has a Wallet window" }; throw Object.assign(new Error("blocked"), { blocked: true }); }
    // 1. save the user's clipboard (exact bytes and type) before anything touches it
    const types = (await wl("wl-paste", ["--list-types"]).catch(() => "")).split(/\r?\n/u).filter(Boolean);
    owned.clip = { type: types[0] || null, hash: null };
    if (owned.clip.type) {
      const bytes = await wl("wl-paste", ["--no-newline", "--type", owned.clip.type], { binary: true });
      owned.clip.hash = sha(bytes);
      await writeFile(clipFile, bytes, { mode: 0o600 });
    }
    // 2. synthetic fixture
    await mkdir(fixtureDir, { recursive: true, mode: 0o700 });
    owned.dir = true;
    if (process.getuid?.() === 0) await chown(fixtureDir, Number(uid), Number(uid));
    const created = await rpc("KeyringRpc.createDatabase", { name: `Human Copy ${run}`, path: dbPath, passphrase: PASS });
    assert.equal(created?.success, true, "fixture keyring created");
    owned.keyring = true;
    await rpc("KeyringRpc.saveSecret", { path: dbPath, item: { id: `hc-${run}`, label: `Human Copy ${run}`, secret: SECRET, attributes: { username: "hc-user" } } });
    const instance = `wallet-human-${crypto.randomUUID()}`;
    owned.windows.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: APP_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    for (const deadline = Date.now() + 60000; Date.now() < deadline && !target;) {
      const match = (await cli(["ui", "surfaces"])).find(item => item.appId === APP_ID && item.windowInstanceId === instance && item.readinessPhase === "ready");
      if (match) target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, match[key]])); else await sleep(150);
    }
    assert.ok(target, "owned Wallet window ready");
    const command = async (id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id);
    const requestState = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: "wallet.request", input: {} })]), target, "app.state.read").data.value.request;
    await command("wallet.database.select", { path: dbPath });
    await command("wallet.credential.copy.request", { id: `hc-${run}`, field: "secret" });
    for (const deadline = Date.now() + 15000; Date.now() < deadline;) { if ((await requestState())?.promptOpen) break; await sleep(250); }
    assert.equal((await requestState())?.promptOpen, true, "copy approval prompt is rendered before requesting a real click");
    await presentOwnedWindow(rpc, instance);
    // 3. the person acts; the clipboard is untouched until they press Allow
    await writeFile(readyFile, `${instance}\n`, { mode: 0o644 });   // lets the operator (or a watcher) know the Allow prompt is waiting
    process.stdout.write(`HUMAN_ACTION_REQUIRED: on the machine, click "Allow" in the Wallet approval prompt (window "Wallet", instance ${instance}). Waiting up to 110 s.\n`);
    let final = null;
    for (const deadline = Date.now() + 110000; Date.now() < deadline;) {
      const current = await requestState();
      if (current && ["completed", "failed", "cancelled", "timed-out"].includes(current.status)) { final = current; break; }
      await sleep(1000);
    }
    assert.ok(final, "the person did not answer within 110 s");
    // 4. independent proof: what is on the real clipboard, compared by hash (never printed)
    const onClipboard = final.status === "completed" ? sha(await wl("wl-paste", ["--no-newline"], { binary: true })) : null;
    outcome = { passed: final.status === "completed" && onClipboard === sha(SECRET), requestStatus: final.status, requestMessage: String(final.message).slice(0, 120), clipboardMatchesStoredPassword: onClipboard === sha(SECRET) };
  } catch (failure) {
    if (!failure.blocked) outcome = { passed: false, failure: String(failure.message).slice(0, 300) };
  } finally {
    // 5. restore the user's clipboard byte-for-byte and verify, whatever happened
    if (owned.clip) await attempt("restore the user's clipboard", async () => {
      if (owned.clip.type) {
        await wl("wl-copy", ["--type", owned.clip.type], { input: await readFile(clipFile) });
        await sleep(300);
        assert.equal(sha(await wl("wl-paste", ["--no-newline", "--type", owned.clip.type], { binary: true })), owned.clip.hash, "clipboard not restored byte-for-byte");
      } else await wl("wl-copy", ["--clear"]);
      await rm(clipFile, { force: true });
    });
    await attempt("close owned windows", async () => {
      for (const item of (await rpc("DesktopWindowRpc.listWindows")).filter(window => window.appId === APP_ID && owned.windows.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
    });
    await rm(readyFile, { force: true });
    if (owned.keyring) await attempt("remove the fixture keyring", async () => { await rpc("KeyringRpc.lockDatabase", { path: dbPath }).catch(() => {}); await rpc("KeyringRpc.removeDatabase", { path: dbPath }); });
    if (owned.dir) await attempt("delete the fixture directory", () => rm(fixtureDir, { recursive: true, force: true }));
    outcome.cleanedUp = problems.length === 0;
    if (problems.length) { outcome.cleanupProblems = problems; outcome.passed = false; outcome.clipboardRecoveryFile = clipFile; }
    process.exitCode = outcome.passed ? 0 : 1;
    // Qualification evidence only after a real, hash-proven clipboard write by a person and a fully verified cleanup.
    const proven = outcome.passed === true && outcome.cleanedUp === true && outcome.clipboardMatchesStoredPassword === true;
    process.stdout.write(`${JSON.stringify({ passed: outcome.passed, app: "wallet", mode: "human-copy", ...outcome, ...(proven ? { qualification: { cleanup: true, exactTarget: true, gates: ["semantic", "human-binding", "verification", "cleanup"], jobs: ["request-copy-credential"] } } : {}) })}\n`);
  }
}

/**
 * Human-assisted proof of the real Delete button (`bun wallet-live-contract.mjs <uid> human-delete`). The button opens a native
 * confirmation dialog that os-cfg ui cannot reach, so a person presses the trash icon on the credential labelled "Delete Me ..." and
 * confirms. The script then checks, through the keyring service, that exactly that credential is gone and the other one remains.
 * Only a synthetic keyring in a uniquely named /var/tmp folder is used; it is removed afterwards.
 */
async function humanDelete(uid) {
  const run = Date.now().toString(36);
  const fixtureDir = `/var/tmp/appmage-wallet-live-${run}`;
  const dbPath = `${fixtureDir}/fixture.db`;
  const readyFile = "/var/tmp/appmage-wallet-human-ready";
  const PASS = `synthetic-pass-${run}-${crypto.randomUUID()}`;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function cli(args) { const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 }); return JSON.parse(stdout); }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const problems = [];
  const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
  const owned = { windows: [], keyring: false, dir: false };
  let outcome = { passed: false };
  try {
    if ((await rpc("DesktopWindowRpc.listWindows")).some(item => item.appId === APP_ID)) { outcome = { passed: false, blocked: "WALLET_OPEN: the user already has a Wallet window" }; throw Object.assign(new Error("blocked"), { blocked: true }); }
    await mkdir(fixtureDir, { recursive: true, mode: 0o700 });
    owned.dir = true;
    if (process.getuid?.() === 0) await chown(fixtureDir, Number(uid), Number(uid));
    assert.equal((await rpc("KeyringRpc.createDatabase", { name: `Human Delete ${run}`, path: dbPath, passphrase: PASS }))?.success, true, "fixture keyring created");
    owned.keyring = true;
    await rpc("KeyringRpc.saveSecret", { path: dbPath, item: { id: `del-${run}`, label: `Delete Me ${run}`, secret: `synthetic-${crypto.randomUUID()}`, attributes: { username: "delete-user" } } });
    await rpc("KeyringRpc.saveSecret", { path: dbPath, item: { id: `keep-${run}`, label: `Keep Me ${run}`, secret: `synthetic-${crypto.randomUUID()}`, attributes: { username: "keep-user" } } });
    const instance = `wallet-human-delete-${crypto.randomUUID()}`;
    owned.windows.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: APP_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    for (const deadline = Date.now() + 60000; Date.now() < deadline && !target;) {
      const match = (await cli(["ui", "surfaces"])).find(item => item.appId === APP_ID && item.windowInstanceId === instance && item.readinessPhase === "ready");
      if (match) target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, match[key]])); else await sleep(150);
    }
    assert.ok(target, "owned Wallet window ready");
    semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", "wallet.database.select", "--value", JSON.stringify({ path: dbPath })]), target, "wallet.database.select");
    await presentOwnedWindow(rpc, instance);
    await writeFile(readyFile, `${instance}\n`, { mode: 0o644 });
    process.stdout.write(`HUMAN_ACTION_REQUIRED: in the Wallet window (instance ${instance}) press the trash icon on the card "Delete Me ${run}" and confirm Delete. Do NOT delete "Keep Me ${run}". Waiting up to 110 s.\n`);
    let gone = false;
    for (const deadline = Date.now() + 110000; Date.now() < deadline && !gone;) {
      const ids = (await rpc("KeyringRpc.getSecrets", { path: dbPath })).items.map(item => item.id);
      gone = !ids.includes(`del-${run}`);
      if (!gone) await sleep(1000);
    }
    const remaining = (await rpc("KeyringRpc.getSecrets", { path: dbPath })).items.map(item => item.id);
    outcome = { passed: gone && remaining.length === 1 && remaining[0] === `keep-${run}`, deleted: gone, keptTheOtherCredential: remaining.includes(`keep-${run}`), remainingCount: remaining.length };
  } catch (failure) {
    if (!failure.blocked) outcome = { passed: false, failure: String(failure.message).slice(0, 300) };
  } finally {
    await attempt("close owned windows", async () => {
      for (const item of (await rpc("DesktopWindowRpc.listWindows")).filter(window => window.appId === APP_ID && owned.windows.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
    });
    await rm(readyFile, { force: true });
    if (owned.keyring) await attempt("remove the fixture keyring", async () => { await rpc("KeyringRpc.lockDatabase", { path: dbPath }).catch(() => {}); await rpc("KeyringRpc.removeDatabase", { path: dbPath }); });
    if (owned.dir) await attempt("delete the fixture directory", () => rm(fixtureDir, { recursive: true, force: true }));
    outcome.cleanedUp = problems.length === 0;
    if (problems.length) { outcome.cleanupProblems = problems; outcome.passed = false; }
    process.exitCode = outcome.passed ? 0 : 1;
    const proven = outcome.passed === true && outcome.cleanedUp === true;
    process.stdout.write(`${JSON.stringify({ passed: outcome.passed, app: "wallet", mode: "human-delete", ...outcome, ...(proven ? { qualification: { cleanup: true, exactTarget: true, gates: ["human-binding", "verification", "cleanup"], jobs: ["delete-credential"] } } : {}) })}\n`);
  }
}

async function main() {
  const uid = process.argv[2];
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  const run = Date.now().toString(36);
  const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-wallet-live-"));
  const fixtureDir = `/var/tmp/appmage-wallet-live-${run}`;
  const dbPath = `${fixtureDir}/fixture.db`;
  const PASS = `synthetic-pass-${run}-${crypto.randomUUID()}`;   // used only for the synthetic keyring
  const SECRET_A = `synthetic-secret-a-${crypto.randomUUID()}`;
  const SECRET_B = `synthetic-secret-b-${crypto.randomUUID()}`;
  const outcomes = [];
  const covered = new Set();
  const owned = { windows: [], keyring: false, dir: false, extra: [] };
  const createdPath = `${fixtureDir}/created.db`;
  let baseline = null;
  let blocked = null;
  let failed = null;

  async function cli(args, { allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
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
  const noSecrets = (value, label) => {
    const text = JSON.stringify(value) ?? "";
    for (const marker of [PASS, SECRET_A, SECRET_B]) assert.ok(!text.includes(marker), `${label}: a passphrase or secret leaked`);
  };

  try {
    const start = startPreflight({ windows: (await listWindows()).filter(item => item.appId === APP_ID), controllers: (await surfaces()).filter(item => item.appId === APP_ID) });
    if (!start.safe) { blocked = start.problems; throw Object.assign(new Error(`blocked: ${start.problems.join("; ")}`), { code: "BLOCKED" }); }

    baseline = (await rpc("KeyringRpc.getDatabases")).map(item => item.path).sort();
    // Fixture keyring (setup through the service, not through the agent contract). createDatabase registers and unlocks it.
    await mkdir(fixtureDir, { recursive: true, mode: 0o700 });
    owned.dir = true;
    if (process.getuid?.() === 0) await chown(fixtureDir, Number(uid), Number(uid));   // the session service (not this script) writes the keyring
    const created = await rpc("KeyringRpc.createDatabase", { name: `Contract Fixture ${run}`, path: dbPath, passphrase: PASS });
    assert.equal(created?.success, true, `fixture keyring created: ${String(created?.error || "").slice(0, 120)}`);
    owned.keyring = true;
    await rpc("KeyringRpc.saveSecret", { path: dbPath, item: { id: `fx-a-${run}`, label: `Alpha ${run}`, secret: SECRET_A, attributes: { username: "alpha-user" } } });
    await rpc("KeyringRpc.saveSecret", { path: dbPath, item: { id: `fx-b-${run}`, label: `Bravo ${run}`, secret: SECRET_B, attributes: { username: "bravo-user" } } });

    const instance = `wallet-test-${crypto.randomUUID()}`;
    owned.windows.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: APP_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    const readyBy = Date.now() + 60000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === APP_ID && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned Wallet window");
      if (matches[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      else await sleep(100);
    }
    assert.ok(target, "Owned Wallet window must become operationally ready");
    outcomes.push({id:"exact-live-target",target});
    await rejects(cli(["ui","semantic",JSON.stringify({...target,generation:target.generation+999}),"command","app.state.read","--value",JSON.stringify({id:"wallet.state"})]),/STALE_TARGET|generation changed/iu,"wrong generation must not resolve");
    outcomes.push({id:"wrong-generation-refused"});
    async function command(id, value = {}) {
      const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
      const result = semanticResult(response, target, id);
      noSecrets(result.data, id);
      outcomes.push({ id, verified: result.verification });
      return result.data;
    }
    const read = async (id, input = {}) => (await command("app.state.read", { id, input })).value;
    const state = () => read("wallet.state");
    async function batch(label, steps) {
      const file = path.join(scratch, `${label}.json`);
      await writeFile(file, JSON.stringify({ steps }));
      const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
      assert.equal(result.generation,target.generation,"STALE_TARGET: human-event batch changed generation");
      assert.equal(result.ok, true, `batch ${label} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
      outcomes.push({ id: `human:${label}`, steps: result.results.length });
      return result.results.map(step => step.value);
    }
    async function diagnostic(label, code) {
      const file = path.join(scratch, `${label}.js`);
      await writeFile(file, code);
      const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
      if (!result?.results) return result;
      assert.equal(result.generation,target.generation,"STALE_TARGET: diagnostic changed generation");
      assert.equal(result.results[0]?.ok, true, `diagnostic ${label} failed`);
      return result.results[0].value;
    }
    const cardCount = () => diagnostic("cards", `return document.querySelectorAll(${JSON.stringify(CONTROLS.card)}).length;`);

    // ---- databases (semantic) -------------------------------------------------------------------------------------------------------
    const initial = await until(async () => { const current = await state(); return current.ready ? current : null; }, { timeout: 30000, message: "Wallet to load its databases" });
    assert.ok(initial.databases.some(item => item.path === dbPath), "the fixture keyring is listed");
    covered.add("list-databases");
    await command("wallet.database.select", { path: dbPath });
    const selected = await state();
    assert.equal(selected.active?.path, dbPath);
    assert.equal(selected.active.locked, false);
    assert.equal(selected.credentials.total, 2);
    covered.add("select-database");

    // ---- credentials (semantic, bounded, no secrets) --------------------------------------------------------------------------------
    const listed = await read("wallet.credentials");
    assert.equal(listed.total, 2);
    assert.deepEqual(listed.rows.map(row => row.id).sort(), [`fx-a-${run}`, `fx-b-${run}`]);
    covered.add("list-credentials");
    await command("wallet.search.set", { query: `alpha ${run}` });
    assert.equal((await state()).credentials.matching, 1);
    assert.equal(await cardCount(), 1, "the rendered grid shows only the matching card");
    covered.add("search-credentials");
    // human typing in the real search box is the same executor
    await batch("search-clear", [{ action: "type", selector: CONTROLS.search, value: "" }]);
    await until(async () => (await cardCount()) === 2, { message: "clearing the search to show both cards again" });
    await batch("search-nomatch", [{ action: "type", selector: CONTROLS.search, value: `no-such-${run}` }]);
    await until(async () => (await cardCount()) === 0 && (await diagnostic("empty", "return document.body.innerText.includes('No credentials found');")), { message: "the empty state" });
    await batch("search-clear-again", [{ action: "type", selector: CONTROLS.search, value: "" }]);
    await until(async () => (await cardCount()) === 2, { message: "cards to return after a no-match search (TASK-349)" });
    outcomes.push({ id: "task-349-cards-return-after-empty-search" });

    // ---- negative ---------------------------------------------------------------------------------------------------------------------
    await rejects(command("wallet.credential.delete", { id: `fx-a-${run}`, confirm: false }), /./u, "delete without confirmation");
    await rejects(command("wallet.credential.delete", { id: "does-not-exist", confirm: true }), /TARGET_NOT_FOUND|./u, "delete unknown id");
    await rejects(command("wallet.database.select", { path: "/nonexistent.db" }), /./u, "select unknown database");
    const defaultDb = initial.databases.find(item => item.isDefault);
    if (defaultDb) await rejects(command("wallet.database.remove", { path: defaultDb.path, confirm: true }), /./u, "removing the default keyring");
    await rejects(command("wallet.database.remove", { path: dbPath, confirm: false }), /./u, "remove without confirmation");
    assert.equal((await rpc("KeyringRpc.getSecrets", { path: dbPath })).items.length, 2, "nothing was deleted by the refused commands");
    outcomes.push({ id: "negative-refusals-leave-state-intact" });

    // ---- delete one synthetic credential (semantic; the native confirm dialog is a known automation gap) -----------------------------
    await command("wallet.credential.delete", { id: `fx-b-${run}`, confirm: true });
    const after = (await rpc("KeyringRpc.getSecrets", { path: dbPath })).items.map(item => item.id);
    assert.deepEqual(after, [`fx-a-${run}`], "exactly the requested credential was deleted");
    covered.add("delete-credential");

    // ---- reference remove / add (the file is kept) -----------------------------------------------------------------------------------
    await command("wallet.database.remove", { path: dbPath, confirm: true });
    assert.ok(!(await rpc("KeyringRpc.getDatabases")).some(item => item.path === dbPath), "the reference was removed");
    covered.add("remove-database-reference");
    await command("wallet.database.add", { name: `Contract Fixture ${run}`, path: dbPath, confirm: true });
    assert.ok((await rpc("KeyringRpc.getDatabases")).some(item => item.path === dbPath), "the reference was re-added");
    covered.add("add-database-reference");

    // ---- lock (real human click, then semantic) ---------------------------------------------------------------------------------------
    // The reference was re-registered (locked); unlock through the service (the passphrase is human-only in the UI), then click Lock.
    await rpc("KeyringRpc.unlockDatabase", { path: dbPath, passphrase: PASS });
    await command("wallet.database.select", { path: dbPath });
    assert.equal((await rpc("KeyringRpc.getDatabases")).find(item => item.path === dbPath)?.locked, false, "the fixture is unlocked before the human Lock click");
    await until(async () => (await diagnostic("lock-visible", `return Boolean(document.querySelector(${JSON.stringify(CONTROLS.lock)}));`)), { message: "the Lock button to render" });
    await batch("lock-click", [{ action: "wait", selector: CONTROLS.lock, retries: 16, retryDelayMs: 250 }, { action: "click", selector: CONTROLS.lock }]);
    await until(async () => (await rpc("KeyringRpc.getDatabases")).find(item => item.path === dbPath)?.locked === true, { message: "the service to report the keyring locked after the click" });
    assert.equal((await state()).active?.locked, true, "the window shows the keyring locked");
    outcomes.push({ id: "human-lock-click-locks-the-service-keyring" });
    covered.add("human-lock-click");
    // unlocking needs the passphrase and is human-only; the setup unlocks through the service, then the semantic lock is verified
    await rpc("KeyringRpc.unlockDatabase", { path: dbPath, passphrase: PASS });
    await command("wallet.database.select", { path: dbPath });
    await command("wallet.database.lock", { path: dbPath });
    assert.equal((await rpc("KeyringRpc.getDatabases")).find(item => item.path === dbPath)?.locked, true);
    covered.add("lock-database");
    await rejects(command("wallet.credentials"), /./u, "listing a locked database");

    // ---- trusted human-approval requests -------------------------------------------------------------------------------------------
    // The agent supplies only non-secret fields; the stand-in human (os-cfg ui type/click on the owned synthetic fixture) types the
    // secret in the real window. Opening the prompt and completing the operation are verified separately, and the service confirms.
    const requestState = async () => (await read("wallet.request")).request;
    const waitStatus = (status, message) => until(async () => {
      const current = await requestState();
      if (current && current.status !== status && ["failed", "timed-out", "cancelled", "completed"].includes(current.status)) throw new Error(`${message}: the request ended ${current.status} (${String(current.message).slice(0, 120)})`);
      return current?.status === status ? current : null;
    }, { timeout: 20000, interval: 300, message });
    // unlock
    const opened = await command("wallet.database.unlock.request", { path: dbPath });
    assert.equal(opened.status, "awaiting-human");
    const awaiting = await until(async () => { const current = await requestState(); return current?.promptOpen ? current : null; }, { message: "the unlock prompt to render" });
    assert.equal(awaiting.status, "awaiting-human", "opening the prompt is not completion");
    await batch("unlock-wrong", [{ action: "type", selector: CONTROLS.unlockInput, value: `wrong-${PASS}` }, { action: "click", selector: CONTROLS.unlockButton }]);
    await until(async () => (await requestState())?.attempts === 1, { message: "a wrong passphrase to count as an attempt" });
    assert.equal((await requestState()).status, "awaiting-human", "a wrong passphrase keeps waiting");
    assert.equal((await rpc("KeyringRpc.getDatabases")).find(item => item.path === dbPath)?.locked, true);
    await batch("unlock-right", [{ action: "type", selector: CONTROLS.unlockInput, value: PASS }, { action: "click", selector: CONTROLS.unlockButton }]);
    const unlocked = await waitStatus("completed", "the unlock request to complete");
    assert.equal(unlocked.confirmed, true);
    assert.equal((await rpc("KeyringRpc.getDatabases")).find(item => item.path === dbPath)?.locked, false);
    noSecrets(unlocked, "unlock request state");
    covered.add("request-unlock");
    covered.add("read-request-outcome");
    await rejects(command("wallet.database.unlock.request", { path: dbPath }), /./u, "unlock request for an unlocked keyring");
    // compose: add
    await command("wallet.database.select", { path: dbPath });
    await command("wallet.credential.compose.request", { label: `Gamma ${run}`, username: "gamma-user", url: "gamma.example" });
    await until(async () => (await requestState())?.promptOpen, { message: "the add dialog to render" });
    const prefill = await diagnostic("compose-prefill", `return { label: document.querySelector(${JSON.stringify(CONTROLS.secLabel)})?.value, user: document.querySelector(${JSON.stringify(CONTROLS.secUser)})?.value, secretEmpty: document.querySelector(${JSON.stringify(CONTROLS.secSecret)})?.value === "" };`);
    assert.deepEqual(prefill, { label: `Gamma ${run}`, user: "gamma-user", secretEmpty: true });
    await batch("compose-save", [{ action: "type", selector: CONTROLS.secSecret, value: SECRET_B }, { action: "click", selector: CONTROLS.dialogSave }]);
    const added = await waitStatus("completed", "the add request to complete");
    assert.equal(added.confirmed, true);
    noSecrets(added, "compose request state");
    const gamma = (await rpc("KeyringRpc.getSecrets", { path: dbPath })).items.find(item => item.label === `Gamma ${run}`);
    assert.ok(gamma && gamma.secret === SECRET_B, "the human-typed secret was stored by the service");
    // compose: edit (the label is prefilled, the stand-in human replaces the secret)
    await command("wallet.credential.compose.request", { id: gamma.id, label: `Gamma edited ${run}`, url: "http://127.0.0.1:9/gamma" });
    await until(async () => (await requestState())?.promptOpen, { message: "the edit dialog to render" });
    await batch("compose-edit-save", [{ action: "type", selector: CONTROLS.secSecret, value: SECRET_A }, { action: "click", selector: CONTROLS.dialogSave }]);
    await waitStatus("completed", "the edit request to complete");
    assert.equal((await rpc("KeyringRpc.getSecrets", { path: dbPath })).items.find(item => item.id === gamma.id)?.label, `Gamma edited ${run}`);
    covered.add("request-compose-credential");
    // approval requests: reveal, copy, open page. The agent never receives the value; the page records only a hash of what reached the
    // clipboard and the addresses passed to window.open (which is replaced by a recorder so no real page opens from this test).
    let copyRefused = null;
    const sha = value => createHash("sha256").update(value).digest("hex");
    await diagnostic("install-recorder", `
      window.__rec = { clip: [], opens: [] };
      const digest = async value => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(b => b.toString(16).padStart(2, '0')).join('');
      const original = navigator.clipboard.writeText.bind(navigator.clipboard);
      Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async value => { window.__rec.clip.push(await digest(value)); return original(value); } });
      window.open = href => { window.__rec.opens.push(String(href)); return null; };
      return true;`);
    const recorded = () => diagnostic("read-recorder", "return window.__rec;");
    const showsSecret = () => diagnostic("shows-secret", `return document.body.innerText.includes(${JSON.stringify(SECRET_A)});`);
    const approve = async (label, selector) => { await until(async () => (await requestState())?.promptOpen, { message: `${label} approval prompt` }); await batch(label, [{ action: "wait", selector, retries: 16, retryDelayMs: 250 }, { action: "click", selector }]); };
    assert.equal(await showsSecret(), false, "the password is not on screen before it is revealed");
    await command("wallet.credential.reveal.request", { id: gamma.id });
    assert.equal(await showsSecret(), false, "opening the approval prompt reveals nothing");
    assert.equal((await requestState()).status, "awaiting-human");
    await approve("reveal-approve", CONTROLS.approve);
    const revealed = await waitStatus("completed", "the reveal request to complete");
    assert.equal(revealed.confirmed, true);
    assert.equal(await showsSecret(), true, "after approval the user sees the password in the window");
    noSecrets(revealed, "reveal request state");
    covered.add("request-reveal-secret");
    await command("wallet.credential.copy.request", { id: gamma.id, field: "secret" });
    await approve("copy-approve", CONTROLS.approve);
    // The synthetic os-cfg click carries no browser user activation, so WebKit may refuse the clipboard write. The request must then
    // report failed with the platform's reason (never a fake success); the hash of what was handed to the clipboard is still compared.
    const settled = await until(async () => { const current = await requestState(); return ["completed", "failed"].includes(current?.status) ? current : null; }, { timeout: 20000, interval: 300, message: "the copy request to end" });
    noSecrets(settled, "copy request state");
    assert.deepEqual((await recorded()).clip, [sha(SECRET_A)], "exactly the stored password was handed to the clipboard (compared by hash)");
    if (settled.status === "completed") {
      await command("wallet.credential.copy.request", { id: gamma.id, field: "username" });
      await approve("copy-user-approve", CONTROLS.approve);
      await waitStatus("completed", "the username copy request to complete");
      assert.deepEqual((await recorded()).clip, [sha(SECRET_A), sha("gamma-user")]);
    } else {
      assert.match(settled.message, /not allowed|permission|denied/iu, "a refused clipboard write is reported with the platform reason");
      copyRefused = settled.message;
      outcomes.push({ id: "copy-refused-by-platform-reported-failed", reason: settled.message.slice(0, 120) });
    }
    await command("wallet.credential.copy.request", { id: gamma.id, field: "secret" });
    await approve("copy-deny", CONTROLS.deny);
    await waitStatus("cancelled", "the denied copy request to be cancelled");
    assert.equal((await recorded()).clip.length, copyRefused ? 1 : 2, "a denied request copies nothing");
    if (!copyRefused) covered.add("request-copy-credential");   // claimed only when the clipboard write really succeeded
    await command("wallet.credential.open-url.request", { id: gamma.id });
    await approve("open-deny", CONTROLS.deny);
    await waitStatus("cancelled", "the denied open request to be cancelled");
    assert.deepEqual((await recorded()).opens, [], "a denied request opens nothing");
    await command("wallet.credential.open-url.request", { id: gamma.id });
    await approve("open-approve", CONTROLS.approve);
    await waitStatus("completed", "the open request to complete");
    assert.deepEqual((await recorded()).opens, ["http://127.0.0.1:9/gamma"]);
    covered.add("request-open-credential-url");

    // TASK-359: an approval is bound to the keyring it was shown for. Locking while the prompt is open must make Allow fail with no action.
    await command("wallet.credential.reveal.request", { id: gamma.id });
    await until(async () => (await requestState())?.promptOpen, { message: "the reveal approval prompt before the lock" });
    await diagnostic("hide-before-lock", `window.__rec.clip.length = 0; return true;`);
    await rpc("KeyringRpc.lockDatabase", { path: dbPath });
    await approve("lock-during-prompt-allow", CONTROLS.approve);
    const bound = await until(async () => { const current = await requestState(); return ["failed", "completed", "cancelled"].includes(current?.status) ? current : null; }, { timeout: 20000, interval: 300, message: "the approval bound to a locked keyring to end" });
    assert.equal(bound.status, "failed", "Allow after the keyring was locked must fail");
    assert.match(String(bound.message), /changed|locked/u);
    assert.equal((await recorded()).clip.length, 0, "no clipboard action ran");
    outcomes.push({ id: "approval-bound-to-original-keyring-lock-during-prompt-fails-without-action" });
    await rpc("KeyringRpc.unlockDatabase", { path: dbPath, passphrase: PASS });
    await command("wallet.database.select", { path: dbPath });

    // create: cancel, then complete
    await command("wallet.database.create.request", { name: `Created ${run}`, path: createdPath });
    await until(async () => (await requestState())?.promptOpen, { message: "the create dialog to render" });
    const createPrefill = await diagnostic("create-prefill", `return { name: document.querySelector(${JSON.stringify(CONTROLS.dbName)})?.value, path: document.querySelector(${JSON.stringify(CONTROLS.dbPath)})?.value };`);
    assert.deepEqual(createPrefill, { name: `Created ${run}`, path: createdPath });
    await batch("create-cancel", [{ action: "click", selector: CONTROLS.dialogCancel }]);
    await waitStatus("cancelled", "the create request to be cancelled");
    assert.ok(!(await rpc("KeyringRpc.getDatabases")).some(item => item.path === createdPath), "a cancelled request creates nothing");
    await command("wallet.database.create.request", { name: `Created ${run}`, path: createdPath });
    owned.extra.push(createdPath);
    await until(async () => (await requestState())?.promptOpen, { message: "the create dialog to render again" });
    await batch("create-save", [{ action: "type", selector: CONTROLS.dbPass, value: PASS }, { action: "type", selector: CONTROLS.dbConfirm, value: PASS }, { action: "click", selector: CONTROLS.dialogSave }]);
    const made = await waitStatus("completed", "the create request to complete");
    assert.equal(made.confirmed, true);
    assert.equal((await rpc("KeyringRpc.getDatabases")).find(item => item.path === createdPath)?.locked, false);
    covered.add("request-create-database");

    // ---- closing -----------------------------------------------------------------------------------------------------------------------
    const stale = target;
    const win = (await listWindows()).find(item => item.appId === APP_ID && item.windowInstanceId === instance);
    assert.ok(win, "the owned Wallet window is listed");
    await rpc("DesktopWindowRpc.performAction", { id: win.id, action: "close" });
    await until(async () => !(await surfaces()).some(item => item.controllerInstanceId === stale.controllerInstanceId), { timeout: 10000, message: "the Wallet controller to disappear" });
    await rejects(cli(["ui", "semantic", JSON.stringify(stale), "command", "app.state.read", "--value", JSON.stringify({ id: "wallet.state", input: {} })]), /./u, "a closed window's controller must not answer");
    outcomes.push({ id: "closed-window-controller-gone-and-stale-target-rejected" });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: String(failure.message).replaceAll(PASS, "[passphrase]").replaceAll(SECRET_A, "[secret]").replaceAll(SECRET_B, "[secret]"), code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    await attempt("close owned windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === APP_ID && owned.windows.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === APP_ID && owned.windows.includes(item.windowInstanceId)), { timeout: 10000, message: "owned Wallet windows to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === APP_ID && owned.windows.includes(item.windowInstanceId)), { timeout: 10000, message: "the owned Wallet controller to disconnect" });
    });
    for (const extra of owned.extra) {
      await attempt("remove the created keyring reference", async () => {
        if ((await rpc("KeyringRpc.getDatabases")).some(item => item.path === extra)) { await rpc("KeyringRpc.lockDatabase", { path: extra }).catch(() => {}); await rpc("KeyringRpc.removeDatabase", { path: extra }); }
      });
    }
    if (owned.keyring) {
      await attempt("lock and remove the fixture keyring reference", async () => {
        if ((await rpc("KeyringRpc.getDatabases")).some(item => item.path === dbPath)) {
          await rpc("KeyringRpc.lockDatabase", { path: dbPath }).catch(() => {});
          await rpc("KeyringRpc.removeDatabase", { path: dbPath });
        }
      });
    }
    if (owned.dir) await attempt("delete the fixture directory", () => rm(fixtureDir, { recursive: true, force: true }));
    if (baseline) {
      await attempt("compare the registered keyrings with the baseline", async () => {
        assert.deepEqual((await rpc("KeyringRpc.getDatabases")).map(item => item.path).sort(), baseline, "registered keyrings not restored exactly");
      });
    }
    await attempt("remove scratch directory", () => rm(scratch, { recursive: true, force: true }));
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
      process.stdout.write(`${JSON.stringify({ passed: true, app: "wallet", outcomes, qualification: { cleanup: true, exactTarget: true, gates: [...GATES], jobs: JOBS.filter(job => covered.has(job)) } })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { if (process.argv[3] === "human-copy") await humanCopy(process.argv[2]); else if (process.argv[3] === "human-delete") await humanDelete(process.argv[2]); else await main(); }
