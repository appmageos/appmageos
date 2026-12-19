/**
 * Bounded regular-expression matching for the Text Editor.
 *
 * A JavaScript regular expression cannot be interrupted on the page's own thread, so a pattern is NEVER built or executed
 * there. `RegexSearchClient` keeps one persistent worker per editor, sends it an immutable snapshot (a code tab's text, or a
 * rich tab's [position, text] nodes) plus the pattern source and flags, and receives offsets only. At the time bound the worker
 * is terminated and replaced. A newer request supersedes an older one. Whether a result still applies (tab, epoch, document
 * identity) is decided by the caller, which owns the editor; this class never touches the editor.
 *
 * If no worker can be created every request fails with REGEX_SANDBOX_UNAVAILABLE: there is no unbounded fallback.
 */

export const REGEX_LIMITS = Object.freeze({ maxPattern: 128, maxText: 1_000_000, maxMatches: 10_000, maxNodes: 20_000, timeoutMs: 1500 });

const WORKER_SOURCE = `
self.onmessage = event => {
  const { id, kind, text, nodes, source, flags, max } = event.data;
  try {
    const re = new RegExp(source, flags.includes("g") ? flags : flags + "g");
    const found = [];
    const scan = (value, base) => {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(value)) !== null) {
        found.push([base + match.index, match[0].length]);
        if (match[0].length === 0) re.lastIndex += 1;
        if (found.length > max) return false;
      }
      return true;
    };
    let ok = true;
    if (kind === "nodes") { for (const node of nodes) { if (!scan(node[1], node[0])) { ok = false; break; } } }
    else ok = scan(text, 0);
    if (!ok) { self.postMessage({ id, error: "TOO_MANY_MATCHES" }); return; }
    self.postMessage({ id, matches: found });
  } catch (error) {
    self.postMessage({ id, error: "INVALID_PATTERN", message: String(error && error.message || error).slice(0, 160) });
  }
};
`;

function clientError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The pattern source and flags exactly as the editor's search options define them (whole word wraps in \b). */
export function buildRegexParts(pattern, { matchCase = false, wholeWord = false } = {}) {
  let source = String(pattern);
  if (wholeWord) source = `\\b${source}\\b`;
  return { source, flags: matchCase ? "g" : "gi" };
}

export function browserWorkerFactory() {
  if (typeof Worker !== "function" || typeof Blob !== "function" || typeof URL?.createObjectURL !== "function") return null;
  const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
  let worker;
  // a Worker constructor that throws (blocked, bad URL) must not leave the object URL alive
  try { worker = new Worker(url); } catch (error) { URL.revokeObjectURL(url); throw error; }
  return {
    post: message => worker.postMessage(message),
    onMessage: handler => { worker.onmessage = event => handler(event.data); },
    onError: handler => { worker.onerror = () => handler(); },
    terminate: () => { try { worker.terminate(); } finally { URL.revokeObjectURL(url); } }
  };
}

export class RegexSearchClient {
  /** `workerFactory()` returns { post, onMessage, onError, terminate } or null when no sandbox is available. */
  constructor({ workerFactory = browserWorkerFactory, limits = {} } = {}) {
    this.workerFactory = workerFactory;
    this.limits = { ...REGEX_LIMITS, ...limits };
    this.worker = null;
    this.pending = null;
    this.sequence = 0;
    this.created = 0;
  }

  /** Cheap checks the main thread may do on a pattern it must not run: bounds only. */
  validate(pattern) {
    if (typeof pattern !== "string" || !pattern.length) throw clientError("INVALID_QUERY", "A regular expression must not be empty");
    if (pattern.length > this.limits.maxPattern) throw clientError("PATTERN_TOO_LONG", `A regular expression must be at most ${this.limits.maxPattern} characters`);
    if (pattern.includes("\0")) throw clientError("INVALID_QUERY", "A regular expression must not contain NUL");
  }

  #ensureWorker() {
    if (this.worker) return this.worker;
    let worker = null;
    try { worker = this.workerFactory(); } catch { worker = null; }   // a blocked or failing Worker is the same: no sandbox
    if (!worker) throw clientError("REGEX_SANDBOX_UNAVAILABLE", "No bounded execution sandbox is available for regular expressions");
    this.created += 1;
    worker.onMessage(message => this.#handle(worker, message));
    worker.onError(() => this.#fail(worker, clientError("REGEX_SANDBOX_FAILED", "The regular-expression sandbox failed")));
    this.worker = worker;
    return worker;
  }

  #discard(worker) {
    if (this.worker === worker) this.worker = null;
    try { worker.terminate(); } catch { /* already gone */ }
  }

