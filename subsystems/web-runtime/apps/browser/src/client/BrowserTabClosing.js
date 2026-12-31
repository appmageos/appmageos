import { isNewTabUrl } from "./BrowserTabLifecycle.js";

/**
 * Closing a tab or the window never loses what the person typed (docs/usage.md). The page is asked first
 * (shell `try_close_tab`): it answers "close" (`tab:close-requested`), shows its own leave question
 * (`tab:script-dialog` beforeunload), or the shell found typed text in it (`tab:close-unsaved`). The person
 * decides in the last two cases; anything but "Close Tab" keeps the tab. A page that answers nothing in time is
 * stuck: nobody typed in it, and it goes at once; somebody did, and the person decides that too.
 */
export class BrowserTabClosing {
  /** A page that answers nothing for this long is stuck; it can't keep its tab, only make us ask the person. */
  static STUCK_MS = 1500;

  constructor(browser) {
    this.browser = browser;
    this.waiting = new Map(); // tabId -> entry
    this.edited = new Set(); // tabs whose page somebody typed in
    this.due = new Map(); // tabId -> answers the page still owes: a stuck page gives them when it wakes up
    this.questions = Promise.resolve();
  }

  static mayHoldInput(tab) {
    return Boolean(tab) && !tab.discarded && !tab.sourceUrl && tab.loadError !== tab.url && /^(https?|file|blob|data):/iu.test(tab.url || "") && !isNewTabUrl(tab.url);
  }

  /** `tab:edited`: somebody typed into the page of this tab, or it shows another page now. */
  noteEdited({ tabId, edited }) {
    if (edited) this.edited.add(tabId); else { this.edited.delete(tabId); this.due.delete(tabId); }
    this.browser.unsavedWorkChanged();
  }

  /** Tabs that may hold typed text, for the session. Whether they do is known when their page is asked. */
  editedTabs(tabs = []) { return tabs.filter(tab => this.edited.has(tab.id) && BrowserTabClosing.mayHoldInput(tab)); }

  /** May this tab go? One question per tab, however often it is asked. `group` stops asking once one tab stays. */
  confirm(tab, { stuckMs = BrowserTabClosing.STUCK_MS, group = null, onAsk = null } = {}) {
    if (!BrowserTabClosing.mayHoldInput(tab)) return Promise.resolve(true);
    const running = this.waiting.get(tab.id);
    if (running) return running.result;
    const entry = { tabId: tab.id, stuckMs, group, onAsk };
    entry.result = new Promise(resolve => { entry.resolve = resolve; });
    entry.asked = new Promise(resolve => { entry.tellAsked = resolve; });
    this.waiting.set(tab.id, entry);
    this.#expect(entry);
    this.#owes(tab.id);
    this.browser.bus.tryCloseTab(tab.id);
    return entry.result;
  }

  /** The window goes only when every tab may. */
  async confirmAll(tabs, { onAsk } = {}) {
    const group = { kept: false, stuck: [] };
    const answers = await Promise.all(tabs.map(tab => this.confirm(tab, { stuckMs: 800, group, onAsk })));
    return answers.every(Boolean);
  }

  /** Resolves with why the person is being asked about this tab (for a caller that must not wait for them). */
  asked(tabId) { return this.waiting.get(tabId)?.asked || new Promise(() => {}); }

  #owes(tabId) { this.due.set(tabId, (this.due.get(tabId) || 0) + 1); }

