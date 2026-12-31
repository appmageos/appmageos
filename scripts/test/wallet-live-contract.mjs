// Installed live qualification for Wallet. Invoked by `just test-wallet-live <instance> <uid>`, never inline JS.
//
//   * Refuses to run (blocked, never passed) if the user already has a Wallet window or controller.
//   * Never touches the default keyring or any user credential. It creates ONE synthetic keyring under /var/tmp with its own
//     synthetic passphrase, two synthetic credentials, and removes the keyring reference and files on exit.
//   * Owns one fresh Wallet window locked to an exact controllerInstanceId + generation.
//   * Secrets and passphrases must never appear in any command result, state, error or evidence: the script asserts the markers absent.
//   * Wallet's window is sealed: raw UI steps (eval, selectors) are refused there. So this script gives commands only, and what belongs
//     to a person's hands runs as `person` (made-up entries, a person presses and types) or `human-copy`/`human-delete`.
//   * The made-up passphrase is new in every run and goes to the service over stdin, never as an argument. For `person` it waits in a
//     file that only root can read; the output names the file, never what is in it. The file and the keyring go at the end.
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
import { asPerson, handsOf } from "./real-hands.mjs";

const exec = promisify(execFile);
const APP_ID = "org.appmage.Wallet";
/** `input` goes over stdin: what is an argument can be read in the list of running programs. */
/** What a run prints never holds one of its made-up passphrases or passwords, also when a failing program repeats it. */
export const cleaner = (...secrets) => text => secrets.reduce((said, secret) => said.replaceAll(secret, "[made-up secret]"), String(text));

