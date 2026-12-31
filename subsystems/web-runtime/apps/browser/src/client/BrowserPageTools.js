import { contractError } from "@appmage/app-sdk";

const FIND_ANSWER_MS = 2500;
const FULLSCREEN_MS = 3000;
const EDITS = { undo: "Undo", redo: "Redo", cut: "Cut", copy: "Copy", "select-all": "SelectAll" };

/** What can be done with the page in view, beside its contents (BrowserPageControl): find, source, full screen, editing. */
export class BrowserPageTools {
  constructor(app) {
    this.app = app;
    this.fullscreen = false;
    app.bus.on("browser:fullscreen", ({ active } = {}) => { this.fullscreen = active === true; });
  }

  /** Marks a word on the page and goes to it, as Find in page does. Empty: the marks go. */
  async find(tabId, { query, direction = "next", matchCase = false }) {
    const { bus } = this.app;
    if (!query) { bus.findInPage(tabId, "", true); return { found: false, matches: 0, ended: true }; }
    const answer = await new Promise(resolve => {
      let found = null, matches = null;
      const cleanups = [], end = () => { clearTimeout(timer); for (const off of cleanups) off(); resolve(found === null ? null : { found, matches: found ? Math.max(1, matches ?? 1) : 0 }); };
      const timer = setTimeout(end, FIND_ANSWER_MS);
      const step = () => { if (found === false || (found !== null && matches !== null)) end(); };
      cleanups.push(bus.on("tab:find-result", event => { if (event.tabId === tabId) { found = event.found === true; step(); } }));
      cleanups.push(bus.on("tab:find-match-count", event => { if (event.tabId === tabId) { matches = Number(event.total) || 0; step(); } }));
      bus.findInPage(tabId, query, direction !== "previous", matchCase);
    });
    if (!answer) throw contractError("PAGE_NOT_READY", "The page did not answer; it may still be loading.");
    return { ...answer, moreThanCounted: answer.matches >= 100 };
  }

  /** Opens the page's source in a tab of its own. */
  async source(tabId) {
    const { app } = this, original = app.requireBrowserTab(tabId);
    if (original.discarded) throw contractError("PAGE_NOT_READY", "This tab sleeps to save memory; select it first.");
    const answer = await app.bus.getPageSource(tabId);
    if (!answer?.ok || typeof answer.source !== "string") {
      app.log.warn("The page's source did not arrive", { error: answer?.error });
      throw contractError("NO_SOURCE", "The source of this page could not be read.");
    }
    return app.showPageSource(original, answer.source);
  }

  edit(tabId, action) {
    this.app.bus.editingCommand(tabId, EDITS[action]);
    return { tabId, action, sent: true };
  }

  async setFullscreen(enabled) {
    if (this.fullscreen !== enabled) {
      this.app.bus.toggleFullscreen();
      const deadline = Date.now() + FULLSCREEN_MS;
      while (this.fullscreen !== enabled && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { fullscreen: this.fullscreen };
  }
}
