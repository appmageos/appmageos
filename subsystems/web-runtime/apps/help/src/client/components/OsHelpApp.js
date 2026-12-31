import { OsAppShellBase, command, state } from "@appmage/app-sdk";
import { displayParameter } from "@appmage/app-sdk/hosting";
import { GuideList } from "./GuideList.js";
import { GuidePage } from "./GuidePage.js";
import { HELP_HOME, onlineDocsState, parseGuideTarget } from "../helpGuide.js";

const EMPTY = { type: "object", additionalProperties: false };
const MOST_HISTORY = 100;
const failure = (code, message) => Object.assign(new Error(message), { code });

export class OsHelpApp extends OsAppShellBase {
  openGuide = command({
    id: "help.guide.open", risk: "local-write",
    description: "Show one installed guide in the Help window: an app's first guide by its app id (org.appmage.Files), or one guide by the reference HelpRpc.listGuides or HelpRpc.searchGuides gives, with #part for a part of it. To read a guide yourself use HelpRpc.getGuide.",
    intents: ["show me the guide for files", "open the help about printers"],
    inputSchema: { type: "object", additionalProperties: false, required: ["guide"], properties: { guide: { type: "string", maxLength: 300 } } },
    verify(_input, result) { return { passed: Boolean(result?.reference) && this.current?.reference === result.reference, reference: this.current?.reference || null }; }
  }, function ({ guide }) { return this.show(guide); });

  setSearch = command({
    id: "help.search.set", risk: "local-write",
    description: "Search the installed guides in the Help window with a question or words (the guides are in English); an empty query shows the list of apps again. The window lists what was found; the answer says how many.",
    intents: ["search help for wallpaper"],
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", maxLength: 200 } } },
    verify({ query }) { return { passed: this.query === query.trim() && !this.searchFailed, query: this.query, found: this.found?.length ?? null }; }
  }, function ({ query }) { return this.search(query); });

  goBack = command({
    id: "help.guide.back", risk: "local-write", description: "Go back to the guide shown before.", inputSchema: EMPTY,
    enabled() { return this.past.length > 0; },
    verify(_input, result) { return { passed: this.current?.reference === result?.reference, reference: this.current?.reference || null }; }
  }, function () { return this.step(this.past, this.future); });

  goForward = command({
    id: "help.guide.forward", risk: "local-write", description: "Go forward to the guide that was left with Back.", inputSchema: EMPTY,
    enabled() { return this.future.length > 0; },
    verify(_input, result) { return { passed: this.current?.reference === result?.reference, reference: this.current?.reference || null }; }
  }, function () { return this.step(this.future, this.past); });

  openOnline = command({
    id: "help.online.open", risk: "local-write", description: "Open the online AppMageOS documentation in the Browser. Needs the internet; the installed guides don't.", inputSchema: EMPTY,
    enabled() { return onlineDocsState(this.connectivityState).enabled; },
    verify(_input, result) { return { passed: result?.opened === true }; }
  }, async function () {
    const answer = await this.rpc("HelpRpc.getOnlineDocsUrl", {});
    if (!answer?.url) throw failure("NO_PORTAL_URL", "No documentation address");
    await this.launch({ id: "org.appmage.Browser", url: answer.url });
    return { opened: true };
  });

  openShortcuts = command({
    id: "help.shortcuts.open", risk: "local-write", description: "Open the keyboard shortcuts: the Keyboard Shortcuts page of Settings, where they can be changed too. OSConfigurationRpc.listShortcuts reads them.", inputSchema: EMPTY,
    verify(_input, result) { return { passed: result?.opened === true }; }
  }, async function () {
    await this.launch({ id: "org.appmage.Settings", tab: "keyboard" });
    return { opened: true };
  });

  readHelpState = state({
    id: "help.state", description: "The guide shown in Help (reference, title, app), the search and the guides it found, and whether Back, Forward and the online documentation can be used.",
    subscribe(notify) { this._stateListeners.add(notify); return () => this._stateListeners.delete(notify); }
  }, function () {
    return { guide: this.current ? { reference: this.current.reference, title: this.current.title, app: this.current.app } : null,
      query: this.query, found: (this.found || []).map(({ reference, section, title }) => ({ reference, section: section || null, title })), searchFailed: this.searchFailed,
      canGoBack: this.past.length > 0, canGoForward: this.future.length > 0, onlineDocs: onlineDocsState(this.connectivityState).enabled };
  });