  /** An answer of the page came. True: we had asked for it, so it is no wish of the page's own. */
  #answered(tabId) {
    const due = this.due.get(tabId) || 0;
    if (due > 1) this.due.set(tabId, due - 1); else this.due.delete(tabId);
    return due > 0;
  }

  /** `tab:close-requested`: true when it answers our question, also one the person has decided meanwhile (the tab stays). */
  agreed(tabId) {
    const ours = this.#answered(tabId), entry = this.waiting.get(tabId);
    if (!entry) return ours;
    this.#settle(entry, true);
    return true;
  }

  /** `tab:close-unsaved`: the shell found typed text. */
  typed({ tabId }) {
    this.#answered(tabId);
    const entry = this.waiting.get(tabId);
    // Asked about already, because the page took long to say it: one question.
    if (entry && !entry.asking) this.#ask(entry).then(leave => this.#settle(entry, leave));
  }

  /** `tab:script-dialog`: true when it is the leave question of a tab being closed. */
  leaving({ tabId, requestId, kind }) {
    if (kind !== "beforeunload") return false;
    const ours = this.#answered(tabId), entry = this.waiting.get(tabId);
    if (!entry) {
      // Decided meanwhile: the page stays, nobody is asked again.
      if (ours) this.browser.bus.respondScriptDialog(requestId, false, null);
      return ours;
    }
    (entry.asking || this.#ask(entry)).then(leave => {
      this.browser.bus.respondScriptDialog(requestId, leave, null);
      // WebKit now reports the close itself.
      if (leave) { this.#owes(tabId); this.#expect(entry); } else this.#settle(entry, false);
    });
    return true;
  }

  stop() { for (const entry of [...this.waiting.values()]) this.#settle(entry, false); }

  #expect(entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      // The person has said yes already, or nobody typed in this page: nothing to ask.
      if (entry.decided || !this.edited.has(entry.tabId)) return this.#settle(entry, true);
      entry.stuck = true;
      (entry.group ? this.#askGroup(entry) : this.#ask(entry)).then(leave => this.#settle(entry, leave));
    }, entry.stuckMs);
  }

  /** One question for all stuck pages of the window. Those asked at the same moment run out of time together. */
  #askGroup(entry) {
    const { group } = entry;
    group.stuck.push(entry);
    group.question ??= new Promise(resolve => { setTimeout(resolve, 50); }).then(() => this.#ask(entry));
    entry.asking = group.question;
    return group.question;
  }

  #settle(entry, leave) {
    clearTimeout(entry.timer);
    if (this.waiting.get(entry.tabId) === entry) this.waiting.delete(entry.tabId);
    entry.resolve(leave);
    // The page came back and closes by itself: its question has no more use, unless it is about others too.
    if (entry.panel && !(entry.group?.stuck || []).some(other => this.waiting.get(other.tabId) === other)) entry.panel.close?.("answered");
  }

  #ask(entry) {
    clearTimeout(entry.timer);
    entry.onAsk?.();
    entry.tellAsked(entry.stuck ? "stuck" : "asked");
    const about = () => (entry.group?.stuck.includes(entry) ? entry.group.stuck : [entry]).filter(item => this.waiting.get(item.tabId) === item);
    // Nobody waits any more: the pages came back by themselves, and nobody chose to keep anything.
    const answer = this.questions.then(() => (entry.group?.kept ? false : !about().length || this.#question(about())))
      .catch(error => { this.browser.log.error("The close question failed; the tab stays", { error: error?.message }); return false; })
      .then(leave => { entry.decided = leave; if (!leave && entry.group) entry.group.kept = true; return leave; });
    this.questions = answer;
    entry.asking = answer;
    return answer;
  }

  async #question(entries) {
    const { browser } = this, [entry] = entries, many = entries.length > 1;
    const addressOf = item => browser.tabs.find(tab => tab.id === item.tabId)?.url || "";
    const host = address => { try { return new URL(address).host || address; } catch { return address; } };
    // The person sees which page it is about.
    if (!many && browser.activeTabId !== entry.tabId) browser.selectTab(entry.tabId);
    const message = many ? browser.t("{count} pages aren't responding. Close them anyway? Text you typed may be lost.", { count: entries.length })
      : entry.stuck ? browser.t("This page isn't responding. Close it anyway? Text you typed may be lost.")
        : browser.t("Close this tab? What you typed on this page may be lost.");
    const handle = await browser._openBrowserPanel("script-dialog", {
      placement: "center", lane: "modal", keyboard: "exclusive", dismissOnOutsideClick: false,
      props: { dialogKind: "beforeunload", origin: addressOf(entry), message, confirmLabel: browser.t(many ? "Close Tabs" : "Close Tab"),
        ...(many ? { title: `${[...new Set(entries.map(item => host(addressOf(item))))].slice(0, 3).join(", ")}${entries.length > 3 ? " …" : ""}` } : {}) }
    });
    for (const item of entries) item.panel = handle;
    if (!entries.some(item => this.waiting.get(item.tabId) === item)) handle?.close?.("answered");
    const result = await handle?.closed;
    for (const item of entries) item.panel = null;
    // Every page came back and closes by itself: nobody chose to keep anything.
    if (!entries.some(item => this.waiting.get(item.tabId) === item)) return true;
    browser.unsavedGuard?.dialogClosed(result);
    return result?.reason === "action" && result.action === "ok";
  }
}
