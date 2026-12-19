import test from "node:test";
import assert from "node:assert/strict";

globalThis.location = globalThis.location || { pathname: "/agent", search: "", hash: "" };
globalThis.window = globalThis.window || globalThis;

import { AgentMessageTimeline } from "../src/client/components/AgentMessageTimeline.js";
import { AgentComposer } from "../src/client/components/AgentComposer.js";
import { AgentThreadSidebar } from "../src/client/components/AgentThreadSidebar.js";

// Minimal DOM mocks for Node.js test environment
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
    // Simple mock parser for test assertions and querySelector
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
      const dataMatches = attrs.matchAll(/data-([a-zA-Z0-9_-]+)=["']([^"']*)["']/gi);
      for (const dm of dataMatches) {
        const key = dm[1].replace(/-([a-z0-9])/gi, (_, l) => l.toUpperCase());
        el.dataset[key] = dm[2];
      }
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

  get parentNode() {
    return this.parentElement;
  }

  append(...items) {
    for (const item of items) {
      if (typeof item === "string") {
        const textNode = new MockElement("#text");
        textNode.textContent = item;
        this.appendChild(textNode);
      } else if (item) {
        this.appendChild(item);
      }
    }
  }

  insertBefore(newNode, refNode) {
    this._hasManualChildren = true;
    const idx = this.children.indexOf(refNode);
    if (idx === -1) return this.appendChild(newNode);
    newNode.parentElement = this;
    this.children.splice(idx, 0, newNode);
    return newNode;
  }

  remove() {
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx !== -1) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
  }

  addEventListener(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
  }

  removeEventListener(event, handler) {
    this.listeners.get(event)?.delete(handler);
  }

  querySelector(selector) {
    if (selector.includes(",")) {
      const subSelectors = selector.split(",").map(s => s.trim()).filter(Boolean);
      for (const s of subSelectors) {
        const found = this.querySelector(s);
        if (found) return found;
      }
      return null;
    }
    const parts = selector.trim().split(/\s+/);
    if (parts.length === 1) {
      const p = parts[0];
      if (p.startsWith(".")) {
        const cls = p.slice(1).split(".")[0];
        return this._find(el => (el.className || "").split(/\s+/).includes(cls));
      }
      if (p.startsWith("[")) {
        const match = p.match(/\[([a-zA-Z0-9_-]+)(?:=(?:["']?)([^"']*)(?:["']?))?\]/);
        if (match) {
          const attr = match[1];
          const val = match[2];
          const camel = attr.startsWith("data-") ? attr.slice(5).replace(/-([a-z])/g, (_, l) => l.toUpperCase()) : null;
          return this._find(el => {
            if (camel && el.dataset?.[camel] !== undefined) {
              return val === undefined || el.dataset[camel] === val;
            }
            return false;
          });
        }
      }
      return this._find(el => el.tagName.toLowerCase() === p.toLowerCase());
    }
    const first = this.querySelector(parts[0]);
    return first ? first.querySelector(parts.slice(1).join(" ")) : null;
  }

  querySelectorAll(selector) {
    if (selector.includes(",")) {
      const subSelectors = selector.split(",").map(s => s.trim()).filter(Boolean);
      const set = new Set();
      for (const s of subSelectors) {
        for (const el of this.querySelectorAll(s)) set.add(el);
      }
      return Array.from(set);
    }
    const parts = selector.trim().split(/\s+/);
    if (parts.length === 1) {
      const p = parts[0];
      const results = [];
      if (p.startsWith(".")) {
        const cls = p.slice(1).split(".")[0];
        this._findAll(el => (el.className || "").split(/\s+/).includes(cls), results);
      } else if (p.startsWith("[")) {
        const match = p.match(/\[([a-zA-Z0-9_-]+)(?:=(?:["']?)([^"']*)(?:["']?))?\]/);
        if (match) {
          const attr = match[1];
          const val = match[2];
          const camel = attr.startsWith("data-") ? attr.slice(5).replace(/-([a-z])/g, (_, l) => l.toUpperCase()) : null;
          this._findAll(el => {
            if (camel && el.dataset?.[camel] !== undefined) {
              return val === undefined || el.dataset[camel] === val;
            }
            return false;
          }, results);
        }
      } else {
        this._findAll(el => el.tagName.toLowerCase() === p.toLowerCase(), results);
      }
      return results;
    }
    const first = this.querySelector(parts[0]);
    return first ? first.querySelectorAll(parts.slice(1).join(" ")) : [];
  }

  setAttribute(name, value) {
    (this.attributes ||= {})[name] = String(value);
    if (name.startsWith("data-") && this.dataset) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, l) => l.toUpperCase())] = String(value);
  }

  getAttribute(name) { return this.attributes?.[name] ?? null; }

  _find(predicate) {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const found = child._find?.(predicate);
      if (found) return found;
    }
    return null;
  }

  _findAll(predicate, results) {
    for (const child of this.children) {
      if (predicate(child)) results.push(child);
      child._findAll?.(predicate, results);
    }
  }
}

globalThis.document = {
  createElement: tag => new MockElement(tag),
  head: new MockElement("head"),
  querySelector: () => null,
  addEventListener() {},
  removeEventListener() {}
};

globalThis.window = {
  location: { pathname: "/agent", search: "", hash: "" },
  document: globalThis.document,
  addEventListener() {},
  removeEventListener() {},
  MutationObserver: class { observe() {} disconnect() {} }
};
// The app's own intervals must not keep this process alive after the last test.
const startInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => { const timer = startInterval(...args); timer.unref?.(); return timer; };
globalThis.getComputedStyle = () => ({ maxBlockSize: "220px", borderBlockStartWidth: "1px", borderBlockEndWidth: "1px" });

test("AgentMessageTimeline renders thought process folds for reasoning tokens", () => {
  const host = { t: key => key, log: console };
  const timeline = new AgentMessageTimeline(host);

  const contentWithThink = "<think>Analyzing user request for system status</think>\nHere is the system status.";
  const rendered = timeline._renderMarkdown(contentWithThink);

  assert.match(rendered, /aga-thought-fold/);
  assert.match(rendered, /Thought Process/);
  assert.match(rendered, /Analyzing user request for system status/);
  assert.match(rendered, /Here is the system status/);
});