  #settle(error, value) {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error); else pending.resolve(value);
  }

  #fail(worker, error) {
    if (this.worker !== worker) return;
    this.#discard(worker);
    this.#settle(error);
  }

  #handle(worker, message) {
    const pending = this.pending;
    if (this.worker !== worker || !pending || message?.id !== pending.id) return;   // an answer to a superseded request
    if (message.error === "TOO_MANY_MATCHES") return this.#settle(clientError("SEARCH_TOO_BROAD", `The pattern matches more than ${this.limits.maxMatches} times`));
    if (message.error === "INVALID_PATTERN") return this.#settle(clientError("INVALID_PATTERN", `Invalid regular expression: ${message.message || ""}`));
    if (!this.#checkMatches(message.matches, pending)) {
      // a result that does not fit the snapshot is never applied, and the worker that produced it is not trusted again
      this.#discard(worker);
      return this.#settle(clientError("REGEX_SANDBOX_FAILED", "The regular-expression sandbox returned offsets that do not fit the document"));
    }
    this.#settle(null, { offsets: message.matches.map(([from, length]) => ({ from, to: from + length })) });
  }

  /** Stop the current request (and its worker); the request rejects with `code`. */
  cancel(code = "SEARCH_SUPERSEDED") {
    const worker = this.worker;
    if (this.pending) this.#settle(clientError(code, "The search was superseded"));
    if (worker) this.#discard(worker);
  }

  /** Nodes must be a bounded list of [integer position, string] with ascending, non-overlapping ranges; returns their ranges. */
  #checkNodes(nodes) {
    if (!Array.isArray(nodes)) throw clientError("INVALID_QUERY", "Search nodes must be a list");
    if (nodes.length > this.limits.maxNodes) throw clientError("SEARCH_TOO_BROAD", `The document has more than ${this.limits.maxNodes} text nodes`);
    const ranges = new Array(nodes.length);
    let total = 0;
    let previousEnd = 0;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (!Array.isArray(node) || node.length !== 2 || !Number.isSafeInteger(node[0]) || node[0] < 0 || typeof node[1] !== "string") {
        throw clientError("INVALID_QUERY", "Each search node must be [position, text]");
      }
      if (node[0] < previousEnd) throw clientError("INVALID_QUERY", "Search nodes must be ascending and must not overlap");
      total += node[1].length;
      if (total > this.limits.maxText) throw clientError("SEARCH_TOO_BROAD", "Document is too large for a bounded regular-expression search");
      const end = node[0] + node[1].length;
      if (!Number.isSafeInteger(end)) throw clientError("INVALID_QUERY", "A search node range must stay within safe integers");
      previousEnd = end;
      ranges[i] = [node[0], end];
    }
    return { ranges, total };
  }

  /** Every offset must be an integer pair inside the snapshot, ascending and non-overlapping: checked in one linear pass. */
  #checkMatches(matches, pending) {
    if (!Array.isArray(matches) || matches.length > this.limits.maxMatches) return false;
    let previousEnd = 0;
    let nodeIndex = 0;
    for (const match of matches) {
      if (!Array.isArray(match) || match.length !== 2) return false;
      const [from, length] = match;
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(length) || from < 0 || length < 0) return false;
      if (from < previousEnd) return false;
      const to = from + length;
      if (!Number.isSafeInteger(to)) return false;   // checked before any range comparison: no overflow past MAX_SAFE_INTEGER
      if (pending.ranges) {
        // matches ascend and so do the nodes: advance a cursor, never rescan (linear, not matches x nodes). A match that starts
        // exactly where this node ends and extends past it belongs to the NEXT (adjacent) node; a zero-width match on the
        // boundary is valid in either containing range and stays here.
        while (nodeIndex < pending.ranges.length) {
          const end = pending.ranges[nodeIndex][1];
          if (from > end || (from === end && to > end)) nodeIndex += 1; else break;
        }
        const range = pending.ranges[nodeIndex];
        if (!range || from < range[0] || to > range[1]) return false;
      } else if (to > pending.textLength) {
        return false;
      }
      previousEnd = to;
    }
    return true;
  }

  /**
   * Request `{ text }` (code tab) or `{ nodes }` (rich tab, [position, text] pairs). Resolves { offsets: [{from, to}] };
   * rejects INVALID_QUERY, PATTERN_TOO_LONG, SEARCH_TOO_BROAD, INVALID_PATTERN, REGEX_TIMEOUT, SEARCH_SUPERSEDED,
   * REGEX_SANDBOX_UNAVAILABLE or REGEX_SANDBOX_FAILED.
   */
  async request({ text = null, nodes = null, pattern, matchCase = false, wholeWord = false }) {
    this.validate(pattern);
    let ranges = null;
    let textLength = 0;
    if (nodes) {
      ranges = this.#checkNodes(nodes).ranges;
    } else {
      if (typeof text !== "string") throw clientError("TARGET_NOT_READY", "Editor text is unavailable");
      if (text.length > this.limits.maxText) throw clientError("SEARCH_TOO_BROAD", "Document is too large for a bounded regular-expression search");
      textLength = text.length;
    }
    // a newer request always replaces the older one: its worker may still be inside a slow pattern, so it is terminated
    if (this.pending) this.cancel("SEARCH_SUPERSEDED");
    const worker = this.#ensureWorker();
    const { source, flags } = buildRegexParts(pattern, { matchCase, wholeWord });
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.id !== id) return;
        this.#discard(worker);   // the slow worker is killed and replaced on the next request
        this.#settle(clientError("REGEX_TIMEOUT", `The pattern did not finish within ${this.limits.timeoutMs} ms on this document`));
      }, this.limits.timeoutMs);
      this.pending = { id, resolve, reject, timer, ranges, textLength };
      try {
        worker.post({ id, kind: nodes ? "nodes" : "text", text, nodes, source, flags, max: this.limits.maxMatches });
      } catch {
        // a worker that cannot even be written to is dropped now, not after the time bound
        this.#discard(worker);
        this.#settle(clientError("REGEX_SANDBOX_FAILED", "The regular-expression sandbox could not be started"));
      }
    });
  }

  destroy() {
    this.cancel("SEARCH_SUPERSEDED");
  }
}

export { WORKER_SOURCE as REGEX_WORKER_SOURCE };
