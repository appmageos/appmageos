/** Human-only controls in Browser chrome. No transient or command carries a password. */
export class BrowserLoginUI {
  #generation = 0;
  #pending;
  #prompt;
  #waiting;
  #offered;
  #dismissed;
  #submission;
  #timer;
  constructor(browser) {
    this.browser = browser;
    this.manager = browser.passwordManager;
  }

  reset() {
    this.#generation++;
    this.#pending = null;
    this.#offered = null;
    this.#waiting = null;
    const submission = this.#submission;
    this.#submission = null;
    if (submission) {
      submission.password = null;
      void submission.handle?.close("dismissed");
    }
    clearTimeout(this.#timer);
    const prompt = this.#prompt;
    this.#prompt = null;
    if (prompt?.handle) void Promise.resolve(prompt.handle.close("dismissed")).catch(() => {});
  }

  navigation(url, phase = "url") {
    const result = this.#submission;
    if (result) {
      try {
        if (new URL(url).origin === result.origin) {
          if (phase === "start" && !result.started && !result.finishing) {
            result.started = true;
            return;
          }
          if (phase === "url" && (!result.url || result.url === url || ((result.started || result.finishing) && !result.finished))) {
            result.url = url;
            return;
          }
        }
      } catch { /* invalidate */ }
    }
    this.reset();
  }

  scan(tab, finished = false) {
    if (tab.id !== this.browser.activeTabId || tab.discarded || tab.sourceUrl) return;
    if (this.#submission) {
      if (finished) {
        // WebKit's last URL and loading=false can arrive in either order
        // within one native batch. Only settle after all its events ran.
        const result = this.#submission;
        result.finishing = true;
        queueMicrotask(() => {
          if (this.#submission !== result) return;
          result.finished = true;
          result.url = tab.url;
        });
      }
      return;
    }
    if (!this.#prompt && !this.#pending && /^https?:/.test(tab.url)) {
      this.browser.bus.evaluateJs(tab.id, "window.__appmageScanLogin?.()");
    }
  }

  tls(tab) {
    if (tab.isHttps && !tab.secure) return this.reset();
    const form = this.#waiting;
    this.#waiting = null;
    if (form?.tabId === tab.id) return this.offer(form);
  }

  #current({ tabId, origin }) {
    const browser = this.browser;
    if (!tabId || tabId !== browser.activeTabId || tabId === browser.newTabSpare.id) return false;
    const tab = browser.tabs.find(item => item.id === tabId);
    if (!tab || tab.discarded || tab.sourceUrl || (origin?.startsWith("https:") && tab.secure !== true)) return false;
    try { return new URL(tab.url).origin === origin && origin !== "null"; } catch { return false; }
  }

  async #panel({ props, onInteraction }) {
    const { browser } = this;
    const tabId = browser.activeTabId;
    if (props.origin && this.#current({ tabId, origin: props.origin })) {
      const favicon = browser.tabs.find(tab => tab.id === tabId)?.favicon;
      if (typeof favicon === "string" && favicon.startsWith("data:image/png;base64,")) props = { ...props, favicon };
    }
    const handle = await browser._openBrowserPanel("login-decision", {
      anchorEl: browser.omniboxComponent.securityBadge, placement: "bottom-start",
      keyboard: "on-demand", dismissOnOutsideClick: true, props, onInteraction
    });
    handle?.closed.then(result => {
      if (result?.reason !== "escape" || props.mode === "remove") return;
      if (tabId && browser.activeTabId === tabId && !browser.browserPanel) {
        browser.bus.send("focus_active_tab", { tabId });
      }
    });
    return handle;
  }

