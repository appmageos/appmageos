// The panel orb and the Assistant's pill must agree without page storage (2026-12-10: WebKit localStorage stopped
// persisting writes in the shell; a click then opened the Assistant window and the pill opened at an old look's orb).
// A press reaches the overlay through the server with its id and the orb's place; state and place are relayed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { openAssistantVoice, relayVoicePill, VOICE_OVERLAY_EVENT, VOICE_PILL_EVENT } from "../src/server/desktop/AssistantVoiceSurface.js";
import { VOICE_PILL_EVENT as CLIENT_EVENT } from "../src/client/core/AssistantIsland.js";
import { screenLock } from "./helpers/screen-lock.js";

function fakeServer() {
  const toOverlay = [], broadcast = [];
  const target = { emit: (e, p) => toOverlay.push([e, p]) };
  return { toOverlay, broadcast, appServer: {
    getService: async (name) => (name === "DesktopWindowService" ? { ...screenLock(), transientTarget: () => target } : null),
    io: { emit: (e, p) => broadcast.push([e, p]) },
  } };
}

test("a panel press reaches the overlay with its id and the orb's place; cancel is a press too", async () => {
  const { appServer, toOverlay } = fakeServer();
  const anchor = { x: 1225.88, width: 24, edge: "top", thickness: 32, visible: true, at: 5 };
  await openAssistantVoice(appServer, { action: "open", view: "panel", source: "panel", requestId: "abc-1", anchor });
  await openAssistantVoice(appServer, { action: "cancel", view: "panel", source: "panel", requestId: "abc-2" });
  assert.equal(toOverlay[0][0], VOICE_OVERLAY_EVENT);
  assert.deepEqual([toOverlay[0][1].action, toOverlay[0][1].requestId, toOverlay[0][1].anchor], ["open", "abc-1", anchor]);
  assert.deepEqual([toOverlay[1][1].action, toOverlay[1][1].requestId, "anchor" in toOverlay[1][1]], ["cancel", "abc-2", false]);
});

test("state and place are relayed to every page on one event name the client shares", () => {
  const { appServer, broadcast } = fakeServer();
  relayVoicePill(appServer, { kind: "state", value: { open: true, at: 9 } });
  assert.equal(VOICE_PILL_EVENT, CLIENT_EVENT);
  assert.deepEqual([broadcast[0][0], broadcast[0][1].kind, broadcast[0][1].value], [VOICE_PILL_EVENT, "state", { open: true, at: 9 }]);
});

test("the RPCs: openVoiceCard takes the press id and place, relayVoicePill is system-only and not an agent tool", async () => {
  const src = await readFile(new URL("../src/server/rpc/RealtimeAiRpc.js", import.meta.url), "utf8");
  assert.match(src, /action: z\.enum\(\["open", "toggle", "close", "cancel"\]\)/);
  assert.match(src, /requestId: z\.string\(\)\.max\(80\)\.optional\(\),\s*anchor: PILL_ANCHOR\.optional\(\)/);
  assert.match(src, /permission: "system-only", agent: false, risk: "local-write",\s*description: "Relays the voice pill's state/);
});
