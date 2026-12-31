// UnsavedWorkGuard -- the one question every way to close a window goes through
// (app-spec.md, "Closing never loses work"). OsAppShellBase creates it for every app; an app only
// says what is unsaved and how to save it:
//
//   unsavedWork()            -> [{ id, title, neverSaved? }]   (nothing unsaved: [])
//   saveUnsavedWork(item)    -> Promise<boolean>               (true only when it is really stored)
//   settleUnsavedWork()      optional: saves by itself, without a question. A throw keeps the window
//   An error's `forPerson` (a translated sentence) is what the dialog says instead of the words below.
//   keepLastChanges({ closing })   saves put off with a timer, sent at once when the window goes
//   unsavedWorkChanged()     call it when either answer may have changed (document apps: automatic)
//   confirmContentClose() -> Promise<boolean>   only the Browser: its pages are asked instead,
//                            because only a page knows what was typed into it. False keeps the window.
//
// The guard decides everything else: it asks once however many callers are waiting, treats every
// answer other than "Don't Save" as "keep the window", checks again after saving, and tells the
// native window and the session (logout, restart, shutdown) that there is something to ask about.
// There the desktop asks one question for everything that is open (specs/session-end.md), and the
// guard only saves when the person chose that.
//
// A program running in one of the window's terminals is asked about when the window (or its tab)
// closes and would end it, in the same question as unsaved work: runningPrograms(), askRunning() on
// the app's shell.

const RECONNECT_RETRY_MS = 1000;
const RECONNECT_RETRIES = 5;
/** How long the close waits to hear what runs in the window's terminals; after that it asks. */
const PROGRAMS_WAIT_MS = 3000;
/** How long the window waits for keepLastChanges(). The native window waits one second for the whole answer. */
const LAST_CHANGES_WAIT_MS = 500;
/** A page that still runs this long after it said "you may close" was not closed: its window stays. The session waits five seconds for a first answer. */
const STILL_HERE_MS = 3000;
/** How long a tab that was given up may take to go. */
const TAB_GOES_MS = 500;

const programKey = (item) => `${item.sessionId} ${item.program}`;

/** Did the person themselves close a dialog: Cancel, Escape, or its cross? A dialog that could not be shown, ran out or lost its window did not hear them. */
const closedByPerson = (result) => result?.action === "cancel" || ["dismissed", "escape"].includes(result?.reason);

/** Why a write failed, from its code (or the system's words): never shown raw. */
export function saveProblem(error) {
  const text = `${error?.code || ""} ${error?.message || ""}`;
  if (/\bOUTSIDE_HOME_TOO_LARGE\b/u.test(text)) return "outside-home";
  if (/\bFILE_CHANGED\b/u.test(text)) return "changed";
  if (/\b(NO_SPACE|ENOSPC|EDQUOT)\b|no space left/iu.test(text)) return "space";
  if (/\b(READ_ONLY_FILESYSTEM|EROFS)\b/u.test(text)) return "read-only";
  if (/\b(PARENT_NOT_WRITABLE|EACCES|EPERM)\b|permission denied/iu.test(text)) return "permission";
  if (/\b(ENOENT|ENOTDIR|PARENT_NOT_DIRECTORY|FOLDER_MISSING)\b/u.test(text)) return "folder";
  return "failed";
}

const PROBLEM_WORDS = {
  space: "“{name}” could not be saved: there is no space left. Your changes are still here.",
  "read-only": "“{name}” could not be saved: that place is read-only. Your changes are still here.",
  permission: "“{name}” could not be saved: you don't have permission to write there. Your changes are still here.",
  folder: "“{name}” could not be saved: its folder no longer exists. Your changes are still here.",
  "outside-home": "“{name}” could not be saved: a file this large can be saved in that place only after you choose it with Save As. Your changes are still here.",
  changed: "“{name}” could not be saved: another window or app changed it meanwhile. Your changes are still here; save again to choose which to keep.",
  failed: "“{name}” could not be saved. Your changes are still here; try again or save it somewhere else.",
};

