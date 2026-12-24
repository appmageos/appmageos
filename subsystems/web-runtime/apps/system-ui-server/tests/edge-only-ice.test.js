// appmage-mesh-network.md P4-TURN: every AppMage WebRTC peer on this OS uses only the
// appmage-edge STUN/TURN servers the portal hands out. No built-in or configured STUN/TURN,
// no coturn, no third-party STUN server.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const ROOT = new URL("../../../../../", import.meta.url);
const FILES = [
  "subsystems/web-runtime/appmage-streamd/src/config.rs",
  "subsystems/web-runtime/appmage-streamd/src/main.rs",
  "subsystems/web-runtime/remote-sessiond/media_worker.py",
  "subsystems/web-runtime/apps/system-ui-server/src/server/services/RemoteSessionService.js",
  "subsystems/web-runtime/apps/system-ui-server/src/server/ai/remote/RemoteAssistantBridge.js",
  "subsystems/web-runtime/apps/system-ui-server/src/server/ai/remote/device-rtc-peer.py",
  "subsystems/web-runtime/apps/machines/src/client/components/console/MachinesConsoleView.js",
  "subsystems/web-runtime/machines-bridge/spice_webrtc_bridge.py",
  "mkosi.extra/etc/default/appmage-streamd"
];

test("P4-TURN: no OS WebRTC peer carries a STUN or TURN server of its own", async () => {
  for (const rel of FILES) {
    // Rust unit tests (after `#[cfg(test)]`) hold example edge URLs; only the code counts.
    const src = (await readFile(new URL(rel, ROOT), "utf8")).split("#[cfg(test)]")[0];
    assert.ok(!/stun\.l\.google|13478|coturn/i.test(src), `${rel}: third-party STUN or coturn`);
    assert.ok(!/STREAMD_(STUN|TURN)_SERVER\s*=|"(STUN|TURN)_SERVER"/.test(src), `${rel}: a configured STUN/TURN server`);
    assert.ok(!/["'`](stun|turns?):[a-z0-9]/i.test(src), `${rel}: a hard-coded ICE server`);
  }
});
