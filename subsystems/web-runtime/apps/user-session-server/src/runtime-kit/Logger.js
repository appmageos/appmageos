/**
 * AppMageOS Canonical Structured & Telemetry-Ready Logger
 *
 * Implements:
 * 1. Structured JSON output with APPMAGE_COMPONENT, APPMAGE_EVENT, MESSAGE, PRIORITY.
 * 2. Pluggable sinks (Console, Journald Socket, Custom Telemetry Sinks).
 * 3. Dynamic sink redirection and telemetry forwarding (Logger.addSink, Logger.setTelemetryHandler).
 * 4. Comprehensive sensitive field redaction (tokens, passwords, credentials, secrets, cookies).
 * 5. Error-safe execution: logging failures never crash host processes.
 */

import net from "net";
import { fstatSync } from "node:fs";

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, silent: 100 });
const PRIORITIES = Object.freeze({ debug: 7, info: 6, warn: 4, error: 3 });
const SENSITIVE = /(secret|password|token|credential|authorization|cookie|content|apiKey|accessToken|refreshToken|recovery|passphrase)/i;
// A recovery key (homed's dashed modhex form) is redacted wherever it appears in text.
const RECOVERY_KEY = /[cbdefghijklnrtuv]{8}(?:-[cbdefghijklnrtuv]{8}){7}/gi;

