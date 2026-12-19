import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { RegexSearchClient, REGEX_WORKER_SOURCE, buildRegexParts, browserWorkerFactory } from "../src/client/RegexSearchRunner.js";

// The worker client in isolation, against the real worker source running in a real worker thread.
function sandbox(log = []) {
  return () => {
    const code = `const { parentPort } = require("node:worker_threads");
const self = { postMessage: message => parentPort.postMessage(message) };
parentPort.on("message", data => self.onmessage({ data }));
${REGEX_WORKER_SOURCE}`;
    const worker = new Worker(code, { eval: true });
    log.push("created");
    return { post: m => worker.postMessage(m), onMessage: h => { worker.on("message", h); worker.unref(); }, onError: h => worker.on("error", () => h()), terminate: () => { log.push("terminated"); worker.terminate(); } };
  };
}
const code = expected => error => error.code === expected;

test("offsets only: matches carry from/to, node positions are added, zero-length matches advance", async () => {
  const client = new RegexSearchClient({ workerFactory: sandbox() });
  const text = await client.request({ text: "alpha beta alpha", pattern: "al\\w+" });
  assert.deepEqual(text.offsets, [{ from: 0, to: 5 }, { from: 11, to: 16 }]);
  const nodes = await client.request({ nodes: [[3, "one two"], [40, "two"]], pattern: "two" });
  assert.deepEqual(nodes.offsets, [{ from: 7, to: 10 }, { from: 40, to: 43 }]);
  const zero = await client.request({ text: "abc", pattern: "x*" });
  assert.equal(zero.offsets.length, 4, "positions 0..3");
  client.destroy();
});

test("flags follow the editor options: case-insensitive by default, matchCase, whole word", () => {
  assert.deepEqual(buildRegexParts("fox"), { source: "fox", flags: "gi" });
  assert.deepEqual(buildRegexParts("fox", { matchCase: true, wholeWord: true }), { source: "\\bfox\\b", flags: "g" });
});

test("the worker persists across requests and is replaced only after a timeout", async () => {
  const log = [];
  const client = new RegexSearchClient({ workerFactory: sandbox(log), limits: { timeoutMs: 300 } });
  await client.request({ text: "aaa", pattern: "a" });
  await client.request({ text: "bbb", pattern: "b" });
  assert.equal(client.created, 1, "one persistent worker served both requests");
  await assert.rejects(client.request({ text: `${"a".repeat(36)}b`, pattern: "(a+)+$" }), code("REGEX_TIMEOUT"));
  assert.ok(log.includes("terminated"));
  await client.request({ text: "ccc", pattern: "c" });
  assert.equal(client.created, 2, "the next request got a fresh worker");
  client.destroy();
});

test("a newer request supersedes an older one and its stale answer is never used", async () => {
  const client = new RegexSearchClient({ workerFactory: sandbox(), limits: { timeoutMs: 2000 } });
  const slow = client.request({ text: `${"a".repeat(30)}b`, pattern: "(a+)+$" });
  const slowOutcome = slow.then(() => "resolved", error => error.code);
  const fast = await client.request({ text: "xyz", pattern: "y" });
  assert.equal(await slowOutcome, "SEARCH_SUPERSEDED");
  assert.deepEqual(fast.offsets, [{ from: 1, to: 2 }]);
  client.destroy();
});

test("bounds are typed: pattern length, NUL, document size, match count, invalid pattern, no sandbox", async () => {
  const client = new RegexSearchClient({ workerFactory: sandbox(), limits: { maxText: 100, maxMatches: 5 } });
  await assert.rejects(client.request({ text: "a", pattern: "" }), code("INVALID_QUERY"));
  await assert.rejects(client.request({ text: "a", pattern: "a".repeat(129) }), code("PATTERN_TOO_LONG"));
  await assert.rejects(client.request({ text: "a", pattern: "a\0" }), code("INVALID_QUERY"));
  await assert.rejects(client.request({ text: "a".repeat(101), pattern: "a" }), code("SEARCH_TOO_BROAD"));
  await assert.rejects(client.request({ text: "a".repeat(50), pattern: "a" }), code("SEARCH_TOO_BROAD"));
  await assert.rejects(client.request({ text: "abc", pattern: "(" }), code("INVALID_PATTERN"));
  client.destroy();
  await assert.rejects(new RegexSearchClient({ workerFactory: () => null }).request({ text: "a", pattern: "a" }), code("REGEX_SANDBOX_UNAVAILABLE"));
  await assert.rejects(new RegexSearchClient({ workerFactory: () => { throw new Error("blocked"); } }).request({ text: "a", pattern: "a" }), code("REGEX_SANDBOX_UNAVAILABLE"));
});