export class UnsavedWorkGuard {
  /** @param {object} host the app's shell: unsavedWork(), saveUnsavedWork(item), askUnsaved(question), t, rpc, log, _alert */
  constructor(host) {
    this.host = host;
    this.activityId = `unsaved:${crypto.randomUUID()}`;
    this._asking = null;
    /** The window may close: from that answer on, until it turns out that it stays. */
    this._going = false;
    /** Ids the person gave up with Don't Save. A document stays changed until its window is gone: nothing may save it meanwhile. */
    this._givenUp = new Set();
    this._published = "";
    this._sending = Promise.resolve();
    /** The log out, restart or shutdown that waits for this window: { of, first }, `first` being its first answer. */
    this._reviewing = null;
    /** The person cancelled a question of this window while it saved: they know why nothing went on. */
    this._declined = false;
  }

  /** What is unsaved now. An app whose answer throws counts as unsaved: never close on a guess. */
  items() {
    try {
      const items = this.host.unsavedWork();
      return Array.isArray(items) ? items : [];
    } catch (error) {
      this.host.log?.error?.("unsavedWork failed; the window stays open", { error: error?.message });
      return [{ id: "unknown", title: this.host.config?.title || "" }];
    }
  }

  /** What is unsaved and not given up. */
  _open() { return this.items().filter((item) => !this._givenUp.has(item.id)); }

  /** The person goes on with something they had given up: it counts again. */
  workedOnAgain(id) { this._givenUp.delete(id); }

  /** Everything counts again: the app says so (keepUnsavedWorkAgain), or the window turned out to stay. */
  countsAgain() { this._givenUp.clear(); }

  _willGo() {
    this._going = true;
    this._outcome = new Promise((resolve) => { this._isHere = resolve; });
    // The native window may have asked the person itself meanwhile, and then this answer came too late for it.
    this._stillHere = setTimeout(() => this._stays(), this.stillHereMs ?? STILL_HERE_MS);
    this._stillHere?.unref?.();
  }

  _isStillHere() {
    clearTimeout(this._stillHere);
    this._going = false;
    this.countsAgain();
    this._isHere?.();
  }

  /**
   * Something was given up and is still there: is that because its window (or tab) is about to go? Resolves to true when it
   * stays instead. Then "everything is saved" would be wrong, and storing what the person just refused would be too.
   */
  async _leftOut() {
    const left = () => this.items().some((item) => this._givenUp.has(item.id));
    if (!left()) return false;
    if (this._going) { await this._outcome; return true; } // a window that goes never gets here
    await new Promise((resolve) => setTimeout(resolve, TAB_GOES_MS));
    return left();
  }

  /** A dialog that asked for a name or an answer ended with `result`. Cancelled by the person: the session need not tell them why it stopped. */
  dialogClosed(result) { if (closedByPerson(result)) this._declined = true; }

  /** The window stays, and with it what an earlier question had already given up. */
  _stays() {
    this._isStillHere();
    this.host.keepUnsavedWorkAgain?.();
    this.changed();
  }

  // ---- the question ------------------------------------------------------------------------

  /** May the window close? One question at a time. */
  confirmClose() {
    this._asking ||= this._mayClose()
      .catch(async (error) => {
        this.host.log?.error?.("The close question failed; the window stays open", { error: error?.message, code: error?.code });
        await this._sayWhy(error);
        return false;
      })
      .then(async (may) => {
        if (may) { this._willGo(); await this._sayLeaving(); }
        else this._stays();
        return may;
      })
      .finally(() => { this._asking = null; });
    return this._asking;
  }

  async _mayClose() {
    this._isStillHere();
    for (;;) {
      if (!(await this._confirmAll())) return false;
      await this._keepLastChanges(true);
      // Typed while the last changes were on their way. The Browser's pages were asked themselves.
      if (this.host.confirmContentClose || !this._open().length) return true;
    }
  }

  /** In a dialog, because the window may be minimised or on another workspace: a line inside it is seen by nobody. */
  async _sayWhy(error) {
    if (!error?.forPerson) return;
    try { await this.host._alert?.(error.forPerson); }
    catch (problem) { this.host.log?.warn?.("The reason could not be shown", { error: problem?.message }); }
  }

