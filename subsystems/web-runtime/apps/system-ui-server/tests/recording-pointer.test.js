// The pointer in a recording: what the caller says, else the person's setting, which is on unless switched off.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

test("a recording has the pointer unless the call or the person's setting leaves it out", async () => {
  const { default: SystemRpc } = await import("../src/server/rpc/SystemRpc.js");
  const home = await mkdtemp(path.join(tmpdir(), "recording-pointer-"));
  const record = async (stored, payload) => {
    let args;
    const rpc = Object.create(SystemRpc.prototype);
    rpc.appServer = { getService: async (name) => ({
      OSIdentityService: { requireCurrentUser: () => ({ home }) },
      OSConfigurationService: { getSettingsStrict: async () => stored },
    })[name] };
    Object.defineProperty(rpc, "log", { value: { info() {}, warn() {}, error() {}, debug() {} } });
    rpc._getWaylandEnv = () => ({});
    rpc._recording = () => ({ start: async (options) => { args = options.args; return { recordingId: "r", filepath: options.filePath, startedAt: 1 }; } });
    const result = await rpc.startScreencast(payload);
    assert.equal(result.success, true, result.error);
    return args[args.indexOf("--record-cursor") + 1];
  };
  try {
    assert.equal(await record({}, {}), "embedded");
    assert.equal(await record({ showCursor: false }, {}), "embedded", "the screenshot choice is not the recording's");
    assert.equal(await record({}, { showCursor: false }), "hidden");
    assert.equal(await record({ recordCursor: false }, {}), "hidden");
    assert.equal(await record({ recordCursor: false }, { showCursor: true }), "embedded");
    assert.equal(await record({}, { showCursor: false, output: "DP-1" }), "hidden");
  } finally { await rm(home, { recursive: true, force: true }); }
});
