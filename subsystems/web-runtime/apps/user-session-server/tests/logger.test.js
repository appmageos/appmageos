import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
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

test("a secret inside a message, a field, a list or an error is redacted; plain text is not", () => {
  const written = (call) => {
    const { stdout, stderr } = process;
    const kept = [stdout.write, stderr.write];
    let output = "";
    stdout.write = stderr.write = (chunk) => { output += String(chunk); return true; };
    try { call(Logger.getLogger("os-core", "Canary")); } finally { [stdout.write, stderr.write] = kept; }
    return output;
  };
  for (const text of JSON.parse(readFileSync(new URL("./logger-canaries.json", import.meta.url), "utf8"))) {
    for (const call of [(log) => log.info(text), (log) => log.event("info", "x", "y", { url: text }), (log) => log.event("info", "x", "y", { list: [text] }), (log) => log.error("failed", new Error(text))]) {
      assert.doesNotMatch(written(call), /CANARY|eyJDQU5B/u, text);
    }
  }
  const plain = "Opened https://example.org/a?page=2&sort=name for 3 tokens in 12:30";
  assert.ok(written((log) => log.info(plain)).includes(plain));
});