  /** A log out waits for this window, and it closes now: the session hears it before the page ends, or it would look like a crash. */
  async _sayLeaving() {
    const review = this._reviewing;
    if (!review) return;
    let timer;
    const say = review.first.then(() => this.host.rpc("SessionEndRpc.reviewed", { ...review.of, phase: "leaving" }));
    try { await Promise.race([say, new Promise((resolve) => { timer = setTimeout(resolve, LAST_CHANGES_WAIT_MS); })]); }
    catch (error) { this.host.log?.warn?.("The session did not hear that this window closes", { error: error?.message }); }
    finally { clearTimeout(timer); }
  }

  /** Small things (the open tabs, the last view, a text size) that wait for a timer. They never hold the window or ask. */
  async _keepLastChanges(closing) {
    let timer;
    try {
      await Promise.race([this.host.keepLastChanges?.({ closing }), new Promise((resolve) => { timer = setTimeout(resolve, LAST_CHANGES_WAIT_MS); })]);
    } catch (error) { this.host.log?.warn?.("The last changes of the window were not kept", { error: error?.message }); }
    finally { clearTimeout(timer); }
  }

  /** What an app saves by itself. When that fails, the person hears why. */
  async _settle(items) {
    try { await this.host.settleUnsavedWork?.(); }
    catch (error) {
      throw Object.assign(new Error(error?.message, { cause: error }), { code: error?.code, forPerson: this.problemText(items[0]?.title || this.host.config?.title, error) });
    }
  }

  async _confirmAll() {
    if (!this.host.terminalPanels?.().length) return this._confirm(() => this._open());
    globalThis.window?.AppMageWindow?.control?.("close-question-open");
    const read = () => this.host.runningPrograms();
    const running = this.items().length ? await this._programs(read) : [];
    if (!(await this._confirm(() => this._open(), running))) return false;
    // Only what was not in that question is asked about on its own.
    return Boolean(await this._confirmPrograms(read, "Close this window?", new Set(running.map(programKey))));
  }

  /** May this terminal tab go? false: keep it. "idle": nothing runs in it. "end": the person said to end the program. */
  async confirmTerminalTab(sessionId) {
    try { return await this._confirmPrograms(() => this.host.runningPrograms([sessionId]), "Close this tab?"); }
    catch (error) {
      this.host.log?.error?.("The close question failed; the tab stays open", { error: error?.message });
      return false;
    }
  }

  /** What runs in one terminal now, for a caller that asks nobody; no answer counts as a running program. */
  programsIn(sessionId) { return this._programs(() => this.host.runningPrograms([sessionId])); }

  async _confirmPrograms(read, title, asked = new Set()) {
    globalThis.window?.AppMageWindow?.control?.("close-question-open");
    for (;;) {
      const running = await this._programs(read);
      // A program started while the question was open is asked about too.
      if (!running.some((item) => !asked.has(programKey(item)))) return asked.size ? "end" : "idle";
      for (const item of running) asked.add(programKey(item));
      // Escape, a closed or lost dialog, Cancel and anything unknown keep the program.
      if (await this.host.askRunning(this.runningQuestion(running, title)) !== "close") return false;
    }
  }

