// What becomes of a settings group after it is stored (settings-app.md, "Stored is not yet in force").
// A part that brings a group into force is a helper bound to it (helpers/os-config) or a function a service gives with
// OSConfigurationService.appliesSettings(). It returns when the setting is in force, returns { later: CODE } when it takes
// effect by itself afterwards, and throws notInForce(CODE, ...) when it is not. It never only logs a failure.

/**
 * For each group with such a part: how long a save waits for it, and whether the earlier value comes back when it fails.
 *   putBack: true   the page and everything else then show what is in force. applyAgain: false: the earlier value is stored
 *                   again but not brought into force, because the stored one may be older than the real one (volumes).
 *                   keepFor: reasons for which the new value stays all the same (the desktop has the new language; the other
 *                   shortcuts work, and the one left out gets its keys when they are free).
 *   putBack: false  the stored value is in force where it is read directly (the desktop itself); only another part missed it.
 */
export const APPLY_RULES = Object.freeze({
  accessibility: { waitMs: 5000, putBack: true },
  animations: { waitMs: 3000, putBack: true },
  appearance: { waitMs: 4000, putBack: false },
  audio: { waitMs: 4000, putBack: true, applyAgain: false },
  "desktop-behavior": { waitMs: 3000, putBack: true },
  display: { waitMs: 8000, putBack: true },
  "file-index": { waitMs: 3000, putBack: true },
  "input-devices": { waitMs: 3000, putBack: true },
  keyboard: { waitMs: 3000, putBack: true, keepFor: ["SHORTCUT_NOT_POSSIBLE"] },
  "keyboard-layout": { waitMs: 4000, putBack: true },
  locale: { waitMs: 5000, putBack: true, keepFor: ["APPS_NOT_TOLD"] },
  "night-light": { waitMs: 4000, putBack: true },
  panel: { waitMs: 3000, putBack: false },
  power: { waitMs: 5000, putBack: true },
  regional: { waitMs: 4000, putBack: true, keepFor: ["APPS_NOT_TOLD"] },
  workspaces: { waitMs: 3000, putBack: true },
});
/** A part that has not ended by then failed: it must not keep every later change of its group waiting. */
const GIVE_UP_MS = 60_000;
const OTHER = Object.freeze({ waitMs: 3000, putBack: true });

export const applyRule = (group) => APPLY_RULES[group] || OTHER;

/** The keys whose value differs between two versions of a group. */
export const changedKeys = (settings = {}, previous = {}) => [...new Set([...Object.keys(settings || {}), ...Object.keys(previous || {})])]
  .filter((key) => JSON.stringify(settings?.[key]) !== JSON.stringify(previous?.[key]));

/** Whether the earlier value comes back when GROUP is not in force because of REASON. */
export const putsBack = (group, reason) => applyRule(group).putBack && !applyRule(group).keepFor?.includes(reason);

// Reasons that say "not protected". After a put-back that worked, and with the protection chosen before, it is only a change
// that failed: then the other reason is told.
const PROTECTS = Object.freeze({
  LOCK_NOT_IN_FORCE: { otherwise: "IDLE_NOT_CHANGED", chosen: (power) => power.lockAfterScreenOff !== false },
  LID_DOES_NOT_LOCK: { otherwise: "POWER_BUTTONS_NOT_CHANGED", chosen: () => false },
});

/** The reason to tell after the earlier settings (PREVIOUS) were brought into force again with OUTCOME. */
export function reasonAfterPutBack(reason, previous, outcome) {
  if (PROTECTS[outcome?.reason]) return outcome.reason;
  const rule = PROTECTS[reason];
  return rule && outcome && !outcome.reason && rule.chosen(previous) ? rule.otherwise : reason;
}

/** True for the error of a save whose new value stays all the same: only another part missed it. */
export const keptAnyway = (error) => error?.code === "SETTINGS_NOT_APPLIED" && error.details?.saved === true;

/** What a part throws when a setting is not in force. CODE is a reason the pages have words for (client/core/SettingsApplyText.js). */
export const notInForce = (code, message, cause) => Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code, notInForce: true });

/** True when one of KEYS differs between the two values of a group; also when the earlier one is not known. */
export const anyChanged = (settings, previous, keys) => !previous || keys.some((key) => JSON.stringify(settings?.[key]) !== JSON.stringify(previous[key]));

/**
 * A save whose setting is not in force. The one answer for a page, os-cfg and the Assistant: code SETTINGS_NOT_APPLIED,
 * details.reason why, details.saved whether the new value is stored (false: the earlier one is back),
 * details.neither: the earlier one could not be brought into force again either.
 */
export function settingsNotApplied(group, { reason, saved, neither = false, cause }) {
  const details = { group, reason, saved, ...(neither ? { neither } : {}) };
  return Object.assign(new Error(`The change to '${group}' did not take effect (${reason}). ${saved ? "It is stored, but not in force everywhere." : neither ? "The earlier setting is stored again, but it does not work either." : "The earlier setting is back."}`, { cause }),
    { code: "SETTINGS_NOT_APPLIED", ...details, details });
}

/** Runs the parts of a group: one change of a group after the other, and a save waits only as long as its group's rule says. */
export class SettingsApplier {
  constructor({ log, rule = applyRule, giveUpMs = GIVE_UP_MS }) {
    this.giveUpMs = giveUpMs;
    this.log = log;
    this.rule = rule;
    this.turns = new Map();
  }

  /**
   * @param {string} group
   * @param {Function[]} parts each brings the group into force
   * @returns {Promise<{ outcome: null | { later?: string, reason?: string, cause?: Error }, finished: Promise<object> }>}
   *   outcome null: still at work after the wait; finished then says how it ended. It never rejects.
   */
  async apply(group, parts) {
    const finished = (this.turns.get(group) || Promise.resolve()).then(() => this._run(group, parts));
    this.turns.set(group, finished);
    finished.then(() => { if (this.turns.get(group) === finished) this.turns.delete(group); });
    let timer;
    const waited = new Promise((resolve) => { timer = setTimeout(resolve, this.rule(group).waitMs, null); });
    const outcome = await Promise.race([finished, waited]);
    clearTimeout(timer);
    return { outcome, finished };
  }

  async _orGiveUp(part) {
    let timer;
    const tooLong = new Promise((_, reject) => { timer = setTimeout(() => reject(notInForce("TOO_SLOW", "The part did not end")), this.giveUpMs); timer.unref?.(); });
    try { return await Promise.race([part(), tooLong]); } finally { clearTimeout(timer); }
  }

  async _run(group, parts) {
    const outcome = {};
    for (const part of parts) {
      try {
        const answer = await this._orGiveUp(part);
        if (answer?.later) outcome.later = answer.later;
      } catch (error) {
        // The others still run: one that fails keeps no other from its work. The first reason is the one told, but one
        // that takes the value back comes before one that keeps it.
        this.log.error(`A changed setting is not in force: ${group}`, { group, code: error?.code || null, error: error?.message, stderr: error?.cause?.message });
        const reason = error?.notInForce ? error.code : "NOT_ACCEPTED";
        if (!outcome.reason || (putsBack(group, reason) && !putsBack(group, outcome.reason))) Object.assign(outcome, { reason, cause: error });
      }
    }
    return outcome;
  }
}
