import test from "node:test";
import assert from "node:assert/strict";
import { TerminalSurface, parseOsc52, sanitizePasteText, isMultilinePaste, OSC52_MAX_CHARS } from "../../system-ui-server/src/client/components/terminal/TerminalSurface.js";
import { HotkeyManager } from "../../system-ui-server/src/client/core/HotkeyManager.js";

// Spec: ../docs/usage.md, "Expected behaviour". Each test names the rule it checks.

const b64 = text => Buffer.from(text, "utf8").toString("base64");

/** A surface with a fake xterm and socket: records what reaches the PTY and what prompts appear. */
function surface({ bracketed = true } = {}) {
  const sent = [];
  const emitted = [];
  const prompts = [];
  const logs = [];
  const item = Object.create(TerminalSurface.prototype);
  Object.assign(item, {
    streamToken: "stream", session: { id: "tab-1" }, replaying: false, prompt: null,
    terminal: { modes: { bracketedPasteMode: bracketed }, paste: text => sent.push(text), getSelection: () => "" },
    appClient: { socket: { emit: (name, payload) => emitted.push({ name, payload }) } },
    log: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
    t: (key, values) => key.replace(/\{(\w+)\}/gu, (_, name) => String(values?.[name] ?? "")),
    focus() {}
  });
  // the real showPrompt needs a DOM; this records the same contract (one prompt, confirm/cancel callbacks)
  item.showPrompt = function (options) {
    this.dismissPrompt();
    const prompt = { ...options, element: { remove() {} }, sessionId: this.session?.id };
    prompt.confirm = () => { if (this.prompt === prompt) { this.prompt = null; options.onConfirm?.(); } };
    prompt.cancel = () => { if (this.prompt === prompt) { this.prompt = null; options.onCancel?.(); } };
    this.prompt = prompt;
    prompts.push(prompt);
    return prompt;
  };
  return { item, sent, emitted, prompts, logs };
}

async function withClipboard(clipboard, run) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { clipboard }, configurable: true, writable: true });
  try { return await run(); } finally {
    if (saved) Object.defineProperty(globalThis, "navigator", saved); else delete globalThis.navigator;
  }
}

test("paste rule: control characters other than tab/newline are removed, so ESC[201~ cannot end a bracketed paste", () => {
  assert.equal(sanitizePasteText("echo a\x1b[201~; rm -rf ~\x07\tok\r\n"), "echo a[201~; rm -rf ~\tok\r\n");
  assert.equal(sanitizePasteText("x\u009b31mred\u0000"), "x31mred", "C1 CSI and NUL are removed too");
  assert.equal(sanitizePasteText("naïve € 日本"), "naïve € 日本", "printable Unicode is kept");
});

test("paste rule: keys/menu paste goes through xterm's paste (bracketed, CR newlines), never raw to the PTY", async () => {
  const { item, sent, emitted } = surface({ bracketed: true });
  const done = await withClipboard({ readText: async () => "echo ONE\necho TWO\x1b[201~" }, () => item.pasteClipboard());
  assert.equal(done, true);
  assert.deepEqual(sent, ["echo ONE\necho TWO[201~"], "one sanitized paste through the terminal's own bracketed path");
  assert.equal(emitted.filter(entry => entry.name === "terminal:input").length, 0, "no raw input frame bypasses bracketing");
});

test("paste rule: without bracketed paste a multi-line paste asks first; Cancel sends nothing, Paste sends once", async () => {
  const { item, sent, prompts } = surface({ bracketed: false });
  const cancelled = item.pasteText("echo a\necho b\n");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].message, /^Paste 2 lines\?$/u);
  assert.deepEqual(sent, [], "nothing is sent before the answer");
  prompts[0].cancel();
  assert.equal(await cancelled, false);
  assert.deepEqual(sent, []);
  const approved = item.pasteText("echo a\necho b");
  prompts[1].confirm();
  assert.equal(await approved, true);
  assert.deepEqual(sent, ["echo a\necho b"]);
  // one line (even with a trailing newline) behaves like other terminals and pastes directly
  assert.equal(await item.pasteText("ls -l\n"), true);
  assert.equal(prompts.length, 2);
  assert.equal(isMultilinePaste("ls\n"), false);
  assert.equal(isMultilinePaste("a\r\nb"), true);
});

test("paste rule: an empty or all-control paste reports that nothing was pasted", async () => {
  const { item, sent } = surface();
  assert.equal(await item.pasteText("\x1b\x07"), false);
  assert.deepEqual(sent, []);
});