  static styles = `${OsAppShellBase.styles}
    .help-app { display: flex; inline-size: 100%; block-size: 100%; min-block-size: 0; background: var(--bs-body-bg); color: var(--bs-body-color); }
    .help-side { display: flex; flex-direction: column; flex: 0 0 clamp(220px, 28%, 300px); min-inline-size: 0; background: var(--os-sidebar-bg); border-inline-end: 1px solid var(--bs-border-color-translucent); }
    .help-list { flex: 1; min-block-size: 0; overflow-y: auto; display: flex; flex-direction: column; gap: var(--os-sidebar-gap, 2px); padding: var(--os-sidebar-padding, 8px); }
    .help-list > * { flex: 0 0 auto; }
    .help-list .os-sidebar-item[aria-current="page"] { background: var(--os-sidebar-item-active-bg); color: var(--os-sidebar-item-active-color); font-weight: var(--os-sidebar-item-weight-active); }
    .help-list .help-nested { padding-inline-start: calc(var(--os-sidebar-item-pad-x, 10px) + 28px); }
    .help-hit { display: flex; flex-direction: column; gap: 2px; padding: var(--os-space-2, 8px); border: 0; border-radius: var(--os-sidebar-item-radius); background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer; overflow-wrap: anywhere; }
    .help-hit strong { font-size: var(--os-text-sm); }
    .help-hit small, .help-hit span { font-size: var(--os-text-xs); color: var(--bs-secondary-color); }
    .help-hit:hover { background: var(--os-hover-bg); }
    .help-hit:focus-visible { outline: none; box-shadow: var(--os-focus-ring); }
    .help-nothing { margin: 0; padding: var(--os-space-2, 8px); font-size: var(--os-text-sm); color: var(--bs-secondary-color); overflow-wrap: anywhere; }
    .help-foot { display: flex; flex-direction: column; gap: var(--os-space-2, 8px); padding: var(--os-space-3, 12px); border-block-start: 1px solid var(--bs-border-color-translucent); }
    .help-foot p { margin: 0; font-size: var(--os-text-xs); color: var(--bs-secondary-color); }
    .help-foot .os-button { white-space: normal; }
    .help-page { flex: 1; min-inline-size: 0; overflow: auto; padding: var(--os-space-6, 24px) clamp(16px, 5%, 48px); }
    .help-guide { max-inline-size: 76ch; margin-inline: auto; line-height: 1.6; overflow-wrap: anywhere; user-select: text; }
    .help-guide h1 { font-size: var(--os-text-2xl, 1.5rem); margin-block: 0 var(--os-space-3, 12px); }
    .help-guide h2 { font-size: var(--os-text-lg, 1.2rem); margin-block: var(--os-space-5, 20px) var(--os-space-2, 8px); }
    .help-guide h3 { font-size: var(--os-text-md, 1rem); margin-block: var(--os-space-4, 16px) var(--os-space-2, 8px); }
    .help-guide :is(p, ul, ol, pre, blockquote) { margin-block: 0 var(--os-space-3, 12px); }
    .help-guide :is(ul, ol) { padding-inline-start: 1.5em; }
    .help-guide li + li { margin-block-start: 4px; }
    .help-guide li > :is(ul, ol) { margin-block: 4px 0; }
    .help-guide a[href] { color: var(--bs-link-color, var(--bs-primary)); text-decoration: underline; cursor: pointer; }
    .help-guide a.help-link-none { color: inherit; text-decoration: none; }
    .help-guide code { padding-inline: 4px; border-radius: var(--os-radius-sm, 4px); background: var(--bs-secondary-bg); color: inherit; }
    .help-guide pre { padding: var(--os-space-3, 12px); overflow-x: auto; border-radius: var(--os-radius-md, 8px); background: var(--bs-secondary-bg); }
    .help-guide pre code { padding: 0; background: none; }
    .help-guide table { display: block; max-inline-size: 100%; overflow-x: auto; border-collapse: collapse; margin-block-end: var(--os-space-3, 12px); }
    .help-guide th, .help-guide td { padding: 6px 10px; border: 1px solid var(--bs-border-color); text-align: start; vertical-align: top; overflow-wrap: normal; }
    .help-failed { padding: var(--os-space-3, 12px); }
    .oas-root[data-os-size="phone"] .help-side { flex: 1 1 auto; border: 0; }
  `;

  constructor(config = {}) {
    super({ appId: "org.appmage.Help", title: "Help", tabsEnabled: false, titlebar: (app) => app.titlebarSpec(), ...config });
    this._stateListeners = new Set();
    this.apps = null;         // the guides there are; null until they were read
    this.current = null;      // the guide shown
    this.past = [];           // left guides, each with where it was scrolled to
    this.future = [];
    this.query = "";
    this.found = null;        // what the search found; null without a search
    this.searchFailed = false;
    this.connectivityState = null;
    this.applyStyles("OsHelpApp-style", this.constructor.styles);
  }

