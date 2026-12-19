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
  try { for (const app of fixtures.splice(0)) app.destroy(); }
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
  assert.deepEqual(extracted.commands.map(c => c.id).sort(), ["phone.account.select", "phone.view.select"]);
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

test("OsPhoneApp handles dialpad digit appending, backspacing, and T9 contact matching", async () => {
  const contactsFixture = [
    { id: "c-1", displayName: "Alice Smith", phones: [{ value: "+15551234567" }] },
    { id: "c-2", displayName: "Bob Builder", phones: [{ value: "+15559876543" }] }
  ];

  const { app } = createMockApp({
    rpc: async (method) => {
      if (method === "ContactsRpc.listContacts") return { contacts: contactsFixture };
      return [];
    }
  });

  await app.initialize();
  assert.equal(app.number, "");

  // Append digits
  app.appendDigit("5");
  app.appendDigit("5");
  app.appendDigit("5");
  assert.equal(app.number, "555");

  // Matches contacts containing 555 in phone number
  const matches = app._getMatchingContacts("555");
  assert.equal(matches.length, 2);
  assert.equal(matches[0].contact.displayName, "Alice Smith");

  // T9 match test (25423 -> ALICE)
  const t9Matches = app._getMatchingContacts("25423");
  assert.equal(t9Matches.length, 1);
  assert.equal(t9Matches[0].contact.displayName, "Alice Smith");

  // Backspace deletes one character
  app.backspace();
  assert.equal(app.number, "55");

  app.backspace();
  app.backspace();
  assert.equal(app.number, "");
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

test("OsPhoneApp renders recents history with directional indicators and filters missed calls", async () => {
  const historyFixture = [
    { callId: "h-1", direction: "INCOMING", state: "ENDED", reason: "NORMAL_CLEARING", displayName: "John Doe", peerUri: "+15551112222", durationSec: 145 },
    { callId: "h-2", direction: "INCOMING", state: "ENDED", reason: "MISSED", displayName: "Spam Caller", peerUri: "+15559990000" },
    { callId: "h-3", direction: "OUTGOING", state: "ENDED", reason: "NORMAL_CLEARING", displayName: "Jane Roe", peerUri: "+15553334444", durationSec: 60 }
  ];

  const { app } = createMockApp({
    rpc: async (method) => {
      if (method === "VoipRpc.getHistory") return { calls: historyFixture };
      return [];
    }
  });

  await app.initialize();
  app.view = "recents";
  app.render();

  assert.match(app.host._innerHTML, /John Doe/);
  assert.match(app.host._innerHTML, /Spam Caller/);
  assert.match(app.host._innerHTML, /Jane Roe/);

  // Filter Missed calls
  app.historyFilter = "missed";
  app.render();

  const renderedContent = app._renderView();
  assert.match(renderedContent, /Spam Caller/);
  assert.doesNotMatch(renderedContent, /John Doe/);
  assert.doesNotMatch(renderedContent, /Jane Roe/);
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

  const favCall = rpcCalls.find(c => c.method === "ContactsRpc.setFavorite" || c.method === "ContactsRpc.updateContact");
  assert.ok(favCall);
  assert.equal(favCall.args.starred || favCall.args.contact?.starred, true);
});

test("OsPhoneApp opens Add to Contacts modal from call history and creates contact", async () => {
  const historyFixture = [
    { callId: "h-new-1", direction: "INCOMING", state: "ENDED", peerUri: "+15554321098" }
  ];

  const { app, rpcCalls } = createMockApp({
    rpc: async (method) => {
      if (method === "VoipRpc.getHistory") return { calls: historyFixture };
      if (method === "ContactsRpc.listContacts") return { contacts: [] };
      return [];
    }
  });

  await app.initialize();
  app.view = "recents";
  app.render();

  const addBtn = app.host.querySelector("[data-add-contact-num]");
  assert.ok(addBtn);
  addBtn.onclick({ stopPropagation() {} });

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
    phones: [{ value: "+15554321098", label: "mobile" }]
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
  app.view = "voicemail";
  app.render();

  assert.match(app.host._innerHTML, /Executive Line/);
  assert.match(app.host._innerHTML, /3 new messages/);
  assert.match(app.host._innerHTML, /5 saved/);
  assert.match(app.host._innerHTML, /\*97/);
});
