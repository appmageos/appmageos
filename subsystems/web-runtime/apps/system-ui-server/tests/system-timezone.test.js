import test from "node:test";
import assert from "node:assert/strict";
import SystemRpc from "../src/server/rpc/SystemRpc.js.transpiled.mjs";

test("getTimezone names the zone, its offset and the local time (there was no way to read it)", async () => {
  const out = await SystemRpc.prototype.getTimezone.call({});
  assert.match(out.timezone, /^[A-Za-z_]+(\/[A-Za-z_+-]+)*$|^UTC$/u);
  assert.match(out.utcOffset, /^UTC([+-]\d{2}:\d{2})?$/u);
  assert.ok(out.local.length > 8 && out.name.length > 2);
});