test("AgentMessageTimeline renders interactive tool execution accordion with icons and I/O cards", () => {
  const host = { t: key => key, log: console };
  const timeline = new AgentMessageTimeline(host);

  const toolActivity = [
    {
      callId: "call-1",
      toolName: "system_info",
      description: "Inspect system load and memory",
      args: { verbose: true },
      outcome: "succeeded",
      resultSummary: "CPU: 12%, Memory: 4.2GB used"
    },
    {
      callId: "call-2",
      toolName: "run_shell",
      description: "Run git status",
      args: { command: "git status" },
      outcome: "running"
    }
  ];

  // Collapsed state by default (no open class)
  const collapsed = timeline._renderToolActivity(toolActivity, "msg-1");
  assert.match(collapsed, /aga-tool-group/);
  assert.match(collapsed, /Working…|Ran \d+ steps?/);
  assert.match(collapsed, /bi-cpu-fill/);
  assert.match(collapsed, /bi-terminal-fill/);
  assert.doesNotMatch(collapsed, /aga-tool-group open/);

  // Expanded group state
  timeline._expandedTools.add("msg-1:g0");
  const expandedGroup = timeline._renderToolActivity(toolActivity, "msg-1");
  assert.match(expandedGroup, /aga-tool-group open/);

  // Expanded tool detail state
  timeline._expandedTools.add("msg-1:g0:call-1");
  const expandedDetail = timeline._renderToolActivity(toolActivity, "msg-1");
  assert.match(expandedDetail, /aga-tool-row expanded/);
  assert.match(expandedDetail, /Input \/ Parameters/);
  assert.match(expandedDetail, /&quot;verbose&quot;:\s*true/);
  assert.match(expandedDetail, /Output \/ Result/);
  assert.match(expandedDetail, /CPU: 12%, Memory: 4.2GB used/);
});

test("AgentMessageTimeline mounts embedded voice mode panel with controls and waveform", () => {
  const host = { t: key => key, log: console };
  const callbacks = {
    onInterruptVoice: () => {},
    onSetVoiceMuted: () => {},
    onToggleVoiceMode: () => {}
  };
  const timeline = new AgentMessageTimeline(host, callbacks);
  const parent = new MockElement("div");
  timeline.mount(parent);

  timeline.render({
    messages: [],
    agentName: "Spark",
    voiceModeEnabled: true,
    voiceStatus: "speaking",
    voiceRms: 0.65,
    voiceMuted: false
  });

  assert.ok(timeline._embeddedVoiceNode);
  assert.equal(timeline._embeddedVoiceNode.className, "aga-embedded-voice");
  assert.match(timeline._embeddedVoiceNode.innerHTML, /aga-voice-orb-btn speaking/);
  assert.match(timeline._embeddedVoiceNode.innerHTML, /Speaking\.\.\./);
  assert.match(timeline._embeddedVoiceNode.innerHTML, /aga-voice-waveform/);
  assert.match(timeline._embeddedVoiceNode.innerHTML, /aga-voice-mute-btn/);

  // Turning off voice mode removes embedded panel
  timeline.render({
    messages: [],
    agentName: "Spark",
    voiceModeEnabled: false
  });

  assert.equal(timeline._embeddedVoiceNode, null);
});

test("AgentMessageTimeline.updateVoiceWaveform calculates equalizer bar heights dynamically based on RMS", () => {
  const host = { t: key => key, log: console };
  const timeline = new AgentMessageTimeline(host);
  const parent = new MockElement("div");
  timeline.mount(parent);

  timeline.render({
    messages: [],
    agentName: "Spark",
    voiceModeEnabled: true,
    voiceStatus: "listening",
    voiceRms: 0,
    voiceMuted: false
  });

  // Call with high volume
  timeline.updateVoiceWaveform(0.85);
  const bars = timeline._embeddedVoiceNode.querySelectorAll(".aga-voice-waveform span");
  assert.equal(bars.length, 5);
  assert.ok(bars[2].style.height);
  assert.match(bars[2].style.height, /px/);
});

test("AgentMessageTimeline renders copy, read aloud, and retry/continue action buttons only on latest assistant messages", () => {
  const host = { t: key => key, log: console };
  let spokenMsg = null;
  let regeneratedMsg = null;
  let continued = false;
  const callbacks = {
    onSpeak: msg => { spokenMsg = msg; },
    onRegenerate: msg => { regeneratedMsg = msg; },
    onContinue: () => { continued = true; }
  };
  const timeline = new AgentMessageTimeline(host, callbacks);
  const parent = new MockElement("div");
  timeline.mount(parent);

  // Turn 1: normal message is latest
  const messages = [
    { id: "u1", role: "user", content: "Tell me a joke", timestamp: Date.now() },
    { id: "a1", role: "assistant", content: "Why did the computer cross the road?", timestamp: Date.now() }
  ];

  timeline.render({ messages, agentName: "Spark" });
  assert.equal(timeline._nodeById.size, 2);

  const normalRow = timeline._nodeById.get("a1");
  assert.ok(normalRow);
  const speakBtn = normalRow.querySelector(".bi-volume-up")?.parentElement;
  assert.ok(speakBtn);
  speakBtn.listeners.get("click")?.forEach(fn => fn());
  assert.equal(spokenMsg?.id, "a1");
  const a1RegenBtn = normalRow.querySelector(".bi-arrow-clockwise")?.parentElement;
  assert.ok(a1RegenBtn);

  // Turn 2: a2 error message arrives and is latest; a1 is now superseded
  messages.push({ id: "u2", role: "user", content: "Next", timestamp: Date.now() });
  messages.push({ id: "a2", role: "assistant", content: "Error occurred", error: true, timestamp: Date.now() });
  timeline.render({ messages, agentName: "Spark" });

  const supersededA1 = timeline._nodeById.get("a1");
  assert.ok(supersededA1);
  assert.equal(supersededA1.querySelector(".bi-arrow-clockwise"), null); // No regen on superseded a1

  const errorRow = timeline._nodeById.get("a2");
  assert.ok(errorRow);
  const retryBtn = errorRow.querySelector(".aga-retry-btn");
  assert.ok(retryBtn);
  retryBtn.listeners.get("click")?.forEach(fn => fn());
  assert.equal(regeneratedMsg?.id, "a2");

  // Turn 3: a3 limit message arrives and is latest; a2 is now superseded
  messages.push({ id: "u3", role: "user", content: "Continue work", timestamp: Date.now() });
  messages.push({ id: "a3", role: "assistant", content: "Working on step 5...", iterationLimitReached: true, timestamp: Date.now() });
  timeline.render({ messages, agentName: "Spark" });

  const supersededA2 = timeline._nodeById.get("a2");
  assert.ok(supersededA2);
  assert.equal(supersededA2.querySelector(".aga-retry-btn"), null); // No retry on superseded a2

  const limitRow = timeline._nodeById.get("a3");
  assert.ok(limitRow);
  const continueBtn = limitRow.querySelector(".aga-continue-btn");
  assert.ok(continueBtn);
  continueBtn.listeners.get("click")?.forEach(fn => fn());
  assert.equal(continued, true);
});

test("AgentMessageTimeline wraps code blocks with header and copy button", () => {
  const host = { t: key => key, log: console };
  const timeline = new AgentMessageTimeline(host);

  const bubble = new MockElement("div");
  const pre = new MockElement("pre");
  const code = new MockElement("code");
  code.className = "language-javascript";
  code.textContent = "log.info('hello world');";
  pre.appendChild(code);
  bubble.appendChild(pre);

  timeline._highlightCodeBlocks(bubble);

  const wrapper = bubble.querySelector(".aga-code-wrapper");
  assert.ok(wrapper);
  const header = wrapper.querySelector(".aga-code-header");
  assert.ok(header);
  assert.match(header.innerHTML, /javascript/);
  assert.match(header.innerHTML, /aga-code-copy/);
});