  /** What runs now. No answer counts as a program that cannot be seen: never end one on a guess. */
  async _programs(read) {
    let timer;
    try {
      return await Promise.race([read(), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("no answer")), PROGRAMS_WAIT_MS); })]);
    } catch (error) {
      this.host.log?.warn?.("What runs in the terminal is not known; asking", { error: error?.message });
      return [{ sessionId: "", program: "" }];
    } finally { clearTimeout(timer); }
  }

  runningQuestion(running, title) {
    const t = (text, vars) => this.host.t(text, vars);
    const [first] = running;
    if (running.length > 1) {
      return { title: t(title), message: t("{count} programs are still running. Closing ends them.", { count: running.length }), items: running.map((item) => item.program || item.title) };
    }
    return { title: t(title), items: [], message: first.program
      ? t("“{program}” is still running. Closing ends it.", { program: first.program })
      : t("A program may still be running. Closing ends it.") };
  }

  /** The same question for one item (a tab). */
  confirmItem(item) {
    return this._confirm(() => this.items().filter((entry) => entry.id === item.id));
  }

  /** `running`: programs that end with the window, named in the same question. */
  async _confirm(read, running = []) {
    if (this.host.confirmContentClose) return (await this.host.confirmContentClose()) === true;
    const waiting = read();
    if (waiting.length) {
      // The native window waits for the person from here on, not for a page that seems stuck.
      globalThis.window?.AppMageWindow?.control?.("close-question-open");
      await this._settle(waiting);
    }
    const asked = new Set(), askedTwice = new Set();
    let changed = false;
    for (;;) {
      const items = read();
      // Something that became unsaved while the question was open is asked about too.
      if (!items.some((item) => !asked.has(item.id))) return items.length === 0 || asked.size > 0;
      for (const item of items) asked.add(item.id);
      const versions = new Map(items.map((item) => [item.id, this.host.unsavedWorkVersion?.(item)]));
      const answer = await this.host.askUnsaved(this.question(items, running, changed));
      running = []; // named once
      if (answer === "save") return (await this._saveAll(items)) && read().length === 0;
      // Escape, a closed or lost dialog, Cancel and anything unknown keep the work.
      if (answer !== "discard") return false;
      // The answer was for the work as it was: what was changed while the question was open is asked about again.
      // Only where the app can tell: elsewhere saving once more would store, or fail on, what the person just gave up.
      if ([...versions.values()].some((version) => version != null)) await this.host.settleUnsavedWork?.();
      // Once: the second question says that what changes meanwhile goes too. A file that keeps growing must not hold the window.
      const other = read().filter((item) => versions.has(item.id) && !askedTwice.has(item.id) && this.host.unsavedWorkVersion?.(item) !== versions.get(item.id));
      for (const item of other) { asked.delete(item.id); askedTwice.add(item.id); }
      changed = other.length > 0;
      if (changed) continue;
      // Given up on purpose: it must not come back as work a crash left behind.
      for (const item of items) this._givenUp.add(item.id);
      await this.host.forgetUnsavedWork?.(items);
    }
  }

  async _saveAll(items) {
    for (const item of items) {
      let saved = false;
      try { saved = (await this.host.saveUnsavedWork(item)) === true; }
      catch (error) {
        this.host.log?.error?.("Saving before closing failed", { error: error?.message, code: error?.code });
        await this.host._alert?.(this.problemText(item.title, error));
      }
      if (!saved) return false;
    }
    return true;
  }

  question(items, running = [], changed = false) {
    const t = (text, vars) => this.host.t(text, vars);
    const [first] = items;
    const one = items.length === 1;
    const programs = running.length ? this.runningQuestion(running, "") : null;
    const about = one
        ? t(first.neverSaved ? "“{name}” has never been saved. Save it first?" : "“{name}” has unsaved changes. Save them first?", { name: first.title })
        : t("{count} documents have unsaved changes. Save them first?", { count: items.length });
    const message = changed ? `${t("There were changes while this question was open, and there may be more. “Don't Save” gives them up too.")}\n\n${about}` : about;
    return {
      title: t("Save changes?"),
      message: programs ? `${message}\n\n${programs.message}` : message,
      items: [...(one ? [] : items.map((item) => item.title)), ...(programs?.items || [])],
      saveLabel: t(!one ? "Save All" : first.neverSaved ? "Save As…" : "Save"),
    };
  }

  problemText(name, error) { return error?.forPerson || this.host.t(PROBLEM_WORDS[saveProblem(error)], { name: name || "" }); }

  // ---- what the window and the session are told --------------------------------------------

  start() {
    this._confirmHook = () => this.confirmClose();
    window.__appRequestClose = this._confirmHook;
    // The native window asks here (Alt+F4, the dock, close all). A resident app replaces
    // __appRequestClose with "hide"; a real close still asks.
    window.__appmageConfirmClose = this._confirmHook;
    this.socket = this.host.appClient?.rpcClient?.socket || null;
    this._onReview = (event) => this._review(event).catch((error) => this.host.log?.warn?.("Session-end question failed", { error: error?.message }));
    // Every window hears this right before the session ends, also one with nothing unsaved.
    this._onEnding = () => void this._keepLastChanges(false);
    this._onConnect = () => { this._published = ""; this.changed(); };
    this.socket?.on?.("session-end:review", this._onReview);
    this.socket?.on?.("session-end:preparing", this._onEnding);
    this.socket?.on?.("connect", this._onConnect);
    this.changed();
  }

  /** Unsaved work appeared, changed or went: tell the native window and the session once per change. */
  changed() {
    if (!this._confirmHook || this._stopped) return;
    const items = this.items();
    const label = items.map((item) => item.title).filter(Boolean).join(", ").slice(0, 160) || this.host.config?.title || "";
    const state = items.length ? `1${label}` : "";
    if (state === this._published) return;
    this._published = state;
    window.AppMageWindow?.control?.("set-unsaved", { unsaved: items.length > 0 });
    this._sending = this._sending.then(() => this._send(state, items.length ? label : null));
  }

  async _send(state, label, retries = RECONNECT_RETRIES) {
    if (typeof this.host.rpc !== "function") return;
    while (this._published === state && !this._stopped) {
      try {
        if (label === null) await this.host.rpc("SessionEndRpc.release", { id: this.activityId });
        else await this.host.rpc("SessionEndRpc.register", { id: this.activityId, app: this.host.config?.appId, label, kind: "unsaved", review: true });
        return;
      } catch (error) {
        // Right after a reconnect the old connection may still own the entry for a moment.
        if (retries-- <= 0) { this.host.log?.warn?.("Unsaved work could not be reported to the session", { error: error?.message }); return; }
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_RETRY_MS));
      }
    }
  }

  /** The person chose to save before a logout, restart or shutdown: save, then answer. */
  async _review({ requestId, activityId } = {}) {
    if (!requestId || activityId !== this.activityId) return;
    // Asked while this window goes: the session hears that it is gone, or that it stayed with work nobody saved.
    if (this._going && await this._leftOut()) return void await this.host.rpc("SessionEndRpc.reviewed", { requestId, activityId, phase: "cancelled" });
    const of = { requestId, activityId };
    const review = this._reviewing = { of, first: this.host.rpc("SessionEndRpc.reviewed", { ...of, phase: this._going ? "leaving" : "asking" }) };
    try {
      await review.first;
      this._declined = false;
      const saved = await this.saveEverything();
      // The session hears that nothing is unsaved any more before it hears that this window is done.
      this.changed();
      await this._sending;
      await this.host.rpc("SessionEndRpc.reviewed", { ...of, phase: saved ? "settled" : this._declined ? "declined" : "cancelled" });
    } finally { if (this._reviewing === review) this._reviewing = null; }
  }

  /** Saves all there is without asking (a document without a name still asks for one). False: something is not saved, or was given up in a window that stays. */
  async saveEverything() {
    await this._asking; // a close question that is open here comes first
    this._asking = (async () => {
      // Only its pages can say whether what was typed into them may go: they are asked here too.
      if (this.host.confirmContentClose) return (await this.host.confirmContentClose()) === true;
      // A window that is going was settled by its own question; settling again would store what was given up there.
      if (!this._going) await this._settle(this.items());
      return (await this._saveAll(this._open())) && !(await this._leftOut());
    })().catch(async (error) => {
      this.host.log?.error?.("Saving before the session ends failed", { error: error?.message, code: error?.code });
      await this._sayWhy(error);
      return false;
    }).then(async (saved) => {
      if (saved) await this._keepLastChanges(false);
      // The window is still there, and stays when this fails or another window cancels the log out.
      if (!this._going) this._stays();
      return saved;
    }).finally(() => { this._asking = null; });
    return this._asking;
  }

  stop() {
    this._stopped = true;
    clearTimeout(this._stillHere);
    this.socket?.off?.("session-end:review", this._onReview);
    this.socket?.off?.("session-end:preparing", this._onEnding);
    this.socket?.off?.("connect", this._onConnect);
    if (window.__appRequestClose === this._confirmHook) delete window.__appRequestClose;
    if (window.__appmageConfirmClose === this._confirmHook) delete window.__appmageConfirmClose;
  }
}
