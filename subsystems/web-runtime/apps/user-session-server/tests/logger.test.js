import assert from "node:assert/strict";
import test from "node:test";
import { Logger } from "../src/runtime-kit/Logger.js";

test("structured logger preserves compatibility and redacts named secrets", () => {
  // The logger writes one JSON line to stdout (not console.info).
  const original = process.stdout.write;
  let output = "";
  process.stdout.write = (chunk) => { output += String(chunk); return true; };
  try {
    const log = Logger.getLogger("os-core", "StorageService");
    log.event("info", "storage.validation.started", "Validation started", {
      jobId: "job-1", accessToken: "canary"
    });
  } finally {
    process.stdout.write = original;
  }
  const record = JSON.parse(output);
  assert.equal(record.APPMAGE_COMPONENT, "os-core:StorageService");
  assert.equal(record.APPMAGE_EVENT, "storage.validation.started");
  assert.equal(record.jobId, "job-1");
  assert.equal(record.accessToken, "[REDACTED]");
  assert.doesNotMatch(output, /canary/);
});

test("an error line carries its stack once, in the stack field, not again in the message text (VM manual, 2026-12-17)", () => {
  const original = process.stderr.write;
  let output = "";
  process.stderr.write = (chunk) => { output += String(chunk); return true; };
  try {
    const error = new Error("Application not found: org.example.App");
    Logger.getLogger("os-core", "SessionServer").error("RPC failed DesktopAppRegistryRpc.launchApp", error);
  } finally {
    process.stderr.write = original;
  }
  const record = JSON.parse(output);
  assert.match(record.stack, /at /u, "the stack is kept as a field");
  assert.doesNotMatch(record.MESSAGE, /\n\s+at /u, "the text has no stack");
  assert.match(record.MESSAGE, /RPC failed DesktopAppRegistryRpc\.launchApp Application not found/u);
  assert.equal(output.split("\n    at ").length - 1, 0, "no raw newline-stack in the JSON line");
  assert.equal((output.match(/logger\.test\.js/gu) || []).length, 1, "the stack appears once");
});

test("on the journal stream each line carries its syslog priority, so warnings survive MaxLevelStore=notice", async () => {
  const { journalPrefixFor } = await import("../src/runtime-kit/Logger.js");
  const stat = () => ({ dev: 25n, ino: 4242n });
  assert.equal(journalPrefixFor(1, 4, { JOURNAL_STREAM: "25:4242" }, stat), "<4>");
  assert.equal(journalPrefixFor(2, 3, { JOURNAL_STREAM: "25:4242" }, stat), "<3>");
  // A child that inherited JOURNAL_STREAM but writes to a pipe gets plain JSON lines.
  assert.equal(journalPrefixFor(1, 4, { JOURNAL_STREAM: "25:9999" }, stat), "");
  assert.equal(journalPrefixFor(1, 4, {}, stat), "");
});