  titlebarSpec() {
    return {
      title: { text: () => "Help" },
      leading: [
        { id: "help.guide.back", kind: "button", command: "help.guide.back", icon: "arrow-left", label: "Back", priority: 95, hidden: () => !this.past.length },
        { id: "help.guide.forward", kind: "button", command: "help.guide.forward", icon: "arrow-right", label: "Forward", priority: 70, hidden: () => !this.future.length }
      ],
      center: { id: "help.search.set", kind: "search", command: "help.search.set", param: "query", placeholder: "Search the guides", shortcut: "Ctrl+F", priority: 90,
        minWidth: 140, maxWidth: 340, value: () => this.query }
    };
  }

  async initialize() {
    await super.initialize();
    this.setMenuModel([
      { labelKey: "Back", icon: "arrow-left", shortcut: "Alt+Left", commandId: "help.guide.back" },
      { labelKey: "Forward", icon: "arrow-right", shortcut: "Alt+Right", commandId: "help.guide.forward" },
      { type: "separator" },
      { labelKey: "Keyboard Shortcuts", icon: "keyboard", commandId: "help.shortcuts.open" },
      { labelKey: "Read the online documentation", icon: "globe", commandId: "help.online.open" },
      { type: "separator" },
      { id: "help.close", labelKey: "Close", icon: "x-lg", action: () => this.closeWindow() }
    ]);
    this.build();
    this.bindSearchKeys();
    this._openTab = (payload = {}) => {
      if (payload.appId === this.config.appId && payload.tab) this.show(payload.tab).catch((error) => this.log.warn("Guide not opened", { error: error?.message }));
    };
    this.socket?.on?.("app:open-tab", this._openTab);
    this.onConnectivity((connectivity) => { this.connectivityState = connectivity; this.renderOnline(); });
    const wanted = this.launchIntent?.tab || displayParameter("tab");
    await Promise.all([this.loadGuides(), this.show(wanted || HELP_HOME).catch(() => null)]); // show() says itself what failed
  }

  build() {
    const host = this.el("div", "help-app"), side = this.el("nav", "help-side"), list = this.el("div", "help-list"), foot = this.el("div", "help-foot");
    this.page = this.el("main", "help-page");
    side.setAttribute("data-os-adaptive", "list");
    side.setAttribute("data-os-open-items", ".help-open");
    this.page.setAttribute("data-os-adaptive", "detail");
    this.page.tabIndex = 0; // the guide scrolls with the keyboard
    this.note = this.el("p");
    this.note.setAttribute("role", "status");
    this.onlineButton = this.button("os-button", "", () => this.run("help.online.open", {}, "The online documentation could not be opened."));
    this.shortcutsButton = this.button("os-button", "", () => this.run("help.shortcuts.open", {}, "Couldn't open Settings"));
    foot.append(this.shortcutsButton, this.onlineButton, this.note); // label-ok: our own note
    side.append(list, foot);
    host.append(side, this.page);
    this.workspaceHost.append(host);
    this.side = side;
    const t = (text, values) => this.t(text, values);
    this.list = new GuideList({ element: list, t, onOpen: (guide) => this.run("help.guide.open", { guide }), onRetry: () => (this.apps ? this.search(this.query) : this.loadGuides()) });
    this.guide = new GuidePage({ element: this.page, t, log: this.log, onWeb: (url) => this.openWeb(url),
      onGuide: ({ reference, section }) => this.run("help.guide.open", { guide: section ? `${reference}#${section}` : reference }) });
    this.renderWords();
  }

  /** The words around the guides, in the person's language. */
  renderWords() {
    if (!this.side) return;
    this.side.setAttribute("aria-label", this.t("Guides"));
    this.onlineButton.textContent = this.t("Read the online documentation");
    this.shortcutsButton.textContent = this.t("Keyboard Shortcuts");
    this.renderOnline();
    this.renderList();
  }

  renderOnline() {
    if (!this.onlineButton) return;
    const { enabled, note } = onlineDocsState(this.connectivityState);
    this.onlineButton.disabled = !enabled;
    this.note.textContent = this.t(note);
    this.changed();
  }

  renderList() {
    if (this.searchFailed) this.list.failed("The guides could not be searched.");
    else if (this.found) this.list.showFound(this.found, this.query, { englishOnly: !String(this.appClient?.tx?.language || "en").startsWith("en") });
    else if (this.apps) this.list.showApps(this.apps, this.current?.reference);
    else if (this.listFailed) this.list.failed("The guides could not be listed.");
  }

  changed() {
    for (const listener of this._stateListeners) listener();
    this.titlebar?.sync();
  }

  /** A click: the command itself, and words when it did not work. A guide that did not open says so in its place. */
  async run(id, input, failed = null) {
    try { return await this.titlebarCommand(id, input); }
    catch (error) {
      this.log.warn("Help action failed", { id, code: error?.code, error: error?.message });
      if (failed) this.tellFailure(error, this.t(failed));
      return null;
    }
  }