test("AgentComposer submits on Enter and triggers voice mode on Ctrl+Shift+V or Escape", () => {
  let submittedText = null;
  let voiceToggled = false;
  let stopped = false;
  const host = { t: key => key, log: console, voiceModeEnabled: false };
  const callbacks = {
    onSend: text => { submittedText = text; },
    onToggleVoiceMode: () => { voiceToggled = true; },
    onStop: () => { stopped = true; }
  };
  const composer = new AgentComposer(host, callbacks);
  const parent = new MockElement("div");
  composer.mount(parent);

  // Text submit on Enter
  composer.textarea.value = "Hello AI Assistant";
  const enterEvent = { key: "Enter", shiftKey: false, preventDefault() {} };
  composer.textarea.listeners.get("keydown")?.forEach(fn => fn(enterEvent));
  assert.equal(submittedText, "Hello AI Assistant");
  assert.equal(composer.textarea.value, "");

  // Voice toggle on Ctrl+Shift+V
  const voiceHotkey = { key: "v", ctrlKey: true, shiftKey: true, preventDefault() {} };
  composer.textarea.listeners.get("keydown")?.forEach(fn => fn(voiceHotkey));
  assert.equal(voiceToggled, true);

  // Voice mode button click
  voiceToggled = false;
  composer.voiceModeBtn.listeners.get("click")?.forEach(fn => fn());
  assert.equal(voiceToggled, true);
});

// Explicit request: while a local model is genuinely downloading/loading for the turn the user
// just started, the composer must BLOCK further sending -- distinct from `disabled` (agent not
// configured) and from ordinary in-flight generation, where typing a follow-up while the
// previous turn streams is intentional and must keep working exactly as before.
test("AgentComposer blocks sending while modelInitializing, but never touches ordinary in-flight queuing", () => {
  let sentCount = 0;
  const host = { t: key => key, log: console, voiceModeEnabled: false };
  const composer = new AgentComposer(host, { onSend: () => { sentCount++; } });
  const parent = new MockElement("div");
  composer.mount(parent);

  composer.render({ modelInitializing: true });
  assert.equal(composer.textarea.disabled, true);
  assert.equal(composer.sendBtn.disabled, true);

  composer.textarea.value = "are you there";
  composer._submit();
  assert.equal(sentCount, 0, "must not send while the local model is still starting");

  // Once the turn's model finishes initializing (a stream-delta or ready/error clears it), the
  // composer must return to normal typing/sending.
  composer.render({ modelInitializing: false });
  assert.equal(composer.textarea.disabled, false);
  assert.equal(composer.sendBtn.disabled, false);

  composer.textarea.value = "a follow-up";
  composer._submit();
  assert.equal(sentCount, 1);

  // While modelInitializing is already false and a turn is genuinely streaming (sending: true),
  // the send button must stay a live, clickable Stop control -- this change must never disable
  // it in that case, only while modelInitializing itself is true.
  composer.render({ modelInitializing: false, sending: true });
  assert.equal(composer.sendBtn.disabled, false, "Stop button must stay clickable while a turn streams");
});

test("AgentMessageTimeline renders approval card with Approve Once, Always Allow, and Deny buttons", () => {
  let approvedPayload = null;
  let deniedPayload = null;
  const host = { t: key => key, log: console };
  const callbacks = {
    onApprove: (msg, opts) => { approvedPayload = { msg, opts }; },
    onDeny: (msg) => { deniedPayload = { msg }; }
  };
  const timeline = new AgentMessageTimeline(host, callbacks);

  const approvalMsg = {
    id: "msg-appr-1",
    role: "approval",
    approval: {
      id: "appr-123",
      toolName: "run_shell",
      description: "Execute git pull origin main",
      args: { command: "git pull origin main" }
    }
  };

  const card = timeline._renderApprovalCard(approvalMsg);
  assert.ok(card);
  assert.equal(card.className, "aga-approval");
  assert.match(card.innerHTML, /Permission Requested/);
  assert.match(card.innerHTML, /run_shell/);
  assert.match(card.innerHTML, /git pull origin main/);
  assert.match(card.innerHTML, /Approve Once/);
  assert.match(card.innerHTML, /Always Allow/);
  assert.match(card.innerHTML, /Deny/);
});

test("AgentToolRegistry formats inputs, outputs, and hides trivial parameters", async () => {
  const { AgentToolRegistry } = await import("../../system-ui-server/src/server/ai/tools/AgentToolRegistry.js");
  const registry = new AgentToolRegistry({}, console);

  // Formatted inputs
  assert.equal(registry.formatInput("run_shell_command", { command: "ls -la" }), "$ ls -la");
  assert.equal(registry.formatInput("read_file", { path: "/home/user/file.txt" }), "Path: /home/user/file.txt");
  assert.equal(registry.formatInput("os_cfg_list_rpc_methods", {}), null); // hides trivial params
  assert.equal(registry.formatInput("search_files", { query: "Antigravity" }), 'Query: "Antigravity"');

  // Formatted outputs
  assert.equal(registry.formatOutput("run_shell_command", { stdout: "hello world\n", exitCode: 0 }), "hello world");
  assert.equal(registry.formatOutput("read_file", { content: "file content" }), "file content");
  assert.equal(registry.formatOutput("list_directory", { entries: [{ name: "docs", type: "directory" }, { name: "readme.md", type: "file" }] }), "📁 docs\n📄 readme.md");
});

test("AgentComposer supports local file attachments carrying file paths", () => {
  const notices = [];
  const host = { t: key => key, log: console, voiceModeEnabled: false };
  const composer = new AgentComposer(host, { onNotice: (m) => notices.push(m) });
  const parent = new MockElement("div");
  composer.mount(parent);

  assert.ok(composer.attachBtn);
  assert.equal(composer.attachBtn.className, "aga-attach-btn");

  const inner = composer.container.children.find(c => c.className === "aga-composer-container");
  assert.ok(inner);
  const drop = (data, files = []) => inner.listeners.get("drop")?.forEach(fn => fn({ preventDefault() {}, dataTransfer: { files, getData: (type) => data[type] || "" } }));
  // A drop from Files or the desktop carries file:// URIs; the file is attached by path.
  drop({ "text/uri-list": "file:///home/appmage/Documents/report%20q3.pdf" }, [{ name: "report q3.pdf" }]);
  assert.match(composer.textarea.value, /\[File: \/home\/appmage\/Documents\/report q3\.pdf\]/);
  // WebKitGTK File objects carry no path: without drag data the user is told how to attach.
  drop({}, [{ name: "x.pdf", path: "/ignored/electron-only.pdf" }]);
  assert.doesNotMatch(composer.textarea.value, /electron-only/u);
  assert.equal(notices.length, 1);
});

