// STUDIO-capture: recording-machine prep is one command, and restore puts back exactly what it changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareRecording, restoreRecording, emptyWidgets } from "../src/bin/recording-prep.js";

function machine({ dnd = false, assistantOpen = true, maximized = false, filter = "all", widgets = [] } = {}) {
  const state = { dnd, assistantOpen, maximized, geometry: { x: 900, y: 300, width: 600, height: 500 }, filter, since: null, saved: null, thread: "t-owner", messages: 4 };
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    switch (method) {
      case "NotificationRpc.getDndState": return { enabled: state.dnd };
      case "NotificationRpc.setDndEnabled": state.dnd = params.enabled; return { ok: true, enabled: state.dnd };
      case "DesktopWindowRpc.listWindows": return state.assistantOpen ? [{ id: "w1", appId: "org.appmage.Agent", title: "Assistant", maximized: state.maximized }] : [];
      case "DesktopWindowRpc.listCompositorViews": return { views: state.assistantOpen ? [{ id: 4, toplevel: true, title: "Assistant", appId: "org.appmage.Agent", ...state.geometry }] : [] };
      case "DesktopAppRegistryRpc.launchApp": state.assistantOpen = true; return { ok: true };
      case "DesktopWindowRpc.windowAction": if (params.action === "close") state.assistantOpen = false; if (params.action === "maximize") state.maximized = true; return { ok: true };
      case "DesktopWindowRpc.placeWindow": {
        const r = params.rect;
        state.maximized = false;
        state.geometry = r.align ? { x: Math.round((1536 - r.width) / 2), y: Math.round(40 + (824 - r.height) / 2), width: r.width, height: r.height } : { x: r.x, y: r.y, width: r.width, height: r.height };
        return { ok: true, geometry: state.geometry };
      }
      case "UiControllerRpc.runBatch": {
        const step = params.steps[0];
        if (step.action === "wait") return { ok: state.assistantOpen };
        const op = JSON.parse(/executeSemantic\((.*)\); return/.exec(step.code)[1]);
        if (op.id === "app.state.read" && op.value.id === "agent.state") return { ok: true, results: [{ ok: true, value: { filter: state.filter, threadId: state.thread, messageCount: state.messages } }] };
        if (op.id === "agent.thread.new") { state.thread = "t-new"; state.messages = 0; return { ok: true, results: [{ ok: true, value: { threadId: state.thread, historyChanged: false } }] }; }
        if (op.id === "app.state.read" && op.value.id === "desktop.widgets.state") return { ok: true, results: [{ ok: true, value: { widgets } }] };
        if (op.id === "agent.sidebar.filter.set") { state.filter = op.value.filter; state.since = op.value.since ?? null; return { ok: true, results: [{ ok: true, value: { filter: state.filter } }] }; }
        return { ok: false, error: `unexpected ${op.id}` };
      }
      default: return { ok: false, error: `unexpected ${method}` };
    }
  };
  const io = { call, sleep: async () => {}, now: () => Date.parse("2026-12-09T10:00:00Z"),
    readState: async () => state.saved, writeState: async s => { state.saved = structuredClone(s); }, removeState: async () => { state.saved = null; } };
  return { state, calls, io };
}

test("prep turns on Do Not Disturb, centres the Assistant, hides earlier chats; restore puts all of it back", async () => {
  const m = machine();
  const r = await prepareRecording({ cleanChats: true, assistant: { width: 1100, height: 760 } }, m.io);
  assert.equal(r.ok, true, r.problems.join());
  assert.equal(m.state.dnd, true);
  assert.deepEqual(m.state.geometry, { x: 218, y: 72, width: 1100, height: 760 });
  assert.equal(m.state.filter, "since");
  assert.equal(m.state.since, "2026-12-09T10:00:00.000Z");
  assert.equal(m.state.messages, 0, "the open conversation is replaced by a new empty chat");
  assert.equal(m.calls.filter(c => c[0] === "UiControllerRpc.runBatch" && /agent\.thread\.new/.test(c[1].steps[0].code ?? "")).length, 1);
  assert.ok(!m.calls.some(c => /delete|archive|remove/i.test(c[0])), "no conversation is deleted or changed");

  // a second prep keeps the person's original state, not the prepared one
  await prepareRecording({ cleanChats: true }, m.io);
  assert.deepEqual(m.state.saved.before, { dnd: false, assistant: { open: true, maximized: false, geometry: { x: 900, y: 300, width: 600, height: 500 } }, chatsFilter: "all" });

  const back = await restoreRecording(m.io);
  assert.equal(back.ok, true, back.problems.join());
  assert.equal(m.state.dnd, false);
  assert.deepEqual(m.state.geometry, { x: 900, y: 300, width: 600, height: 500 });
  assert.equal(m.state.filter, "all");
  assert.equal(m.state.saved, null);
  assert.deepEqual((await restoreRecording(m.io)).restored, false);
});

test("an Assistant that was closed is opened for the recording and closed again; one that was maximized is maximized again", async () => {
  const closed = machine({ assistantOpen: false, dnd: true });
  await prepareRecording({}, closed.io);
  assert.ok(closed.calls.some(c => c[0] === "DesktopAppRegistryRpc.launchApp"));
  await restoreRecording(closed.io);
  assert.equal(closed.state.assistantOpen, false);
  assert.equal(closed.state.dnd, true, "Do Not Disturb that was already on stays on");

  const max = machine({ maximized: true });
  await prepareRecording({}, max.io);
  assert.equal(max.state.maximized, false);
  await restoreRecording(max.io);
  assert.equal(max.state.maximized, true);
});

test("an empty extension widget frame on the desktop is reported", async () => {
  const widgets = [{ id: "c0", type: "ext:countdown-test", visibleOnWorkspace: true, extension: { id: "countdown-test", installed: true, shown: false }, geometry: { x: 120, y: 66, w: 260, h: 184 } },
    { id: "w", type: "ext:water-tracker", visibleOnWorkspace: true, extension: { installed: true, shown: true } }, { id: "clock", type: "clock" }];
  assert.deepEqual(emptyWidgets({ widgets }).map(w => w.type), ["ext:countdown-test"]);
  const m = machine({ widgets });
  const r = await prepareRecording({ assistant: false, dnd: false }, m.io);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /ext:countdown-test widget is an empty frame at 120,66/);
});
