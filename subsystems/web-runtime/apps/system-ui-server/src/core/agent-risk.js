// Risk classes for every os-cfg command and RPC method.
//
// One class per operation, carried in the generated agent contracts, so permission profiles
// can let harmless operations run and gate dangerous ones without hand-kept lists:
//   read         -- observes state only
//   local-write  -- changes the user's own local state (settings, files, windows, apps)
//   outward      -- reaches other people or services: send, publish, call, upload, buy
//   destructive  -- deletes or resets something that cannot simply be redone
//   privileged   -- runs with root (Root1 / polkit / an elevation token)
//
// The class comes from, in order: an explicit `risk` in the operation's metadata
// (@rpcMethod({ risk: "..." }) or the CLI command's `risk`), the operation's own code
// asking for elevation (privileged), and finally the verb its name starts with.
// A read runs without asking, so its author always writes `risk: "read"`: a name can make an
// operation stricter, never looser. Generation fails for an operation none of these
// classifies, and for one that only looks like a read.
//
// Separately, `sensitive: true` marks operations that handle credentials or the agent's own
// access (reading keyring secrets, saving an API key, changing what the agent may use):
// these always ask, whatever their class and whatever the profile says.

export const RISK_CLASSES = Object.freeze(["read", "local-write", "outward", "destructive", "privileged"]);

// Order of severity, used when a name carries several verbs (removeAndSend -> outward wins
// over local-write, destructive over both).
const SEVERITY = { read: 0, "local-write": 1, outward: 2, destructive: 3, privileged: 4 };

const VERBS = {
  read: ["get", "list", "read", "search", "find", "query", "fetch", "check", "status", "is", "has", "can", "count", "describe", "inspect", "preview", "resolve", "peek", "ping", "probe", "lookup", "validate", "verify", "compute", "estimate", "plan", "detect", "scan", "watch", "subscribe", "unsubscribe", "load", "view", "show", "info", "stat", "diff", "explain", "suggest", "recommend", "summarize", "health", "diagnose", "test", "dump", "evaluate", "measure", "capabilities", "current", "state", "lookups", "browse", "discover", "probe", "resolve", "which", "where", "whoami", "version", "doctor", "audit", "logs", "log", "tail", "history", "events", "contracts", "commands", "docs", "schema", "facts", "readiness", "ready", "wait", "poll", "sample", "snapshot"],
  "local-write": ["set", "save", "update", "create", "add", "apply", "toggle", "enable", "disable", "start", "stop", "restart", "open", "close", "launch", "focus", "move", "resize", "rename", "pin", "unpin", "mark", "import", "sync", "connect", "disconnect", "play", "pause", "resume", "record", "capture", "write", "edit", "change", "configure", "register", "unregister", "attach", "detach", "mount", "unmount", "install", "download", "generate", "render", "convert", "copy", "duplicate", "restore", "export", "store", "put", "insert", "append", "prepare", "run", "exec", "execute", "invoke", "trigger", "dispatch", "schedule", "snooze", "dismiss", "accept", "decline", "approve", "deny", "grant", "request", "ensure", "init", "initialize", "refresh", "reload", "rotate", "sort", "select", "switch", "assign", "link", "unlink", "join", "leave", "lock", "unlock", "hide", "unhide", "minimize", "maximize", "restore", "raise", "lower", "show", "activate", "deactivate", "begin", "end", "finish", "complete", "cancel", "abort", "retry", "undo", "redo", "commit", "stage", "fork", "clone", "merge", "tag", "flag", "star", "unstar", "archive", "unarchive", "move", "transcribe", "speak", "synthesize", "say", "chat", "converse", "steer", "interrupt", "compact", "toggle", "type", "click", "press", "scroll", "drag", "drop", "hover", "navigate", "go", "back", "forward", "zoom", "print", "scan", "pair", "unpair", "trust", "untrust", "block", "unblock", "mute", "unmute", "answer", "hangup", "hold", "unhold", "transfer", "dial", "ring", "notify", "alert", "remind", "ack", "acknowledge", "claim", "release", "reserve", "provision", "build", "compile", "transpile", "bundle", "package", "deploy", "seed", "warm", "preload", "cache", "pick", "choose", "upgrade", "downgrade", "rollback", "migrate", "bump", "resolve", "reconcile", "repair", "fix", "heal", "recover", "boot", "reboot", "shutdown", "suspend", "hibernate", "wake", "sleep", "logout", "login", "signin", "signout", "authenticate", "authorize", "login", "reauthenticate", "verify", "confirm", "submit", "fill", "attach", "embed", "index", "reindex", "train", "tune", "calibrate", "measure", "benchmark", "profile", "trace", "emit", "broadcast", "publish", "report", "track", "log", "note", "comment", "annotate", "label", "categorize", "classify", "translate", "transform", "crop", "trim", "split", "join", "combine", "mix", "encode", "decode", "compress", "extract", "unzip", "zip", "keep", "touch", "ensure", "adopt", "own", "take", "give", "handoff", "spawn", "use", "try", "focus", "present", "stream", "cast", "mirror", "share"],
  outward: ["send", "publish", "post", "share", "email", "mail", "call", "dial", "reply", "forward", "invite", "purchase", "buy", "pay", "upload", "tweet", "message", "sms", "text", "broadcast", "notify", "submit", "push", "deploy", "cast", "stream", "ring", "transfer", "donate", "subscribe"],
  destructive: ["delete", "remove", "wipe", "format", "erase", "purge", "clear", "reset", "uninstall", "destroy", "kill", "drop", "forget", "revoke", "discard", "trash", "empty", "prune", "truncate", "overwrite", "factory", "nuke", "unregister", "deauthorize", "terminate", "shred", "clean", "cleanup", "evict"],
};