  async launch(options) {
    const result = await this.rpc("DesktopAppRegistryRpc.launchApp", options);
    if (result?.success === false) throw failure("LAUNCH_FAILED", String(result.error || "not opened"));
  }

  openWeb(url) {
    return this.launch({ id: "org.appmage.Browser", url }).catch((error) => {
      this.log.warn("Link not opened", { error: error?.message });
      this.tellFailure(error, this.t("The link could not be opened."));
    });
  }

  async loadGuides() {
    const answer = await this.rpc("HelpRpc.listGuides", {}).catch((error) => { this.log.warn("Guides not listed", { error: error?.message }); return null; });
    if (this.destroyed) return;
    this.listFailed = !answer?.ok;
    if (answer?.ok) this.apps = answer.apps;
    this.renderList();
  }

  /** The first guide of an app: the list names it; before the list is there its usual name is tried. */
  async startOf(app) {
    if (!this.apps) await this.loadGuides();
    return this.apps?.find((item) => item.app === app)?.start || `${app}/usage`;
  }

  async show(wanted, { from = "link", scrollTop = 0 } = {}) {
    const target = parseGuideTarget(wanted);
    const turn = this._showing = (this._showing || 0) + 1;
    this.guide.busy(true);
    this.adaptive?.showDetail();
    let answer = null;
    try {
      if (target) answer = await this.rpc("HelpRpc.getGuide", { reference: target.reference || await this.startOf(target.app) });
    } catch (error) { this.log.warn("Guide not read", { guide: wanted, error: error?.message }); }
    if (this.destroyed || turn !== this._showing) throw failure("STALE_TARGET", "Another guide was opened meanwhile");
    if (!answer?.ok) {
      this.guide.failed("This guide could not be opened.", () => this.show(wanted, { from, scrollTop }).catch(() => null));
      this.failedGuide = true;
      throw failure("TARGET_NOT_FOUND", `There is no guide ${wanted}. HelpRpc.listGuides names them.`);
    }
    const left = this.current ? { reference: this.current.reference, scrollTop: this.failedGuide ? 0 : this.guide.scrollTop } : null;
    this.failedGuide = false;
    this.current = { reference: answer.reference, title: answer.title, app: answer.app };
    const section = await this.guide.show(answer, { section: target.section, scrollTop });
    if (from === "link" && left && left.reference !== answer.reference) {
      this.past = [...this.past, left].slice(-MOST_HISTORY);
      this.future = [];
    }
    if (!this.found) this.renderList();
    this.changed();
    return { ...this.current, section, ...(left && from === "history" ? { left } : {}) };
  }

  /** Back or Forward: to the last one of `there`, and the guide left goes to `here`. */
  async step(there, here) {
    const entry = there.at(-1);
    if (!entry) throw failure("TARGET_NOT_FOUND", "There is no other guide in that direction");
    const { left, ...shown } = await this.show(entry.reference, { from: "history", scrollTop: entry.scrollTop });
    there.pop();
    if (left) here.push(left);
    this.changed();
    return shown;
  }

  async search(text) {
    const query = String(text || "").trim();
    const turn = this._searching = (this._searching || 0) + 1;
    this.query = query;
    if (!query) { this.found = null; this.searchFailed = false; this.renderList(); this.changed(); return { query, found: null }; }
    const answer = await this.rpc("HelpRpc.searchGuides", { query }).catch((error) => { this.log.warn("Guides not searched", { error: error?.message }); return null; });
    if (this.destroyed || turn !== this._searching) return { query: this.query, superseded: true };
    this.searchFailed = !answer?.ok;
    this.found = answer?.guides || [];
    this.adaptive?.showList();
    this.renderList();
    this.changed();
    return { query, found: this.found.length };
  }

  /** Enter in the search box opens the best answer; Down goes into the list. */
  bindSearchKeys() {
    const input = this.titlebar?.searchItem?.input;
    input?.addEventListener("keydown", async (event) => {
      if (event.isComposing || (event.key !== "Enter" && event.key !== "ArrowDown")) return;
      event.preventDefault();
      // The title bar sends the words a moment after typing stops; act on what the box shows now.
      if (input.value.trim() !== this.query) await this.search(input.value);
      if (event.key === "ArrowDown") this.list.focusFirst();
      else if (this.found?.length) this.list.items()[0]?.click();
    });
  }

  onLanguageChanged(language, dir) {
    super.onLanguageChanged?.(language, dir);
    this.renderWords();
  }

  destroy() {
    this.socket?.off?.("app:open-tab", this._openTab);
    this._stateListeners.clear();
    super.destroy();
  }
}

export default OsHelpApp;
