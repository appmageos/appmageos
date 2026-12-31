import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

// Mock DOM elements for test environment
class MockElement {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.className = "";
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
    this._innerHTML = "";
    this._textContent = "";
    this.listeners = new Map();
    this.value = "";
    this.autofocus = false;
  }

  get textContent() {
    if (this.children.length > 0) {
      return this.children.map(c => c.textContent).join("");
    }
    return this._textContent || "";
  }

  set textContent(text) {
    this._textContent = String(text ?? "");
    this._innerHTML = "";
    this.children = [];
    this._hasManualChildren = false;
  }

  closest(selector) {
    let curr = this;
    while (curr) {
      if (selector.startsWith(".") && curr.classList?.contains(selector.slice(1))) return curr;
      if (selector.startsWith("#") && curr.id === selector.slice(1)) return curr;
      if (curr.tagName && curr.tagName.toLowerCase() === selector.toLowerCase()) return curr;
      curr = curr.parentElement;
    }
    return null;
  }

  setAttribute(k, v) {
    if (k.startsWith("data-")) {
      const key = k.slice(5).replace(/-([a-z0-9])/gi, (_, l) => l.toUpperCase());
      this.dataset[key] = String(v);
    }
    this[k] = v;
  }

  getAttribute(k) {
    if (k.startsWith("data-")) {
      const key = k.slice(5).replace(/-([a-z0-9])/gi, (_, l) => l.toUpperCase());
      return this.dataset[key] ?? null;
    }
    return this[k] ?? null;
  }

  hasAttribute(k) { return this.getAttribute(k) !== null; }

  toggleAttribute(k, force) {
    const on = force === undefined ? !this.hasAttribute(k) : Boolean(force);
    if (on) this.setAttribute(k, ""); else this.removeAttribute(k);
    return on;
  }

  removeAttribute(k) {
    if (k.startsWith("data-")) {
      const key = k.slice(5).replace(/-([a-z0-9])/gi, (_, l) => l.toUpperCase());
      delete this.dataset[key];
    }
    delete this[k];
  }

  focus() {}

  get classList() {
    return {
      contains: cls => (this.className || "").split(/\s+/).includes(cls),
      add: cls => {
        const classes = new Set((this.className || "").split(/\s+/).filter(Boolean));
        classes.add(cls);
        this.className = Array.from(classes).join(" ");
      },
      remove: cls => {
        const classes = new Set((this.className || "").split(/\s+/).filter(Boolean));
        classes.delete(cls);
        this.className = Array.from(classes).join(" ");
      },
      toggle: (cls, force) => {
        const classes = new Set((this.className || "").split(/\s+/).filter(Boolean));
        const shouldAdd = force !== undefined ? Boolean(force) : !classes.has(cls);
        if (shouldAdd) classes.add(cls); else classes.delete(cls);
        this.className = Array.from(classes).join(" ");
      }
    };
  }

  get innerHTML() {
    if (this._hasManualChildren && this.children.length > 0) {
      return this.children.map(c => {
        if (c.tagName === "#TEXT") return c.textContent || "";
        const tag = c.tagName.toLowerCase();
        const cls = c.className ? ` class="${c.className}"` : "";
        return `<${tag}${cls}>${c.innerHTML || c.textContent || ""}</${tag}>`;
      }).join("");
    }
    return this._innerHTML || this.textContent || "";
  }

  set innerHTML(html) {
    this._innerHTML = String(html || "");
    this.children = [];
    this._hasManualChildren = false;
    const tagRegex = /<([a-z0-9-]+)([^>]*)>([\s\S]*?)<\/\1>|<([a-z0-9-]+)([^>]*)\/?>/gi;
    let match;
    let matchedAny = false;
    while ((match = tagRegex.exec(this._innerHTML)) !== null) {
      matchedAny = true;
      const tag = match[1] || match[4];
      const attrs = match[2] || match[5] || "";
      const inner = match[3] || "";
      const el = new MockElement(tag);
      const classMatch = attrs.match(/class=["']([^"']+)["']/i);
      if (classMatch) el.className = classMatch[1];
      const dataMatches = attrs.matchAll(/data-([a-zA-Z0-9_-]+)(?:=["']([^"']*)["'])?/gi);
      for (const dm of dataMatches) {
        const key = dm[1].replace(/-([a-z0-9])/gi, (_, l) => l.toUpperCase());
        el.dataset[key] = dm[2] !== undefined ? dm[2] : "true";
      }
      const valMatch = attrs.match(/value=["']([^"']*)["']/i);
      if (valMatch) el.value = valMatch[1];
      if (inner) {
        if (inner.includes("<")) el.innerHTML = inner;
        else el.textContent = inner;
      }
      el.parentElement = this;
      this.children.push(el);
    }
    if (!matchedAny && this._innerHTML) {
      this._textContent = this._innerHTML;
    }
  }

  appendChild(child) {
    this._hasManualChildren = true;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...children) {
    this._hasManualChildren = true;
    for (const child of children) {
      if (typeof child === "string") {
        const textNode = new MockElement("#TEXT");
        textNode.textContent = child;
        textNode.parentElement = this;
        this.children.push(textNode);
      } else if (child) {
        child.parentElement = this;
        this.children.push(child);
      }
    }
  }

  replaceChildren(...children) {
    for (const child of this.children.splice(0)) child.parentElement = null;
    this.append(...children);
  }

  prepend(...children) {
    const before = this.children.splice(0);
    this.append(...children);
    this.children.push(...before);
  }

  get parentNode() { return this.parentElement; }

  insertSiblings(offset, nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    for (const node of nodes) node.remove?.();
    const at = parent.children.indexOf(this) + offset;
    for (const node of nodes) node.parentElement = parent;
    parent.children.splice(at, 0, ...nodes);
  }

  after(...nodes) { this.insertSiblings(1, nodes); }

  before(...nodes) { this.insertSiblings(0, nodes); }

  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    }
  }

  querySelector(selector) {
    if (!selector) return null;
    const match = el => {
      if (selector.startsWith(".")) return el.classList?.contains(selector.slice(1));
      if (selector.startsWith("#")) return el.id === selector.slice(1);
      if (selector.startsWith("[data-") && selector.endsWith("]")) {
        const key = selector.slice(6, -1).replace(/-([a-z0-9])/gi, (_, l) => l.toUpperCase());
        return el.dataset && el.dataset[key] !== undefined;
      }
      return el.tagName && el.tagName.toLowerCase() === selector.toLowerCase();
    };

    for (const child of this.children) {
      if (match(child)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector) {
    const results = [];
    const match = el => {
      if (selector.startsWith(".")) return el.classList?.contains(selector.slice(1));
      if (selector.startsWith("#")) return el.id === selector.slice(1);
      if (selector.startsWith("[data-") && selector.endsWith("]")) {
        const key = selector.slice(6, -1).replace(/-([a-z0-9])/gi, (_, l) => l.toUpperCase());
        return el.dataset && el.dataset[key] !== undefined;
      }
      return el.tagName && el.tagName.toLowerCase() === selector.toLowerCase();
    };

    const traverse = node => {
      for (const child of node.children) {
        if (match(child)) results.push(child);
        traverse(child);
      }
    };
    traverse(this);
    return results;
  }

  addEventListener(name, handler) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(handler);
  }

  removeEventListener(name, handler) {
    const list = this.listeners.get(name) || [];
    this.listeners.set(name, list.filter(fn => fn !== handler));
  }

  dispatchEvent(event) {
    for (const handler of this.listeners.get(event?.type) || []) handler(event);
    return true;
  }
}