// A verb can appear in several lists above (e.g. "subscribe" is a read for an event stream
// but outward for a mailing list); the first word of a name is matched against this table,
// built so the most specific meaning wins: destructive > outward > read > local-write,
// except words listed here.
const VERB_CLASS = new Map();
for (const cls of ["local-write", "read", "outward", "destructive"]) for (const verb of VERBS[cls]) VERB_CLASS.set(verb, cls);
for (const [verb, cls] of Object.entries({
  // Event-stream subscriptions and UI "show" are local; "share"/"stream"/"cast" leave the
  // machine; "notify"/"broadcast"/"emit" are local desktop/event-bus notifications here.
  subscribe: "read", unsubscribe: "read", show: "local-write", notify: "local-write", broadcast: "local-write",
  emit: "local-write", report: "local-write", track: "local-write", log: "read", verify: "read", resolve: "read",
  measure: "read", scan: "read", test: "read", submit: "outward", deploy: "outward", push: "outward",
  unregister: "local-write", clean: "destructive", cleanup: "destructive", ring: "outward", transfer: "outward",
  publish: "outward", share: "outward", stream: "outward", cast: "outward", dial: "outward",
})) VERB_CLASS.set(verb, cls);

// Code that requires root: verifies an elevation token, or calls the Root1 D-Bus service,
// appmage-rootctl or polkit. An `elevationToken` argument alone is not enough -- several
// methods only pass an optional one through (launchApp).
const PRIVILEGED_CODE = /\b(?:verifyElevationToken|appmage-rootctl|org\.appmage\.Root1|Root1Client|root1Client|requireElevation|pkexec|polkit)\b/u;

/** "WallpaperRpc.getWallpapers" -> "get"; "wallpaper set" -> "set"; "sendEmail" -> "send". */
export function leadingVerb(name) {
  const words = String(name || "").replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
  return words.find((word) => VERB_CLASS.has(word)) || null;
}

/** Verbs only at the start of a name ("textContact"); after another word they name a thing ("replace-text"). */
const VERB_WHEN_FIRST = new Set(["text"]);

function verbClass(words, first = 0) {
  let best = null;
  for (const [index, word] of words.entries()) {
    const cls = index !== first && VERB_WHEN_FIRST.has(word) ? undefined : VERB_CLASS.get(word);
    if (cls === "destructive" || cls === "outward") {
      // A destructive or outward word anywhere in a name decides ("sendTestEmail",
      // "clearHistory"), unless the name starts with a read verb ("getDeleteStatus").
      if (!best || SEVERITY[cls] > SEVERITY[best]) best = cls;
    } else if (!best && cls) {
      best = cls;
    }
  }
  if (best && words[0] && VERB_CLASS.get(words[0]) === "read" && best !== "read") {
    // "getSendQueue", "listDeleted": reading about a dangerous thing is still a read.
    return "read";
  }
  return best;
}

/**
 * @param {object} op
 * @param {string} op.name - method name (RPC) or command path (CLI)
 * @param {string} [op.explicit] - declared risk
 * @param {string} [op.code] - the operation's own source (RPC method body)
 * @returns {{ risk: string|null, reason: string, looksRead?: true }} looksRead: only the name says read
 */
export function classifyRisk({ name, explicit = null, code = "", grouped = false }) {
  if (explicit) {
    if (!RISK_CLASSES.includes(explicit)) return { risk: null, reason: `unknown risk "${explicit}"` };
    return { risk: explicit, reason: "declared" };
  }
  if (PRIVILEGED_CODE.test(code)) return { risk: "privileged", reason: "asks for elevation" };
  const wordsOf = (text) => text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
  const words = wordsOf(String(name || ""));
  const cls = verbClass(words, grouped ? wordsOf(String(name || "").trim().split(/\s+/u)[0]).length : 0);
  if (cls === "read") return { risk: null, looksRead: true, reason: "looks like a read by its name; write risk: \"read\" when it only observes, else what it does" };
  return cls ? { risk: cls, reason: `verb "${words.find((w) => VERB_CLASS.has(w))}"` } : { risk: null, reason: "no known verb" };
}

// Writing a file or a database, as the source has it. Starting a program or a web request is no sign: many reads do.
const WRITES = /\b(?:writeFile|appendFile|writeJson\w*|copyFile|unlink|rmdir|rename|truncate)(?:Sync)?\s*\(|\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/u;

/** What in `code` (a method's body and the service methods it calls) writes, or null. */
export function writesIn(code) {
  return WRITES.exec(String(code || "").replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/gu, ""))?.[0].replace(/\s*\($/u, "") || null;
}

/**
 * What a permission profile does with an operation by default.
 * @param {string|null} risk
 * @param {{ localWrites?: "ask"|"allow", sensitive?: boolean }} [options]
 */
export function defaultDecision(risk, { localWrites = "ask", sensitive = false } = {}) {
  if (sensitive) return "ask";
  if (risk === "read") return "allow";
  if (risk === "local-write") return localWrites === "allow" ? "allow" : "ask";
  return "ask"; // outward, destructive, privileged, unknown
}
