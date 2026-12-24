"""Small dependency-free structured journald adapter for privileged services."""

from __future__ import annotations

import json
import logging
import os
import re
import socket
import sys


PRIORITIES = {"debug": 7, "info": 6, "notice": 5, "warning": 4, "error": 3, "critical": 2}
SENSITIVE = re.compile(r"(secret|password|token|credential|authorization|cookie|content)", re.I)
RECOVERY_KEY = r"[cbdefghijklnrtuv]{8}(?:-[cbdefghijklnrtuv]{8}){7}"
# The same table as TEXT_SECRETS in runtime-kit/Logger.js.
TEXT_SECRETS = [(re.compile(shape, re.I), by) for shape, by in (
    (r"([?&#;][\w.-]*(?:token|secret|password|passwd|signature|credential|api_?key|access_?key|code|state|sig|auth)[\w.-]*=)[^&\s\"'#]+", r"\1[REDACTED]"),
    (r"(\b[a-z][a-z0-9+.-]*://[^\s/:@\"']*:)[^\s/@\"']+@", r"\1[REDACTED]@"),
    (r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}", r"\1 [REDACTED]"),
    (r"(\b[\w-]*(?:token|secret|password|passwd|passphrase|credential|api_?key|access_?key|private_?key)[\w-]*[\"']?\s*[=:]\s*)"
     r"(?:\"[^\"]*\"|'[^']*'|(?!\[REDACTED\])[^\s\"',;&})]+)", r"\1[REDACTED]"),
    (r"\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?", "[REDACTED]"),
    (RECOVERY_KEY, "[REDACTED]"),
)]
FIELD = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")


def redact_text(text):
    """The text with every secret shape replaced. Applied to messages and to every text field."""
    text = str(text)
    for shape, by in TEXT_SECRETS:
        text = shape.sub(by, text)
    return text


def _safe(value):
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return redact_text(value)[:2048]
    return value.__class__.__name__


def _field_name(key):
    return re.sub(r"(?<!^)(?=[A-Z])", "_", key).upper()


class StructuredLogger:
    def __init__(self, component, journal_socket="/run/systemd/journal/socket"):
        self.component = component
        self.journal_socket = journal_socket

    def event(self, level, event, message, **fields):
        safe = {
            key: "[REDACTED]" if SENSITIVE.search(key) else _safe(value)
            for key, value in fields.items() if FIELD.match(key)
        }
        record = {
            "MESSAGE": redact_text(message)[:2048],
            "PRIORITY": PRIORITIES.get(level, 6),
            "APPMAGE_COMPONENT": self.component,
            "APPMAGE_EVENT": str(event)[:128],
            **{f"APPMAGE_{_field_name(key)}": value for key, value in safe.items()},
        }
        payload = b"\n".join(
            f"{key}={json.dumps(value, separators=(',', ':')) if not isinstance(value, str) else value}".encode()
            for key, value in record.items()
        )
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as journal:
                journal.settimeout(0.05)
                journal.connect(self.journal_socket)
                journal.send(payload)
        except OSError:
            # Logging must never block or fail the service. JSON fallback is
            # captured by systemd when stdout/stderr is journal-connected.
            try:
                sys.stderr.write(json.dumps(record, separators=(",", ":")) + "\n")
            except Exception:
                pass

    @staticmethod
    def _format(message, args):
        try:
            return str(message) % args if args else str(message)
        except Exception:
            return str(message)

    def debug(self, message, *args): self.event("debug", "legacy.message", self._format(message, args))
    def info(self, message, *args): self.event("info", "legacy.message", self._format(message, args))
    def warning(self, message, *args): self.event("warning", "legacy.message", self._format(message, args))
    warn = warning
    def error(self, message, *args): self.event("error", "legacy.message", self._format(message, args))
    def critical(self, message, *args): self.event("critical", "legacy.message", self._format(message, args))

    def exception(self, message, *args):
        error = sys.exc_info()[1]
        self.event("error", "legacy.exception", self._format(message, args),
                   causalClass=error.__class__.__name__ if error else "Exception")


class JournalHandler(logging.Handler):
    """Sends standard-library log records to the journal through StructuredLogger,
    so a module logger (logging.getLogger("appmage-dbus-server.users")) keeps its
    info-level lines. Without a configured handler Python drops everything below
    WARNING, which silently lost audit lines such as a successful recovery-key
    reset (2026-12-16)."""

    LEVELS = {logging.DEBUG: "debug", logging.INFO: "info", logging.WARNING: "warning",
              logging.ERROR: "error", logging.CRITICAL: "critical"}

    def __init__(self, journal_socket="/run/systemd/journal/socket"):
        super().__init__()
        self.journal_socket = journal_socket

    def emit(self, record):
        try:
            level = self.LEVELS.get(record.levelno, "info")
            message = record.getMessage()
            event = "audit" if message.startswith("audit:") else "log.message"
            if event == "audit" and level == "info":
                level = "notice"  # release images store notice and above; audit lines must persist
            StructuredLogger(record.name, self.journal_socket).event(level, event, message)
        except Exception:
            self.handleError(record)


def route_std_logging(name, level=logging.INFO, journal_socket="/run/systemd/journal/socket"):
    """Route the `name` logger tree (and its children) to the journal at `level`. Idempotent."""
    logger = logging.getLogger(name)
    logger.setLevel(level)
    if not any(isinstance(handler, JournalHandler) for handler in logger.handlers):
        logger.addHandler(JournalHandler(journal_socket))
    logger.propagate = False
    return logger