// A secret inside text: an address's query or user part, an authorization value, NAME=value, a signed token.
// The same table is in appmage_logging.py; tests/logger-canaries.json holds the cases both must pass.
const TEXT_SECRETS = [
  [/([?&#;][\w.-]*(?:token|secret|password|passwd|signature|credential|api_?key|access_?key|code|state|sig|auth)[\w.-]*=)[^&\s"'#]+/gi, "$1[REDACTED]"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"']*:)[^\s/@"']+@/gi, "$1[REDACTED]@"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/(\b[\w-]*(?:token|secret|password|passwd|passphrase|credential|api_?key|access_?key|private_?key)[\w-]*["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|(?!\[REDACTED\])[^\s"',;&})]+)/gi, "$1[REDACTED]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, "[REDACTED]"],
  [RECOVERY_KEY, "[REDACTED]"],
];

/** `text` with every secret shape replaced. Applied to messages and to every text field. */
export function redactText(text) {
  let out = String(text);
  for (const [shape, by] of TEXT_SECRETS) out = out.replace(shape, by);
  return out;
}

function safeValue(value, key = "") {
  if (SENSITIVE.test(key)) return "[REDACTED]";
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  // Redact before cutting, so a key split by the cut cannot slip through half-matched.
  if (typeof value === "string") return redactText(value).slice(0, 2048);
  if (value instanceof Error) {
    return {
      causalClass: value.constructor.name,
      message: redactText(value.message).slice(0, 512),
      stack: value.stack ? redactText(value.stack).slice(0, 2048) : undefined
    };
  }
  if (Array.isArray(value)) return value.slice(0, 32).map(item => safeValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).slice(0, 64).map(([k, v]) => [k, safeValue(v, k)])
    );
  }
  return typeof value;
}

/**
 * The syslog priority prefix ("<4>") for a line written to fd 1 or 2, or "" when that fd is not
 * the journal stream. Journald reads the prefix (SyslogLevelPrefix=yes) and stores the line at
 * that priority, so warnings and errors keep their level under MaxLevelStore=notice instead of
 * all arriving as info. JOURNAL_STREAM names the journal socket's device:inode; it is inherited
 * by children whose stdout is a pipe, so the fd itself is compared (sd_journal_stream_fd(3)).
 */
const journalFdCache = new Map();
export function journalPrefixFor(fd, priority, env = process.env, stat = fstatSync) {
  const stream = env.JOURNAL_STREAM;
  if (!stream) return "";
  let isJournal = journalFdCache.get(`${fd}|${stream}`);
  if (isJournal === undefined) {
    try {
      const st = stat(fd, { bigint: true }); // sync-ok: one fstat per fd per process, cached
      isJournal = `${st.dev}:${st.ino}` === stream;
    } catch {
      isJournal = false;
    }
    journalFdCache.set(`${fd}|${stream}`, isJournal);
  }
  return isJournal ? `<${priority}>` : "";
}

export class Logger {
  static level = process.env.APPMAGE_LOG_LEVEL || "info";
  static _sinks = new Set();
  static _telemetryHandler = null;

  /**
   * Register an additional output sink function: (record) => void
   * @param {Function} sink
   */
  static addSink(sink) {
    if (typeof sink === "function") {
      this._sinks.add(sink);
    }
  }

  /**
   * Remove a registered output sink
   * @param {Function} sink
   */
  static removeSink(sink) {
    this._sinks.delete(sink);
  }

  /**
   * Configure a central telemetry forwarding handler.
   * Telemetry handlers receive all structured log records above debug level.
   * @param {Function|null} handler
   */
  static setTelemetryHandler(handler) {
    this._telemetryHandler = typeof handler === "function" ? handler : null;
  }

  /**
   * Dynamically update log level threshold
   * @param {"debug"|"info"|"warn"|"error"|"silent"} level
   */
  static setLevel(level) {
    if (LEVELS[level] !== undefined) {
      this.level = level;
    }
  }

  /**
   * Returns a structured logger instance for the given namespace and component.
   * @param {string} namespace - e.g. "os-core", "app", "subsystem"
   * @param {string} name - e.g. "UserAccountService", "KeyringService"
   */
  static getLogger(namespace, name) {
    const componentTag = `${namespace}:${name}`;
    const prefix = `[${componentTag}]`;

    const write = (level, event, message, fields = {}) => {
      if ((LEVELS[level] ?? 20) < (LEVELS[Logger.level] ?? 20)) return;

      const record = {
        timestamp: new Date().toISOString(),
        MESSAGE: `${prefix} ${redactText(message)}`.slice(0, 2048),
        message: redactText(message).slice(0, 2048),
        PRIORITY: PRIORITIES[level] ?? 6,
        APPMAGE_COMPONENT: componentTag,
        component: componentTag,
        APPMAGE_EVENT: String(event).slice(0, 128),
        level,
        ...(typeof fields === "object" && fields !== null ? safeValue(fields) : {})
      };

      // 1. Default stdout / stderr delivery (formatted or JSON)
      try {
        const line = JSON.stringify(record);
        const fd = level === "error" ? 2 : 1;
        const out = journalPrefixFor(fd, record.PRIORITY) + line + "\n";
        if (fd === 2) {
          process.stderr.write(out);
        } else {
          process.stdout.write(out);
        }
      } catch {}

      // 2. Dispatch to registered custom sinks
      for (const sink of Logger._sinks) {
        try {
          sink(record);
        } catch {}
      }

      // 3. Dispatch to central telemetry handler if configured
      if (Logger._telemetryHandler) {
        try {
          Logger._telemetryHandler(record);
        } catch {}
      }
    };

    // An Error that is also the record's fields object already carries its stack in the `stack`
    // field: the text gets only its message. Every error line used to hold the stack twice.
    const formatArgs = (args, fields) => {
      return args.map(value => {
        if (value instanceof Error) return value === fields ? String(value.message) : `${value.message}${value.stack ? " " + value.stack : ""}`;
        if (typeof value === "object" && value !== null) {
          try { return JSON.stringify(safeValue(value)); } catch { return "Object"; }
        }
        return String(value);
      }).join(" ");
    };

    return {
      component: componentTag,
      namespace,
      name,
      event: (level, event, message, fields) => write(level, event, message, fields),
      debug: (...args) => { const fields = args.find(a => typeof a === "object" && a !== null); return write("debug", "debug.message", formatArgs(args, fields), fields || {}); },
      info: (...args) => { const fields = args.find(a => typeof a === "object" && a !== null); return write("info", "info.message", formatArgs(args, fields), fields || {}); },
      warn: (...args) => { const fields = args.find(a => typeof a === "object" && a !== null); return write("warn", "warn.message", formatArgs(args, fields), fields || {}); },
      error: (...args) => { const fields = args.find(a => typeof a === "object" && a !== null); return write("error", "error.message", formatArgs(args, fields), fields || {}); }
    };
  }

  /**
   * Helper to create a logger from a component string (e.g. "os-core:persistence")
   * @param {string} component
   */
  static fromComponent(component) {
    const parts = component.split(":");
    return this.getLogger(parts[0] || "os-core", parts.slice(1).join(":") || "general");
  }
}