test("SqliteThreadStore tracks consumed tokens accurately across turns", async () => {
  const { SqliteThreadStore } = await import("../../system-ui-server/src/server/ai/memory/SqliteThreadStore.js");
  const tmpDir = `/tmp/test-tokens-${Date.now()}`;
  const store = new SqliteThreadStore(tmpDir);
  await store.init();

  const threadId = "thread-token-test-1";
  await store.append(threadId, [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi there!" }], {
    promptTokens: 15,
    completionTokens: 25,
    totalTokens: 40
  });

  let list = await store.listThreads();
  let thread = list.find(t => t.threadId === threadId);
  assert.ok(thread);
  assert.equal(thread.totalTokens, 40);
  assert.equal(thread.promptTokens, 15);
  assert.equal(thread.completionTokens, 25);

  // Append a second turn
  await store.append(threadId, [{ role: "user", content: "What is 2+2?" }, { role: "assistant", content: "4" }], {
    promptTokens: 20,
    completionTokens: 10,
    totalTokens: 30
  });

  list = await store.listThreads();
  thread = list.find(t => t.threadId === threadId);
  assert.equal(thread.totalTokens, 70);
  assert.equal(thread.promptTokens, 35);
  assert.equal(thread.completionTokens, 35);

  await store.close();
});

test("PersistentApprovalStore matches wildcard patterns correctly", async () => {
  const { PersistentApprovalStore } = await import("../../system-ui-server/src/server/ai/permissions/PersistentApprovalStore.js");
  const tmpFile = `/tmp/test-approvals-${Date.now()}.json`;
  const store = new PersistentApprovalStore(tmpFile);

  // Add wildcard rules
  await store.addRule({ toolName: "read_file", pattern: "/home/appmage/*", action: "allow" });
  await store.addRule({ toolName: "run_shell", pattern: "git *", action: "allow" });
  await store.addRule({ toolName: "list_directory", pattern: "*", action: "allow" });

  assert.equal(store.matches("read_file", { path: "/home/appmage/Documents/notes.txt" }), "allow");
  assert.equal(store.matches("read_file", { path: "/etc/shadow" }), null);
  assert.equal(store.matches("run_shell", { command: "git status" }), "allow");
  assert.equal(store.matches("run_shell", { command: "rm -rf /" }), null);
  assert.equal(store.matches("list_directory", { path: "/var/log" }), "allow");
  assert.equal(store.matches("write_file", { path: "/home/appmage/test.txt" }), null);
});

test("AgentThreadSidebar mounts filter dropdown and filters threads correctly", async () => {
  const { AgentThreadSidebar } = await import("../src/client/components/AgentThreadSidebar.js");
  const host = { t: key => key, log: console };
  const sidebar = new AgentThreadSidebar(host, {});
  const parent = new MockElement("div");
  sidebar.mount(parent);

  const filterBtn = sidebar.container.querySelector(".aga-sidebar-filter-btn");
  assert.ok(filterBtn);
  const filterMenu = sidebar.container.querySelector(".aga-sidebar-filter-menu");
  assert.ok(filterMenu);
  const searchInput = sidebar.container.querySelector(".aga-sidebar-search");
  assert.ok(searchInput);

  const threads = [
    { threadId: "t1", title: "General Chat", updatedAt: 1000, messageCount: 2, pinned: false, starred: false, archived: false },
    { threadId: "t2", title: "Important Project", updatedAt: 2000, messageCount: 5, pinned: true, starred: true, archived: false },
    { threadId: "t3", title: "Old Discussion", updatedAt: 500, messageCount: 10, pinned: false, starred: false, archived: true }
  ];

  sidebar.render({ threads, activeThreadId: "t1" });

  // Default "all" filter excludes archived
  assert.equal(sidebar._activeFilter, "all");
  let items = sidebar.listEl.querySelectorAll(".aga-sidebar-item");
  assert.equal(items.length, 2);

  // Switch filter to "starred"
  const starredOpt = filterMenu.children.find(c => c.dataset?.filter === "starred");
  assert.ok(starredOpt);
  starredOpt.listeners.get("click")?.forEach(fn => fn());
  assert.equal(sidebar._activeFilter, "starred");
  items = sidebar.listEl.querySelectorAll(".aga-sidebar-item");
  assert.equal(items.length, 1);
  assert.match(items[0].innerHTML, /Important Project/);

  // Switch filter to "archived"
  const archivedOpt = filterMenu.children.find(c => c.dataset?.filter === "archived");
  assert.ok(archivedOpt);
  archivedOpt.listeners.get("click")?.forEach(fn => fn());
  assert.equal(sidebar._activeFilter, "archived");
  items = sidebar.listEl.querySelectorAll(".aga-sidebar-item");
  assert.equal(items.length, 1);
  assert.match(items[0].innerHTML, /Old Discussion/);
});

test("AgentMessageTimeline renders cancel button for queued follow-ups and invokes callback", () => {
  let canceledId = null;
  const host = { t: key => key, log: console };
  const callbacks = {
    onCancelQueued: id => { canceledId = id; }
  };
  const timeline = new AgentMessageTimeline(host, callbacks);
  const parent = new MockElement("div");
  timeline.mount(parent);

  const messages = [
    { id: "u1", role: "user", content: "First prompt", timestamp: Date.now() },
    { id: "u2", role: "user", content: "Second queued prompt", queued: true, timestamp: Date.now() }
  ];

  timeline.render({ messages, agentName: "Spark" });

  const queuedRow = timeline._nodeById.get("u2");
  assert.ok(queuedRow);
  const cancelBtn = queuedRow.querySelector(".aga-queued-cancel-btn");
  assert.ok(cancelBtn);

  cancelBtn.listeners.get("click")?.forEach(fn => fn({ stopPropagation: () => {} }));
  assert.equal(canceledId, "u2");

  // When queued message is submitted (queued deleted), timeline re-renders as normal user bubble
  delete messages[1].queued;
  timeline.render({ messages, agentName: "Spark" });

  const updatedRow = timeline._nodeById.get("u2");
  assert.ok(updatedRow);
  const updatedCancelBtn = updatedRow.querySelector(".aga-queued-cancel-btn");
  assert.equal(updatedCancelBtn, null);
  const updatedBubble = updatedRow.querySelector(".aga-bubble");
  assert.ok(updatedBubble);
  assert.equal(updatedBubble.textContent, "Second queued prompt");
});

test("AgentThreadSidebar single-line item selects thread on click anywhere in row", async () => {
  let selectedThreadId = null;
  const { AgentThreadSidebar } = await import("../src/client/components/AgentThreadSidebar.js");
  const host = { t: key => key, log: console };
  const sidebar = new AgentThreadSidebar(host, {
    onSelect: id => { selectedThreadId = id; }
  });
  const parent = new MockElement("div");
  sidebar.mount(parent);

  const threads = [
    { threadId: "t-one", title: "Single Line Conversation", updatedAt: 1000, messageCount: 2, totalTokens: 1500 }
  ];

  sidebar.render({ threads, activeThreadId: "t-one" });

  const item = sidebar.listEl.querySelector(".aga-sidebar-item");
  assert.ok(item);
  assert.ok(item.querySelector(".aga-sidebar-item-title"));
  assert.ok(item.querySelector(".aga-sidebar-item-meta"));
  assert.ok(item.querySelector(".aga-sidebar-item-menu-btn"));

  // Click on the item itself (entire row)
  item.listeners.get("click")?.forEach(fn => fn({ target: item }));
  assert.equal(selectedThreadId, "t-one");
});