test("paste rule: a pending paste question is cancelled when the tab changes", async () => {
  const { item, sent } = surface({ bracketed: false });
  const pending = item.pasteText("a\nb");
  item.dismissPrompt(); // what connect() does on a tab change
  assert.equal(await pending, false);
  assert.deepEqual(sent, []);
});

test("key rule: Ctrl+Shift+V pastes once and suppresses the browser's own paste; Ctrl+Shift+C copies once", () => {
  const { item } = surface();
  let pastes = 0; let copies = 0;
  item.pasteClipboard = () => { pastes += 1; return Promise.resolve(true); };
  item.copySelection = () => { copies += 1; return Promise.resolve(true); };
  const key = code => ({ type: "keydown", ctrlKey: true, shiftKey: true, code, key: code.slice(3).toLowerCase(), prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } });
  const v = key("KeyV");
  assert.equal(item.handleTerminalKey(v), false);
  assert.equal(v.prevented, true, "the native paste would deliver the text a second time");
  const c = key("KeyC");
  assert.equal(item.handleTerminalKey(c), false);
  assert.equal(c.prevented, true);
  assert.equal(pastes, 1); assert.equal(copies, 1);
  const plain = { type: "keydown", ctrlKey: true, shiftKey: false, code: "KeyV", key: "v", preventDefault() { throw new Error("plain Ctrl+V belongs to the program"); } };
  assert.equal(item.handleTerminalKey(plain), true);
});

test("key rule: Ctrl+Shift+V reaches the shell once although the app has the same shortcut, also when the key is held", async () => {
  const saved = { document: globalThis.document, Element: globalThis.Element };
  const listeners = [];
  globalThis.document = { addEventListener: (type, listener) => listeners.push(listener), removeEventListener() {} };
  globalThis.Element = class {};
  try {
    const { item, sent } = surface({ bracketed: true });
    const hotkeys = new HotkeyManager({ appClient: { Logger: class { warn() {} } } });
    hotkeys.register("paste", { key: "v", ctrlKey: true, shiftKey: true }, "Paste", () => item.pasteClipboard());
    const press = repeat => {
      const event = { type: "keydown", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, code: "KeyV", key: "V", repeat, target: null,
        preventDefault() {}, stopPropagation() { this.stopped = true; } };
      item.handleTerminalKey(event);
      if (!event.stopped) for (const listener of listeners) listener(event); // the event bubbles to the document
    };
    await withClipboard({ readText: async () => "banana" }, async () => { press(false); press(true); await new Promise(resolve => setImmediate(resolve)); });
    assert.deepEqual(sent, ["banana"]);
  } finally { Object.assign(globalThis, saved); }
});

test("paste rule: a native paste (middle click, Shift+Insert) is taken over whole and delivered once", async () => {
  const saved = globalThis.document;
  const { item, sent } = surface({ bracketed: true });
  const handlers = {};
  globalThis.document = { getElementById: () => ({}), head: { appendChild() {} }, querySelector: () => ({}) };
  try {
    item.el = () => ({ setAttribute() {}, appendChild() {}, addEventListener: (type, handler, capture) => { handlers[type] = { handler, capture }; } });
    item.appClient.socket.on = () => {};
    await item.initialize().catch(() => {}); // the listener is attached before the libraries, which a test has not
  } finally { globalThis.document = saved; }
  const event = { target: { closest: () => ({}) }, clipboardData: { getData: () => "apple" }, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  handlers.paste.handler(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["apple"]);
  assert.equal(handlers.paste.capture, true, "before xterm's own paste listeners");
  assert.equal(event.prevented && event.stopped, true);
});

test("OSC 52 rule: valid writes decode UTF-8 and multiline text; reads and bad input are refused", () => {
  assert.deepEqual(parseOsc52(`c;${b64("héllo\nwörld €")}`), { action: "write", text: "héllo\nwörld €" });
  assert.deepEqual(parseOsc52(`;${b64("x")}`), { action: "write", text: "x" });
  assert.equal(parseOsc52(`ps;${b64("x")}`).action, "write");
  assert.equal(parseOsc52(`c;${b64("ab").replace(/=+$/u, "")}`).action, "write", "unpadded base64 is accepted");
  assert.deepEqual(parseOsc52("c;?"), { action: "read" });
  assert.equal(parseOsc52("c;not base64!").reason, "base64");
  assert.equal(parseOsc52(`0;${b64("x")}`).reason, "selector");
  assert.equal(parseOsc52(`c\x1b;${b64("x")}`).reason, "selector");
  assert.equal(parseOsc52("c;").reason, "empty");
  assert.equal(parseOsc52("nosemicolon").reason, "malformed");
  assert.equal(parseOsc52(`c;${Buffer.from([0xff, 0xfe]).toString("base64")}`).reason, "encoding");
  assert.equal(parseOsc52(`c;${b64("a".repeat(OSC52_MAX_CHARS))}`).action, "write");
  assert.equal(parseOsc52(`c;${b64("a".repeat(OSC52_MAX_CHARS + 1))}`).reason, "too-large");
  assert.equal(parseOsc52(`c;${"A".repeat(1_000_000)}`).reason, "too-large", "huge payloads are refused before decoding");
});

test("OSC 52 rule: a write waits for the user's Copy; read is refused silently; payload never logged", async () => {
  const { item, prompts, logs } = surface();
  const written = [];
  await withClipboard({ writeText: async text => { written.push(text); } }, async () => {
    assert.equal(item.handleClipboardSequence("c;?"), true, "consumed, nothing replied");
    assert.equal(prompts.length, 0);
    assert.equal(item.handleClipboardSequence(`c;${b64("SECRET-PAYLOAD\nline 2")}`), true);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0].message, /copy 21 characters/u);
    assert.equal(prompts[0].detail, "SECRET-PAYLOAD\nline 2", "the user sees what will be copied");
    assert.deepEqual(written, [], "nothing is written before the click");
    // a second request while one waits is dropped, not queued or stacked
    item.handleClipboardSequence(`c;${b64("other")}`);
    assert.equal(prompts.length, 1);
    prompts[0].confirm();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(written, ["SECRET-PAYLOAD\nline 2"]);
    // Deny writes nothing
    item.handleClipboardSequence(`c;${b64("denied")}`);
    prompts[1].cancel();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(written, ["SECRET-PAYLOAD\nline 2"]);
  });
  assert.equal(JSON.stringify(logs).includes("SECRET-PAYLOAD"), false);
  assert.equal(JSON.stringify(logs).includes(b64("SECRET-PAYLOAD")), false);
});

