// After a test laptop resumed from suspend (2026-12-16) the agent's socket stayed ESTABLISHED while the
// kernel retransmitted into a dead path; the agent kept "link up" and remote desktop never came
// back. A socket the portal has not answered for three heartbeats is now terminated and reconnected.
import test from "node:test";
import assert from "node:assert/strict";
import AgentConnectionService, { socketIsSilent, LINK_ACK_FRESH_MS } from "../src/server/services/AgentConnectionService.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };

function agentWithSocket(lastHeardAt) {
  const svc = Object.create(AgentConnectionService.prototype);
  svc.log = quiet;
  svc._lastHeardAt = lastHeardAt;
  const ws = { readyState: 1, terminated: 0, terminate() { this.terminated++; this.readyState = 3; } };
  svc.ws = ws;
  return { svc, ws };
}

test("a socket the portal answered recently is kept", () => {
  const now = 1_000_000;
  const { svc, ws } = agentWithSocket(now - 5_000);
  assert.equal(socketIsSilent(now - 5_000, now), false);
  assert.equal(svc._dropSilentSocket(now), false);
  assert.equal(ws.terminated, 0);
});

test("a socket silent for longer than three heartbeats is terminated so the agent reconnects", () => {
  const now = 1_000_000;
  const { svc, ws } = agentWithSocket(now - LINK_ACK_FRESH_MS - 1);
  assert.equal(socketIsSilent(now - LINK_ACK_FRESH_MS - 1, now), true);
  assert.equal(svc._dropSilentSocket(now), true);
  assert.equal(ws.terminated, 1);
  assert.match(svc._lastError, /stopped answering/);
});

test("no socket, a closed socket, or no frame yet is never terminated", () => {
  const now = 1_000_000;
  assert.equal(socketIsSilent(0, now), false);
  const { svc, ws } = agentWithSocket(now - LINK_ACK_FRESH_MS - 1);
  ws.readyState = 3;
  assert.equal(svc._dropSilentSocket(now), false);
  svc.ws = null;
  assert.equal(svc._dropSilentSocket(now), false);
});