const GLOBALS = ["window", "document", "location", "localStorage", "MutationObserver", "CustomEvent", "getComputedStyle"];
let savedGlobals;
const fixtures = [];
function installDom() {
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
globalThis.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
  document: globalThis.document,
  location: { search: "", href: "", pathname: "" },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  desktopApp: { translationManager: { t: key => key } },
  translationManager: { t: key => key }
};
globalThis.localStorage = globalThis.window.localStorage;
globalThis.location = globalThis.window.location;
globalThis.document = {
  createElement: tag => new MockElement(tag),
  getElementById: () => null,
  head: new MockElement("head"),
  body: new MockElement("body"),
  documentElement: new MockElement("html"),
  activeElement: null,
  addEventListener: () => {},
  removeEventListener: () => {},
};
globalThis.MutationObserver = class MutationObserver {
  observe() {}
  disconnect() {}
  takeRecords() { return []; }
};
globalThis.CustomEvent = class CustomEvent {
  constructor(name, opts = {}) {
    this.type = name;
    this.detail = opts.detail;
  }
};
globalThis.window.document = globalThis.document;
globalThis.window.MutationObserver = globalThis.MutationObserver;
globalThis.window.setTimeout = (...args) => setTimeout(...args);
globalThis.window.clearTimeout = (...args) => clearTimeout(...args);
}

beforeEach(() => {
  savedGlobals = new Map(GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  installDom();
});
afterEach(() => {
  try { for (const app of fixtures.splice(0)) { app.destroy(); clearInterval(app.uiController?.registrationTimer); } } // the page's timer, not the app's
  finally { for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  } }
});

const { OsPhoneApp } = await import("../src/client/components/OsPhoneApp.js");

function createMockApp(overrides = {}) {
  const rpcCalls = [];
  const app = new OsPhoneApp({
    ...overrides
  });
  fixtures.push(app);

  app.workspaceHost = new MockElement("div");
  app.rpc = async (method, args) => {
    rpcCalls.push({ method, args });
    if (overrides.rpc) return overrides.rpc(method, args);
    if (method === "VoipRpc.listAccounts") {
      return [{ accountId: "acc-1", label: "Work SIP", state: "REGISTERED" }];
    }
    if (method === "VoipRpc.listCalls") return [];
    if (method === "VoipRpc.getHistory") return { calls: [] };
    if (method === "ContactsRpc.listContacts") return { contacts: [] };
    if (method === "VoipRpc.getVoicemailStatus") return [];
    return { success: true };
  };
  app.notify = (msg, type) => {};
  app.host = new MockElement("div");

  return { app, rpcCalls };
}

test("Phone helper fields match generated schemas and share human panel navigation", async () => {
  const { app } = createMockApp();
  await app.initialize();
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  const extracted = await extractComponentCapabilities(fileURLToPath(new URL("../src/client/components/OsPhoneApp.js", import.meta.url)), fileURLToPath(new URL("../../../../../", import.meta.url)));
  assert.deepEqual(extracted.commands.map(c => c.id).sort(), ["phone.account.select", "phone.accounts.open", "phone.call.delete", "phone.history.clear", "phone.history.filter.set", "phone.list.more", "phone.number.set", "phone.search.set", "phone.view.select"]);
  assert.equal(extracted.states.length, 1);
  const described = app.applicationContract.describe();
  for (const descriptor of [...extracted.commands, ...extracted.states]) {
    const runtime = [...described.commands, ...described.states].find(item => item.id === descriptor.id);
    assert.deepEqual(runtime.inputSchema, descriptor.inputSchema);
  }
  for (const view of ["dialpad", "recents", "contacts", "favorites", "voicemail"]) {
    const outcome = await app.selectView(view);
    assert.equal(outcome.verification.passed, true);
    assert.equal(app.readPhoneState().currentView, view);
  }
  await assert.rejects(app.selectView("invented"), /input|schema|enum/i);
  const button = app.host.querySelectorAll("[data-view]").find(node => node.dataset.view === "dialpad");
  await button.onclick();
  assert.equal(app.readPhoneState().currentView, "dialpad");
  const controller = new UiController(null);
  app.applicationContract.connectUi(controller);
  assert.ok([...controller.commands.values()].some(item => item.id === "phone.view.select"));
  assert.throws(() => app.applicationContract.connectUi(controller), /duplicate/i);
  app.destroy();
  assert.throws(() => app.readPhoneState(), /closed/i);
  assert.equal(controller.commands.size, 0);
});

test("Phone teardown removes exact socket handlers/timers/audio context and ignores late refresh", async () => {
  const added = new Map();
  const removed = [];
  const socket = { on: (event, fn) => added.set(event, fn), off: (event, fn) => removed.push([event, fn]) };
  const { app } = createMockApp({ appClient: { socket, tx: { t: key => key } } });
  await app.initialize();
  let fired = false;
  app._durationTimer = setTimeout(() => { fired = true; }, 10);
  app._searchDebounceTimer = setTimeout(() => { fired = true; }, 10);
  let closed = 0;
  app._dtmfPlayer.ctx = { close: async () => { closed++; } };
  let release;
  // One delayed read is sufficient to prove post-close render is refused.
  app.rpc = async method => method === "VoipRpc.listAccounts" ? new Promise(resolve => { release = resolve; }) : [];
  const pending = app.refresh();
  const html = app.host._innerHTML;
  app.destroy();
  for (const event of ["voip-state-changed", "connect", "app:open-tab"]) {
    assert.ok(removed.some(([name, fn]) => name === event && fn === added.get(event)));
  }
  assert.equal(closed, 1);
  assert.equal(app._dtmfPlayer.ctx, null);
  release([{ accountId: "late", state: "REGISTERED" }]);
  await pending;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fired, false);
  assert.equal(app.host._innerHTML, html);
  app.destroy();
  assert.equal(closed, 1);
});