test("the main thread never builds the pattern: a request with an invalid pattern reaches the worker, not RegExp on this thread", async () => {
  const real = globalThis.RegExp;
  let built = 0;
  globalThis.RegExp = new Proxy(real, { construct(target, args) { if (args[0] === "(") built += 1; return Reflect.construct(target, args); } });
  const client = new RegexSearchClient({ workerFactory: sandbox() });
  try { await assert.rejects(client.request({ text: "a", pattern: "(" }), code("INVALID_PATTERN")); } finally { globalThis.RegExp = real; client.destroy(); }
  assert.equal(built, 0);
});

// ---- review hardening: node and response validation, constructor and post failures, no leaked resources -------------------------
// A scripted worker that answers each request with exactly what the test hands it, to prove untrusted answers are never applied.
function scripted(answer, log = []) {
  return () => {
    let handler = null;
    return {
      post: message => { log.push("post"); queueMicrotask(() => handler?.({ id: message.id, ...answer(message) })); },
      onMessage: h => { handler = h; },
      onError: () => {},
      terminate: () => { log.push("terminated"); }
    };
  };
}

test("node snapshots are bounded and well formed before anything is posted", async () => {
  const log = [];
  const client = new RegexSearchClient({ workerFactory: scripted(() => ({ matches: [] }), log), limits: { maxNodes: 50, maxText: 100 } });
  const flood = Array.from({ length: 51 }, (_, i) => [i, ""]);
  await assert.rejects(client.request({ nodes: flood, pattern: "a" }), code("SEARCH_TOO_BROAD"));
  await assert.rejects(client.request({ nodes: [[0, "a"], [0, "b"]], pattern: "a" }), code("INVALID_QUERY"), "overlapping or unsorted nodes");
  await assert.rejects(client.request({ nodes: [[5, "abc"], [6, "d"]], pattern: "a" }), code("INVALID_QUERY"), "a node starting inside the previous one");
  await assert.rejects(client.request({ nodes: [[-1, "a"]], pattern: "a" }), code("INVALID_QUERY"));
  await assert.rejects(client.request({ nodes: [[1.5, "a"]], pattern: "a" }), code("INVALID_QUERY"));
  await assert.rejects(client.request({ nodes: [[Infinity, "a"]], pattern: "a" }), code("INVALID_QUERY"));
  await assert.rejects(client.request({ nodes: [[0, 5]], pattern: "a" }), code("INVALID_QUERY"), "text must be a string");
  await assert.rejects(client.request({ nodes: [[0, "a", "x"]], pattern: "a" }), code("INVALID_QUERY"));
  await assert.rejects(client.request({ nodes: [[0, "a".repeat(60)], [100, "b".repeat(60)]], pattern: "a" }), code("SEARCH_TOO_BROAD"));
  assert.deepEqual(log, [], "nothing malformed reached the worker");
  const ok = await client.request({ nodes: [[0, "ab"], [10, "ab"]], pattern: "b" });
  assert.deepEqual(ok.offsets, []);
  assert.deepEqual(log, ["post"], "a well formed snapshot is the only one that reached the worker");
});

test("a response that does not fit the snapshot is never applied and its worker is dropped", async () => {
  const bad = {
    "not integer": () => ({ matches: [[0.5, 1]] }),
    "negative": () => ({ matches: [[-1, 2]] }),
    "past the text": () => ({ matches: [[3, 5]] }),
    "unsorted": () => ({ matches: [[2, 1], [0, 1]] }),
    "overlapping": () => ({ matches: [[0, 3], [1, 1]] }),
    "wrong shape": () => ({ matches: [[0]] }),
    "wrong type": () => ({ matches: ["ab"] }),
    "too many": () => ({ matches: Array.from({ length: 6 }, (_, i) => [i, 0]) }),
    "no matches array": () => ({ ok: true })
  };
  for (const [label, answer] of Object.entries(bad)) {
    const log = [];
    const client = new RegexSearchClient({ workerFactory: scripted(answer, log), limits: { maxMatches: 5 } });
    await assert.rejects(client.request({ text: "abcd", pattern: "a" }), code("REGEX_SANDBOX_FAILED"), label);
    assert.ok(log.includes("terminated"), `${label}: the untrusted worker was dropped`);
    assert.equal(client.pending, null, `${label}: no pending request or timer is left`);
  }
  // for node snapshots a match must lie inside ONE node, not across a gap
  const client = new RegexSearchClient({ workerFactory: scripted(() => ({ matches: [[1, 5]] })) });
  await assert.rejects(client.request({ nodes: [[0, "abc"], [10, "def"]], pattern: "a" }), code("REGEX_SANDBOX_FAILED"));
  const inside = new RegexSearchClient({ workerFactory: scripted(() => ({ matches: [[1, 2], [10, 3], [13, 0]] })) });
  assert.deepEqual((await inside.request({ nodes: [[0, "abc"], [10, "def"]], pattern: "a" })).offsets, [{ from: 1, to: 3 }, { from: 10, to: 13 }, { from: 13, to: 13 }]);
});