// The "Default · Assisted" (profile · mode) line under each chat is gone.
// "Chats" and "New chat" moved to the window's title bar, so the list has no head of its own.
test("AgentThreadSidebar rows show no profile · mode line; the list has no Chats/New chat head", async () => {
  const { AgentThreadSidebar } = await import("../src/client/components/AgentThreadSidebar.js");
  let created = 0;
  const sidebar = new AgentThreadSidebar({ t: key => key, log: console }, { onNew: () => { created++; } });
  const parent = new MockElement("div");
  sidebar.mount(parent);
  sidebar.render({ threads: [{ threadId: "t-a", title: "Plan the trip", updatedAt: Date.now(), profileName: "Default", mode: "assisted" }], activeThreadId: "t-a" });
  const item = sidebar.listEl.querySelector(".aga-sidebar-item");
  assert.ok(item);
  assert.equal(item.querySelector(".aga-sidebar-item-sub"), null);
  assert.ok(!item.textContent.includes("Default · Assisted"), item.textContent);
  assert.ok(!item.textContent.includes("Assisted"));
  assert.equal(sidebar.container.querySelector(".aga-sidebar-title"), null, "no in-page Chats heading");
  assert.equal(sidebar.container.querySelector(".agb-new"), null, "no in-page New chat button");
  assert.equal(created, 0);
});

test("AgentMessageTimeline renders grouped voice_session card with live exchanges", () => {
  const host = { t: (key, r) => key, log: console };
  const timeline = new AgentMessageTimeline(host, {});
  const parent = new MockElement("div");
  timeline.mount(parent);

  const messages = [
    {
      id: "v1",
      role: "voice_session",
      sessionActive: true,
      exchanges: [
        { role: "user", content: "Hello assistant via voice" },
        { role: "assistant", content: "Hello! How can I help you today?",
          toolActivity: [{ callId: "s1", toolName: "show", outcome: "executed", args: { kind: "list", title: "Ideas", items: ["one", "two"] } }] }
      ],
      timestamp: Date.now()
    }
  ];

  timeline.render({ messages, agentName: "Spark" });

  const voiceRow = timeline._nodeById.get("v1");
  assert.ok(voiceRow);
  assert.equal(voiceRow.dataset.kind, "voice_session");

  const card = voiceRow.querySelector(".aga-voice-session-card");
  assert.ok(card);
  assert.ok(card.classList.contains("open"));

  const exchanges = voiceRow.querySelectorAll(".aga-voice-exchange");
  assert.equal(exchanges.length, 2);
  assert.match(exchanges[0].innerHTML, /Hello assistant via voice/);
  assert.match(exchanges[1].innerHTML, /How can I help you today/);
  // What was shown on the voice card stays in the conversation.
  assert.match(exchanges[1].innerHTML, /class="aga-shown"[\s\S]*<li>one<\/li>/u);
  const header = voiceRow.querySelector(".aga-voice-session-header");
  assert.match(header.innerHTML, />2 exchanges</u);
  assert.doesNotMatch(header.innerHTML, /object Object/u);
});

test("AgentThreadSidebar displays unread badges for background/unviewed threads and clears on selection", async () => {
  const { AgentThreadSidebar } = await import("../src/client/components/AgentThreadSidebar.js");
  const host = { t: key => key, log: console };
  let selectedThread = null;
  const sidebar = new AgentThreadSidebar(host, {
    onSelect: id => { selectedThread = id; }
  });
  const parent = new MockElement("div");
  sidebar.mount(parent);

  // Thread 1 active, Thread 2 finished a turn in background with unreadCount = 3
  const threads = [
    { threadId: "t1", title: "Active Thread", updatedAt: 2000, unreadCount: 0 },
    { threadId: "t2", title: "Background Thread", updatedAt: 3000, unreadCount: 3 }
  ];

  sidebar.render({ threads, activeThreadId: "t1" });

  const item1 = sidebar.listEl.querySelector("[data-thread-id='t1']");
  const item2 = sidebar.listEl.querySelector("[data-thread-id='t2']");
  assert.ok(item1);
  assert.ok(item2);

  // Item 1 has no unread badge
  assert.equal(item1.querySelector(".aga-sidebar-unread-badge"), null);

  // Item 2 displays unread badge with count 3
  const badge2 = item2.querySelector(".aga-sidebar-unread-badge");
  assert.ok(badge2);
  assert.equal(badge2.textContent, "3");

  // User clicks thread 2
  item2.listeners.get("click")?.forEach(fn => fn({ target: item2 }));
  assert.equal(selectedThread, "t2");

  // After switching and marking read, unread count is 0
  threads[1].unreadCount = 0;
  sidebar.render({ threads, activeThreadId: "t2" });
  assert.equal(item2.querySelector(".aga-sidebar-unread-badge"), null);
});

test("AgentThreadSidebar menu provides Token Usage & Details option and opens modal overlay", () => {
  const host = { t: (k) => k, confirmDialog: async () => true, container: new MockElement("div") };
  const sidebar = new AgentThreadSidebar(host, {});
  const parent = new MockElement("div");
  sidebar.mount(parent);

  const thread = {
    threadId: "thread-token-1",
    title: "AI Analysis Thread",
    updatedAt: 1700000000000,
    messageCount: 14,
    totalTokens: 5200,
    promptTokens: 4000,
    completionTokens: 1200
  };

  sidebar.render({ threads: [thread], activeThreadId: "thread-token-1" });
  const item = sidebar.listEl.querySelector("[data-thread-id='thread-token-1']");
  const menuBtn = item.querySelector(".aga-sidebar-item-menu-btn");
  assert.ok(menuBtn);

  // Trigger menu toggle
  sidebar._toggleItemMenu(item, menuBtn, thread);

  const menu = sidebar.container.querySelector(".aga-sidebar-item-menu");
  assert.ok(menu);
  const tokenOption = menu.querySelector('[data-action="token-usage"]');
  assert.ok(tokenOption);
  assert.match(tokenOption.textContent, /Usage & Details/);

  // Click token usage option to open modal
  tokenOption.listeners.get("click")?.forEach(fn => fn({}));

  const modalOverlay = host.container.querySelector(".aga-modal-overlay");
  assert.ok(modalOverlay);
  const modal = modalOverlay.querySelector(".aga-token-modal");
  assert.ok(modal);

  // Verify modal contents
  assert.match(modalOverlay._innerHTML, /AI Analysis Thread/);
  assert.match(modalOverlay._innerHTML, /5,200/); // Total tokens
  assert.match(modalOverlay._innerHTML, /4,000/); // Prompt tokens
  assert.match(modalOverlay._innerHTML, /1,200/); // Completion tokens
  assert.match(modalOverlay._innerHTML, /14.*messages/);

  // Verify close button dismisses modal
  const closeBtn = modalOverlay.querySelector(".aga-token-modal-close");
  assert.ok(closeBtn);
  closeBtn.listeners.get("click")?.forEach(fn => fn({}));
  assert.equal(host.container.querySelector(".aga-modal-overlay"), null);
});

