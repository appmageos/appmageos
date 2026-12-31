// The Security panel's signature count comes from the installed ClamAV databases, not a fixed number
// (it showed 8,650,000 on a machine whose databases hold 3,642,941).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import SecurityService from "../src/server/services/SecurityService.js";
import { databaseBuildTime, parseDatabaseHeader, signaturesOutdated } from "../src/server/helpers/clamav-signatures.js";

// The service's own methods (arrivalScannerRunning, ...) with only the state getStatus reads.
const service = (clamDir) => Object.assign(Object.create(SecurityService.prototype), { clamDir, getIngressConfig: async () => ({ enabled: true }) });

const header = (built, version, sigs) => Buffer.concat([Buffer.from(`ClamAV-VDB:${built}:${version}:${sigs}:90:X:X:builder:1796711251`), Buffer.alloc(200)]).subarray(0, 512);

test("getStatus sums the signatures in each database header and names the daily version", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clamdb-"));
  try {
    await fs.writeFile(path.join(dir, "main.cvd"), Buffer.concat([header("16 Dec 2025 23-18 +0000", 63, 3287027), Buffer.from("payload")]));
    await fs.writeFile(path.join(dir, "daily.cld"), header("08 Dec 2026 06-27 +0000", 28205, 355834));
    await fs.writeFile(path.join(dir, "bytecode.cvd"), header("11 Sep 2025 08-29 -0400", 339, 80));
    await fs.writeFile(path.join(dir, "freshclam.dat"), "not a database");
    const status = await service(dir).getStatus();
    assert.equal(status.signatureCount, 3287027 + 355834 + 80);
    assert.equal(status.dbVersion, "daily 28205");
    assert.equal(status.lastUpdated, Date.UTC(2026, 11, 8, 6, 27), "when the signatures were made, not when they were copied here");
    assert.equal(status.arrivalScanning, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("getStatus reports no count when no database can be read", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clamdb-"));
  try {
    await fs.writeFile(path.join(dir, "daily.cld"), "garbage");
    const status = await service(dir).getStatus();
    assert.equal(status.signatureCount, null);
    assert.equal(status.dbVersion, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("parseDatabaseHeader rejects text that is not a ClamAV header", () => {
  assert.equal(parseDatabaseHeader("hello:1:2:3:4"), null);
  assert.deepEqual(parseDatabaseHeader("ClamAV-VDB:x:7:12:90:m:d:b:1\0\0"), { built: "x", version: 7, signatures: 12 });
});

test("signatures older than a week, or without a date, count as old", () => {
  const now = Date.UTC(2026, 11, 25), day = 24 * 60 * 60 * 1000;
  assert.equal(signaturesOutdated(now - 6 * day, now), false);
  assert.equal(signaturesOutdated(now - 8 * day, now), true);
  assert.equal(signaturesOutdated(null, now), true);
  assert.equal(databaseBuildTime("11 Sep 2025 08-29 -0400"), Date.UTC(2025, 8, 11, 12, 29));
  assert.equal(databaseBuildTime("soon"), null);
});

test("only the live session leaves updating to the person, and a failed update is an error", async () => {
  for (const [media, expected] of [["live", false], ["portable", true], ["installed", true], ["unknown", true]]) {
    const status = await Object.assign(service("/nonexistent"), { media }).getStatus();
    assert.equal(status.automaticSignatureUpdates, expected, media);
    assert.equal(status.signaturesOutdated, true, "no signatures at all is never up to date");
  }
  const failing = Object.assign(service("/nonexistent"), {
    log: { warn() {} },
    appServer: { getService: async (name) => (name === "Root1ClientService" ? { run: async () => { throw new Error("no network"); } } : null) }
  });
  await assert.rejects(failing.updateSignatures(), /no network/u);
});
