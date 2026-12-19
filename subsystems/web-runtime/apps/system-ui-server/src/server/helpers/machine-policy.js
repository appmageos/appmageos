// The machine policy: what a machine's config profile turned off (cloud-try-compute-pool.md §9.2,
// §14.4, AC 1.13). Written by root at provisioning (services/provisioning/MachineProvisioning.js) into
// a root-owned file every user can read and none can change; read here, cached by mtime. No file, or
// a switch that isn't listed, means allowed: only an explicit `false` turns something off.
//
//   features  what the machine may do (mail, calls, chat linking, sync, subsystems, ...)
//   boot      generic boot switches: `installer` (offer installing AppMageOS), `firstBootSetup`
//   lease     when the machine ends and whether it is wiped then ({label, endsAt, wipedAtEnd}), or null
// Generic: nothing here knows why a machine was made.
import { readFile, stat } from "node:fs/promises";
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

const EMPTY = Object.freeze({ features: {}, boot: {}, lease: null });
let cache = { path: null, mtimeMs: -1, policy: EMPTY };

async function readPolicy(path) {
  let info;
  try { info = await stat(path); } catch { cache = { path, mtimeMs: -1, policy: EMPTY }; return EMPTY; }
  if (cache.path === path && cache.mtimeMs === info.mtimeMs) return cache.policy;
  let policy = EMPTY;
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    if (parsed && typeof parsed === "object") {
      policy = {
        features: parsed.features && typeof parsed.features === "object" ? parsed.features : {},
        boot: parsed.boot && typeof parsed.boot === "object" ? parsed.boot : {},
        lease: checkLease(parsed.lease),
      };
    }
  } catch { policy = EMPTY; }
  cache = { path, mtimeMs: info.mtimeMs, policy };
  return policy;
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

/** The machine's lease ({label, endsAt, wipedAtEnd}), or null when it has none. */
export async function machineLease(path = MACHINE_POLICY_PATH) {
  return (await readPolicy(path)).lease;
}

/**
 * What the desktop shows about this machine's limits: its lease and every switch that is off, each
 * with its plain words, in a stable order (features as listed in the words, then the installer).
 */
export async function machineRestrictions(path = MACHINE_POLICY_PATH) {
  const { features, boot, lease } = await readPolicy(path);
  const off = Object.keys(MACHINE_FEATURE_WORDS)
    .filter((name) => (name === "installer" ? boot.installer === false : features[name] === false))
    .map((feature) => ({ feature, words: MACHINE_FEATURE_WORDS[feature] }));
  return { lease, off };
}
