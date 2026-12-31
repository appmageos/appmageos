// "Keep these display settings?" for changes the person did not make by hand (monitors.md, "Changes by the
// Assistant"). The one place every saved arrangement passes: the Assistant's command, a setting it changes.
// The change shows at once; without a yes on the screen it goes back by itself. The countdown runs here, not in the
// question, so it also ends when nobody can see the question. A note on disk holds what was there before, so it goes
// back also when this server ends or the desktop crashes on the new picture.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { currentMonitors, isOwnScreen } from "../../client/core/DisplayArrangement.js";
import { writer } from "../helpers/whose-words.js";
import { applicable, realDisplays, setKey } from "./DisplayLayouts.js";

export const KEEP_SECONDS = 15;
/** The question counts down itself and answers at zero: this is the time that answer may take. */
const GRACE_MS = 1500;
/** Below this brightness a monitor may be too dark to read. */
export const DARK_PERCENT = 10;
const NOTE_FILE = "display-trial.json";
const ASLEEP = "The displays are asleep or switched off, so nothing was changed. The person has to wake them first.";

/** Whether the person changes this themselves, on the screen or in a terminal. */
export const byHand = () => writer() === "person";
/** Runs outside of the call that this module was asked in: a timer goes on in the name of whoever started it. */
const inNobodysName = AsyncLocalStorage.snapshot();
const lit = (display) => display.enabled !== false;
/** Set while an unkept change goes back, with what goes back: that save is the only one that asks nothing. */
const goesBack = new AsyncLocalStorage();
const NOTHING = Object.freeze({ done: async () => {}, failed: async () => {} });

export class DisplayTrial {
  /** @param {object} service OSConfigurationService */
  constructor(service, { keepMs = KEEP_SECONDS * 1000, graceMs = GRACE_MS } = {}) {
    Object.assign(this, { service, keepMs, graceMs });
    this.open = null; // { id, endsAt, timer, claimed, user, before }
    this.goingBack = false;
    this.left = undefined; // what an earlier server left behind; undefined: not looked yet
  }

  /**
   * Before display settings are saved, with the group's lock held: refuses what cannot be taken back, and answers
   * what to do once they are saved (`done`) or not (`failed`).
   */
  async saving(stored, wanted, user) {
    const back = goesBack.getStore();
    if (back?.before) {
      const returning = back.before;
      back.before = null; // for this one save, not for what it sets off
      // A newer change was saved first: it stays, under a question of its own or as the person's choice.
      if (this.left !== returning || !returning.arrangement) throw Object.assign(new Error("a newer change took its place"), { code: "SUPERSEDED" });
      return { ...NOTHING, done: () => this._settled(user) };
    }
    const displays = realDisplays(await this.service.getDisplays().catch(() => []));
    const saved = stored?.monitors || [];
    const live = currentMonitors(displays, saved);
    const same = (monitors) => isDeepStrictEqual(wanted?.monitors, monitors) && (wanted?.mainMonitor || "") === (stored?.mainMonitor || "");
    if (same(stored?.monitors) || same(live)) return NOTHING;
    // The person's own choice, or the arrangement of newly connected monitors, takes the place of the question.
    if (byHand()) return { ...NOTHING, done: () => this.drop(user) };
    if (!displays.length) return NOTHING;
    // Asleep, every monitor reads as off, at 0,0 and 100 %: neither a base for a change nor something to go back to.
    if (!displays.some(lit)) throw Object.assign(new Error(ASLEEP), { code: "DISPLAYS_ASLEEP" });
    const covered = displays.every((d) => applicable(saved, displays).some((m) => m.name === d.name));
    // A closed lid only hides the own screen; it is not off.
    const hidden = this.service.helpers?.Display?.lidHides?.(displays);
    const before = { displays: displays.map(({ name, description }) => ({ name, description })), mainMonitor: stored?.mainMonitor,
      monitors: covered ? saved : live.map((m) => (hidden && isOwnScreen(m) ? { ...m, enabled: true } : m)) };
    const opened = this.open;
    let waiting = await this._waiting(user);
    if (waiting?.arrangement && setKey(waiting.arrangement.displays) !== setKey(displays)) {
      // Unkept on other monitors: those remember what they had; here this change is the first.
      await this._remember(waiting.arrangement, user);
      const { arrangement: _remembered, ...rest } = waiting;
      waiting = rest;
    }
    const first = { arrangement: before, ...waiting };
    // Noted before it is shown: the new picture may be what the desktop does not survive.
    await this._note(user, first);
    return {
      // Only a yes makes the earlier change something to go back to.
      done: async () => { this.ask(opened?.kept ? { arrangement: before } : first, user); await this._note(user, this.open.before); },
      failed: async () => this._note(user, await this._waiting(user)),
    };
  }

