import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { childEnvironment, childInput } from "../../../../user-session-server/src/runtime-kit/index.js";

/** Private AudioEngine worker transport. No shell, bounded frames and deadlines. */
export class MediaDecoder {
  constructor({ onState, onError, log, spawnWorker = spawn }) {
    this.pending = new Map(); this.sequence = 0; this.buffer = ""; this.closed = false;
    this.child = spawnWorker("python3", [fileURLToPath(new URL("./media-decoder.py", import.meta.url))], {
      stdio: ["pipe", "pipe", "pipe"], env: childEnvironment()
    });
    const fail = error => {
      if (this.closed) return;
      this.close(error); onError(error);
    };
    this.child.on("error", fail);
    this.child.on("exit", () => fail(new Error("Media decoder exited")));
    childInput(this.child, fail);
    this.child.stderr.on("data", chunk => log.debug("Media decoder diagnostic", { message: chunk.toString().slice(0, 2048) }));
    this.child.stdout.on("data", chunk => {
      this.buffer += chunk.toString();
      if (this.buffer.length > 65536) return fail(new Error("Oversized decoder response"));
      let newline;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1);
        try {
          const message = JSON.parse(line);
          if (message.state) {
            if (!["idle", "loading", "playing", "paused", "ended", "error"].includes(message.state.status) ||
              ![message.state.position, message.state.duration, message.state.playbackRate].every(Number.isFinite)) throw new Error("Invalid decoder state");
            onState(message.state);
          }
          const request = this.pending.get(message.id);
          if (request) {
            clearTimeout(request.timer); this.pending.delete(message.id);
            message.error ? request.reject(new Error(message.error)) : request.resolve(message.state);
            this.sendNext();
          }
        } catch (error) { fail(error); return; }
      }
    });
  }

  request(op, value) {
    if (this.closed) return Promise.reject(new Error("Media decoder closed"));
    if (this.pending.size >= 8) return Promise.reject(new Error("Media decoder queue full"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.close(new Error("Media decoder timed out")); }, 9000);
      this.pending.set(id, { resolve, reject, timer, frame: JSON.stringify({ id, op, value }) + "\n", sent: false });
      this.sendNext();
    });
  }

  sendNext() {
    const request = this.pending.values().next().value;
    if (!request || request.sent || this.closed) return;
    request.sent = true;
    childInput(this.child).write(request.frame);
  }

  close(error = new Error("Media decoder replaced")) {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    this.pending.clear(); this.child.kill("SIGTERM");
  }
}
