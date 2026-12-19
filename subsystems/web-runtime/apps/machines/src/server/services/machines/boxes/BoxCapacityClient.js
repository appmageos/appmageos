import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { createConnection } from "node:net";

export const capacitySocket = "/run/appmage-box-capacity.sock";
export const frameLimit = 16384;

const unavailable = () => Object.assign(new Error("Box capacity service unavailable. Retry when it is running."), {
  code: "BOX_CAPACITY_UNKNOWN", retryable: true
});

// The socket is the lease. Never reconnect partway through a transaction:
// a replacement connection would have lost the earlier reservations.
class Lease {
  #socket;
  #pending = [];
  #buffer = "";
  #failed = false;
  #guard;

  constructor(path) { this.path = path; }

  #fail() {
    this.#failed = true;
    this.#socket?.destroy();
    for (const request of this.#pending.splice(0)) request.reject(unavailable());
  }

  #receive(chunk) {
    this.#buffer += chunk;
    let end;
    while ((end = this.#buffer.indexOf("\n")) >= 0) {
      if (!this.#pending.length || end > frameLimit) return this.#fail();
      let reply;
      try { reply = JSON.parse(this.#buffer.slice(0, end)); }
      catch { return this.#fail(); }
      if (!reply?.result && !reply?.error?.code) return this.#fail();
      this.#buffer = this.#buffer.slice(end + 1);
      const request = this.#pending.shift();
      if (reply.error) request.reject(Object.assign(new Error(reply.error.message), reply.error));
      else request.resolve(reply.result);
    }
    if (this.#buffer.length > frameLimit) this.#fail();
  }

  async send(message) {
    if (this.#failed) throw unavailable();
    if (!this.#socket) {
      this.#socket = createConnection(this.path);
      this.#socket.setEncoding("utf8");
      this.#socket.on("data", chunk => this.#receive(chunk));
      this.#socket.on("error", () => this.#fail());
      this.#socket.on("close", () => this.#fail());
    }
    const deadline = setTimeout(() => this.#fail(), 5000);
    try {
      return await new Promise((resolve, reject) => {
        this.#pending.push({ resolve, reject });
        this.#socket.write(JSON.stringify(message) + "\n");
      });
    } finally { clearTimeout(deadline); }
  }

  async #holdGuard() {
    // Do not acquire before the worker replies. A newly activated worker
    // first needs exclusive access to drain operations from its predecessor.
    await this.send("ready");
    const file = await open(this.path + ".lock", "r").catch(() => { throw unavailable(); });
    try {
      // flock locks the inherited open file description. This session holds
      // it after the helper exits, even if the worker socket is later lost.
      const child = spawn("/usr/bin/flock", ["--shared", "--nonblock", "0"], {
        stdio: [file.fd, "ignore", "ignore"]
      });
      const [status] = await once(child, "exit");
      if (status !== 0 || this.#failed) throw unavailable();
      return file;
    } catch {
      await file.close();
      throw unavailable();
    }
  }

  async reserve(plan) {
    this.#guard ??= this.#holdGuard();
    await this.#guard;
    return this.send({ plan, reserve: true });
  }

  async close() {
    if (!this.#socket) return;
    // Await release before the next operation. A broken connection also
    // releases the claim and must not mask the original operation result.
    try { await this.send(null); } catch { /* Already disconnected. */ }
    finally {
      this.#fail();
      const file = await this.#guard?.catch(() => null);
      await file?.close();
    }
  }
}

export class DeviceReservations {
  #context = new AsyncLocalStorage();
  constructor(path = capacitySocket) { this.path = path; }

  async run(operation) {
    if (this.#context.getStore()?.active) return operation();
    const scope = { active: true, lease: new Lease(this.path) };
    try { return await this.#context.run(scope, operation); }
    finally {
      scope.active = false;
      await scope.lease.close();
    }
  }

  async check(plan) {
    const scope = this.#context.getStore();
    if (scope?.active) return scope.lease.reserve(plan);
    // A preview sees competing allocations without claiming space itself.
    const preview = new Lease(this.path);
    try { return await preview.send({ plan, reserve: false }); }
    finally { await preview.close(); }
  }
}
