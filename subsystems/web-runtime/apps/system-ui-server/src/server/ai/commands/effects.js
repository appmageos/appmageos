// What every command does to the system, in one reviewable place.
//
// effect:
//   read         no side effects
//   change       local and reversible (a setting, the wallpaper, an event, opening an app)
//   outward      leaves the machine (a message, a call, an RSVP)
//   destructive  hard to undo, or open-ended (delete, overwrite, shell, raw RPC, app actions)
// A function of the validated args where the effect depends on them.
//
// target(args): the thing a change touches ("settings:control.brightness", "file:/path"),
// for the change log, per-target locks and undo; null when there is none.
//
// Used by workers (locks, change log) and shortcuts (only read and change steps; never a
// command that controls the Assistant itself, ASSISTANT_SELF). The registry test fails when a
// command has no entry here or an entry names a command that no longer exists. Commands defined
// once for os-cfg and the os tool (cli/) carry their effect in their spec (or by their risk class).
import { CLI_GROUPS } from "./cli/groups.js";
import { cliGroupEffects } from "./cli/CliGroup.js";

const OWN_EFFECTS = Object.freeze({
});

const SPEC_EFFECTS = Object.assign({}, ...CLI_GROUPS.map(cliGroupEffects));
for (const path of Object.keys(SPEC_EFFECTS)) if (Object.hasOwn(OWN_EFFECTS, path)) throw new Error(`effects.js: ${path} has its effect in its spec; remove it here`);

export const EFFECTS = Object.freeze({ ...OWN_EFFECTS, ...SPEC_EFFECTS });

export const EFFECT_KINDS = Object.freeze(["read", "change", "outward", "destructive"]);

/** Commands that control the Assistant itself (its agents, voice, permissions, secrets) or
 * reach raw surfaces. Never a shortcut step and never reachable from a shortcut run. */
export const ASSISTANT_SELF = Object.freeze(["agent *", "voice *", "avatar *", "memory *", "files grant", "secrets *", "admin *", "rpc *", "ui act", "workflow approve"]);

/** The effect of a command for these args ("destructive" when unknown: the safe default). */
export function effectOf(path, args = {}) {
  const entry = EFFECTS[path];
  const effect = typeof entry?.effect === "function" ? entry.effect(args) : entry?.effect;
  return EFFECT_KINDS.includes(effect) ? effect : "destructive";
}

/** What a command touches for these args, or null. */
export function targetOf(path, args = {}) {
  const fn = EFFECTS[path]?.target;
  try { return typeof fn === "function" ? fn(args) || null : null; } catch { return null; }
}