test("a million-match answer is checked in one linear pass, not matches x nodes", async () => {
  const count = 10_000;
  const nodes = Array.from({ length: 5_000 }, (_, i) => [i * 4, "ab"]);
  const matches = nodes.map(([pos]) => [pos, 1]).concat(nodes.map(([pos]) => [pos + 1, 1])).sort((a, b) => a[0] - b[0]);
  const client = new RegexSearchClient({ workerFactory: scripted(() => ({ matches })), limits: { maxMatches: count, maxNodes: 5_000 } });
  const started = process.hrtime.bigint();
  const result = await client.request({ nodes, pattern: "a|b" });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(result.offsets.length, 10_000);
  assert.ok(ms < 1000, `validation took ${ms} ms`);
});

test("constructor and post failures settle immediately and leave no object URL, timer or worker", async () => {
  // browser factory: a Worker constructor that throws revokes the Blob URL it created
  const saved = { Worker: globalThis.Worker, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  const urls = new Set();
  URL.createObjectURL = () => { const url = `blob:test/${urls.size + 1}`; urls.add(url); return url; };
  URL.revokeObjectURL = url => { urls.delete(url); };
  globalThis.Worker = class { constructor() { throw new Error("blocked by policy"); } };
  try {
    assert.throws(() => browserWorkerFactory(), /blocked by policy/u);
    assert.equal(urls.size, 0, "the Blob URL was revoked when new Worker threw");
    const client = new RegexSearchClient({ workerFactory: browserWorkerFactory });
    await assert.rejects(client.request({ text: "a", pattern: "a" }), code("REGEX_SANDBOX_UNAVAILABLE"));
    assert.equal(urls.size, 0);
  } finally { globalThis.Worker = saved.Worker; URL.createObjectURL = saved.create; URL.revokeObjectURL = saved.revoke; }
  // a worker whose post throws is discarded at once, long before the time bound
  const log = [];
  const throwing = () => ({ post: () => { throw new Error("DataCloneError"); }, onMessage: () => {}, onError: () => {}, terminate: () => { log.push("terminated"); } });
  const client = new RegexSearchClient({ workerFactory: throwing, limits: { timeoutMs: 5000 } });
  const started = Date.now();
  await assert.rejects(client.request({ text: "abc", pattern: "a" }), code("REGEX_SANDBOX_FAILED"));
  assert.ok(Date.now() - started < 500, "settled immediately, not at the 5 s bound");
  assert.deepEqual(log, ["terminated"]);
  assert.equal(client.pending, null);
  assert.equal(client.worker, null);
});

test("adjacent rich-text nodes: a match starting at the next node start is valid, one crossing the boundary is not, overflow is rejected", async () => {
  const contiguous = [[0, "ab"], [2, "cd"], [4, "ef"]];
  const accept = async matches => new RegexSearchClient({ workerFactory: scripted(() => ({ matches })) }).request({ nodes: contiguous, pattern: "x" });
  assert.deepEqual((await accept([[2, 2]])).offsets, [{ from: 2, to: 4 }], "a positive-length match at the start of the adjacent node");
  assert.deepEqual((await accept([[0, 1], [2, 1], [4, 2]])).offsets, [{ from: 0, to: 1 }, { from: 2, to: 3 }, { from: 4, to: 6 }]);
  assert.deepEqual((await accept([[2, 0]])).offsets, [{ from: 2, to: 2 }], "a zero-width boundary match is valid in either range");
  assert.deepEqual((await accept([[2, 0], [2, 2]])).offsets.length, 2, "a boundary zero-width match followed by a positive one at the same position");
  await assert.rejects(accept([[1, 2]]), code("REGEX_SANDBOX_FAILED"), "a match straddling the boundary is not inside one node");
  await assert.rejects(accept([[5, 2]]), code("REGEX_SANDBOX_FAILED"), "past the last node");
  const big = Number.MAX_SAFE_INTEGER;
  await assert.rejects(new RegexSearchClient({ workerFactory: scripted(() => ({ matches: [] })) }).request({ nodes: [[big, "a"]], pattern: "a" }), code("INVALID_QUERY"), "an input range past the safe integers");
  await assert.rejects(new RegexSearchClient({ workerFactory: scripted(() => ({ matches: [[big, 5]] })) }).request({ text: "abc", pattern: "a" }), code("REGEX_SANDBOX_FAILED"), "an output end past the safe integers");
  await assert.rejects(new RegexSearchClient({ workerFactory: scripted(() => ({ matches: [[big - 1, 5]] })) }).request({ nodes: [[0, "ab"]], pattern: "a" }), code("REGEX_SANDBOX_FAILED"));
});
