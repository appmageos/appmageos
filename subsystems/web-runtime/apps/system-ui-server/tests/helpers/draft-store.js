// The browser parts DocumentDrafts needs, in memory: one computer (`draftStore()`) whose windows come and go.
export function draftStore() {
  const map = new Map(), held = new Set();
  const database = {
    fail: null,
    async write(values) { if (this.fail) throw this.fail; for (const [key, value] of values) if (value === undefined) map.delete(key); else map.set(key, structuredClone(value)); },
    async read(key) { return map.get(key); },
    async keys() { return [...map.keys()]; },
  };
  const window = (windowId) => ({
    database, windowId,
    locks: {
      async request(name, work) { held.add(name); try { return await work(); } finally { held.delete(name); } },
      async query() { return { held: [...held].map((name) => ({ name })) }; },
    },
  });
  return { map, database, window, /** the window is gone, as after a crash */ crash: (windowId) => held.delete(`appmage-draft-window:${windowId}`) };
}