  /** A monitor's brightness was changed from `before` to `now` percent. */
  async brightness(monitor, before, now, user) {
    if (byHand()) return this._forget("brightness", user, monitor);
    if (now >= DARK_PERCENT || !(before > now)) return undefined;
    const waiting = await this._waiting(user);
    this.ask({ ...waiting, brightness: { [monitor]: before, ...waiting?.brightness } }, user);
    return this._note(user, this.open.before);
  }

  /** What would go back now: of the open question, or of one that nobody could take back yet. */
  async _waiting(user) {
    return this.open?.before || (this.left === undefined ? this.left = await this._readNote(user) : this.left);
  }

  /** Several changes in a row are one question; `before` is what was there before the first of them. */
  ask(before, user) {
    clearTimeout(this.open?.timer);
    const open = { id: randomUUID(), claimed: false, user, endsAt: performance.now() + this.keepMs, before };
    const { id } = open;
    open.timer = this._alone(() => setTimeout(() => void this.answer(id, false), this.keepMs + this.graceMs));
    open.timer.unref?.();
    this.open = open;
    this.left = null; // part of this question now
    this.service.appServer?.io?.emit("display-trial:ask", { requestId: id });
  }

  /** One desktop surface shows the question. */
  claim(id) {
    if (this.open?.id !== id || this.open.claimed) return { claimed: false };
    this.open.claimed = true;
    return { claimed: true, seconds: Math.max(1, Math.ceil((this.open.endsAt - performance.now()) / 1000)) };
  }

  /** The person's answer, or none in time. */
  async answer(id, keep) {
    const open = this.open;
    if (!open || open.id !== id) return { ok: false, code: "NOT_FOUND", error: "This question is not open any more." };
    this._close();
    if (keep === true) { open.kept = true; await this._note(open.user, null); return { ok: true, kept: true }; }
    return this._back(open.before, open.user);
  }

  /** The session server ends: what nobody kept goes back now, or with the note at the next start. */
  async stop() {
    if (this.open) await this._alone(() => this.answer(this.open.id, false));
  }

  /** This server started. A desktop that ran on tells nothing, so look for the note; the displays may not be readable yet. */
  async start(user, { tries = 15, everyMs = 2000 } = {}) {
    for (; tries > 0; tries--) {
      await this.resume(user).catch((error) => this.service.log.debug?.("Display change: the displays are not readable yet", { error: error.message }));
      if (this.left === null || this.open) return;
      await new Promise((resolve) => { setTimeout(resolve, everyMs).unref?.(); });
    }
  }

  /** The desktop told of its monitors: what an earlier server, or a try without monitors, left behind goes back. */
  async resume(user) {
    if (this.open || this.goingBack || !await this._waiting(user)) return;
    if (!(await this.service.getDisplays()).some(lit)) return; // asleep: the next time
    if (this.open || this.goingBack || !this.left) return;
    await this._back(this.left, user);
  }

