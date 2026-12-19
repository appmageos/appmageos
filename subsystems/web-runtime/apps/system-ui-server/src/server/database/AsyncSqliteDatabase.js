import fs from "node:fs/promises";
import path from "path";
import { Worker } from "worker_threads";

/** Serial SQLite RPC on a dedicated worker so database work never blocks the server event loop. */
export class AsyncSqliteDatabase {
  constructor(dbPath, options = {}) {
    this.dbPath = dbPath;
    this.options = options;
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
  }

  async init() {
    if (this.worker) return;
    await fs.mkdir(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
    const worker = new Worker(new URL("./sqlite-worker.js", import.meta.url), { workerData: { dbPath: this.dbPath } });
    this.worker = worker;
    worker.on("message", message => {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else pending.resolve(message.result);
    });
    worker.on("error", error => this._rejectAll(error));
    worker.on("exit", code => {
      const current = this.worker === worker;
      if (current) this.worker = null;
      if (current && code !== 0) this._rejectAll(new Error(`SQLite worker exited with code ${code}`));
    });
    await this._call("init");
  }

  _rejectAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  _call(type, sql, params) {
    if (!this.worker) return Promise.reject(new Error("AsyncSqliteDatabase is not initialized"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, sql, params });
    });
  }

  exec(sql) { return this._call("exec", sql); }
  all(sql, params) { return this._call("all", sql, params); }
  get(sql, params) { return this._call("get", sql, params); }
  run(sql, params) { return this._call("run", sql, params); }
  batch(operations = []) { return this._call("batch", null, operations); }
  prepare(sql) {
    return { all: params => this.all(sql, params), get: params => this.get(sql, params), run: params => this.run(sql, params) };
  }

  async close() {
    const worker = this.worker;
    if (!worker) return;
    await this._call("close").catch(() => {});
    this.worker = null;
    await worker.terminate();
  }
}
