// Dialog review, 2026-12-16: when voice is not ready, the Assistant window asks in
// the shared dialog with a button that does the next step (sign in, open network settings), and acts
// only on that button. It used to ask the app client, which has no dialog, so the person got a plain
// alert with only OK and no way on.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");

test("voice not ready: the window's own dialog, the action named on its button", () => {
  const start = source.indexOf("async _sayVoiceNotReady(");
  const body = source.slice(start, source.indexOf("\n  }\n", start));
  assert.doesNotMatch(body, /appClient\??\.confirmDialog/);
  assert.match(body, /this\.confirmDialog\(msg, \{[\s\S]*?labels: \{ primary: this\.t\(READINESS_ACTION_LABELS\[action\]\), secondary: this\.t\("Not now"\) \}/);
  assert.match(body, /if \(res === true\) await this\.rpc\(target\.method, target\.params\)/);
});