  async #open(props, decide) {
    const prompt = this.#prompt = {};
    const dismiss = () => {
      if (this.#offered) this.#dismissed = this.#offered;
      this.reset();
    };
    const handle = await this.#panel({
      props,
      onInteraction: async ({ action }, source) => {
        if (!source || this.#prompt !== prompt || source !== prompt.handle) return;
        this.#prompt = null;
        const generation = this.#generation;
        try {
          await source.close("choice");
          if (generation !== this.#generation) return;
          if (action === "dismiss") return dismiss();
          await decide(action);
        } catch {
          if (generation === this.#generation) this.reset();
        }
      }
    }).catch(() => null);
    if (this.#prompt !== prompt) return handle?.close("stale");
    if (!handle) return this.reset();
    prompt.handle = handle;
    handle.closed.then(result => {
      if (this.#prompt !== prompt) return;
      this.#prompt = null;
      if (props.mode === "remove" && result?.reason === "escape") return this.manage();
      dismiss();
    });
  }

  #failure() {
    this.reset();
    return this.#open({ mode: "error" }, () => this.reset());
  }

  #locked(retry, origin) {
    return this.#open({ mode: "unlock", origin }, async action => {
      if (action !== "unlock") return this.reset();
      const generation = this.#generation;
      const result = await this.manager.rpc("OsBrowserRpc.unlockLogins", {}).catch(() => null);
      if (generation !== this.#generation) return;
      if (!result?.success) return this.#failure();
      this.reset();
      await retry();
    });
  }

