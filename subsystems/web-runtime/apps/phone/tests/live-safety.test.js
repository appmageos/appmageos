import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { phonePreflight } from "../../../../../scripts/test/phone-live-contract.mjs";

test("Phone migration fixture refuses unreadable state, existing surfaces/windows and active calls", () => {
  const safe = { windows: [], surfaces: [], calls: [] };
  phonePreflight(safe);
  for (const key of Object.keys(safe)) assert.throws(() => phonePreflight({ ...safe, [key]: null }), /UNREADABLE/);
  assert.throws(() => phonePreflight({ ...safe, windows: [{ nativeAppId: "org.appmage.Phone" }] }), /WINDOW_OPEN/);
  assert.throws(() => phonePreflight({ ...safe, surfaces: [{ appId: "org.appmage.Phone" }] }), /CONTROLLER_OPEN/);
  assert.throws(() => phonePreflight({ ...safe, calls: [{ state: "ESTABLISHED" }] }), /CALL_ACTIVE/);
});

test("Phone live proof uses shared execution/cleanup and never dials or modifies account/contact data", async () => {
  const source = await readFile(new URL("../../../../../scripts/test/phone-live-contract.mjs", import.meta.url), "utf8");
  assert.match(source, /semanticResult/u);
  assert.match(source, /closeOwnedAppFixture/u);
  assert.ok(source.indexOf("phonePreflight({ windows:") < source.indexOf('rpc("DesktopAppRegistryRpc.launchApp"'));
  assert.ok(source.indexOf("passed: true") > source.indexOf("finally {"));
  assert.ok(!/VoipRpc\.(?:dial|answer|hangup|transfer|sendDtmf)|AccountRpc\.set|ContactsRpc\.(?:create|update|set)/u.test(source));
  assert.match(source, /assert\.equal\(response\.generation, target\.generation/u);
});