test("OSC 52 / notification rule: replayed backlog never prompts or notifies again", () => {
  const { item, prompts } = surface();
  let notified = 0;
  item.rpc = async () => { notified += 1; };
  item.replaying = true;
  item.handleClipboardSequence(`c;${b64("old")}`);
  item.handleNotificationSequence(9, "old notification");
  assert.equal(prompts.length, 0);
  assert.equal(notified, 0);
});

test("OSC 52 rule: connect() to another tab marks the backlog as replay and cancels a waiting request", async () => {
  const { item, prompts } = surface();
  let callback = null;
  item.prepare = async () => {};
  item.scheduleFit = () => {};
  Object.assign(item.terminal, { reset() {}, focus() {}, write: (_data, done) => { callback = done; } });
  item.handleClipboardSequence(`c;${b64("pending")}`);
  let cancelled = false;
  item.prompt.onCancel = () => { cancelled = true; };
  await item.connect({ id: "tab-2", streamToken: "s2", backlog: `\x1b]52;c;${b64("old")}\x07` });
  assert.equal(cancelled, true);
  assert.equal(item.prompt, null);
  assert.equal(item.replaying, true, "the backlog is being replayed");
  callback();
  assert.equal(item.replaying, false, "live output after the backlog is handled normally");
  assert.equal(prompts.length, 1);
});

test("link rule: only http(s) links ask, and the real address is shown before anything opens", () => {
  const { item, prompts } = surface();
  const opened = [];
  item.appClient.platform = { openExternalUrl: async url => { opened.push(url); } };
  item.confirmOpenLink("javascript:alert(1)");
  item.confirmOpenLink("file:///etc/passwd");
  assert.equal(prompts.length, 0);
  item.confirmOpenLink("https://example.com/real?x=1");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].detail, "https://example.com/real?x=1");
  assert.deepEqual(opened, []);
  prompts[0].confirm();
  assert.deepEqual(opened, ["https://example.com/real?x=1"]);
});

test("a clipboard that refuses is told in the terminal, for the keys, the menu and a program's request", async () => {
  const { item, prompts, sent } = surface();
  item.container ??= {};
  item.terminal.getSelection = () => "text";
  const refuse = async () => { throw Object.assign(new Error("no"), { name: "NotAllowedError" }); };
  await withClipboard({ writeText: refuse, readText: refuse }, async () => {
    assert.equal(await item.copySelection(), false);
    assert.equal(await item.pasteClipboard(), false);
    item.prompt = null;
    item.handleClipboardSequence(`c;${b64("wanted")}`);
    prompts.at(-1).confirm();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.deepEqual(prompts.map(prompt => prompt.message).filter((_, index) => index !== 2), ["Could not copy to clipboard", "The clipboard could not be read.", "Could not copy to clipboard"]);
  assert.deepEqual(sent, []);
});