  async manage() {
    if (this.browser.isIncognito) return;
    this.reset();
    const generation = this.#generation;
    const result = await this.manager.list();
    if (generation !== this.#generation) return;
    if (result.error === "keyring-locked") return this.#locked(() => this.manage());
    if (!result.success) return this.#failure();
    const exclusions = this.manager.exclusions();
    const rows = this.manager.bySiteAndRecency(result.items);
    const accounts = rows.map(({ username, origin, lastUsed, assistantUses, createdByAssistant }) => ({
      username, origin, lastUsed, ...(createdByAssistant ? { createdByAssistant } : {}),
      assistantUses: assistantUses?.map(({ time, outcome }) => ({ time, outcome }))
    }));
    return this.#open({ mode: "manage", accounts, exclusions }, action => {
      const use = /^use-(\d+)-(\d+)$/.exec(action);
      if (use) {
        const entry = rows[Number(use[1])]?.assistantUses?.[Number(use[2])];
        this.reset();
        if (entry?.threadId) return this.browser.rpc("DesktopAppRegistryRpc.launchApp", {
          id: "org.appmage.Agent", threadId: entry.threadId
        });
        return;
      }
      const site = exclusions.find((_, i) => action === "allow-" + i);
      if (site) {
        this.manager.allowSaving(site);
        return this.manage();
      }
      const row = rows.find((_, i) => action === "remove-" + i);
      if (!row) return this.reset();
      const { id, origin, username } = row;
      return this.#open({ mode: "remove", origin, username }, async choice => {
        if (choice !== "confirm") return this.manage();
        const removed = await this.manager.deleteCredential(id, origin).catch(() => null);
        if (removed?.success) this.manager.recordUse(id, null);
        if (generation !== this.#generation) return;
        if (!removed?.success) return this.#failure();
        return this.manage();
      });
    });
  }

  requestSuggestions() {
    const tab = this.browser.tabs.find(item => item.id === this.browser.activeTabId);
    if (!tab || tab.discarded || tab.sourceUrl || !/^https?:/.test(tab.url)) return;
    this.browser.bus.evaluateJs(tab.id, "window.__appmageScanLogin?.(true)");
  }

  async offer({ tabId, origin, documentId, formId = documentId, invalidated, explicit = false }) {
    if (invalidated) {
      const target = this.#offered || this.#waiting || this.#pending;
      if (target && target.documentId === documentId && tabId === this.browser.activeTabId) this.reset();
      return;
    }
    const form = { tabId, origin, documentId, formId, explicit };
    if (!documentId || this.#prompt || this.#pending || this.#submission || tabId !== this.browser.activeTabId) return;
    const tab = this.browser.tabs.find(item => item.id === tabId);
    if (tab && origin?.startsWith("https:") && tab.secure == null) {
      this.#waiting = form;
      return;
    }
    if (!this.#current(form)) return;
    if (!explicit && this.#dismissed?.tabId === tabId && this.#dismissed.formId === formId) return;
    this.#dismissed = null;
    const generation = this.#generation;
    this.#offered = form;
    const result = await this.manager.list(origin);
    if (generation !== this.#generation || !this.#current(form)) return;
    if (this.#offered !== form) return;
    if (result.error === "keyring-locked") return this.#locked(() => this.offer(form), origin);
    if (!result.success || !result.items.length) return;
    const rows = this.manager.bySiteAndRecency(result.items);
    const accounts = rows.map(({ username, lastUsed, createdByAssistant }) => ({ username, lastUsed, ...(createdByAssistant ? { createdByAssistant } : {}) }));
    return this.#open({ mode: "choose", origin, accounts }, action => {
      const account = rows.find((_, i) => action === "choose-" + i);
      if (!account) return this.reset();
      return this.#choose(form, account);
    });
  }

  async #choose(form, account) {
    this.reset();
    if (!this.#current(form) || account.origin !== form.origin) return;
    const { tabId, origin, documentId } = form;
    const params = { tabId, origin, profileId: this.browser.profileId, id: account.id, username: account.username,
      windowInstanceId: new URLSearchParams(location.search).get("windowInstanceId"), nonce: crypto.randomUUID() };
    this.#pending = { params, documentId };
    this.#timer = setTimeout(() => this.reset(), 15000);
    const result = await this.manager.rpc("OsBrowserRpc.fillLogin", params).catch(() => null);
    if (this.#pending?.params === params && !result?.success) this.#failure();
  }

  deliver(reply) {
    const choice = this.#pending;
    if (!choice || !reply || !Object.entries(choice.params).every(([key, value]) => reply[key] === value)) return false;
    this.reset();
    if (!this.#current(choice.params) || typeof reply.password !== "string" || !reply.password) return false;
    const args = [reply.username, reply.password, reply.origin, choice.documentId].map(value => JSON.stringify(value));
    const script = "window.__appmageFillCredentials(" + args.join(",") + ")";
    void this.browser.bus.request("evaluate_js", { tabId: reply.tabId, script }).then(response => {
      if (response?.ok && response.result === true && !this.browser.isIncognito) this.manager.recordUse(reply.id);
    }).catch(() => {});
    return true;
  }

  async submitted({ tabId, origin, username, password, formId }) {
    const form = { tabId, origin };
    if (this.browser.isIncognito || !password || !this.#current(form) || this.manager.isNeverSave(origin)) return;
    this.reset();
    const submission = this.#submission = { origin };
    const generation = this.#generation;
    const result = await this.manager.loginOffer(origin, username, password);
    if (generation !== this.#generation) return;
    if (!result?.success || !["save", "update"].includes(result.action)) return this.reset();
    if (formId) this.#dismissed = { tabId, formId };
    submission.password = password;
    const update = result.action === "update";
    this.#timer = setTimeout(() => this.reset(), 30000);
    const handle = await this.#panel({
      props: { origin, username, update },
      onInteraction: async ({ action }, source) => {
        if (this.#submission !== submission || !source || submission.handle !== source) return;
        if (!this.#current(form)) return this.reset();
        const value = submission.password;
        this.reset();
        if (action === "never" && !update) return this.manager.addNeverSave(origin);
        if (action !== result.action) return;
        const current = this.#generation;
        const saved = await this.manager.saveCredential(origin, username, value).catch(() => null);
        if (!saved?.success && current === this.#generation) this.#failure();
      }
    }).catch(() => null);
    if (this.#submission !== submission) return handle?.close("stale");
    if (!handle) return this.reset();
    submission.handle = handle;
    // A generic panel completion can only dismiss, never approve.
    handle.closed.then(() => {
      if (this.#submission !== submission) return;
      submission.handle = null;
      this.reset();
    });
  }
}
