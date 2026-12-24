from __future__ import annotations

import json
import logging
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_logging import StructuredLogger
import appmage_logging


class StructuredLoggingTests(unittest.TestCase):
    def test_root_facade_has_no_legacy_logging_bootstrap(self):
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py").read_text()
        self.assertNotIn("logging.basicConfig", source)

    def test_root1_routes_module_loggers_to_the_journal_at_info(self):
        # Python's default drops INFO; Root1's audit successes are INFO lines.
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py").read_text()
        main = source[source.index("def main():"):]
        self.assertIn('route_std_logging("appmage-dbus-server")', main.split("GLib.MainLoop().run()")[0])

    def test_output_without_a_level_survives_the_release_store_level(self):
        # journald drops everything below MaxLevelStore; a traceback has no level of its own.
        conf = (ROOT / "mkosi.extra/etc/systemd/journald.conf.d/20-appmage-persistent.conf").read_text()
        self.assertIn("\nMaxLevelStore=notice\n", conf)
        for manager in ("system", "user"):
            drop_in = ROOT / f"mkosi.extra/usr/lib/systemd/{manager}/service.d/10-appmage-journal-level.conf"
            self.assertIn("[Service]\nSyslogLevel=notice\n", drop_in.read_text())

    def test_info_audit_line_of_a_module_logger_is_recorded(self):
        name = "appmage-dbus-server-test-%d" % id(self)
        logger = appmage_logging.route_std_logging(name, journal_socket="/missing/journal.sock")
        appmage_logging.route_std_logging(name, journal_socket="/missing/journal.sock")  # idempotent
        self.assertEqual(1, len(logger.handlers))
        with mock.patch("sys.stderr.write") as write:
            logging.getLogger(name + ".users").info("audit: recovery-key reset of %s by uid %s succeeded", "anna", 961)
        self.assertEqual(1, write.call_count)
        record = json.loads(write.call_args.args[0])
        self.assertEqual("audit: recovery-key reset of anna by uid 961 succeeded", record["MESSAGE"])
        self.assertEqual(5, record["PRIORITY"])  # notice: stored on release images
        self.assertEqual("audit", record["APPMAGE_EVENT"])
        self.assertEqual(name + ".users", record["APPMAGE_COMPONENT"])

    def test_a_secret_inside_text_is_redacted_and_plain_text_is_not(self):
        cases = json.loads((ROOT / "subsystems/web-runtime/apps/user-session-server/tests/logger-canaries.json").read_text())
        logger = StructuredLogger("test", "/missing/journal.sock")
        for text in cases:
            with mock.patch("sys.stderr.write") as write:
                logger.event("info", "x", text, url=text)
            self.assertNotRegex(write.call_args.args[0], "CANARY|eyJDQU5B", text)
        self.assertEqual("Opened /a?page=2 for 3 tokens in 12:30", appmage_logging.redact_text("Opened /a?page=2 for 3 tokens in 12:30"))

    def test_no_rust_program_logs_an_address_that_carries_a_token(self):
        for source in (ROOT / "subsystems/web-runtime/appmage-streamd/src").rglob("*.rs"):
            for line in source.read_text().splitlines():
                if any(call in line for call in ("info!(", "warn!(", "error!(", "debug!(", "println!(")):
                    self.assertNotRegex(line, r"\b(?:self\.|desc\.)?(?:signaling_)?(?:url|token)\b", source.name)

    def test_fields_are_structured_and_sensitive_values_are_redacted(self):
        logger = StructuredLogger("test", "/missing/journal.sock")
        with mock.patch("sys.stderr.write") as write:
            logger.event("info", "job.started", "Started", jobId="job-1", accessToken="canary")
        record = json.loads(write.call_args.args[0])
        self.assertEqual("test", record["APPMAGE_COMPONENT"])
        self.assertEqual("job.started", record["APPMAGE_EVENT"])
        self.assertEqual("job-1", record["APPMAGE_JOB_ID"])
        self.assertEqual("[REDACTED]", record["APPMAGE_ACCESS_TOKEN"])
        self.assertNotIn("canary", write.call_args.args[0])

    def test_logging_failure_never_escapes(self):
        logger = StructuredLogger("test", "/missing/journal.sock")
        with mock.patch("sys.stderr.write", side_effect=OSError("closed")):
            logger.event("error", "test.failure", "Still safe")