test("OsPhoneApp initializes dialpad view and accounts properly", async () => {
  const { app } = createMockApp();
  await app.initialize();

  assert.equal(app.view, "dialpad");
  assert.equal(app.accounts.length, 1);
  assert.equal(app.selectedAccountId, "acc-1");

  const brandEl = app.host.querySelector(".phone-brand");
  assert.ok(brandEl);
  assert.match(brandEl.innerHTML || brandEl.textContent || app.host._innerHTML, /Dialer/);
});

/** A contact service with this many contacts, answering as UnifiedContactsService.listContacts does. */
function contactService(contacts, asked = []) {
  return async (method, args = {}) => {
    if (method !== "ContactsRpc.listContacts") return [];
    asked.push(args);
    const found = contacts.filter(c => (!args.starred || c.starred) && (!args.search || c.displayName.toLowerCase().includes(args.search.toLowerCase()) || c.phones.some(({ value }) => value.includes(args.search))));
    return { total: found.length, contacts: found.slice(args.offset || 0, (args.offset || 0) + args.limit) };
  };
}
const many = Array.from({ length: 230 }, (_, i) => ({ id: `c${i}`, displayName: `Person ${String(i).padStart(3, "0")}`, starred: i % 2 === 0, phones: [{ value: `+155501${String(i).padStart(5, "0")}` }] }));
const settled = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

test("the dial pad adds and removes digits, and offers the numbers that fit", async () => {
  const contacts = [{ id: "a", displayName: "Alice", phones: [{ value: "+1 202 555 0147", label: "home" }, { value: "+12025550199", label: "work" }], starred: false }];
  const asked = [];
  const { app } = createMockApp({ rpc: async (method, args) => { if (args?.search) asked.push(args); return method === "ContactsRpc.listContacts" ? { contacts, total: 1 } : []; } });
  await app.initialize();
  for (const digit of "0199") app.appendDigit(digit);
  assert.equal(app.number, "0199");
  await app._suggest();
  assert.deepEqual(asked.at(-1), { hasPhone: true, search: "0199", keypad: true, limit: 4 });
  assert.deepEqual(app.suggestions, [{ name: "Alice", phone: "+12025550199" }], "the number that fits, not the first one");
  app.number = "254";
  await app._suggest();
  assert.equal(app.suggestions.length, 2, "found by name: each of the numbers");
  app.number = "0199";
  app.backspace();
  assert.equal(app.number, "019");
  app.number = "";
  await app._suggest();
  assert.deepEqual(app.suggestions, []);
});

test("every contact is found and every number can be called, however many there are", async () => {
  const contacts = [...many, { id: "z", displayName: "Zed", starred: false, phones: [{ value: "+12025550147", label: "home" }, { value: "+12025550148", label: "work" }] }];
  const asked = [];
  const { app } = createMockApp({ rpc: contactService(contacts, asked) });
  await app.initialize();
  assert.ok(asked.every(({ limit }) => limit <= 100), "the start does not load them all");
  await app.selectView("contacts");
  assert.equal(app.contacts.length, 100);
  assert.match(app._resultsHtml(), /data-show-more/u);
  await app._showMore();
  assert.deepEqual([app.contacts.length, app.contacts[100].displayName], [200, "Person 100"]);
  await app._showMore();
  assert.equal(app.contacts.length, 231);
  assert.doesNotMatch(app._resultsHtml(), /data-show-more/u);
  await app._search("Zed");
  assert.deepEqual(app.contacts.map(c => c.id), ["z"]);
  assert.match(app._resultsHtml(), /data-call-target="\+12025550147".*Home.*data-call-target="\+12025550148"|Home.*data-call-target="\+12025550147".*Work.*data-call-target="\+12025550148"/su);
  await app.selectView("dialpad");
  await settled(5);
  assert.equal(app.contacts.length, 100, "after a search the whole list is back");
});

test("a slow answer to an earlier search never replaces the later one", async () => {
  const waiting = [];
  const { app } = createMockApp({ rpc: async (method, args = {}) => {
    if (method !== "ContactsRpc.listContacts" || !args.search) return [];
    return new Promise(resolve => waiting.push(() => resolve({ total: 1, contacts: [{ id: args.search, displayName: args.search, phones: [{ value: "+12025550147" }] }] })));
  } });
  await app.initialize();
  await app.selectView("contacts");
  const first = app._search("an"), second = app._search("anna");
  waiting[1](); await second;
  waiting[0](); await first;
  assert.deepEqual(app.contacts.map(c => c.id), ["anna"]);
});

test("OsPhoneApp places outbound call via _dial() with selected account", async () => {
  const { app, rpcCalls } = createMockApp();
  await app.initialize();

  app.number = "+15553334444";
  await app._dial();

  const dialCall = rpcCalls.find(c => c.method === "VoipRpc.dial");
  assert.ok(dialCall);
  assert.deepEqual(dialCall.args, { target: "+15553334444", accountId: "acc-1" });
});

test("OsPhoneApp renders active in-call screen with live timer and controls", async () => {
  const { app } = createMockApp({
    rpc: async (method) => {
      if (method === "VoipRpc.listCalls") {
        return [{
          callId: "call-101",
          state: "ESTABLISHED",
          peerUri: "+15550001111",
          displayName: "Support Team",
          establishedAt: new Date(Date.now() - 65000).toISOString(),
          muted: false,
          held: false,
        }];
      }
      return [];
    }
  });

  await app.initialize();

  assert.equal(app.calls.length, 1);
  assert.match(app.host._innerHTML, /phone-active/);
  assert.match(app.host._innerHTML, /Support Team/);
  assert.match(app.host._innerHTML, /\+15550001111/);
  assert.match(app.host._innerHTML, /01:05/); // Formatted elapsed timer ~65s
});

test("OsPhoneApp in-call actions toggle DTMF keypad and send DTMF digits", async () => {
  const { app, rpcCalls } = createMockApp({
    rpc: async (method) => {
      if (method === "VoipRpc.listCalls") {
        return [{
          callId: "call-202",
          state: "ESTABLISHED",
          peerUri: "+15557778888",
          displayName: "Automated IVR",
          establishedAt: new Date().toISOString(),
        }];
      }
      return [];
    }
  });

  await app.initialize();

  // Toggle in-call DTMF keypad
  await app._callAction("toggle-dtmf", "call-202");
  assert.equal(app.inCallKeypadOpen, true);
  assert.match(app.host._innerHTML, /phone-dtmf-drawer/);

  // Click DTMF digits (e.g. '1', '2', '#')
  const dtmfBtns = app.host.querySelectorAll("[data-dtmf-digit]");
  assert.ok(dtmfBtns.length >= 12);

  const digit1 = dtmfBtns.find(b => b.dataset.dtmfDigit === "1");
  assert.ok(digit1);
  digit1.onclick();

  const digitHash = dtmfBtns.find(b => b.dataset.dtmfDigit === "#");
  assert.ok(digitHash);
  digitHash.onclick();

  const dtmfCalls = rpcCalls.filter(c => c.method === "VoipRpc.sendDtmf");
  assert.equal(dtmfCalls.length, 2);
  assert.deepEqual(dtmfCalls[0].args, { callId: "call-202", digits: "1" });
  assert.deepEqual(dtmfCalls[1].args, { callId: "call-202", digits: "#" });
  assert.equal(app.dtmfSentString, "1#");
});

