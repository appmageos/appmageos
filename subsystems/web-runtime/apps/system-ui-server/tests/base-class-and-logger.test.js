import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { BaseClass, Logger, Scope } from "../../user-session-server/src/runtime-kit/index.js";
import { Logger as ClientLogger } from "../src/client/core/Logger.js";

describe("BaseClass & Telemetry Logger Architecture", () => {
  test("BaseClass automatically provides scoped this.log with class name", () => {
    class MyCustomService extends BaseClass {
      testLog() {
        return this.log.component;
      }
    }

    const service = new MyCustomService();
    assert.strictEqual(service.testLog(), "os-core:MyCustomService");
    assert.ok(typeof service.log.info === "function");
    assert.ok(typeof service.log.warn === "function");
    assert.ok(typeof service.log.error === "function");
  });

  test("BaseClass exposes Scope constants and normalization helpers", () => {
    class ScopedService extends BaseClass {}
    const s = new ScopedService();
    assert.strictEqual(s.Scope.USER, "user");
    assert.strictEqual(s.Scope.GROUP, "group");
    assert.strictEqual(s.Scope.DEVICE, "device");
    assert.strictEqual(s.Scope.ORGANIZATION, "organization");
    assert.strictEqual(s.normalizeScope("DEVICE"), "device");
    assert.strictEqual(s.normalizeScope("invalid_scope", "user"), "user");
  });

  test("Logger dispatches structured records to pluggable sinks and redacts secrets", () => {
    const records = [];
    const sink = (rec) => records.push(rec);

    Logger.addSink(sink);
    const log = Logger.getLogger("os-test", "SecretWorker");

    log.info("Processing account token", {
      accessToken: "ya29.secret_token_value_123",
      apiKey: "AIzaSySecretApiKey456",
      normalField: "visible_value"
    });

    Logger.removeSink(sink);

    assert.strictEqual(records.length, 1);
    const rec = records[0];
    assert.strictEqual(rec.component, "os-test:SecretWorker");
    assert.strictEqual(rec.level, "info");
    assert.strictEqual(rec.accessToken, "[REDACTED]");
    assert.strictEqual(rec.apiKey, "[REDACTED]");
    assert.strictEqual(rec.normalField, "visible_value");
  });

  test("Logger.setTelemetryHandler captures high-severity events", () => {
    let telemetryCaptured = null;
    Logger.setTelemetryHandler((rec) => {
      telemetryCaptured = rec;
    });

    const log = Logger.getLogger("os-core", "FaultyComponent");
    log.error("Fatal database corruption encountered", { code: "CORRUPT_BLOCK" });

    assert.ok(telemetryCaptured);
    assert.strictEqual(telemetryCaptured.level, "error");
    assert.strictEqual(telemetryCaptured.component, "os-core:FaultyComponent");
    assert.ok(telemetryCaptured.message.includes("Fatal database corruption encountered"));
  });

  test("BaseClass provides seamless atomic persistence helpers", async () => {
    class PersistenceService extends BaseClass {}
    const ps = new PersistenceService();

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "baseclass-persistence-"));
    const filePath = path.join(tmpDir, "settings.json");

    // Write JSON atomically
    await ps.writeJson(filePath, { key: "stored_atomic", nested: { count: 42 } }, { mode: 0o600 });

    // Read JSON safely
    const data = await ps.readJson(filePath, {});
    assert.strictEqual(data.key, "stored_atomic");
    assert.strictEqual(data.nested.count, 42);

    // Missing file returns fallback
    const missing = await ps.readJson(path.join(tmpDir, "does_not_exist.json"), { default: true });
    assert.strictEqual(missing.default, true);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("Client Logger supports telemetry forwarder and sink registration", () => {
    const clientLogs = [];
    const unsubscribe = ClientLogger.addSink((rec) => clientLogs.push(rec));

    let forwarded = null;
    ClientLogger.setTelemetryForwarder((rec) => {
      forwarded = rec;
    });

    const cLog = new ClientLogger("ChatLayout");
    cLog.warn("WebRTC ICE candidate timeout", { candidateId: "c_1" });

    unsubscribe();

    assert.strictEqual(clientLogs.length, 1);
    assert.strictEqual(clientLogs[0].component, "ChatLayout");
    assert.strictEqual(clientLogs[0].level, "warn");
    assert.ok(forwarded);
    assert.strictEqual(forwarded.component, "ChatLayout");
  });
});
