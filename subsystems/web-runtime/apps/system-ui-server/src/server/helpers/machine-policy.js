// The machine policy: what a machine's config profile turned off (cloud-try-compute-pool.md §9.2,
// §14.4, AC 1.13). Written by root at provisioning (services/provisioning/MachineProvisioning.js) into
// a root-owned file every user can read and none can change; read here, cached by mtime. No file, or
// a switch that isn't listed, means allowed: only an explicit `false` turns something off. A policy that
// can't be read (closed folder or file, damaged) turns off every switch it could hold, until it can be read.
//
//   features  what the machine may do (mail, calls, chat linking, sync, subsystems, ...)
//   boot      generic boot switches: `installer` (offer installing AppMageOS), `firstBootSetup`
//   account   `password: false`: the account of this machine has none, so nobody can unlock a locked screen or answer a
//             question for an administrator's password (a trial in a container)
//   lease     when the machine ends and whether it is wiped then ({label, endsAt, wipedAtEnd}), or null
// Generic: nothing here knows why a machine was made.
import { readFile, stat } from "node:fs/promises";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
// Whether something applies here is answered by the one availability resolver, which
// reads this policy together with the environment (live/installed) and the network. The import is
// circular on purpose; neither module uses the other's bindings at load time.
import { assertAvailable } from "./availability.js";

export const MACHINE_POLICY_PATH = "/var/lib/appmage/config/machine-policy.json";
export const BOOT_SWITCHES = Object.freeze(["installer", "firstBootSetup"]);

// What each switch stops, and the words the person (or the Assistant) gets back.
export const MACHINE_FEATURE_WORDS = Object.freeze({
  mailSend: "Sending mail is turned off on this computer.",
  voip: "Calls are turned off on this computer.",
  calls: "Calls are turned off on this computer.",
  chatLinking: "Linking chat accounts such as WhatsApp is turned off on this computer.",
  sms: "Text messages are turned off on this computer.",
  sync: "Sync is turned off on this computer.",
  storePublish: "Publishing to the Store is turned off on this computer.",
  remoteControl: "Controlling other computers is turned off on this computer.",
  subsystems: "Android and Windows apps are turned off on this computer.",
  installer: "Installing AppMageOS is turned off on this computer.",
});

/** What a person without a password is told, instead of a question they can't answer. A policy that can't be read doesn't say so. */
export const NO_PASSWORD_WORDS = Object.freeze({
  lock: "The screen can't be locked here: this trial has no password to unlock it with.",
  administrator: "This needs an administrator's password. That isn't possible in this trial.",
});

/** A lease as a profile gave it, kept only when it names a real time: {label, endsAt, wipedAtEnd} or null. */
export function checkLease(lease) {
  if (!lease || typeof lease !== "object") return null;
  const at = Date.parse(String(lease.endsAt || ""));
  if (!Number.isFinite(at)) return null;
  return {
    label: String(lease.label || "").replace(/[^\p{L}\p{N} .-]/gu, "").slice(0, 40),
    endsAt: new Date(at).toISOString(),
    wipedAtEnd: lease.wipedAtEnd === true,
  };
}

const log = Logger.getLogger("os-core", "MachinePolicy");
const object = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : null);
const allOff = (names) => Object.freeze(Object.fromEntries(names.map((name) => [name, false])));
const EMPTY = Object.freeze({ features: {}, boot: {}, lease: null, password: true });
const UNREADABLE = Object.freeze({ features: allOff(Object.keys(MACHINE_FEATURE_WORDS)), boot: allOff(BOOT_SWITCHES), lease: null, password: true });
let cache = { path: null, mtimeMs: -1, policy: EMPTY };
let reported = "";

async function readPolicy(path) {
  try {
    const info = await stat(path);
    if (cache.path === path && cache.mtimeMs === info.mtimeMs) return cache.policy;
    const parsed = object(JSON.parse(await readFile(path, "utf8")));
    if (!parsed) throw new Error("not a policy");
    const policy = { features: object(parsed.features) || {}, boot: object(parsed.boot) || {}, lease: checkLease(parsed.lease), password: object(parsed.account)?.password !== false };
    cache = { path, mtimeMs: info.mtimeMs, policy };
    reported = "";
    return policy;
  } catch (error) {
    // Not kept: opening the folder or the file again doesn't change its time.
    cache = { path: null, mtimeMs: -1, policy: EMPTY };
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return EMPTY;
    const problem = `${path} ${error.code || "damaged"}`;
    if (reported !== problem) log.error("machine-policy.unreadable: what it could turn off is off", { path, code: error.code || "damaged" });
    reported = problem;
    return UNREADABLE;
  }
}

/** The features turned off on this machine: { name: false }. */
export async function machinePolicy(path = MACHINE_POLICY_PATH) {
  return (await readPolicy(path)).features;
}

export async function machineFeatureAllowed(name, path = MACHINE_POLICY_PATH) {
  return (await machinePolicy(path))[name] !== false;
}

/**
 * Throws when any of `names` does not apply here: {code: "MACHINE_POLICY", feature} when this
 * machine's profile turned it off, {code: "NOT_AVAILABLE_HERE", feature, reason, action} when the
 * availability resolver refuses it otherwise (for example `sync` while trying AppMageOS from its
 * install drive, LIVE_RULES in availability.js). A call into the resolver.
 */
export async function assertMachineFeature(names, path = MACHINE_POLICY_PATH) {
  await assertAvailable([].concat(names).map((name) => `feature:${name}`), { policyPath: path });
}

/** Whether a generic boot switch (`installer`, `firstBootSetup`) is on: only an explicit false turns it off. */
export async function machineBootAllowed(name, path = MACHINE_POLICY_PATH) {
  return (await readPolicy(path)).boot[name] !== false;
}

/** Whether the account of this machine has a password; only an explicit false says no. */
export async function machineHasPassword(path = MACHINE_POLICY_PATH) {
  return (await readPolicy(path)).password;
}

/** The machine's lease ({label, endsAt, wipedAtEnd}), or null when it has none. */
export async function machineLease(path = MACHINE_POLICY_PATH) {
  return (await readPolicy(path)).lease;
}

/**
 * What the desktop shows about this machine's limits: its lease and every switch that is off, each
 * with its plain words, in a stable order (features as listed in the words, then the installer).
 */
export async function machineRestrictions(path = MACHINE_POLICY_PATH) {
  const { features, boot, lease, password } = await readPolicy(path);
  const off = Object.keys(MACHINE_FEATURE_WORDS)
    .filter((name) => (name === "installer" ? boot.installer === false : features[name] === false))
    .map((feature) => ({ feature, words: MACHINE_FEATURE_WORDS[feature] }));
  if (!password) off.push({ feature: "screenLock", words: NO_PASSWORD_WORDS.lock }, { feature: "administratorPassword", words: NO_PASSWORD_WORDS.administrator });
  return { lease, off };
}