test("OsPhoneApp in-call actions toggle transfer drawer and submit transfer target", async () => {
  const { app, rpcCalls } = createMockApp({
    rpc: async (method) => {
      if (method === "VoipRpc.listCalls") {
        return [{
          callId: "call-303",
          state: "ESTABLISHED",
          peerUri: "+15554443322",
          displayName: "Client Call",
        }];
      }
      return [];
    }
  });

  await app.initialize();

  // Toggle in-call Transfer
  await app._callAction("toggle-transfer", "call-303");
  assert.equal(app.inCallTransferOpen, true);
  assert.match(app.host._innerHTML, /phone-transfer-drawer/);

  const input = app.host.querySelector(".phone-transfer-input");
  assert.ok(input);
  input.value = "1004";

  const confirmBtn = app.host.querySelector("[data-transfer-confirm]");
  assert.ok(confirmBtn);
  if (confirmBtn.onclick) confirmBtn.onclick();
  else confirmBtn.listeners.get("click")?.forEach(fn => fn({}));

  const transferCall = rpcCalls.find(c => c.method === "VoipRpc.transfer");
  assert.ok(transferCall);
  assert.deepEqual(transferCall.args, { callId: "call-303", target: "1004" });
});

// The records as VoipDatabase.history() returns them.
test("Recents tells received, made, missed and declined calls apart, with time and length", async () => {
  const call = (callId, direction, displayName, more = {}) => ({ callId, direction, displayName, peerUri: `+1555000${callId}`, state: "ENDED", reason: "", createdAt: "2026-03-04T10:20:00.000Z", establishedAt: null, duration: 0, disposition: null, ...more });
  const answered = { establishedAt: "2026-03-04T10:20:05.000Z" };
  const calls = [
    call("1", "incoming", "John Doe", { ...answered, duration: 145 }),
    call("2", "incoming", "Nobody Answered", { disposition: "missed" }),
    call("3", "outgoing", "Jane Roe", { ...answered, duration: 3725 }),
    call("4", "incoming", "Turned Away", { disposition: "rejected" }),
    call("5", "incoming", "Before The Update"),
    call("6", "outgoing", "No Reply")
  ];
  const { app } = createMockApp({ rpc: async method => (method === "VoipRpc.getHistory" ? { calls } : []) });
  await app.initialize();
  app.view = "recents";
  const rows = () => app._renderView().split('<div class="phone-row">').slice(1);
  const row = name => rows().find(html => html.includes(name));
  assert.equal(rows().length, 6);
  assert.match(row("John Doe"), /telephone-inbound-fill/u);
  assert.match(row("John Doe"), /2026.*2:25/su);
  assert.match(row("Jane Roe"), /telephone-outbound-fill/u);
  assert.match(row("Jane Roe"), /1:02:05/u);
  assert.match(row("Nobody Answered"), /telephone-x-fill/u);
  assert.match(row("Turned Away"), /telephone-inbound-fill.*Declined/su);
  app.historyFilter = "missed";
  assert.deepEqual(calls.filter(entry => row(entry.displayName)).map(entry => entry.displayName), ["Nobody Answered", "Before The Update"]);
});

test("OsPhoneApp toggles contact favorite starred state via ContactsRpc.setFavorite", async () => {
  const contactsFixture = [
    { id: "c-fav-1", displayName: "David", starred: false, phones: [{ value: "+15558889999" }] }
  ];

  const { app, rpcCalls } = createMockApp({
    rpc: async (method) => {
      if (method === "ContactsRpc.listContacts") return { contacts: contactsFixture };
      return [];
    }
  });

  await app.initialize();
  app.view = "contacts";
  app.render();

  const starBtn = app.host.querySelector("[data-toggle-star]");
  assert.ok(starBtn);
  await starBtn.onclick({ stopPropagation() {} });

  const favCall = rpcCalls.find(c => c.method === "ContactsRpc.setFavorite");
  assert.ok(favCall);
  assert.equal(favCall.args.starred, true);
});

test("a favorite that can't be changed is said in words, and nothing else is tried", async () => {
  const { app, rpcCalls } = createMockApp({
    rpc: async (method) => {
      if (method === "ContactsRpc.listContacts") return { contacts: [{ id: "c1", displayName: "David", starred: false, phones: [{ value: "+15558889999" }] }] };
      if (method === "ContactsRpc.setFavorite") throw new Error("SQLITE_BUSY raw words");
      return [];
    }
  });
  await app.initialize();
  app.view = "contacts";
  app.render();
  const said = [];
  app.notify = (text) => { said.push(text); };
  await app.host.querySelector("[data-toggle-star]").onclick({ stopPropagation() {} });
  assert.deepEqual(said, ["The favorite couldn't be changed. Try again."]);
  assert.equal(rpcCalls.some(c => c.method === "ContactsRpc.updateContact"), false);
});

test("OsPhoneApp opens Add to Contacts modal from call history and creates contact", async () => {
  const historyFixture = [
    { callId: "h-new-1", direction: "INCOMING", state: "ENDED", peerUri: "+15554321098" }
  ];

  const { app, rpcCalls } = createMockApp({
    rpc: async (method) => {
      if (method === "VoipRpc.getHistory") return { calls: historyFixture };
      if (method === "ContactsRpc.listContacts") return { contacts: [] };
      if (method === "ContactsRpc.listSources") return [{ id: "source_local", writable: true }, { id: "source_g", displayName: "ada@example.org", writable: true, isDefault: true }];
      return [];
    }
  });

  await app.initialize();
  app.t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
  app.view = "recents";
  app.render();

  const addBtn = app.host.querySelector("[data-add-contact-num]");
  assert.ok(addBtn);
  await addBtn.onclick({ stopPropagation() {} });

  assert.match(app.host._innerHTML, /saved in ada@example\.org and on this computer/u, "said before it is saved");
  assert.match(app.host._innerHTML, /value="source_local" +>Only on this computer/u);
  assert.equal(app.addContactModalNumber, "+15554321098");
  assert.match(app.host._innerHTML, /phone-modal-card/);

  const nameInput = app.host.querySelector(".phone-modal-name-input");
  assert.ok(nameInput);
  nameInput.value = "New Client";

  const saveBtn = app.host.querySelector("[data-modal-save]");
  assert.ok(saveBtn);
  saveBtn.listeners.get("click")?.forEach(fn => fn({}));

  const createCall = rpcCalls.find(c => c.method === "ContactsRpc.createContact");
  assert.ok(createCall);
  assert.deepEqual(createCall.args, {
    displayName: "New Client",
    phones: [{ value: "+15554321098", label: "mobile" }],
    sourceId: "source_g"
  });
});

