import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export class RequestContext {
  #storage = new AsyncLocalStorage();

  run(values, callback) {
    return this.#storage.run(Object.freeze({ requestId: randomUUID(), ...values }), callback);
  }

  getStore() { return this.#storage.getStore(); }
  get(key) { return this.getStore()?.[key]; }
}
