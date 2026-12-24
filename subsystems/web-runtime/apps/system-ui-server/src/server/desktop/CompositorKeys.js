// Keys held in the compositor for a while (Wayfire's command plugin, `command/register-binding`): each press
// arrives here as a `command-binding` event on the same connection, and Wayfire drops the keys when that
// connection closes, so a crash or restart never leaves a key taken. They also work while a plugin or the
// screen lock has the input ("exec-always").
import net from "node:net";

const MAX_FRAME = 1 << 20;

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

export class CompositorKeys {
  /** @param {{ socketPath: () => Promise<string|null>, log?: object, connect?: (path: string) => object }} options */
  constructor({ socketPath, log = null, connect = (path) => net.createConnection({ path }) }) {
    this.socketPath = socketPath;
    this.log = log;
    this.connect = connect;
    this.socket = null;
    this.presses = new Map(); // binding id -> what to run
    this._chain = Promise.resolve();
  }

  get held() { return this.presses.size > 0; }

  /** Takes these keys in place of the ones held, or lets go of all with none: [{ binding, repeat, press }]. Serialised. */
  hold(keys) {
    this._chain = this._chain.then(async () => {
      this.drop();
      if (keys?.length) await this._take(keys);
    }).catch((error) => {
      this.log?.warn?.("Compositor keys could not be held", { error: error?.message });
      this.drop();
    });
    return this._chain;
  }

  async _take(keys) {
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
        if (message?.event === "command-binding") this.presses.get(message["binding-id"])?.();
        else pending.shift()?.(message);
      }
    });
    socket.on("error", (error) => { this.log?.warn?.("Compositor keys connection error", { error: error?.message }); });
    socket.on("close", () => { if (this.socket === socket) this.drop(); });
    const ask = (method, data) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Wayfire IPC timed out: ${method}`)), 3000);
      pending.push((m) => { clearTimeout(timer); resolve(m); });
      socket.write(frame({ method, data }));
    });
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    for (const { binding, repeat = false, press } of keys) {
      const reply = await ask("command/register-binding", { binding, "exec-always": true, ...(repeat ? { mode: "repeat" } : {}) });
      if (reply?.result !== "ok" || reply?.["binding-id"] == null) {
        // One key the compositor does not know must not cost the others.
        this.log?.warn?.("Wayfire refused a key", { binding, reply });
        continue;
      }
      this.presses.set(reply["binding-id"], press);
    }
    if (!this.held) throw new Error("Wayfire took none of the keys");
  }

  /** Lets go of everything at once: closing the connection removes its bindings. */
  drop() {
    const socket = this.socket;
    this.socket = null;
    this.presses.clear();
    try { socket?.destroy(); } catch { /* gone */ }
  }
}