test("OsPhoneApp renders multi-call conference legs and handles Call Waiting hold-answer", async () => {
  const multiCallsFixture = [
    { callId: "call-leg-1", state: "ESTABLISHED", displayName: "Primary Caller", peerUri: "+15551111111", establishedAt: new Date().toISOString() },
    { callId: "call-leg-2", state: "INCOMING", displayName: "Waiting Caller", peerUri: "+15552222222" }
  ];

  const { app, rpcCalls } = createMockApp({
    rpc: async (method) => {
      if (method === "VoipRpc.listCalls") return multiCallsFixture;
      return [];
    }
  });

  await app.initialize();
  assert.equal(app.calls.length, 2);
  assert.match(app.host._innerHTML, /phone-active-legs/);
  assert.match(app.host._innerHTML, /Waiting Caller/);

  // Trigger Hold & Answer on incoming leg
  await app._callAction("hold-answer", "call-leg-2");
  const holdAnswerCall = rpcCalls.find(c => c.method === "VoipRpc.holdAndAnswer");
  assert.ok(holdAnswerCall);
  assert.deepEqual(holdAnswerCall.args, { activeCallId: "call-leg-1", incomingCallId: "call-leg-2" });
});

test("OsPhoneApp handles keyboard navigation for digit entry and dialing", async () => {
  const { app, rpcCalls } = createMockApp();
  await app.initialize();

  const preventDefault = () => {};

  // Test typing digits
  app._onKeyDown({ key: "1", preventDefault });
  app._onKeyDown({ key: "8", preventDefault });
  app._onKeyDown({ key: "0", preventDefault });
  app._onKeyDown({ key: "0", preventDefault });
  assert.equal(app.number, "1800");

  // Test backspace
  app._onKeyDown({ key: "Backspace", preventDefault });
  assert.equal(app.number, "180");

  // Test Enter to dial
  app._onKeyDown({ key: "Enter", preventDefault });
  const dialCall = rpcCalls.find(c => c.method === "VoipRpc.dial");
  assert.ok(dialCall);
  assert.deepEqual(dialCall.args, { target: "180", accountId: "acc-1" });

  // Test Escape to clear
  app.number = "999";
  app._onKeyDown({ key: "Escape", preventDefault });
  assert.equal(app.number, "");
});

test("a number from a link fills the dial pad and is called only with the Call button", async () => {
  const { app, rpcCalls } = createMockApp();
  await app.initialize();
  const dialled = () => rpcCalls.filter(call => call.method === "VoipRpc.dial").map(call => call.args.target);
  const enter = () => app._onKeyDown({ key: "Enter", preventDefault() {} });
  app._onOpenTarget({ appId: "org.appmage.Phone", url: "tel:%2B1-555-0100" });
  assert.equal(app.number, "+15550100");
  assert.match(app.host.innerHTML, /comes from a link/u);
  enter(); enter();
  assert.deepEqual(dialled(), [], "the Enter that opened the link, or one more, calls nobody");
  app._onOpenTarget({ appId: "org.appmage.Phone", url: "tel:javascript:x" });
  assert.equal(app.number, "+15550100", "a link without a number changes nothing");
  const call = app.host.querySelector("[data-dial]");
  if (call.onclick) call.onclick({}); else call.listeners.get("click").forEach(fn => fn({}));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(dialled(), ["+15550100"]);
  app.number = "180";
  enter();
  assert.deepEqual(dialled(), ["+15550100", "180"], "a typed number is called with Enter, once");
});

test("a call that could not start says so in plain words", async () => {
  const { app } = createMockApp({ rpc: async method => { if (method === "VoipRpc.dial") throw new Error("SIP 503 at 10.0.0.1"); return []; } });
  await app.initialize();
  delete app.notify;
  const shown = [];
  app.appClient = { notifier: { notify: (message, options) => { shown.push([message, options.type]); } } };
  app.number = "180";
  await app._dial();
  assert.equal(shown.length, 1);
  assert.equal(shown[0][1], "error");
  assert.doesNotMatch(shown[0][0], /SIP|10\.0/u);
});

test("OsPhoneApp renders voicemail tab with message waiting indicators", async () => {
  const { app } = createMockApp({
    rpc: async (method) => {
      if (method === "VoipRpc.listAccounts") {
        return [{ accountId: "acc-vm", label: "Executive Line", voicemail: { enabled: true, target: "*97" } }];
      }
      if (method === "VoipRpc.getVoicemailStatus") {
        return [{ accountId: "acc-vm", newMessages: 3, oldMessages: 5, waiting: true }];
      }
      return [];
    }
  });

  await app.initialize();
  app.t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
  app.view = "voicemail";
  app.render();

  assert.match(app.host._innerHTML, /Executive Line/);
  assert.match(app.host._innerHTML, /New messages: 3\. Saved: 5\./);
  assert.match(app.host._innerHTML, /\*97/);
});

/** The page's focus, for a mock page: focus() makes an element the active one. */
function followFocus(app) {
  app.host.contains = element => { for (let node = element; node; node = node.parentElement) if (node === app.host) return true; return false; };
  const focus = MockElement.prototype.focus;
  MockElement.prototype.focus = function () { globalThis.document.activeElement = this; };
  return () => { MockElement.prototype.focus = focus; };
}
const typeInto = (field, value) => { field.value = value; for (const handler of field.listeners.get("input") || []) handler({ target: field }); field.oninput?.({ target: field }); };

test("the search field stays the same field while the list follows what is typed", async () => {
  const contacts = [{ id: "a", displayName: "Anna Berg", phones: [{ value: "+12025550147" }] }, { id: "b", displayName: "Zoe", phones: [{ value: "+12025550148" }] }];
  const { app } = createMockApp({ rpc: contactService(contacts) });
  await app.initialize();
  app.view = "contacts";
  app.render();
  const field = app.host.querySelector(".phone-search-input");
  typeInto(field, "Anna ");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(app.host.querySelector(".phone-search-input"), field, "the field was replaced: the cursor is gone");
  assert.match(app._resultsHtml(), /Anna Berg/u);
  assert.doesNotMatch(app._resultsHtml(), /Zoe/u);
  app.render();
  assert.equal(app.host.querySelector(".phone-search-input").value, "Anna ", "the text stays as typed, with its capital and its space");
});