test("AgentComposer disables mic and voice buttons when STT or Realtime STT is unavailable", async () => {
  const { AgentComposer } = await import("../src/client/components/AgentComposer.js");
  const host = { t: key => key, log: console };
  const composer = new AgentComposer(host, {});
  const parent = new MockElement("div");
  composer.mount(parent);

  // 1. When both STT and Realtime STT are available
  composer.render({
    disabled: false,
    sttAvailable: true,
    sttRealtimeAvailable: true,
    sending: false,
  });

  assert.equal(composer.micBtn.disabled, false);
  assert.equal(composer.voiceModeBtn.disabled, false);
  assert.equal(composer.micBtn.classList.contains("disabled"), false);
  assert.equal(composer.voiceModeBtn.classList.contains("disabled"), false);

  // 2. When STT is available (e.g. Whisper) but Realtime STT is unavailable (e.g. no Deepgram key)
  composer.render({
    disabled: false,
    sttAvailable: true,
    sttRealtimeAvailable: false,
    voiceMode: { available: false, missing: ["stt-realtime", "tts-streaming"] },
    sending: false,
  });

  assert.equal(composer.micBtn.disabled, false);
  assert.equal(composer.voiceModeBtn.disabled, true);
  assert.equal(composer.voiceModeBtn.classList.contains("disabled"), true);
  assert.match(composer.voiceModeBtn.title, /real-time speech provider/i);

  // 3. When STT is completely unavailable (no keys configured)
  composer.render({
    disabled: false,
    sttAvailable: false,
    sttRealtimeAvailable: false,
    voiceMode: { available: false, missing: ["chat", "stt-realtime", "tts-streaming"] },
    sending: false,
  });

  assert.equal(composer.micBtn.disabled, true);
  assert.equal(composer.micBtn.classList.contains("disabled"), true);
  assert.match(composer.micBtn.title, /unavailable/i);
  assert.equal(composer.voiceModeBtn.disabled, true);
  assert.equal(composer.voiceModeBtn.classList.contains("disabled"), true);
  assert.match(composer.voiceModeBtn.title, /AI chat account and a real-time speech provider/i);

  // 4. When coding-agent only (no LLM chat key for voice mode)
  composer.render({
    disabled: false,
    sttAvailable: true,
    sttRealtimeAvailable: true,
    voiceMode: { available: false, missing: ["chat"] },
    sending: false,
  });

  assert.equal(composer.micBtn.disabled, false);
  assert.equal(composer.voiceModeBtn.disabled, true);
  assert.match(composer.voiceModeBtn.title, /Claude Code and Codex/i);
});

test("AgentMessageTimeline disabled state opens Settings -> AI -> Agent on button click", async () => {
  const { AgentMessageTimeline } = await import("../src/client/components/AgentMessageTimeline.js");
  let launchedApp = null;
  const host = {
    t: key => key,
    rpc: async (method, args) => {
      if (method === "DesktopAppRegistryRpc.launchApp") {
        launchedApp = args;
        return { success: true };
      }
      return {};
    },
  };
  const timeline = new AgentMessageTimeline(host, {});
  const parent = new MockElement("div");
  timeline.mount(parent);

  timeline.render({ disabled: true, messages: [] });
  const emptyNode = timeline.container.querySelector(".aga-empty");
  assert.ok(emptyNode);

  const settingsBtn = emptyNode.querySelector(".aga-empty-settings-btn");
  assert.ok(settingsBtn);
  settingsBtn.listeners.get("click")?.forEach(fn => fn({}));

  assert.deepEqual(launchedApp, { id: "org.appmage.Settings", tab: "ai-agent" });
});

test("voice transcripts fold into one voice_session row (interim lines replaced until final)", async () => {
  const { foldVoiceTranscript, newVoiceSessionRow } = await import("../src/client/components/voiceSession.js");
  let n = 0;
  const id = () => `x${n++}`;
  const session = newVoiceSessionRow(id);
  assert.equal(session.role, "voice_session");

  foldVoiceTranscript(session, { speaker: "user", text: "What is the weather", isFinal: false }, id);
  assert.equal(session.exchanges.length, 1);
  assert.equal(session.exchanges[0].content, "What is the weather");
  assert.equal(session.exchanges[0].isInterim, true);

  foldVoiceTranscript(session, { speaker: "user", text: "What is the weather today?", isFinal: true }, id);
  assert.equal(session.exchanges.length, 1);
  assert.equal(session.exchanges[0].content, "What is the weather today?");
  assert.equal(session.exchanges[0].isInterim, undefined);

  foldVoiceTranscript(session, { speaker: "assistant", text: "It is 72 degrees", isFinal: false }, id);
  assert.equal(session.exchanges.length, 2);
  assert.equal(session.exchanges[1].role, "assistant");
  assert.equal(session.exchanges[1].isInterim, true);

  const last = foldVoiceTranscript(session, { speaker: "assistant", text: "It is 72 degrees and sunny today.", isFinal: true }, id);
  assert.deepEqual(last, { changed: true, isFinal: true });
  assert.equal(session.exchanges.length, 2);
  assert.equal(session.exchanges[1].content, "It is 72 degrees and sunny today.");
  assert.equal(session.exchanges[1].isInterim, undefined);
  assert.deepEqual(foldVoiceTranscript(session, { speaker: "user", text: "  " }, id), { changed: false, isFinal: false });
});

test("OsAgentApp loadConversation groups contiguous voice messages into voice_session cards", async (t) => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const rawHistory = [
    { id: "m1", role: "user", content: "Normal chat question" },
    { id: "m2", role: "assistant", content: "Normal chat answer" },
    { id: "m3", role: "user", content: "Voice question 1", isVoice: true, voiceSessionId: "vs_100" },
    { id: "m4", role: "assistant", content: "Voice answer 1", isVoice: true, voiceSessionId: "vs_100" },
    { id: "m5", role: "user", content: "Voice question 2", isVoice: true, voiceSessionId: "vs_100" },
    { id: "m6", role: "assistant", content: "Voice answer 2", isVoice: true, voiceSessionId: "vs_100" },
    { id: "m7", role: "user", content: "Normal follow up question" }
  ];

  const appClient = {
    t: key => key,
    rpcClient: {
      socket: { on: () => {}, emit: () => {} },
      call: async (method) => {
        if (method === "AiAgentRpc.getHistory") return rawHistory;
        if (method === "AiAgentRpc.getHistoryPage") return { messages: rawHistory, oldestSeq: 0, hasMore: false };
        if (method === "AiAgentRpc.getAgentSettings") return { enabled: true, name: "Spark" };
        return {};
      }
    }
  };
  const app = new OsAgentApp({ appClient });
  t.after(() => app.destroy());
  app.threadId = "test-thread";
  await app.loadConversation();

  // Should have 4 messages: normal user, normal assistant, grouped voice_session card, normal user follow-up
  assert.equal(app.messages.length, 4);
  assert.equal(app.messages[0].content, "Normal chat question");
  assert.equal(app.messages[1].content, "Normal chat answer");
  assert.equal(app.messages[2].role, "voice_session");
  assert.equal(app.messages[2].isVoice, true);
  assert.equal(app.messages[2].sessionActive, false);
  assert.equal(app.messages[2].exchanges.length, 4);
  assert.equal(app.messages[2].exchanges[0].content, "Voice question 1");
  assert.equal(app.messages[2].exchanges[1].content, "Voice answer 1");
  assert.equal(app.messages[2].exchanges[2].content, "Voice question 2");
  assert.equal(app.messages[2].exchanges[3].content, "Voice answer 2");
  assert.equal(app.messages[3].content, "Normal follow up question");
});

