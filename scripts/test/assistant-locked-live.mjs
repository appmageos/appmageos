// Live check, inside the machine as root: the Assistant doesn't listen while the screen is locked.
//   node assistant-locked-live.mjs <uid> [seconds to wait for a person to unlock]
// It locks the real screen and never types a password: a person unlocks it, or that part says "not run". Nothing is
// asked of the Assistant; without an account it may say aloud that voice needs one. The wake word's switch is put
// back, also after a failure.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const exec = promisify(execFile);
const uid = process.argv[2], waitForPerson = Number(process.argv[3] || 0);
assert.match(uid || "", /^[1-9]\d*$/u);
const user = (await exec("getent", ["passwd", uid])).stdout.split(":")[0];
const asPerson = (...command) => exec("runuser", ["-u", user, "--", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`, ...command], { timeout: 20_000, maxBuffer: 32 * 1024 * 1024 });
const rpc = async (method, params = {}) => JSON.parse((await exec("os-cfg", ["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url"), "--uid", uid], { timeout: 30_000 })).stdout);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, check, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(200)) if (await check()) return true;
  throw new Error(`Not within ${ms / 1000} s: ${what}`);
}
/** The Assistant's open microphones, as PipeWire names them. */
const microphones = async () => JSON.parse((await asPerson("pw-dump")).stdout)
  .map((node) => String(node.info?.props?.["node.name"] || "")).filter((name) => /^appmage-(?:wakeword|assistant-voice|avatar-voice)-capture$/u.test(name));
const locked = async () => (await asPerson("systemctl", "--user", "is-active", "os-shell-lock.service").catch((error) => error)).stdout.trim() === "active";

const results = [];
const note = (name, result) => { results.push([name, result]); process.stdout.write(`${result.padEnd(8)} ${name}\n`); };
assert.equal(await locked(), false, "The screen is locked already");
const before = (await rpc("WakeWordRpc.getState")).config.enabled === true;
let failed = null;
try {
  await rpc("WakeWordRpc.setEnabled", { enabled: true });
  await until("the wake word listens", async () => (await microphones()).includes("appmage-wakeword-capture"), 30_000);
  note("unlocked: the wake word listens", "passed");

  await rpc("RealtimeAiRpc.openVoiceCard", { action: "open", source: "shortcut" });
  const talking = await until("a conversation", async () => (await rpc("RealtimeAiRpc.getVoiceSessionStatus")).active, 12_000).catch(() => false);

  await asPerson("systemctl", "--user", "start", "os-shell-lock.service");
  const lockedAt = Date.now();
  await until("no microphone is open", async () => (await microphones()).length === 0, 5_000);
  note(`locked: every microphone of the Assistant is closed (seen after ${Date.now() - lockedAt} ms)`, "passed");
  if (talking) {
    assert.equal((await rpc("RealtimeAiRpc.getVoiceSessionStatus")).active, false);
    note("locked: the conversation is over", "passed");
  } else note("locked: the conversation is over (none could be started: voice needs an account)", "not run");
  assert.equal((await rpc("WakeWordRpc.simulateWakeDetection")).result.reason, "SESSION_LOCKED");
  await rpc("RealtimeAiRpc.startVoiceSession", { source: "magelink" }).then((answer) => assert.equal(answer.reason, "SESSION_LOCKED"));
  await assert.rejects(rpc("RealtimeAiRpc.openVoiceCard", { action: "open", source: "shortcut" }));
  await pause(5_000);
  assert.deepEqual(await microphones(), []);
  note("locked: wake word, start and pill are refused, and 5 s later still nothing listens", "passed");

  if (waitForPerson > 0 && await until("unlocked", async () => !(await locked()), waitForPerson * 1000).catch(() => false)) {
    await until("the wake word listens again", async () => (await microphones()).includes("appmage-wakeword-capture"), 30_000);
    note("unlocked again: the wake word listens", "passed");
  } else note("unlocked again: the wake word listens (a person unlocks)", "not run");
} catch (error) {
  failed = error;
  note(error.message, "FAILED");
} finally {
  await rpc("WakeWordRpc.setEnabled", { enabled: before });
  await rpc("RealtimeAiRpc.openVoiceCard", { action: "close" }).catch(() => {});
}
process.exitCode = failed ? 1 : 0;