test("a call event leaves the person in the field they type in, with their text and cursor", async () => {
  const { app } = createMockApp();
  const restore = followFocus(app);
  try {
    await app.initialize();
    app.host = app.workspaceHost;
    app.host.contains = () => true;
    app.addContactModalNumber = "+12025550147";
    app.render();
    const field = app.host.querySelector(".phone-modal-name-input");
    typeInto(field, "Half a na");
    Object.assign(field, { attributes: [{ name: "data-field", value: "contact-name" }], selectionStart: 4, selectionEnd: 4 });
    field.focus();
    const selections = [];
    MockElement.prototype.setSelectionRange = function (...range) { selections.push(range); };
    const find = app.host.querySelector.bind(app.host);
    app.host.querySelector = selector => find(selector.replace(/^\[data-field="contact-name"\]$/u, ".phone-modal-name-input"));
    app._onVoipEvent({ epoch: "e", sequence: 1, calls: [], voicemail: [{ accountId: "a", newMessages: 1 }], reason: "voip-registration-changed" });
    assert.equal(app.voicemail[0].newMessages, 1, "a message that arrives while the window is open");
    const again = app.host.querySelector(".phone-modal-name-input");
    assert.notEqual(again, field);
    assert.equal(again.value, "Half a na");
    assert.equal(document.activeElement, again);
    assert.deepEqual(selections, [[4, 4, "none"]]);
  } finally { restore(); delete MockElement.prototype.setSelectionRange; }
});

test("a word being composed is not interrupted, but a ringing call is shown at once", async () => {
  const { app } = createMockApp();
  await app.initialize();
  const fire = type => app.host.listeners.get(type).forEach(handler => handler({}));
  app.view = "contacts";
  app.render();
  fire("compositionstart");
  const field = app.host.querySelector(".phone-search-input");
  app.render();
  assert.equal(app.host.querySelector(".phone-search-input"), field);
  fire("compositionend");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.notEqual(app.host.querySelector(".phone-search-input"), field, "drawn when the word is finished");
  fire("compositionstart");
  app._onVoipEvent({ epoch: "e", sequence: 2, calls: [{ callId: "c", state: "INCOMING", peerUri: "+12025550147" }] });
  assert.match(app.host._innerHTML, /Incoming Call/u);
});

const oldCalls = () => [1, 2].map(n => ({ callId: `call-${n}`, direction: "incoming", displayName: `Caller ${n}`, peerUri: ["+12025550141", "+12025550142"][n - 1], state: "ENDED", createdAt: "2026-03-04T10:20:00.000Z" }));
async function recents({ answer, fail = null }) {
  let calls = oldCalls();
  const { app, rpcCalls } = createMockApp({ rpc: async (method, args) => {
    if (method === "VoipRpc.getHistory") return { total: calls.length, calls };
    if (method === "VoipRpc.deleteCall" || method === "VoipRpc.clearHistory") {
      if (fail) throw new Error(fail);
      calls = method === "VoipRpc.clearHistory" ? [] : calls.filter(call => call.callId !== args.callId);
      return { success: true };
    }
    return [];
  } });
  const asked = [], notices = [];
  globalThis.window.AppMageDialog = { request: async request => { asked.push(request); return answer; } };
  await app.initialize();
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  app.notify = (message, type) => notices.push([message, type]);
  await app.selectView("recents");
  const changes = () => rpcCalls.filter(({ method }) => /deleteCall|clearHistory/u.test(method));
  const press = async selector => { const button = app.host.querySelector(selector); if (button.onclick) button.onclick({}); else button.listeners.get("click").forEach(handler => handler({})); await settled(20); };
  return { app, asked, notices, changes, press };
}

test("clearing the history asks first and does nothing when the person cancels", async () => {
  const { app, asked, changes, press } = await recents({ answer: false });
  await press("[data-clear-history]");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].isDestructive, true);
  assert.deepEqual(changes(), []);
  assert.equal(app.history.length, 2);
});

test("one call is deleted after a question that names it, and the others stay", async () => {
  const { app, asked, changes, press } = await recents({ answer: true });
  await press("[data-delete-call]");
  assert.match(asked[0].message, /Caller 1/u);
  assert.deepEqual(changes(), [{ method: "VoipRpc.deleteCall", args: { callId: "call-1" } }]);
  assert.deepEqual(app.history.map(call => call.callId), ["call-2"]);
  await press("[data-clear-history]");
  assert.equal(app.history.length, 0);
});

test("a call that could not be deleted stays in the list, and the person hears it without the raw error", async () => {
  const { app, notices, press } = await recents({ answer: true, fail: "SQLITE_FULL" });
  await press("[data-delete-call]");
  await press("[data-clear-history]");
  assert.equal(app.history.length, 2);
  assert.equal(notices.length, 2);
  assert.ok(notices.every(([message, type]) => type === "error" && !/SQLITE/u.test(message)));
});

test("a list that could not be loaded says so, keeps what it had, and can be tried again", async () => {
  let down = true;
  const { app } = createMockApp({ rpc: async (method, args = {}) => {
    if (down) throw new Error("ECONNREFUSED /run/appmage/sessions/1000");
    if (method === "VoipRpc.getHistory") return { total: 2, calls: oldCalls() };
    return method === "ContactsRpc.listContacts" ? { total: 1, contacts: [{ id: "a", displayName: "Anna", phones: [{ value: "+12025550147" }] }] } : [];
  } });
  await app.initialize();
  const page = async view => { app.view = view; app.render(); return app.host._innerHTML; };
  assert.match(await page("recents"), /could not be loaded/u);
  assert.doesNotMatch(app.host._innerHTML, /No calls found|ECONN/u);
  for (const view of ["contacts", "favorites", "voicemail"]) {
    assert.match(await page(view), /could not be loaded/u, view);
    assert.doesNotMatch(app._resultsHtml(), /No contacts|No favorite/u);
  }
  assert.match(await page("dialpad"), /does not answer/u);
  down = false;
  await page("recents");
  app.host.querySelector("[data-reload]").onclick();
  await settled(10);
  assert.equal(app.history.length, 2);
  assert.doesNotMatch(app.host._innerHTML, /could not be loaded/u);
  down = true;
  await app._loadHistory();
  assert.match(app.host._innerHTML, /could not be loaded.*Caller 1/su, "the calls it had stay below the notice");
});

test("without a calling account the dial pad and Voicemail lead to Settings", async () => {
  const { app, rpcCalls } = createMockApp({ rpc: async () => [] });
  await app.initialize();
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  for (const view of ["dialpad", "voicemail"]) {
    app.view = view;
    app.render();
    app.host.querySelector("[data-open-accounts]").onclick();
    await settled(5);
    assert.deepEqual(rpcCalls.pop(), { method: "DesktopAppRegistryRpc.launchApp", args: { id: "org.appmage.Settings", tab: "online-accounts" } }, view);
  }
  app.accounts = [{ accountId: "a", label: "Work", state: "REGISTERED" }];
  app.view = "dialpad";
  app.render();
  assert.equal(app.host.querySelector("[data-open-accounts]"), null);
});