  async _back(before, user) {
    this.goingBack = true;
    this.left = before;
    try {
      for (const [monitor, percent] of Object.entries(before.brightness || {})) await this.service.monitorPicture._brightness(monitor, percent);
      if (before.arrangement) await goesBack.run({ before }, () => this._restore(before.arrangement, user));
      if (this.left === before) await this._settled(user);
      this.service.log.info("Display change went back: nobody kept it");
      return { ok: true, kept: false };
    } catch (error) {
      if (error.code === "SUPERSEDED") return { ok: false, code: error.code, error: error.message };
      this.service.log.warn("Display change could not go back yet", { error: error.message });
      return { ok: false, code: "NOT_APPLIED", error: error.message };
    } finally {
      this.goingBack = false;
      this.service.appServer?.io?.emit("displays-changed", {});
    }
  }

  /** Nothing waits any more. */
  async _settled(user) {
    this.left = null;
    await this._note(user, null);
  }

  async _restore(arrangement, user) {
    const { displays, monitors, mainMonitor } = arrangement;
    const now = realDisplays(await this.service.getDisplays());
    if (!now.length) throw new Error("no monitor is connected");
    // Other monitors than it was tried on keep what they show; the earlier ones only remember their old arrangement.
    if (setKey(now) !== setKey(displays)) { await this._remember(arrangement, user); return; }
    const { mainMonitor: _tried, ...settings } = await this.service.getSettings("display", user) || {};
    await this.service.saveSettings("display", { ...settings, monitors, ...(mainMonitor === undefined ? {} : { mainMonitor }) }, user);
  }

  _remember({ displays, monitors, mainMonitor }, user) {
    return this.service.helpers.Display.rememberLayout(user, displays, { monitors, mainMonitor });
  }

  /** Another arrangement took its place. */
  async drop(user) {
    const before = await this._forget("arrangement", user);
    if (before && setKey(await this.service.getDisplays().catch(() => before.displays)) !== setKey(before.displays)) await this._remember(before, user);
  }

  /** A change that is not part of the question any more. */
  async _forget(what, user, monitor) {
    const before = await this._waiting(user);
    const change = monitor ? before?.[what]?.[monitor] : before?.[what];
    if (change === undefined) return undefined;
    if (monitor) delete before[what][monitor];
    if (!monitor || !Object.keys(before[what]).length) delete before[what];
    const over = !Object.keys(before).length;
    if (over) { this._close(); this.left = null; }
    await this._note(user, over ? null : before);
    return change;
  }

  _close() {
    clearTimeout(this.open?.timer);
    this.open = null;
  }

  _alone(fn) {
    return inNobodysName(() => (this.service.runAsSessionOwner ? this.service.runAsSessionOwner(fn) : fn()));
  }

  _noteFile(user) { return path.join(this.service.getCurrentUserConfigDir(user), NOTE_FILE); }

  /** What goes back if this server does not live to do it; null: nothing. */
  async _note(user, before) {
    try {
      if (!before) { await rm(this._noteFile(user), { force: true }); return; }
      await writeJsonAtomic(this._noteFile(user), before);
      this.service.chownToUser?.(this._noteFile(user), user);
    } catch (error) {
      this.service.log.warn("Display change: not noted for the next start", { error: error.message });
    }
  }

  async _readNote(user) {
    try { return JSON.parse(await readFile(this._noteFile(user), "utf8")); } catch (error) {
      if (error.code !== "ENOENT") this.service.log.warn("Display change: the note of an earlier one is not readable", { error: error.message });
      return null;
    }
  }

  /** The result for the Assistant: it must not say "done" for what may go back in a moment. */
  told(result) {
    if (!this.open || byHand() || !result) return result;
    return { ...result, askedPerson: { question: "Keep these display settings?", seconds: Math.ceil(this.keepMs / 1000), note: "A display change is not kept yet: without the person's yes on the screen it goes back by itself. getMonitors tells what is shown." } };
  }
}
