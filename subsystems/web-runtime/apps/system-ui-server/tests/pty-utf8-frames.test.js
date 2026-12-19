import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import PtySessionService from "../src/server/services/PtySessionService.js";

// Spec: apps/terminal/docs/usage.md "Text and resize": output is one UTF-8 stream per tab, so a character split across
// two PTY reads shows correctly. A fake helper emits the same frames the real one does (base64 of raw read() bytes).
test("PTY output: a UTF-8 character split across two helper frames is decoded once, without replacement marks", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-pty-utf8-"));
  const helper = path.join(dir, "fake-helper.mjs");
  const frame = bytes => JSON.stringify({ type: "data", data: Buffer.from(bytes).toString("base64") });
  // "X€Y" with the euro sign (E2 82 AC) cut after its first byte, then a 4-byte emoji cut in the middle
  const frames = [frame([0x58, 0xe2]), frame([0x82, 0xac, 0x59, 0xf0, 0x9f]), frame([0x98, 0x80, 0x0a])];
  fs.writeFileSync(helper, `#!/usr/bin/env node\nfor (const line of ${JSON.stringify(frames)}) process.stdout.write(line + "\\n");\nsetTimeout(() => process.stdout.write(JSON.stringify({ type: "exit", exitCode: 0 }) + "\\n"), 20);\n`, { mode: 0o755 });
  const service = Object.create(PtySessionService.prototype);
  Object.assign(service, { ptyHelperPath: helper, log: { info() {}, warn() {}, error() {} } });
  try {
    const pty = service.spawnPtyHelper({ shell: "/bin/sh", cwd: dir, cols: 80, rows: 24, user: { uid: process.getuid(), gid: process.getgid() }, env: {} });
    let output = "";
    pty.onData(data => { output += data; });
    await new Promise(resolve => pty.onExit(resolve));
    assert.equal(output, "X€Y😀\n");
    assert.equal(output.includes("\uFFFD"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