// A real bug caught live on hardware: a voice-session failure (Root1's DownloadCreate
// missing on that build) propagated a raw multi-line Python traceback straight into a
// BLOCKING modal dialog via notify() -> alertDialog(). Two fixes: (1) route through the
// dismissable corner toast (Notifier), same surface as every other OS notification, never
// a modal; (2) collapse traceback-shaped text to a short, human line before display.
test("OsAgentApp notify() uses the dismissable toast notifier, not a blocking alert dialog", async (t) => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const toasts = [];
  const alerts = [];
  const appClient = {
    t: key => key,
    rpcClient: { socket: { on: () => {}, emit: () => {} } },
    rpc: async () => ({}),
    notifier: { error: (msg, opts) => toasts.push({ severity: "error", msg, opts }), warning: (msg, opts) => toasts.push({ severity: "warning", msg, opts }) },
  };
  const app = new OsAgentApp({ appClient });
  t.after(() => app.destroy());
  app.log = { warn: () => {} };
  app.alertDialog = (msg) => alerts.push(msg); // must never be called when a notifier exists

  app.notify("Voice session error");

  assert.equal(alerts.length, 0, "must not fall back to the blocking modal when a notifier is available");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].severity, "error");
  assert.equal(toasts[0].msg, "Voice session error");
});

// 2026-12-09 showcase take: changing the model raised "Applies from the next reply" as an ERROR
// alert with an OK button over the screen. The real Notifier's error()/warning() are modals
// (Notifier.alert); only toast() is the corner notice, so notify() never reaches the modals.
test("OsAgentApp notify() never opens the Notifier's modal alert; a note is an info toast", async (t) => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const toasts = [];
  const modals = [];
  const appClient = {
    t: key => key,
    rpcClient: { socket: { on: () => {}, emit: () => {} } },
    rpc: async () => ({}),
    // Shaped like core/Notifier.js: error/warning/alert are modals, toast/info are not.
    notifier: {
      alert: (msg) => modals.push(msg), error: (msg) => modals.push(msg), warning: (msg) => modals.push(msg),
      toast: (msg, opts) => toasts.push({ msg, type: opts?.type }), info: (msg) => toasts.push({ msg, type: "info" }),
    },
  };
  const app = new OsAgentApp({ appClient });
  t.after(() => app.destroy());
  app.log = { warn: () => {} };
  app.notify("Applies from the next reply", { severity: "info" });
  app.notify("Voice session error");
  assert.deepEqual(modals, []);
  assert.deepEqual(toasts, [{ msg: "Applies from the next reply", type: "info" }, { msg: "Voice session error", type: "error" }]);
});

test("OsAgentApp notify() collapses a raw traceback into a short human-readable line", async (t) => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const toasts = [];
  const warnLogs = [];
  const appClient = {
    t: key => key,
    rpcClient: { socket: { on: () => {}, emit: () => {} } },
    rpc: async () => ({}),
    notifier: { error: (msg) => toasts.push(msg) },
  };
  const app = new OsAgentApp({ appClient });
  t.after(() => app.destroy());
  app.log = { warn: (...args) => warnLogs.push(args) };

  const traceback = 'Traceback (most recent call last):\n  File "/usr/lib/python3.14/site-packages/dbus/service.py", line 659, in _message_cb\n    (candidate_method, parent_method) = _method_lookup(self, method_name, interface_name)\ndbus.exceptions.UnknownMethodException: org.freedesktop.DBus.Error.UnknownMethod: Unknown method: DownloadCreate is not a valid method of interface org.appmage.Root1';

  app.notify(traceback);

  assert.equal(toasts.length, 1);
  assert.ok(!toasts[0].includes("Traceback"), "the toast text must not contain the raw traceback");
  assert.ok(!toasts[0].includes('File "'), "the toast text must not contain raw file paths");
  assert.ok(toasts[0].length < 200, "the toast text must be short");
  // Full detail still gets logged for diagnosis, just not shown to the user.
  assert.ok(warnLogs.some((args) => String(args[1] || "").includes("Traceback")));
});

test("OsAgentApp notify() falls back to the blocking dialog only when no notifier exists at all", async (t) => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const alerts = [];
  const appClient = {
    t: key => key,
    rpcClient: { socket: { on: () => {}, emit: () => {} } },
    rpc: async () => ({}),
  };
  const app = new OsAgentApp({ appClient });
  t.after(() => app.destroy());
  app.log = { warn: () => {} };
  app.alertDialog = (msg, opts) => alerts.push({ msg, opts });

  app.notify("Voice session error");

  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].msg, "Voice session error");
});

test("While a turn runs, Enter with text steers (never stops); the button is Stop only when the box is empty; Escape stops; Stop all", () => {
  const calls = [];
  const host = { t: (k) => k, log: console, voiceModeEnabled: false };
  const composer = new AgentComposer(host, { onSend: (t) => calls.push(["send", t]), onStop: () => calls.push(["stop"]), onStopAll: () => calls.push(["stopAll"]) });
  composer.mount(new MockElement("div"));
  composer.render({ sending: true });
  const key = (k, extra = {}) => composer.textarea.listeners.get("keydown")?.forEach((fn) => fn({ key: k, shiftKey: false, preventDefault() {}, ...extra }));
  const input = () => composer.textarea.listeners.get("input")?.forEach((fn) => fn({}));

  assert.ok(composer.sendBtn.classList.contains("stop"), "empty box while running: Stop");
  key("Enter");
  assert.deepEqual(calls, [], "Enter on an empty box does not stop the turn");

  composer.textarea.value = "actually use Music";
  input();
  assert.ok(!composer.sendBtn.classList.contains("stop"), "typed text: the button sends (steers)");
  key("Enter");
  assert.deepEqual(calls, [["send", "actually use Music"]]);

  key("Escape");
  assert.deepEqual(calls.at(-1), ["stop"]);
  assert.ok(composer.stopAllBtn && !composer.stopAllBtn.hidden, "Stop all is offered while a turn runs");
  composer.stopAllBtn.listeners.get("click")?.forEach((fn) => fn({}));
  assert.deepEqual(calls.at(-1), ["stopAll"]);
  composer.render({ sending: false });
  assert.equal(composer.stopAllBtn.hidden, true);
});

test("A message written while an approval card waits is sent at once (not queued), the card closes and the paused reply continues", async (t) => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const calls = [];
  const appClient = {
    t: (key) => key,
    rpcClient: { socket: { on: () => {}, emit: () => {} } },
    rpc: async (method, params) => { calls.push([method, params]); return { type: "message", message: { role: "assistant", content: "Using Music instead.", toolActivity: [] } }; },
    notifier: { error() {}, warning() {} },
  };
  const app = new OsAgentApp({ appClient });
  t.after(() => app.destroy());
  app.log = { warn() {}, error() {} };
  app._renderAll = () => {};
  app.rpc = appClient.rpc;
  app.threadId = "t1";
  const paused = { id: "a1", role: "assistant", content: "", awaitingApproval: true, toolActivity: [] };
  app.messages = [{ id: "u1", role: "user", content: "tidy Downloads" }, paused];
  app.pendingApproval = { id: "ap1", toolName: "run_shell_command" };
  await app.send("actually do Music");
  assert.equal(app.pendingApproval, null);
  assert.deepEqual(calls.map(([m, p]) => [m, p.message]), [["AiAgentRpc.chat", "actually do Music"]]);
  assert.ok(!app.messages.some((m) => m.queued), "not queued behind the card");
  assert.equal(paused.content, "Using Music instead.", "the paused reply continued");
});

