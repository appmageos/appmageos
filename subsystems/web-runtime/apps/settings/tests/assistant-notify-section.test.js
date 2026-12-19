// Settings → Assistant → Notifications and background work.
import test from "node:test";
import assert from "node:assert/strict";
import { AssistantNotifySection } from "../src/client/components/panels/helpers/AssistantNotifySection.js";

const section = () => new AssistantNotifySection({ t: (k) => k, escape: (v) => String(v).replace(/</g, "&lt;") });

test("shows the saved notify settings", () => {
  const html = section().html({ notify: { skipWhileViewing: false, escalateAfterSec: { normal: 600, urgent: 60 }, channels: { approval: ["desktop"], message: [] } } });
  assert.match(html, /id="aia-notify-skip-viewing" >/u, "unchecked");
  assert.match(html, /id="aia-notify-escalate-normal"[^>]*value="10"/u);
  assert.match(html, /id="aia-notify-escalate-urgent"[^>]*value="1"/u);
  assert.match(html, /data-notify-kind="approval"[\s\S]*?data-notify-channel="desktop" checked/u);
  assert.match(html, /data-notify-kind="message"[\s\S]*?data-notify-channel="desktop" >/u);
});

test("reads back what the person chose, in seconds", () => {
  const box = (checked) => ({ checked, getAttribute: () => "desktop" });
  const rows = { approval: [box(true)], question: [box(true)], result: [box(false)], message: [box(true)] };
  const values = { "#aia-notify-skip-viewing": { checked: true }, "#aia-notify-urgent-breaks": { checked: false }, "#aia-notify-hold-locked": { checked: false }, "#aia-notify-escalate-normal": { value: "5" }, "#aia-notify-escalate-urgent": { value: "" } };
  const root = { querySelector: (sel) => {
    const kind = /data-notify-kind="(\w+)"/u.exec(sel)?.[1];
    return kind ? { querySelectorAll: () => rows[kind] } : values[sel] || null;
  } };
  assert.deepEqual(section().read(root), {
    skipWhileViewing: true, urgentBreaksThrough: false, holdWhileLocked: false,
    escalateAfterSec: { normal: 300, urgent: 120 },
    channels: { approval: ["desktop"], question: ["desktop"], result: [], message: ["desktop"] },
  });
});

test("lists running and paused work with why", async () => {
  const s = section();
  const box = { innerHTML: "", textContent: "" };
  s.root = { querySelector: () => box };
  s.rpc = async () => ({ agents: [{ name: "Theme maker", status: "stopped", reason: "Paused: the Assistant restarted 3 times" }], workflowRuns: [], waitingForYou: [{ kind: "approval", state: "delivered" }] });
  await s.loadJobs();
  assert.match(box.innerHTML, /Theme maker<\/strong> · stopped — Paused: the Assistant restarted 3 times/u);
  assert.match(box.innerHTML, /Waiting for your approval/u);
});
