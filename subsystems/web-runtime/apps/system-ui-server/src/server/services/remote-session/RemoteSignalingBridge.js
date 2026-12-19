import { createConnection } from "net";

export default class RemoteSignalingBridge {
  constructor({ socketTimeoutMs = 5000 } = {}) {
    this.socketTimeoutMs = socketTimeoutMs;
  }

  async sendToWorker(session, frame) {
    if (!session?.workerSocket) {
      throw new Error("Remote session worker socket is not available");
    }
    const payload = JSON.stringify(frame) + "\n";
    await new Promise((resolve, reject) => {
      const socket = createConnection({ path: session.workerSocket });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("Timed out sending signal to remote worker"));
      }, this.socketTimeoutMs);
      socket.once("connect", () => socket.end(payload));
      socket.once("error", err => {
        clearTimeout(timer);
        reject(err);
      });
      socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return { ok: true };
  }
}
