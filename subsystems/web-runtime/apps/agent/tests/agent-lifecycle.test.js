import test from "node:test";
import assert from "node:assert/strict";
import { AgentThreadSidebar } from "../src/client/components/AgentThreadSidebar.js";
import { AgentComposer } from "../src/client/components/AgentComposer.js";

test("Pinned view excludes both unpinned and archived conversations", () => {
  const old = globalThis.document;
  globalThis.document = { createElement() { return {}; } };
  try {
    const sidebar = new AgentThreadSidebar({ t: value => value });
    sidebar.listEl = { appendChild() {}, innerHTML: "" };
    sidebar._lastThreads = [{ threadId: "p", pinned: true }, { threadId: "u", pinned: false }, { threadId: "a", pinned: true, archived: true }];
    sidebar._activeFilter = "pinned";
    const rendered = []; sidebar._renderItem = thread => rendered.push(thread.threadId);
    sidebar._rebuildList(); assert.deepEqual(rendered, ["p"]);
  } finally { globalThis.document = old; }
});

test("A closed sidebar cannot render a late history search", async () => {
  const old = globalThis.document;
  globalThis.document = { querySelectorAll() { return []; }, removeEventListener() {} };
  try {
    let resolveSearch, renders = 0;
    const sidebar = new AgentThreadSidebar({ rpc: () => new Promise(resolve => { resolveSearch = resolve; }) });
    sidebar._searchQuery = "owned test"; sidebar._rebuildList = () => renders++;
    const pending = sidebar._runSearch(); sidebar.destroy(); resolveSearch([]); await pending;
    assert.equal(renders, 0);
  } finally { globalThis.document = old; }
});

test("Late microphone permission releases tracks instead of recording after destruction", async () => {
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator"), priorRecorder = globalThis.MediaRecorder;
  let grant, created = 0, stopped = 0;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve; }) } } });
  globalThis.MediaRecorder = class { static isTypeSupported() { return true; } constructor() { created++; } addEventListener() {} start() {} };
  try {
    const composer = new AgentComposer({ t: value => value, log: { warn() {} }, notify() {} });
    composer.micBtn = { classList: { add() {} } };
    const pending = composer._toggleRecording(); composer.destroy();
    grant({ getTracks: () => [{ stop() { stopped++; } }] }); await pending;
    assert.equal(created, 0); assert.equal(stopped, 1);
  } finally {
    if (priorNavigator) Object.defineProperty(globalThis, "navigator", priorNavigator); else delete globalThis.navigator;
    globalThis.MediaRecorder = priorRecorder;
  }
});
