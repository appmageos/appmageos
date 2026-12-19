// Bounded coalescing for continuous human input, not an agent retry policy.
export function createLatestCommandQueue(execute, { onError = () => {}, maxKeys = 8 } = {}) {
  if (typeof execute !== "function" || typeof onError !== "function" || !Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 64) throw Object.assign(new Error("Invalid bounded input queue configuration"), { code: "INVALID_QUEUE_CONFIG" });
  const pending = new Map();
  let closed = false, running = false, abort, idle = Promise.resolve();
  async function drain() {
    try {
      while (!closed && pending.size) {
        const [key, value] = pending.entries().next().value;
        pending.delete(key);
        abort = new AbortController();
        try { await execute(value, { signal: abort.signal }); }
        catch (error) { onError(error); }
      }
    } finally { running = false; abort = null; }
  }
  return {
    enqueue(key, value) {
      if (closed) throw Object.assign(new Error("Input queue closed"), { code: "TARGET_NOT_READY" });
      if (typeof key !== "string" || !key.length || key.length > 128 || (!pending.has(key) && pending.size >= maxKeys)) throw Object.assign(new Error("Input queue limit exceeded"), { code: "INPUT_QUEUE_LIMIT" });
      pending.set(key, value);
      if (!running) { running = true; idle = Promise.resolve().then(drain); }
      return idle;
    },
    flush: () => idle,
    dispose() { closed = true; pending.clear(); abort?.abort(); },
    get pendingCount() { return pending.size; }
  };
}
