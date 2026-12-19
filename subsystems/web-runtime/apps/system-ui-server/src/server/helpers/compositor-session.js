import net from "node:net";
import { EventEmitter } from "node:events";

const MAX_FRAME = 4 * 1024 * 1024;

function encodeFrame(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/**
 * One long-lived Wayfire IPC connection. The compositor ties mirrors and the input-event subscription to
 * the connection that created them and removes them when it closes, so they cannot use the one-shot `call()` of
 * AppMageCompositorService. Responses arrive in request order; frames with an `event` key are events and are
 * re-emitted as "event". When the connection drops, everything it owned is gone: listeners get "closed" and must
 * set their mirrors again on the next `ensure()`.
 */
export class CompositorSession extends EventEmitter {
  constructor({ resolveSocketPath, log, timeoutMs = 5000, connect = path => net.createConnection({ path }) }) {
    super();
    Object.assign(this, { resolveSocketPath, log, timeoutMs, connect });
    this.socket = null;
    this.connecting = null;
    this.pending = [];
    this.buffer = Buffer.alloc(0);
  }

  get connected() {
    return Boolean(this.socket && !this.socket.destroyed && !this.connecting);
  }

  async ensure() {
    if (this.connected) return this.socket;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const socketPath = await this.resolveSocketPath();
      if (!socketPath) throw new Error("Wayfire IPC socket is unavailable");
      const socket = this.connect(socketPath);
      await new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      socket.on("data", chunk => this.onData(socket, chunk));
      socket.on("error", error => this.log?.warn?.(`Compositor session error: ${error.message}`));
      socket.on("close", () => this.onClose(socket));
      this.socket = socket;
      this.buffer = Buffer.alloc(0);
      return socket;
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async request(method, data = {}) {
    const socket = await this.ensure();
    return new Promise((resolve, reject) => {
      const entry = { method, resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        // An unanswered request desynchronises the ordered responses: drop the connection.
        reject(new Error(`Wayfire IPC timed out: ${method}`));
        socket.destroy();
      }, this.timeoutMs);
      this.pending.push(entry);
      socket.write(encodeFrame({ method, data }));
    });
  }

  onData(socket, chunk) {
    if (socket !== this.socket) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > MAX_FRAME) {
        socket.destroy(new Error("Wayfire IPC frame is too large"));
        return;
      }
      if (this.buffer.length < length + 4) return;
      const payload = this.buffer.subarray(4, length + 4);
      this.buffer = this.buffer.subarray(length + 4);
      let message;
      try { message = JSON.parse(payload.toString("utf8")); } catch { continue; }
      if (typeof message?.event === "string") {
        this.emit("event", message);
        continue;
      }
      const entry = this.pending.shift();
      if (!entry) continue;
      clearTimeout(entry.timer);
      if (message?.error) entry.reject(Object.assign(new Error(String(message.error)), { code: "COMPOSITOR_ERROR" }));
      else entry.resolve(message);
    }
  }

  onClose(socket) {
    if (socket !== this.socket) return;
    this.socket = null;
    for (const entry of this.pending.splice(0)) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Wayfire IPC connection closed"));
    }
    this.emit("closed");
  }

  close() {
    this.socket?.destroy();
  }
}