// A reminder fired on time and the Assistant answered "Time to stand up and stretch!", but the
// window showing that very conversation never showed it: it only shows replies to turns it
// started itself (2026-12-04). A turn that ran elsewhere loads into the open conversation.
test("OsAgentApp shows a reply to a turn it did not start (a reminder) in the open conversation", async (t) => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const history = [
    { id: "m1", role: "user", content: "Remind me in one minute to stand up and stretch." },
    { id: "m2", role: "assistant", content: "I'll remind you in one minute." },
  ];
  const appClient = {
    t: key => key,
    rpcClient: {
      socket: { on: () => {}, emit: () => {} },
      call: async (method, args) => {
        if (method === "AiAgentRpc.getHistoryPage") return { messages: args.threadId === "t-remind" ? history : [], oldestSeq: 0, hasMore: false };
        return {};
      },
    },
  };
  const app = new OsAgentApp({ appClient });
  t.after(() => app.destroy());
  app.threadId = "t-remind";
  app.messages = app._toDisplayMessages(history.slice());
  history.push({ id: "m3", role: "user", content: "[TRIGGER FIRED] Scheduled wake-up\n\nYour instruction for this wake-up: \"Remind the user to stand up and stretch.\"" });
  history.push({ id: "m4", role: "assistant", content: "Time to stand up and stretch!" });
  await app._onTurnOutcome({ threadId: "t-remind", outcome: { type: "message", message: { role: "assistant", content: "Time to stand up and stretch!" } } });
  assert.equal(app.messages.at(-1).content, "Time to stand up and stretch!");

  // Another conversation's turn leaves this one alone; a turn this window is sending is not reloaded.
  const before = app.messages.length;
  await app._onTurnOutcome({ threadId: "t-other", outcome: { type: "message", message: { content: "x" } } });
  assert.equal(app.messages.length, before);
});

// 2026-12-09 showcase takes: every reply in another conversation (voice turns included) raised an
// in-window "Assistant reply ready: <text>" toast that stacked over the title and sidebar and showed
// reply text on camera. The server's notification router owns that notice; the window
// only marks the conversation unread.
test("a reply in another conversation raises no in-window toast; the thread list refreshes", async () => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  // The method alone, on a minimal host: the full shell needs a DOM this file's setup lacks.
  const notices = [];
  let refreshed = 0;
  const host = {
    threadId: "t-open", messages: [], sending: false, voiceModeEnabled: false,
    t: (key) => key, rpc: async () => ({}), _renderAll() {},
    notify: (message) => notices.push(message),
    _refreshThreadListSoon: () => { refreshed++; },
  };
  const onTurnOutcome = OsAgentApp.prototype._onTurnOutcome;
  await onTurnOutcome.call(host, { threadId: "voice-session-1", outcome: { type: "message", message: { role: "assistant", content: "Hey there, what can I help with?" } } });
  await onTurnOutcome.call(host, { threadId: "t-job", outcome: { type: "message", message: { role: "assistant", content: "Failed.", error: true } } });
  assert.deepEqual(notices, []);
  assert.equal(refreshed, 2);
});

// A turn that waited on its helpers for over a minute showed "(error) AiAgentRpc.chat timed out
// after 60000 ms" while it was still running and later answered (2026-12-04). The ordinary send
// keeps the reply pending; the answer arrives with the turn's outcome.
test("OsAgentApp keeps a long turn's reply pending when the chat RPC runs out of client time", async (t) => {
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const appClient = {
    t: key => key,
    rpcClient: {
      socket: { on: () => {}, emit: () => {} },
      call: async (method) => {
        if (method === "AiAgentRpc.chat") throw new Error("AiAgentRpc.chat timed out after 60000 ms");
        if (method === "AiAgentRpc.getHistoryPage") return { messages: [], oldestSeq: 0, hasMore: false };
        return {};
      },
    },
  };
  const app = new OsAgentApp({ appClient });
  t.after(() => app.destroy());
  app.threadId = "t-long";
  app.messages = [];
  await app._sendNow("Research note apps in the background");
  const reply = app.messages.at(-1);
  assert.equal(reply.role, "assistant");
  assert.ok(!reply.error && !/timed out/u.test(String(reply.content)), JSON.stringify(reply));
  assert.equal(app._streamingMsg, reply, "the outcome event fills this reply");
  await app._onTurnOutcome({ threadId: "t-long", outcome: { type: "message", message: { role: "assistant", content: "Here is the comparison." } } });
  assert.match(String(app.messages.at(-1).content), /comparison/u);
});

// A comparison table in the narrow chat broke its first column one letter per line ("A / p / p")
// because the bubble's word-break: break-word lets a cell shrink to one character (2026-12-04).
test("tables in a reply keep whole words and scroll instead of crushing columns", async () => {
  const fs = await import("node:fs/promises");
  const src = await fs.readFile(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");
  const rule = src.match(/\.aga-bubble :is\(th, td\) \{([^}]*)\}/u);
  assert.ok(rule, "a cell rule for reply tables");
  assert.match(rule[1], /word-break: normal/u);
  assert.match(rule[1], /min-inline-size/u);
  assert.match(src, /\.aga-bubble table \{[^}]*display: block[^}]*overflow-x: auto/u);
});

// No avatar icons on message rows; the composer card holds the box above its actions.
test("Message rows carry no avatar icons", () => {
  const timeline = new AgentMessageTimeline({ t: key => key, log: console }, {});
  const parent = new MockElement("div");
  timeline.mount(parent);
  timeline.render({ messages: [
    { id: "u1", role: "user", content: "hi", timestamp: Date.now() },
    { id: "a1", role: "assistant", content: "hello", timestamp: Date.now() },
  ], agentName: "Spark" });
  const row = timeline.container.querySelector('[data-msg-id="a1"]') || timeline.container.children.find((c) => c.dataset?.msgId === "a1");
  assert.ok(row, "assistant row rendered");
  assert.equal(timeline.container.querySelector(".aga-avatar"), null);
  assert.equal(row.querySelector(".bi-robot"), null);
});

test("The composer card has the message box first and an actions row under it", () => {
  const composer = new AgentComposer({ t: key => key, log: console }, {});
  const parent = new MockElement("div");
  composer.mount(parent);
  const card = composer.container.children[0];
  assert.equal(card.children[0], composer.textarea);
  const actions = card.children[1];
  assert.equal(actions.className, "aga-composer-actions");
  assert.ok(actions.querySelector(".aga-send-btn"));
  assert.ok(actions.querySelector(".aga-attach-btn"));
});