test("the keys are buttons; a click adds one digit, holding 0 adds +, and the page is not rebuilt", async () => {
  const { app } = createMockApp();
  await app.initialize();
  const key = digit => app.host.querySelectorAll("[data-key]").find(node => node.dataset.key === digit);
  const zero = key("0"), click = button => { button.onmousedown?.({ preventDefault() {} }); button.onpointerdown?.({}); button.onpointerup?.({}); button.onmouseup?.({}); button.onclick({}); };
  assert.equal(zero.tagName, "BUTTON");
  click(zero); click(key("5"));
  assert.equal(app.number, "05");
  assert.equal(key("0"), zero, "a quick second press meets the same key");
  zero.onpointerdown({});
  await settled(560);
  zero.onpointerup({}); zero.onclick({});
  assert.equal(app.number, "05+");
  zero.onclick({}); // Enter or Space on the focused key
  assert.equal(app.number, "05+0");
  const erase = app.host.querySelector(".phone-backspace-btn");
  click(erase);
  assert.equal(app.number, "05+", "one digit, not two");
  erase.onpointerdown({});
  await settled(560);
  erase.onpointerup({}); erase.onclick({});
  assert.equal(app.number, "");
});

test("Enter on a focused button is that button's, and calls nobody", async () => {
  const { app, rpcCalls } = createMockApp();
  await app.initialize();
  app.number = "180";
  const enter = target => app._onKeyDown({ key: "Enter", target, preventDefault() {} });
  enter({ tagName: "BUTTON", closest: () => null });
  assert.ok(!rpcCalls.some(({ method }) => method === "VoipRpc.dial"));
  enter({ closest: () => null });
  assert.ok(rpcCalls.some(({ method }) => method === "VoipRpc.dial"));
});

