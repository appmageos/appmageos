// The Security panel's signature count comes from the installed ClamAV databases, not a fixed number
// (it showed 8,650,000 on a machine whose databases hold 3,642,941).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import SecurityService from "../src/server/services/SecurityService.js";
import { parseDatabaseHeader } from "../src/server/helpers/clamav-signatures.js";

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
    assert.ok(status.lastUpdated > 0);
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
