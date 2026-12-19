// AssistantEscapeKey -- Escape closes the Assistant's voice pill without taking the keyboard from anyone
// (design: mini-mode-and-one-assistant-surface.md §2.0, "Escape").
//
// The pill lives in the system overlay, a layer-shell surface with keyboard mode none: it never has focus, so a
// keydown never reaches it, and giving it the keyboard would take focus from the app the person is typing in.
// Instead, while the pill is out, this holds a compositor key binding for Escape through Wayfire's IPC
// (command plugin, `command/register-binding`): Wayfire reports each press as a `command-binding` event on the
// same connection, and drops the binding when that connection closes (a crash or restart never leaves Escape
// grabbed). On a press it sends the overlay `assistant:voice-overlay {action: "close", source: "escape"}`.
// Focus never moves; while the pill is out, Escape belongs to the Assistant.
import net from "node:net";
import { VOICE_OVERLAY_EVENT } from "./AssistantVoiceSurface.js";

const MAX_FRAME = 1 << 20;
/** The longest a hold lasts without being renewed: a pill that vanished without letting go frees Escape. */
export const ESCAPE_HOLD_MAX_MS = 10 * 60 * 1000;

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

export class AssistantEscapeKey {
  constructor({ socketPath, emit, log = null, connect = (path) => net.createConnection({ path }) }) {
    this.socketPath = socketPath; // async () => path | null
    this.emit = emit;             // (event, payload) => void, to the overlay
    this.log = log;
    this.connect = connect;
    this.socket = null;
    this.bindingId = null;
    this.held = false;
    this._chain = Promise.resolve();
  }

  /** Hold (on) or let go of (off) Escape. Serialised; idempotent. Returns { held }. */
  hold(on) {
    this._chain = this._chain.then(() => (on ? this._take() : this._release())).catch((error) => {
      this.log?.warn?.("Assistant Escape binding failed", { error: error?.message });
      this._drop();
    });
    return this._chain.then(() => ({ held: this.held }));
  }

  async _take() {
    clearTimeout(this._expiry);
    this._expiry = setTimeout(() => this.hold(false), ESCAPE_HOLD_MAX_MS);
    this._expiry.unref?.();
    if (this.held) return;
    const path = await this.socketPath();
    if (!path) throw new Error("Wayfire IPC socket is unavailable");
    const socket = this.socket = this.connect(path);
    let buffer = Buffer.alloc(0);
    const pending = [];
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (length > MAX_FRAME) { socket.destroy(new Error("Wayfire IPC frame is too large")); return; }
        if (buffer.length < length + 4) return;
        let message = null;
        try { message = JSON.parse(buffer.subarray(4, length + 4).toString("utf8")); } catch { /* skip */ }
        buffer = buffer.subarray(length + 4);
        if (message?.event === "command-binding") { if (message["binding-id"] === this.bindingId) this._pressed(); }
        else pending.shift()?.(message);
      }
    });
    socket.on("error", (error) => { this.log?.warn?.("Assistant Escape connection error", { error: error?.message }); });
    socket.on("close", () => { if (this.socket === socket) this._drop(); });
    const ask = (method, data) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Wayfire IPC timed out: ${method}`)), 3000);
      pending.push((m) => { clearTimeout(timer); resolve(m); });
      socket.write(frame({ method, data }));
    });
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    const reply = await ask("command/register-binding", { binding: "KEY_ESC", "exec-always": true });
    if (reply?.result !== "ok" || reply?.["binding-id"] == null) throw new Error(`Wayfire refused the Escape binding: ${JSON.stringify(reply)}`);
    this.bindingId = reply["binding-id"];
    this.held = true;
  }

  async _release() {
    clearTimeout(this._expiry);
    if (!this.held) return;
    // Closing the connection removes its bindings (Wayfire's command plugin); destroy() closes fully.
    this._drop();
  }

  _drop() {
    const socket = this.socket;
    this.socket = null;
    this.bindingId = null;
    this.held = false;
    try { socket?.destroy(); } catch { /* gone */ }
  }

  _pressed() {
    this.emit(VOICE_OVERLAY_EVENT, { action: "close", view: "panel", source: "escape", activationId: null, modelId: null, requestedAt: Date.now() });
  }

  dispose() { clearTimeout(this._expiry); this._drop(); }
}