test("text on the page's surfaces is in the theme's text colours", () => {
  const css = OsPhoneApp.styles.slice(OsPhoneApp.styles.indexOf(".phone-root"));
  for (const rule of css.match(/[^{}]+\{[^{}]*\}/gu)) {
    if (/(?<![-\w])color:[^;]*--os-on-color/u.test(rule)) assert.match(rule, /background: var\(--os-(?:accent|success|danger)|:active|:hover|:is\(/u, rule);
    assert.doesNotMatch(rule, /#f8fafc;|#334155/u);
  }
});

test("Recents asks the service for the search and for Missed, page by page, and shows all calls again afterwards", async () => {
  const all = Array.from({ length: 230 }, (_, n) => ({ callId: `c${n}`, direction: "incoming", disposition: n % 2 ? "missed" : "rejected", displayName: `Caller ${n}`, peerUri: "+12025550147", state: "ENDED", createdAt: "2026-03-04T10:20:00.000Z" }));
  const { app } = createMockApp({ rpc: async (method, args = {}) => {
    if (method !== "VoipRpc.getHistory") return [];
    const found = all.filter(call => (!args.missed || call.disposition === "missed") && (!args.search || call.displayName.toLowerCase().includes(args.search)));
    return { total: found.length, calls: found.slice(args.offset, args.offset + args.limit) };
  } });
  await app.initialize();
  await app.selectView("recents");
  assert.equal(app.history.length, 100);
  await app._search("Caller 229");
  assert.match(app._resultsHtml(), /Caller 229/u);
  assert.doesNotMatch(app._resultsHtml(), /data-show-more|Caller 1</u);
  await app._search("");
  app.historyFilter = "missed"; await app._loadHistory();
  assert.deepEqual([app.history.length, app.totals.history], [100, 115]);
  await app._showMore();
  assert.equal(app.history.length, 115);
  assert.doesNotMatch(app._resultsHtml(), /data-show-more/u);
  app.historyFilter = "all"; await app._search("Caller 229");
  await app.selectView("dialpad"); await settled(5);
  assert.equal(app.history.length, 100);
});

/** A window on calls that a test changes as the engine would; ANSWER gives or throws what an RPC does. */
async function onCall({ calls = [{ callId: "call-1", state: "ESTABLISHED", peerUri: "+12025550141", establishedAt: new Date().toISOString() }], answer = () => ({ success: true }) } = {}) {
  let sequence = 0;
  const { app, rpcCalls } = createMockApp({ rpc: async (method, args) => (method === "VoipRpc.listCalls" ? calls : method === "VoipRpc.listAccounts" ? [{ accountId: "acc-1", label: "Work", state: "REGISTERED" }]
    : method === "VoipRpc.getHistory" ? { calls: [] } : method === "ContactsRpc.listContacts" ? { contacts: [] } : /^(?:Voip|Contacts|Account)Rpc\.(?:get|list)/u.test(method) ? [] : answer(method, args)) });
  const notices = [];
  await app.initialize();
  app.notify = (message, type) => notices.push([message, type]);
  const become = (next) => { calls = next; app._onVoipEvent({ epoch: "e", sequence: sequence += 1, calls: next, foregroundCallId: next[0]?.callId }); };
  return { app, notices, become, asked: (method) => rpcCalls.filter((call) => call.method === method) };
}

test("no button of a call shows the service's own words when it fails", async () => {
  const { app, notices } = await onCall({ answer: () => { throw new Error("error processing command (Invalid argument [22])"); } });
  for (const action of ["answer", "reject", "hangup", "detach-agent", "hold", "mute", "swap", "hold-answer"]) await app._callAction(action, "call-1");
  await app._callAction("toggle-dtmf", "call-1");
  app.host.querySelectorAll("[data-dtmf-digit]")[0].onclick();
  await settled();
  await app._callAction("toggle-transfer", "call-1");
  app.host.querySelector(".phone-transfer-input").value = "1004";
  await app.host.querySelector("[data-transfer-confirm]").onclick();
  assert.equal(notices.length, 10);
  assert.ok(notices.every(([message, type]) => type === "error" && message && !/Invalid argument/u.test(message)), JSON.stringify(notices));
  assert.equal(app.inCallTransferOpen, true, "what was typed stays, to try again");
});

test("the keys and the transfer of one call are gone at the next one", async () => {
  const { app, become } = await onCall();
  await app._callAction("toggle-dtmf", "call-1");
  for (const digit of "4711") await app._sendTone("call-1", digit);
  app.transferTarget = "1004";
  become([{ callId: "call-1", state: "HELD", held: true, peerUri: "+12025550141" }]);
  assert.equal(app.dtmfSentString, "4711", "the same call keeps them");
  become([]);
  become([{ callId: "call-2", state: "ESTABLISHED", peerUri: "+12025550142" }]);
  assert.deepEqual([app.inCallKeypadOpen, app.dtmfSentString, app.transferTarget], [false, "", ""]);
  assert.doesNotMatch(app.host._innerHTML, /4711/u);
});

test("pressing Transfer twice hands the call on once", async () => {
  let done;
  const { app, asked } = await onCall({ answer: () => new Promise((resolve) => { done = resolve; }) });
  await app._callAction("toggle-transfer", "call-1");
  app.host.querySelector(".phone-transfer-input").value = "1004";
  const button = app.host.querySelector("[data-transfer-confirm]");
  const first = button.onclick();
  await button.onclick();
  done({ success: true });
  await first;
  assert.equal(asked("VoipRpc.transfer").length, 1);
});

test("one press is one call, one contact and one button of the call, however often it is pressed", async () => {
  const waiting = [];
  const { app, asked } = await onCall({ calls: [], answer: () => new Promise((resolve) => { waiting.push(resolve); }) });
  const twice = async (press) => { const both = [press(), press()]; await settled(); waiting.splice(0).forEach((go) => go({ success: true })); await Promise.all(both); };
  app.number = "+12025550141";
  await twice(() => app._dial());
  assert.equal(asked("VoipRpc.dial").length, 1);
  await twice(() => app._callAction("hangup", "call-1"));
  assert.equal(asked("VoipRpc.hangup").length, 1);
  await app._openAddContact("+12025550141");
  app.host.querySelector(".phone-modal-name-input").value = "Anna";
  const field = app.host.querySelector(".phone-modal-name-input");
  field.listeners.get("keydown")?.forEach((press) => press({ key: "Enter", isComposing: true, preventDefault() {} }));
  assert.equal(asked("ContactsRpc.createContact").length, 0, "Enter that ends a composed word saves nothing");
  const enter = () => field.listeners.get("keydown").forEach((press) => press({ key: "Enter", preventDefault() {} }));
  enter(); enter();
  await settled();
  waiting.splice(0).forEach((go) => go({ success: true }));
  await settled(5);
  assert.equal(asked("ContactsRpc.createContact").length, 1);
  assert.equal(app.addContactModalNumber, null);
  await app._openAddContact("+12025550141");
  app.host.querySelector(".phone-modal-card").listeners.get("keydown").forEach((press) => press({ key: "Escape", stopPropagation() {} }));
  assert.equal(app.addContactModalNumber, null);
});

test("a deleted call and a cleared history are read back from the service, not from the window's own list", async () => {
  // A service that says yes and deletes nothing.
  const { app, asked, press, notices } = await recents({ answer: true });
  const rpc = app.rpc.bind(app);
  app.rpc = async (method, args) => (/deleteCall|clearHistory/u.test(method) ? { success: true } : rpc(method, args));
  await press("[data-delete-call]");
  await press("[data-clear-history]");
  assert.equal(asked.length, 2);
  assert.equal(app.history.length, 2);
  assert.deepEqual(notices.map(([, type]) => type), ["error", "error"]);
});

test("a caller who is no contact is shown and saved as a number, not as an address on the line's server", async () => {
  const peerUri = "sip:+12025550141@pbx.example.test;transport=tls";
  const { app } = await onCall({ calls: [{ callId: "call-1", state: "ESTABLISHED", peerUri, displayName: peerUri }] });
  assert.doesNotMatch(app.host._innerHTML, /pbx\.example|transport=/u);
  assert.match(app.host._innerHTML, /\+12025550141/u);
  app.history = [{ callId: "old", direction: "incoming", peerUri, displayName: peerUri, createdAt: new Date().toISOString() }];
  app.view = "recents";
  app.contacts = [];
  const rows = app._resultsHtml();
  assert.match(rows, /data-add-contact-num="\+12025550141"/u);
  assert.doesNotMatch(rows.replace(/data-call-target="[^"]*"/gu, ""), /pbx\.example/u);
  app.contacts = [{ id: "a", displayName: "Anna", phones: [{ value: "+1 202 555 0141" }] }];
  assert.doesNotMatch(app._resultsHtml(), /data-add-contact-num/u, "a saved number is known however it was written");
});

test("the Assistant can search, filter, show more and fill in a number, and places no call by it", async () => {
  const calls = Array.from({ length: 130 }, (_, i) => ({ callId: `c${i}`, direction: "incoming", displayName: i === 7 ? "Zed" : `Person ${i}`, peerUri: `+155501${String(i).padStart(5, "0")}`, establishedAt: i % 2 ? "2026-01-01T00:00:00Z" : null, createdAt: "2026-01-01T00:00:00Z" }));
  let down = false;
  const { app, rpcCalls } = createMockApp({ rpc: async (method, args = {}) => {
    if (down) throw new Error("down");
    if (method !== "VoipRpc.getHistory") return [];
    const found = calls.filter((call) => (!args.missed || !call.establishedAt) && (!args.search || call.displayName.toLowerCase().includes(args.search)));
    return { total: found.length, calls: found.slice(args.offset, args.offset + args.limit) };
  } });
  await app.initialize();
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  const run = (id, input = {}) => app.applicationContract.execute(id, input);
  await assert.rejects(run("phone.search.set", { text: "zed" }), "the dial pad has no list to search");
  await run("phone.view.select", "recents");
  await settled(5);
  assert.equal((await run("phone.list.more")).result.shown, 130);
  await assert.rejects(run("phone.list.more"), "there is no more");
  assert.equal((await run("phone.search.set", { text: "Zed" })).result.found, 1);
  assert.match(app.host._innerHTML, /value="Zed"/u, "the field shows what is searched");
  await run("phone.search.set", { text: "" });
  assert.equal((await run("phone.history.filter.set", { filter: "missed" })).result.found, 65);
  await run("phone.number.set", { number: "+12025550141" });
  assert.equal(app.view, "dialpad");
  assert.match(app.host._innerHTML, /filled in for you/u);
  app._dialByKey();
  assert.equal(rpcCalls.filter(({ method }) => method === "VoipRpc.dial").length, 0, "Enter does not call what the person did not type");
  await run("phone.view.select", "recents");
  await settled(5);
  down = true;
  await assert.rejects(run("phone.search.set", { text: "zed" }), "a search that could not be done is not reported as done");
});

test("digits typed on the keyboard go to the call while its keypad is open", async () => {
  const listeners = [];
  const before = globalThis.window.addEventListener;
  globalThis.window.addEventListener = (type, listener) => { if (type === "keydown") listeners.push(listener); };
  const { app, asked } = await onCall();
  globalThis.window.addEventListener = before;
  const type = (key, repeat = false) => listeners.at(-1)({ key, repeat, target: null, preventDefault() {} });
  type("5");
  assert.equal(asked("VoipRpc.sendDtmf").length, 0);
  await app._callAction("toggle-dtmf", "call-1");
  type("5");
  await settled();
  assert.deepEqual(asked("VoipRpc.sendDtmf").map(({ args }) => args), [{ callId: "call-1", digits: "5" }]);
  type("5", true); type("5", true); // held down
  await settled();
  assert.equal(asked("VoipRpc.sendDtmf").length, 1);
});
