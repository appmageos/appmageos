// The Assistant's voice pill closes on Escape without the overlay ever taking the keyboard (design:
// mini-mode-and-one-assistant-surface.md §2.0): while the pill is out the server holds a Wayfire key binding for
// KEY_ESC on its own IPC connection; each press arrives as a `command-binding` event and becomes a close request
// to the overlay; letting go closes the connection, which removes the binding.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { AssistantEscapeKey } from "../src/server/desktop/AssistantEscapeKey.js";
import { VOICE_OVERLAY_EVENT } from "../src/server/desktop/AssistantVoiceSurface.js";

function fakeWayfire({ refuse = false } = {}) {
  const sockets = [];
  const connect = (path) => {
    const s = new EventEmitter();
    s.path = path; s.sent = []; s.destroyed = false;
    s.write = (buf) => {
      const msg = JSON.parse(buf.subarray(4).toString("utf8"));
      s.sent.push(msg);
      const reply = refuse ? { error: "Invalid binding!" } : { result: "ok", "binding-id": 42 };
      setImmediate(() => s.emit("data", frame(reply)));
    };
    s.destroy = () => { s.destroyed = true; setImmediate(() => s.emit("close")); };
    setImmediate(() => s.emit("connect"));
    sockets.push(s);
    return s;
  };
  return { sockets, connect };
}
function frame(obj) { const b = Buffer.from(JSON.stringify(obj)); const h = Buffer.alloc(4); h.writeUInt32LE(b.length); return Buffer.concat([h, b]); }

test("held: one KEY_ESC binding on its own connection; a press becomes a close with source escape; released: the connection closes", async () => {
  const wf = fakeWayfire();
  const sent = [];
  const key = new AssistantEscapeKey({ socketPath: async () => "/run/user/1000/wayfire-1.socket", emit: (e, p) => sent.push([e, p]), connect: wf.connect });
  assert.deepEqual(await key.hold(true), { held: true });
  assert.deepEqual(await key.hold(true), { held: true }, "idempotent");
  assert.equal(wf.sockets.length, 1);
  assert.deepEqual(wf.sockets[0].sent, [{ method: "command/register-binding", data: { binding: "KEY_ESC", "exec-always": true } }]);
  wf.sockets[0].emit("data", frame({ event: "command-binding", "binding-id": 7 }));
  assert.equal(sent.length, 0, "another client's binding is not ours");
  wf.sockets[0].emit("data", frame({ event: "command-binding", "binding-id": 42 }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], VOICE_OVERLAY_EVENT);
  assert.deepEqual([sent[0][1].action, sent[0][1].source], ["close", "escape"]);
  assert.deepEqual(await key.hold(false), { held: false });
  assert.equal(wf.sockets[0].destroyed, true, "closing the connection removes the binding (Escape is free again)");
  assert.deepEqual(await key.hold(true), { held: true });
  assert.equal(wf.sockets.length, 2, "held again on a fresh connection");
  key.dispose();
});

test("refused or unavailable: nothing is held and the next hold tries again", async () => {
  const wf = fakeWayfire({ refuse: true });
  const key = new AssistantEscapeKey({ socketPath: async () => "/s", emit: () => {}, connect: wf.connect });
  assert.deepEqual(await key.hold(true), { held: false });
  assert.equal(wf.sockets[0].destroyed, true);
  const none = new AssistantEscapeKey({ socketPath: async () => null, emit: () => {} });
  assert.deepEqual(await none.hold(true), { held: false });
});

test("the RPC: the overlay can hold and release it, and openVoiceCard accepts the panel and escape sources", async () => {
  const src = await readFile(new URL("../src/server/rpc/RealtimeAiRpc.js", import.meta.url), "utf8");
  assert.match(src, /async holdVoiceEscape\(\{ on \}\) \{\s*return holdAssistantEscape\(this\.appServer, on\);/);
  assert.match(src, /source: z\.enum\(\[[^\]]*"panel", "escape"\]\)/);
});