function osCfg(args, uid, input) {
  const running = exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
  running.child.stdin.end(input ?? "");
  return running;
}
export const JOBS = Object.freeze(["list-databases", "select-database", "lock-database", "search-credentials", "list-credentials", "delete-credential", "add-database-reference", "remove-database-reference", "request-unlock", "request-create-database", "request-compose-credential", "read-request-outcome", "request-reveal-secret", "request-copy-credential", "request-open-credential-url", "request-import"]);
export const GATES = Object.freeze(["semantic", "verification", "negative", "lifecycle", "cleanup"]);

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
  const clean = cleaner(PASS, SECRET);
  const owned = { windows: [], keyring: false, dir: false, clip: null };
  const sha = value => createHash("sha256").update(value).digest("hex");
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const user = (await exec("id", ["-nu", uid])).stdout.trim();
  const wl = async (tool, args = [], { input, binary = false } = {}) => {
    // wl-copy stays behind to serve the clipboard and would keep our output open: it gets none.
    const quiet = tool === "wl-copy" ? ["sh", "-c", 'exec "$@" >/dev/null 2>&1', "sh"] : [];
    const child = exec("runuser", ["-u", user, "--", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "WAYLAND_DISPLAY=wayland-1", ...quiet, tool, ...args], { encoding: binary ? "buffer" : "utf8", timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
    if (input !== undefined) child.child.stdin.end(input);
    return (await child).stdout;
  };
  const cli = async (args, { input } = {}) => JSON.parse((await osCfg(args, uid, input)).stdout);
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-stdin"], { input: JSON.stringify(params) });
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
    // The login password is this account's own: only the person, or `just instance wallet-prompt` with the stored one, answers that.
    const allow = () => handsOf(uid).do([{ key: "Tab" }, { wait: 0.2 }, { key: "Enter" }]);   // the question starts on Deny
    process.stderr.write(`WALLET PASSWORD MAY BE GIVEN: Human Copy ${run}\n`);   // answered from the host, see scripts/just/live-password.sh
    await asPerson(`click "Allow" in the Wallet approval prompt (window "Wallet", instance ${instance}), then type your login password. Waiting up to 110 s.`, allow);
    let final = null;
    for (const deadline = Date.now() + 110000; Date.now() < deadline;) {
      const current = await requestState();
      if (current && ["completed", "failed", "cancelled", "timed-out"].includes(current.status)) { final = current; break; }
      await sleep(1000);
    }
    assert.ok(final, "the person did not answer within 110 s");
    // 4. independent proof: what is on the real clipboard, compared by hash (never printed)
    const onClipboard = final.status === "completed" ? sha(await wl("wl-paste", ["--no-newline"], { binary: true })) : null;
    outcome = { passed: final.status === "completed" && onClipboard === sha(SECRET), requestStatus: final.status, requestMessage: clean(final.message).slice(0, 120), clipboardMatchesStoredPassword: onClipboard === sha(SECRET) };
    // 5. the login password holds for two minutes in this window: Allow is enough to show the password now
    if (outcome.passed) {
      await command("wallet.credential.reveal.request", { id: `hc-${run}` });
      for (const deadline = Date.now() + 15000; Date.now() < deadline && !(await requestState())?.promptOpen;) await sleep(250);
      await asPerson('press "Allow" once more. No password is asked now; the made-up password appears on its card. Waiting up to 60 s.', allow);
      let last = null;
      for (const deadline = Date.now() + 60000; Date.now() < deadline;) { last = await requestState(); if (last?.status !== "awaiting-human" && last?.status !== "confirming") break; await sleep(250); }
      outcome.revealStatus = last?.status;
      outcome.passwordShown = last?.status === "completed";
      outcome.passed = outcome.passwordShown;
    }
  } catch (failure) {
    if (!failure.blocked) outcome = { passed: false, failure: clean(failure.message).slice(0, 300) };
  } finally {
    // 6. restore the user's clipboard byte-for-byte and verify, whatever happened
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
    if (problems.length) { outcome.cleanupProblems = problems.map(clean); outcome.passed = false; outcome.clipboardRecoveryFile = clipFile; }
    process.exitCode = outcome.passed ? 0 : 1;
    // Qualification evidence only after a real, hash-proven clipboard write by a person and a fully verified cleanup.
    const proven = outcome.passed === true && outcome.cleanedUp === true && outcome.clipboardMatchesStoredPassword === true;
    process.stdout.write(`${JSON.stringify({ passed: outcome.passed, app: "wallet", mode: "human-copy", ...outcome, ...(proven ? { qualification: { cleanup: true, exactTarget: true, gates: ["semantic", "human-binding", "verification", "cleanup"], jobs: ["request-copy-credential", "request-reveal-secret"] } } : {}) })}\n`);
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
  const SECRETS = [0, 1].map(() => `synthetic-${crypto.randomUUID()}`);
  const clean = cleaner(PASS, ...SECRETS);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const cli = async (args, { input } = {}) => JSON.parse((await osCfg(args, uid, input)).stdout);
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-stdin"], { input: JSON.stringify(params) });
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
    await rpc("KeyringRpc.saveSecret", { path: dbPath, item: { id: `del-${run}`, label: `Delete Me ${run}`, secret: SECRETS[0], attributes: { username: "delete-user" } } });
    await rpc("KeyringRpc.saveSecret", { path: dbPath, item: { id: `keep-${run}`, label: `Keep Me ${run}`, secret: SECRETS[1], attributes: { username: "keep-user" } } });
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
    // The window is sealed and an entry has no key of its own, so only a person's mouse finds this button.
    await asPerson(`in the Wallet window (instance ${instance}) press the trash icon on the card "Delete Me ${run}" and confirm Delete. Do NOT delete "Keep Me ${run}". Waiting up to 110 s.`);
    let gone = false;
    for (const deadline = Date.now() + 110000; Date.now() < deadline && !gone;) {
      const ids = (await rpc("KeyringRpc.getSecrets", { path: dbPath })).items.map(item => item.id);
      gone = !ids.includes(`del-${run}`);
      if (!gone) await sleep(1000);
    }
    const remaining = (await rpc("KeyringRpc.getSecrets", { path: dbPath })).items.map(item => item.id);
    outcome = { passed: gone && remaining.length === 1 && remaining[0] === `keep-${run}`, deleted: gone, keptTheOtherCredential: remaining.includes(`keep-${run}`), remainingCount: remaining.length };
  } catch (failure) {
    if (!failure.blocked) outcome = { passed: false, failure: clean(failure.message).slice(0, 300) };
  } finally {
    await attempt("close owned windows", async () => {
      for (const item of (await rpc("DesktopWindowRpc.listWindows")).filter(window => window.appId === APP_ID && owned.windows.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
    });
    await rm(readyFile, { force: true });
    if (owned.keyring) await attempt("remove the fixture keyring", async () => { await rpc("KeyringRpc.lockDatabase", { path: dbPath }).catch(() => {}); await rpc("KeyringRpc.removeDatabase", { path: dbPath }); });
    if (owned.dir) await attempt("delete the fixture directory", () => rm(fixtureDir, { recursive: true, force: true }));
    outcome.cleanedUp = problems.length === 0;
    if (problems.length) { outcome.cleanupProblems = problems.map(clean); outcome.passed = false; }
    process.exitCode = outcome.passed ? 0 : 1;
    const proven = outcome.passed === true && outcome.cleanedUp === true;
    process.stdout.write(`${JSON.stringify({ passed: outcome.passed, app: "wallet", mode: "human-delete", ...outcome, ...(proven ? { qualification: { cleanup: true, exactTarget: true, gates: ["human-binding", "verification", "cleanup"], jobs: ["delete-credential"] } } : {}) })}\n`);
  }
}

async function main(person = false) {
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

  async function cli(args, { input } = {}) {
    try {
      return JSON.parse((await osCfg(args, uid, input)).stdout);
    } catch (cause) {
      let parsed;
      try { parsed = JSON.parse(cause.stdout); } catch { /* not JSON */ }
      const step = parsed?.results?.find(item => item.ok === false);
      const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
      error.code = step?.code || parsed?.code;
      throw error;
    }
  }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-stdin"], { input: JSON.stringify(params) });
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
  const clean = cleaner(PASS, SECRET_A, SECRET_B);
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
    const requestState = async () => (await read("wallet.request")).request;
    const waitStatus = (status, message, timeout = 20000) => until(async () => {
      const current = await requestState();
      if (current && current.status !== status && ["failed", "timed-out", "cancelled", "completed"].includes(current.status)) throw new Error(`${message}: the request ended ${current.status} (${String(current.message).slice(0, 120)})`);
      return current?.status === status ? current : null;
    }, { timeout, interval: 300, message });
    const prompted = message => until(async () => { const current = await requestState(); return current?.promptOpen ? current : null; }, { message });
    const items = async () => (await rpc("KeyringRpc.getSecrets", { path: dbPath })).items;
    const isLocked = async file => (await rpc("KeyringRpc.getDatabases")).find(item => item.path === file)?.locked;
    const hand = handsOf(uid);
    // Wallet's window is sealed: no script reads where a button is. Its dialogs are used with the keyboard alone, as docs/usage.md describes.
    const keys = (...steps) => hand.do(steps.flatMap(step => [typeof step === "string" ? { key: step } : step, { wait: 0.2 }]));
    /** Something to type, in a file for root; the folder goes at the end. */
    const toType = async (name, text) => { await writeFile(path.join(scratch, name), text, { mode: 0o600 }); return path.join(scratch, name); };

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
    covered.add("search-credentials");
    await command("wallet.search.set", { query: `no-such-${run}` });
    assert.equal((await state()).credentials.matching, 0);
    await command("wallet.search.set", { query: "" });
    assert.equal((await state()).credentials.matching, 2, "the entries return after a search that found nothing");

    // ---- negative ---------------------------------------------------------------------------------------------------------------------
    await rejects(command("wallet.credential.delete", { id: `fx-a-${run}`, confirm: false }), /confirm:true/u, "delete without confirmation");
    await rejects(command("wallet.credential.delete", { id: "does-not-exist", confirm: true }), /TARGET_NOT_FOUND/u, "delete unknown id");
    await rejects(command("wallet.database.select", { path: "/nonexistent.db" }), /TARGET_NOT_FOUND/u, "select unknown database");
    const defaultDb = initial.databases.find(item => item.isDefault);
    owned.default = defaultDb || null;
    await rejects(command("wallet.database.remove", { path: dbPath, confirm: false }), /confirm:true/u, "remove without confirmation");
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

    // ---- lock (the reference was registered again, so it is locked; unlocking is a person's, the setup does it through the service)
    await rpc("KeyringRpc.unlockDatabase", { path: dbPath, passphrase: PASS });
    await command("wallet.database.select", { path: dbPath });
    await command("wallet.database.lock", { path: dbPath });
    assert.equal((await rpc("KeyringRpc.getDatabases")).find(item => item.path === dbPath)?.locked, true);
    covered.add("lock-database");
    await rejects(read("wallet.credentials"), /locked/iu, "listing a locked database");
    assert.equal((await state()).credentials, null, "a locked keyring shows no entries, not even their number");

    // ---- requests to the person: opening the question is not completion, and nothing happens without an answer --------------------
    if (person) {
      await rpc("KeyringRpc.unlockDatabase", { path: dbPath, passphrase: PASS });
      await command("wallet.database.select", { path: dbPath });
      await rejects(command("wallet.database.unlock.request", { path: dbPath }), /./u, "unlock request for an unlocked keyring");
      await withPerson();
    } else {
      const opened = await command("wallet.database.unlock.request", { path: dbPath });
      assert.equal(opened.status, "awaiting-human");
      assert.equal((await prompted("the unlock prompt to render")).status, "awaiting-human");
      assert.equal(await isLocked(dbPath), true, "asking unlocks nothing");
      await rejects(command("wallet.import.request"), /./u, "a second question while one waits");
    }
    covered.add("read-request-outcome");

    async function withPerson() {
      const owner = (await exec("id", ["-nu", uid])).stdout.trim();
      const clipboard = async () => createHash("sha256").update((await exec("runuser", ["-u", owner, "--", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "WAYLAND_DISPLAY=wayland-1", "wl-paste", "--no-newline"], { encoding: "buffer", timeout: 15000 }).catch(() => ({ stdout: "" }))).stdout).digest("hex");
      const browsers = async () => (await listWindows()).filter(item => item.appId === "org.appmage.Browser");
      const asked = async (id, input, text, act) => { await command(id, input); await prompted(id); await asPerson(text, act); };
      const allow = () => keys("Tab", "Enter"), deny = () => keys("Enter"), cancel = () => keys("Escape");   // a question starts on Deny
      const unlockWith = passphrase => keys("Control+a", { text: passphrase }, "Enter");
      const answered = (status, message) => waitStatus(status, message, 115000);
      const [wrong, right, first, second] = [await toType("wrong", `wrong-${PASS}`), await toType("right", PASS), await toType("first", SECRET_B), await toType("second", SECRET_A)];
      await presentOwnedWindow(rpc, instance);
      const before = await clipboard();

      await asPerson('press "Unlocked: Lock now" at the top.', () => command("wallet.database.lock", { path: dbPath }));
      await until(async () => await isLocked(dbPath) === true, { timeout: 115000, message: "the keyring to be locked by hand" });
      await asked("wallet.database.unlock.request", { path: dbPath }, `type the wrong passphrase from ${wrong} and press Unlock.`, () => unlockWith(`wrong-${PASS}`));
      await until(async () => (await requestState())?.attempts === 1, { timeout: 60000, message: "a wrong passphrase to count as an attempt" });
      assert.deepEqual([(await requestState()).status, await isLocked(dbPath)], ["awaiting-human", true]);
      await asPerson(`type the right one from ${right} and press Unlock.`, () => unlockWith(PASS));
      const unlocked = await answered("completed", "the unlock request to complete");
      assert.equal(unlocked.confirmed, true); noSecrets(unlocked, "unlock request state");
      assert.equal(await isLocked(dbPath), false); covered.add("request-unlock");

      await command("wallet.database.select", { path: dbPath });
      await asked("wallet.credential.compose.request", { label: `Gamma ${run}`, username: "gamma-user", url: "gamma.example" }, `name and user name are filled in, the password is empty. Type the one from ${first} and press Save.`, () => keys("Tab", "Tab", { text: SECRET_B }, "Enter"));
      noSecrets(await answered("completed", "the add request to complete"), "compose request state");
      const gamma = (await items()).find(item => item.label === `Gamma ${run}`);
      assert.ok(gamma?.hasSecret === true && !("secret" in gamma), "the typed secret was stored, and a listing never carries it");
      await asked("wallet.credential.compose.request", { id: gamma.id, label: `Gamma edited ${run}`, url: "http://127.0.0.1:9/gamma" }, `replace the password by the one from ${second} and press Save.`, () => keys("Tab", "Tab", { text: SECRET_A }, "Enter"));
      await answered("completed", "the edit request to complete");
      assert.equal((await items()).find(item => item.id === gamma.id)?.label, `Gamma edited ${run}`); covered.add("request-compose-credential");

      for (const [name, input] of [["reveal", {}], ["copy", { field: "secret" }]]) {
        await asked(`wallet.credential.${name}.request`, { id: gamma.id, ...input }, `(${name}) press Allow. Your login password is asked for and nothing is shown yet: press Cancel.`, () => keys("Tab", "Enter", { wait: 1.5 }, "Escape"));
        noSecrets(await answered("cancelled", `${name} left at the login password`), `${name} request state`);
      }
      await asked("wallet.credential.copy.request", { id: gamma.id, field: "secret" }, "(copy) press Deny.", deny);
      await answered("cancelled", "the denied copy request to be cancelled");
      assert.equal(await clipboard(), before, "nothing reached the clipboard");

      const pages = new Set((await browsers()).map(item => item.id));
      await asked("wallet.credential.open-url.request", { id: gamma.id }, "(open page) press Deny.", deny);
      await answered("cancelled", "the denied open request to be cancelled");
      assert.equal((await browsers()).filter(item => !pages.has(item.id)).length, 0, "a denied request opens nothing");
      await asked("wallet.credential.open-url.request", { id: gamma.id }, "(open page) press Allow. A Browser window opens on an address that nobody answers; leave it.", allow);
      await answered("completed", "the open request to complete");
      const page = await until(async () => { return (await browsers()).find(item => !pages.has(item.id)); // never a window that was open before
      }, { timeout: 30000, message: "the Browser to open the page" });
      await rpc("DesktopWindowRpc.performAction", { id: page.id, action: "close" }); covered.add("request-open-credential-url");
      await presentOwnedWindow(rpc, instance);

      // An approval belongs to the keyring it was shown for: locked meanwhile, Allow must fail and do nothing.
      await command("wallet.credential.reveal.request", { id: gamma.id }); await prompted("the reveal question before the lock");
      await rpc("KeyringRpc.lockDatabase", { path: dbPath });
      await asPerson("(reveal) press Allow. It must fail, because the keyring was locked meanwhile.", allow);
      assert.match(String((await answered("failed", "the approval of a locked keyring to end")).message), /changed|locked/u);
      await rpc("KeyringRpc.unlockDatabase", { path: dbPath, passphrase: PASS });
      await command("wallet.database.select", { path: dbPath });

      await asked("wallet.import.request", {}, "close the import window without choosing a file.", cancel);
      await answered("cancelled", "the import request to be cancelled");
      // In the person's own folder, behind every other name there: the file window belongs to Wallet's sealed window, so a script
      // can't see it and goes to the end of its list by keyboard. "Imported 2" proves that it was this file.
      const exported = path.join((await exec("getent", ["passwd", uid])).stdout.split(":")[5], `zzz-${run}.csv`);
      owned.csv = exported;
      await writeFile(exported, `name,url,username,password\nDelta ${run},https://delta.example/login,delta-user,${SECRET_B}\nEcho ${run},https://echo.example/,echo-user,${SECRET_A}\n`, { mode: 0o600 });
      if (process.getuid?.() === 0) await chown(exported, Number(uid), Number(uid));
      await asked("wallet.import.request", {}, `choose the file ${exported} and import its two entries.`, async () => {
        await keys("Tab", "Enter");
        await keys({ wait: 2 }, "Shift+Tab", ...Array(40).fill("Down"), "Enter");
        await keys({ wait: 2 }, "Tab", "Enter");   // the import is on Cancel; next to it is Import
      });
      const imported = await waitStatus("completed", "the import request to complete", 400000);   // finding a file by hand takes longer
      assert.match(imported.message, /Imported 2,/u); noSecrets(imported, "import request state");
      assert.equal((await items()).filter(item => [`Delta ${run}`, `Echo ${run}`].includes(item.label)).length, 2, "both logins are in the keyring"); covered.add("request-import");
      // The result stays on screen, with the advice to delete the file, until the person closes it.
      await asPerson("read the result of the import and press Done.", () => keys("Enter"));
      await until(async () => !(await state()).dialogOpen, { timeout: 115000, message: "the result of the import to be closed" });

      await asked("wallet.database.create.request", { name: `Created ${run}`, path: createdPath }, "name and place are filled in. Press Cancel.", cancel);
      await answered("cancelled", "the create request to be cancelled");
      assert.equal(await isLocked(createdPath), undefined, "a cancelled request creates nothing");
      owned.extra.push(createdPath);
      await asked("wallet.database.create.request", { name: `Created ${run}`, path: createdPath }, `type the passphrase from ${right} in both fields and press Create.`, () => keys("Tab", "Tab", "Tab", { text: PASS }, "Tab", { text: PASS }, "Enter"));
      assert.equal((await answered("completed", "the create request to complete")).confirmed, true);
      assert.equal(await isLocked(createdPath), false); covered.add("request-create-database");
    }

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
    outcomes.push({ id: "failure", message: clean(failure.message), code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    // Nothing here touches the real default keyring; it is only looked at. Adding it again would keep it from ever
    // being the default again, so a missing one is only reported: the service makes it anew at its next start.
    if (owned.default) await attempt("the default keyring is still in the list", async () => {
      if (!(await rpc("KeyringRpc.getDatabases")).some(item => item.path === owned.default.path && item.isDefault)) throw new Error("it is MISSING; its file is untouched. Restart this account's session server, it then puts it back");
    });
    await attempt("close owned windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === APP_ID && owned.windows.includes(window.windowInstanceId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
      await until(async () => !(await listWindows()).some(item => item.appId === APP_ID && owned.windows.includes(item.windowInstanceId)), { timeout: 10000, message: "owned Wallet windows to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === APP_ID && owned.windows.includes(item.windowInstanceId)), { timeout: 10000, message: "the owned Wallet controller to disconnect" });
    });
    if (owned.csv) await attempt("delete the file of the import", () => rm(owned.csv, { force: true }));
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
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems.map(clean), failure: failed ? clean(failed.message) : null })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: clean(failed.message).slice(0, 400), code: failed.code, lastOutcomes: outcomes.slice(-3).map(item => item.id), cleanedUp: true })}\n`);
    } else {
      process.stdout.write(`${JSON.stringify({ passed: true, app: "wallet", ...(person ? { mode: "person" } : {}), outcomes, qualification: { cleanup: true, exactTarget: true, gates: person ? ["human-binding", ...GATES] : [...GATES], jobs: JOBS.filter(job => covered.has(job)) } })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { if (process.argv[3] === "human-copy") await humanCopy(process.argv[2]); else if (process.argv[3] === "human-delete") await humanDelete(process.argv[2]); else await main(process.argv[3] === "person"); }
