import { BaseService, childEnvironment } from '../../../../user-session-server/src/runtime-kit/index.js';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { readLinkedLogins } from '../helpers/linked-login.js';
import { appmageStateDir } from '../helpers/user-data-paths.js';

/** A uid's login name (homed users included, through NSS). */
function userNameOf(uid) {
  return new Promise((resolve) => {
    execFile('getent', ['passwd', String(Number(uid))], { timeout: 3000, encoding: 'utf8' }, (err, stdout) => {
      const name = err ? '' : String(stdout).split(':')[0];
      resolve(/^[a-z_][a-z0-9_-]{0,31}$/.test(name) ? name : null);
    });
  });
}
import { readFile, writeFile, unlink, chmod, rename, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { DeviceChannelRouter } from '../ai/remote/DeviceChannelRouter.js';
import { MACHINE_JOBS } from './CommandExecutionService.js';
import { DeviceDesktopGate } from './remote-session/DeviceDesktopGate.js';
import { MeshAgentBridge } from '../mesh/MeshAgentBridge.js';
import { OnlineGate, withDeadline } from '../helpers/online-gate.js';
import { requestAgentRetry } from '../helpers/machine-agent-control.js';
import { dropRemovedEnrollment } from '../helpers/machine-enrollment.js';
import { CONTROL_CHANNEL_TEXT, controlChannelCode } from '../../client/core/ControlChannel.js';

const getUid = () => (typeof process.getuid === 'function' ? process.getuid() : 1000);
const RECONNECT_DELAYS_MS = [5000, 10000, 30000, 60000, 300000];

/**
 * The next reconnect delay (cloud-try-compute-pool.md §14.4). The agent manager answers a connect
 * with 503 when it can't confirm the machine right now (portal unreachable, too many checks in
 * flight) and 401 when the machine is no longer in its account or the token is bad. Every delay is
 * jittered (75-125%), so a fleet reconnecting after a restart spreads out.
 */
export function reconnectDelayMs(attempt, refusedStatus = null, random = Math.random) {
  let base = RECONNECT_DELAYS_MS[Math.min(Math.max(0, attempt), RECONNECT_DELAYS_MS.length - 1)];
  if (refusedStatus === 503) base = Math.max(base, 15000);
  if (refusedStatus === 401) base = RECONNECT_DELAYS_MS[RECONNECT_DELAYS_MS.length - 1];
  return Math.round(base * (0.75 + random() * 0.5));
}

/** The HTTP status of a refused WebSocket upgrade (ws: "Unexpected server response: 503"), or null. */
export function refusalStatusOf(err) {
  const m = /Unexpected server response: (\d{3})/u.exec(String(err?.message || ""));
  return m ? Number(m[1]) : null;
}
// While the computer has only just booted or changed network, a failure without any answer from the
// server says more about this side (Wi-Fi, address, resolver settling) than about the server, so it
// doesn't grow the backoff past its 30 s step. An answer (a refusal, a connection that opened) and
// any failure later back off as always, which keeps a fleet spread after a server restart.
const SETTLE_MS = 10 * 60_000;
const SETTLE_STEP = 2;
// Someone may be looking at a link that worked a moment ago, and a server that is only restarting is
// back within minutes. So for this long after losing it, a server that is away (its proxy answers
// 502, 503 or 504, or the connection is refused) is asked again at the 60 s step at the latest,
// jittered like every wait; then the longer waits apply.
const LOST_LINK_MS = 15 * 60_000;
const LOST_LINK_STEP = 3;
const SERVER_AWAY = new Set([502, 503, 504]);
// A Retry-After is never undercut by an automatic try, but one absurd value must not end the attempts.
const RETRY_AFTER_MAX_MS = 60 * 60_000;
const RETRY_AFTER_SPREAD_MS = 10_000;
// Opening Quick Settings or the Mesh page while disconnected tries at once, unless one was just made.
const OPENED_MIN_INTERVAL_MS = 15_000;

/** A Retry-After header (seconds or an HTTP date) in ms from now, at most an hour; 0 when absent or unusable. */
export function retryAfterMs(value, now = Date.now()) {
  const text = String(value ?? '').trim();
  const ms = /^\d+$/u.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return ms > 0 ? Math.min(ms, RETRY_AFTER_MAX_MS) : 0;
}
const HEARTBEAT_INTERVAL_MS = 10_000;
// The link is "up" only while the portal keeps acknowledging heartbeats: three missed in a row and
// it is not (a socket that opened is not proof; it opened to the wrong deployment on 2026-12-07).
export const LINK_ACK_FRESH_MS = 3 * HEARTBEAT_INTERVAL_MS + 5_000;
/**
 * Whether an open socket has gone silent: the portal answers every heartbeat (ack or nack), so no
 * frame for three intervals means the connection is dead even though TCP has not noticed. After a
 * suspend the old socket stays ESTABLISHED for many minutes while the kernel retransmits into the
 * void (test laptop, 2026-12-16), so remote desktop never came back.
 */
export function socketIsSilent(lastHeardAt, now = Date.now()) {
  return Number(lastHeardAt) > 0 && now - Number(lastHeardAt) > LINK_ACK_FRESH_MS;
}
// One attempt: DNS, TCP, TLS and the upgrade. Nothing else ends an attempt a proxy accepted and never
// answered (as while the agent manager behind it restarts), and an attempt without an end is the last.
const CONNECT_DEADLINE_MS = 30_000;
// The first state of the connectivity signal is waited for this long before the first attempt.
const FIRST_STATE_WAIT_MS = 15_000;
// "Try again": how long it waits for an outcome, and how soon a repeated press tries again.
const RETRY_WAIT_MS = 8000;
const RETRY_STATE_WAIT_MS = 13_000; // both together stay under the 30 s an RPC has
const RETRY_MIN_INTERVAL_MS = 10_000;
const LINK_STATUS_PATH = '/run/appmage/machine-agent/connected';
// The portal's verdict for a computer its account reported lost (machine-groups-and-sync.md §22.2).
export const MACHINE_LOST_CODE = 'machine-lost';
const LOST_RELOCK_MS = 60_000;
const LOST_RETRY_MS = 10_000;

/**
 * Root1 machine-lost-lock locked every session and, on an encrypted computer, wiped automatic
 * unlock (disk-encryption-and-home-storage.md §5.6): {ok, sessions, tpm, poweroff}.
 */
export function lostLockComplete(answer) {
  return Boolean(answer) && typeof answer === 'object' && answer.ok === true
    && answer.sessions === 'locked' && (answer.tpm === 'wiped' || answer.tpm === 'not-encrypted');
}
const ROOTCTL = '/usr/lib/appmage/appmage-rootctl';

/**
 * Whether a link status (this process's own, or the machine agent's status file) means the portal
 * is reachable and acknowledging this computer right now.
 */
export function linkIsUp(link, now = Date.now()) {
  return link?.state === 'connected' && Number(link.lastAckAt) > 0 && now - Number(link.lastAckAt) <= LINK_ACK_FRESH_MS;
}

/**
 * AgentConnectionService
 *
 * Maintains a persistent outbound WebSocket to OSPortalAgentManager.
 * Connection URL and agent JWT are read from local files written during enrollment.
 *
 * Control channel frame types (received from AgentManager):
 *   { type: 'hello-ack', machineId }
 *   { type: 'heartbeat-ack', machineId, at }   the portal recorded the heartbeat (link is up)
 *   { type: 'heartbeat-nack', machineId, reason } the portal does not know this computer: its remote
 *     sessions and device channels are closed here (_endRemoteAccess)
 *   { type: 'heartbeat-nack', machineId, reason, code: 'machine-lost' } its account reported it lost:
 *     lock every session, wipe automatic unlock and power off an encrypted computer through Root1
 *     (machine-lost-lock)
 *   { type: 'cmd', commandId, cmd, payload }
 *   { type: 'device-channel-open|frame|close', channelId, ... }  MageLink device channels,
 *     passed to the user's session by DeviceChannelRouter; ciphertext only
 *
 * Sent to AgentManager:
 *   { type: 'hello', machineId, subscriptionId }
 *   { type: 'heartbeat', machineId, metrics, supernet, remoteSessions, agentVersion }
 *   { type: 'remote-session-signal', machineId, sessionId, signal }
 *   { type: 'cmd-result', commandId, ok, payload?, error? }
 *
 * Commands handled locally:
 *   ask-remote-session    -> DeviceDesktopGate.ask(...): may this viewer have that desktop? Sent before create and
 *                            reconnect, which are refused without its yes (asksForDevices in the heartbeat)
 *   cancel-ask-remote-session -> DeviceDesktopGate.cancel(...): takes that question back, closes nothing
 *   create-remote-session -> RemoteSessionService.requestSession(...)
 *   remote-session-signal -> RemoteSessionService.handleSignal(...)
 *   resize-remote-session -> RemoteSessionService.resizeSession(...)
 *   reconnect-remote-session -> RemoteSessionService.reconnectSession(...)
 *   close-remote-session  -> RemoteSessionService.closeSession(...)
 *   get-status          -> returns current metrics
 *   de-enroll-machine   -> _deEnrollMachine(): sessions closed, enrolment gone, no reconnect
 */
export default class AgentConnectionService extends BaseService {
  constructor(appServer, config) {
    super(appServer, config);
    const uid = getUid();
    this.configPath = config?.configPath || `${appmageStateDir()}/agent-config.json`;
    this.tokenPath = config?.tokenPath || `${appmageStateDir()}/agent-token`;
    this.allowSystemUser = config?.allowSystemUser === true;
    this.allowedCommands = config?.allowedCommands ? new Set(config.allowedCommands) : null;
    this.statusPath = config?.statusPath || null;
    this.machineDelegationMarker = config?.machineDelegationMarker || '/run/appmage/machine-agent/enrolled';
    this.removedPath = config?.removedPath;
    this._delegated = false;
    this.ws = null;
    this.machineId = null;
    this.subscriptionId = null;
    this.agentManagerUrl = null;
    this.agentToken = null;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._heartbeatTimer = null;
    this._connected = false;
    this._connectGeneration = 0;
    // What the portal link really is: 'down' | 'connecting' | 'awaiting-ack' | 'connected' |
    // 'rejected' | 'unreachable' | 'offline' | 'lost', with a cause code and its plain words
    // (client/core/ControlChannel.js) and the time of the next automatic attempt, if one is set.
    this._link = { state: 'down', code: null, reason: null, nextAttemptAt: null, lastAckAt: 0 };
    this._lastCause = null;
    this._connecting = false;
    this._connectDeadline = null;
    this.connectDeadlineMs = config?.connectDeadlineMs || CONNECT_DEADLINE_MS;
    this.retryWaitMs = config?.retryWaitMs || RETRY_WAIT_MS;
    this.firstStateWaitMs = config?.firstStateWaitMs || FIRST_STATE_WAIT_MS;
    this.controlSocketPath = config?.controlSocketPath;
    // Only the machine agent carries mesh frames (its UID is the one meshd accepts).
    this.meshBridge = config?.meshBridge ? new MeshAgentBridge({ send: (frame) => this._sendFrame(frame) }) : null;
  }

  _sendFrame(frame) {
    if (!this._connected || this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  /** `code`: why, from CONTROL_CHANNEL_TEXT (else what the state means); raw errors go to the log. */
  _setLink(state, code = null, extra = {}) {
    const cause = state === 'connected' ? null : controlChannelCode({ state, code });
    this._link = { ...this._link, state, code: cause, reason: cause ? CONTROL_CHANNEL_TEXT[cause] : null, nextAttemptAt: null, ...extra, updatedAt: Date.now() };
    if (!this.statusPath) return;
    const body = JSON.stringify({ ...this._link, agentManagerUrl: this.agentManagerUrl || null }) + '\n';
    // appmage-machine-agent.service runs with UMask=0077 (protects the agent token file this same
    // service writes), which masks the mode option to 0600 -- leaving the status file unreadable
    // to the delegated (non-root) reader it exists for. An explicit chmod bypasses the umask.
    // One write at a time and renamed into place: a reader never sees half a state or an older one.
    const temporary = `${this.statusPath}.tmp`;
    this._queueStatus(async () => {
      await writeFile(temporary, body, { mode: 0o644 });
      await chmod(temporary, 0o644);
      await rename(temporary, this.statusPath);
    });
  }

  _queueStatus(work) {
    this._statusWrite = Promise.resolve(this._statusWrite).then(work).catch(() => {});
  }

  async initialize() {
    await super.initialize();
    this.disconnect({ reconnect: false });
    this._left = false;
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    if (!this.allowSystemUser && existsSync(this.machineDelegationMarker)) {
      this._delegated = true;
      this.log.info('AgentConnectionService: machine agent owns the control channel');
      return;
    }
    // uid range: the live session is not a computer of an account; nobody reaches it from outside
    if (uid < 1000 && !this.allowSystemUser) {
      this.log.info(`AgentConnectionService: disabled for system uid=${uid}`);
      return;
    }
    if (!this.allowSystemUser) await dropRemovedEnrollment({ agentConfig: this.configPath, files: [this.configPath, this.tokenPath], removedPath: this.removedPath });
    if (!existsSync(this.configPath) || !existsSync(this.tokenPath)) {
      this.log.info('AgentConnectionService: not enrolled; agent config absent');
      return;
    }
    try {
      const cfg = JSON.parse(await readFile(this.configPath, 'utf8'));
      this.agentManagerUrl = cfg.agentManagerUrl;
      this.machineId = cfg.machineId;
      this.subscriptionId = cfg.subscriptionId;
      this.agentToken = (await readFile(this.tokenPath, 'utf8')).trim();
    } catch (err) {
      this.log.error('AgentConnectionService: failed to read enrollment files', err);
      return;
    }
    this.log.info(`AgentConnectionService: connecting to ${this.agentManagerUrl}`);
    this._setLink('connecting');
    // No attempt while offline; connect at once (backoff reset) when back. The gate itself checks
    // that "offline" is still true, so a missed event does not end the attempts for good.
    this.online?.stop();
    const gate = new OnlineGate(this.appServer, { onOnline: () => this.wakeOnline('online again'), onOffline: () => this._pauseOffline(),
      onNetworkChange: () => this._networkChanged(), onImproved: () => this._portalImproved(), log: this.log }).start();
    this.online = gate;
    const generation = this._connectGeneration;
    gate.whenKnown(this.firstStateWaitMs).then(() => {
      if (this.online === gate && generation === this._connectGeneration) this._connectOrWait();
    });
  }

  /** Connect, or while there is no internet say so and wait for the gate. */
  _connectOrWait() {
    if (!this.online?.offline) { this._connect(); return; }
    this._pauseOffline();
  }

  /** The internet is gone: no attempt is made until it is back. An open socket is left alone. */
  _pauseOffline() {
    if (this._connected || this._connecting) return;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    if (this._link.state !== 'offline') this.log.warn(`AgentConnectionService: waiting: offline (${this.online?.stateName}, ${this.online?.state?.reason || 'no reason'}); no attempts until the computer is online again`);
    this._setLink('offline', this.online?.stateName === 'blocked' ? 'network-sign-in' : 'offline');
  }

  /** The machine is online again: drop the backoff and connect now, unless the link is already up. */
  wakeOnline(why = 'asked to try again', { asked = false } = {}) {
    if (this._delegated || !this.agentManagerUrl || !this.agentToken) return false;
    if (this._connected && this.ws?.readyState === 1) return false;
    if (!asked && this._retryAfterLeft() > 0) { // the server named a time; coming back online doesn't change it
      if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
      this._setLink('unreachable', 'busy');
      this._scheduleReconnect();
      return false;
    }
    this._reconnectAttempt = 0;
    this._refusedStatus = null;
    this.log.warn(`AgentConnectionService: ${why}; connecting now (connectivity ${this.online?.stateName || 'unknown'}, ${this._sinceText()})`);
    this._connect();
    return true;
  }

  /** Another network or address: what failed before says nothing about it. An open link is left alone. */
  _networkChanged() {
    this._networkChangedAt = performance.now();
    this.wakeOnline('another network');
  }

  /** The portal answers again: a long wait is cut to the 30 s step, spread as usual, not to zero. */
  _portalImproved() {
    if (!this._reconnectTimer || this._reconnectAttempt <= SETTLE_STEP + 1 || this._refusedStatus === 401) return;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._reconnectAttempt = SETTLE_STEP;
    this._scheduleReconnect();
  }

  _retryAfterLeft() { return Math.max(0, (this._notBefore || 0) - performance.now()); }

  _uptimeMs() { return os.uptime() * 1000; }

  _settling() {
    return this._uptimeMs() < SETTLE_MS || (this._networkChangedAt !== undefined && performance.now() - this._networkChangedAt < SETTLE_MS);
  }

  /** For the log: how long since boot and since the network changed. */
  _sinceText() {
    const seconds = (ms) => `${Math.round(ms / 1000)}s`;
    return `up ${seconds(this._uptimeMs())}, network changed ${this._networkChangedAt === undefined ? 'never' : `${seconds(performance.now() - this._networkChangedAt)} ago`}`;
  }

  _connect() {
    const generation = ++this._connectGeneration;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._connecting = true;
    this._lastCause = null;
    this._answered = false;
    this._serverAway = false;
    this._attemptedAt = performance.now();
    this._setLink('connecting');
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      oldWs.removeAllListeners?.('close');
      try { oldWs.close(); } catch {}
    }

    // Every attempt ends here once, however it ends, and always leaves a next one: a timer, or
    // the gate while offline.
    let ended = false;
    const end = (detail) => {
      if (ended || generation !== this._connectGeneration) return;
      ended = true;
      clearTimeout(this._connectDeadline);
      this._socketEnded(detail);
    };
    this._endSocket = end;
    let socket = null;
    clearTimeout(this._connectDeadline);
    this._connectDeadline = setTimeout(() => {
      if (ended || generation !== this._connectGeneration) return;
      this._lastCause = 'unreachable';
      this.log.warn(`AgentConnectionService: no answer from ${this.agentManagerUrl} within ${Math.round(this.connectDeadlineMs / 1000)}s; giving up this attempt`);
      const abandoned = socket;
      end('connect deadline');
      try { abandoned?.terminate(); } catch { try { abandoned?.close(); } catch {} }
    }, this.connectDeadlineMs);

    const wsUrl = `${this.agentManagerUrl.replace(/^http/, 'ws')}/agent/connect`;
    this._loadWebSocket().then((WebSocket) => {
      if (ended || generation !== this._connectGeneration) return;
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${this.agentToken}` }
      });
      socket = ws;
      this.ws = ws;

      ws.on('open', () => {
        if (this.ws !== ws) return;
        clearTimeout(this._connectDeadline);
        this._answered = true;
        this._reconnectAttempt = 0;
        this._refusedStatus = null;
        this._notBefore = 0;
        this._connecting = false;
        this._connected = true;
        this._lastHeardAt = Date.now();
        this._lastCause = null;
        // A socket is not a link: up only once the portal acknowledges a heartbeat.
        this._setLink('awaiting-ack');
        this.log.info('AgentConnectionService: socket open; waiting for the portal to acknowledge');
        ws.send(JSON.stringify({
          type: 'hello', machineId: this.machineId, subscriptionId: this.subscriptionId
        }));
        this._startHeartbeat();
      });

      ws.on('message', raw => {
        if (this.ws !== ws) return;
        let frame;
        this._lastHeardAt = Date.now();
        try { frame = JSON.parse(raw); } catch { return; }
        this._handleFrame(frame);
      });

      ws.on('close', (code, reasonBuf) => {
        if (this.ws !== ws) return;
        if (code === 4001) this._lastCause = 'refused';
        end(`close code ${code || 'none'} ${String(reasonBuf || '').trim().slice(0, 200)}`.trim());
      });

      const failed = (err, note = '') => {
        this._refusedStatus = refusalStatusOf(err);
        this._serverAway = SERVER_AWAY.has(this._refusedStatus) || /ECONNREFUSED/u.test(`${err?.code} ${err?.message}`);
        this._answered ||= this._refusedStatus !== null;
        this._lastCause = { 401: 'refused', 503: 'busy' }[this._refusedStatus] || 'unreachable';
        this.log.warn(`AgentConnectionService WS error: ${err.message}${note}`);
      };
      // The server or its proxy answered with a status instead of a connection. With this listener ws
      // leaves ending the attempt to us; it is the only place the answer's headers can be read.
      ws.on('unexpected-response', (_request, response) => {
        if (this.ws !== ws) return;
        const wait = retryAfterMs(response?.headers?.['retry-after']);
        this._notBefore = wait ? performance.now() + wait : 0;
        failed(new Error(`Unexpected server response: ${response?.statusCode}`), wait ? ` (Retry-After ${Math.round(wait / 1000)}s)` : '');
        end(`status ${response?.statusCode}`);
        try { ws.terminate(); } catch {}
      });
      ws.on('error', err => { if (this.ws === ws) failed(err); });
    }).catch((err) => end(`could not start: ${err?.message}`));
  }

  async _loadWebSocket() {
    return (await import('ws')).default;
  }

  /** An attempt or a connection ended; `detail` (the close code, the error) is for the log. */
  _socketEnded(detail) {
    this._connecting = false;
    const wasConnected = this._connected;
    if (this._link.state === 'connected') this._lostAt = performance.now(); // it worked: the portal had acknowledged it
    this._connected = false;
    this.ws = null;
    if (this._link.state !== 'rejected') {
      const cause = this._lastCause || (wasConnected ? 'interrupted' : 'unreachable');
      this._setLink(cause === 'refused' ? 'rejected' : 'unreachable', cause);
    }
    this._stopHeartbeat();
    this.meshBridge?.linkDown();
    this._deviceChannelRouter?.closeAll('machine-offline');
    this._failures = (this._failures || 0) + 1;
    this._downSince ??= Date.now();
    this._scheduleReconnect();
    // One line per failure, kept on a release image (warning): with the error line before it, which
    // names the address that refused, it says whether the cause was here or at the server.
    const next = this._link.nextAttemptAt ? `next attempt in ${Math.round((this._link.nextAttemptAt - Date.now()) / 1000)}s` : 'waiting for the internet';
    this.log.warn(`AgentConnectionService: ${wasConnected ? 'connection lost' : 'attempt failed'} (${detail}; ${this._answered ? 'server answered' : 'no answer from the server'}; connectivity ${this.online?.stateName || 'unknown'}/${this.online?.state?.reason || '-'}; ${this._sinceText()}); ${next}`);
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    if (this.online?.offline) {
      this._pauseOffline();
      return;
    }
    if (this._answered === false && this._settling()) this._reconnectAttempt = Math.min(this._reconnectAttempt, SETTLE_STEP);
    const justLost = this._lostAt !== undefined && performance.now() - this._lostAt < LOST_LINK_MS;
    const step = this._serverAway && justLost ? Math.min(this._reconnectAttempt, LOST_LINK_STEP) : this._reconnectAttempt;
    let delay = reconnectDelayMs(step, this._refusedStatus || null);
    const asked = this._retryAfterLeft();
    if (asked) delay = Math.max(delay, Math.round(asked + Math.random() * Math.max(asked / 4, RETRY_AFTER_SPREAD_MS)));
    this._reconnectAttempt++;
    this.log.info(`AgentConnectionService: reconnect in ${Math.round(delay / 1000)}s (attempt ${this._reconnectAttempt}${this._refusedStatus ? `, refused ${this._refusedStatus}` : ""})`);
    this._reconnectTimer = setTimeout(() => { this._reconnectTimer = null; this._connectOrWait(); }, delay);
    if (this._link) this._setLink(this._link.state, this._link.code, { nextAttemptAt: Date.now() + delay });
  }

  /**
   * A person's "Try again" (Quick Settings, Settings, os-cfg, the Assistant), in the process that
   * holds the connection: the machine agent's when it does, else this one. Answers
   * { result: connected | trying | offline | failed | lost | agent-down, link }.
   * `opened`: nobody pressed; a view that shows the link was opened while it is down (_openedHere).
   */
  async retryNow({ opened = false } = {}) {
    if (!this._delegated && this.agentManagerUrl && this.agentToken) return opened ? this._openedHere() : this._retryHere();
    if (this.allowSystemUser) return { result: 'not-joined', link: await this.getLinkStatus() }; // asking on would ask itself
    const answer = await requestAgentRetry({ path: this.controlSocketPath, opened });
    const link = await this.getLinkStatus();
    if (link.up) return { result: 'connected', link };
    if (!answer) return { result: 'agent-down', link: { ...link, code: 'agent-down', reason: CONTROL_CHANNEL_TEXT['agent-down'] } };
    return { result: answer.result, link: answer.link || link };
  }

  /** Presses at the same time share one try, and one soon after the last only reads the state. */
  _retryHere() {
    if (this._retrying) return this._retrying;
    if (this._retriedAt !== undefined && performance.now() - this._retriedAt < RETRY_MIN_INTERVAL_MS) return this._retryOutcome();
    this._retriedAt = performance.now();
    this._retrying = this._tryNow().finally(() => { this._retrying = null; });
    return this._retrying;
  }

  /** One try at once, but not soon after any other, before a Retry-After, or with a refused token. */
  _openedHere() {
    if (this._retrying) return this._retrying;
    const recent = this._attemptedAt !== undefined && performance.now() - this._attemptedAt < OPENED_MIN_INTERVAL_MS;
    if (recent || this._connecting || this._connected || this._refusedStatus === 401 || this._retryAfterLeft() > 0) return this._retryOutcome();
    this._retrying = this._tryNow({ opened: true }).finally(() => { this._retrying = null; });
    return this._retrying;
  }

  async _tryNow({ opened = false } = {}) {
    if (linkIsUp(this._link) || this._link.state === 'lost') return this._retryOutcome();
    // The real state first: with no internet nothing is tried, and a stale "offline" ends here.
    await withDeadline(Promise.resolve(this.online?.recheck()), RETRY_STATE_WAIT_MS, 'connectivity recheck').catch(() => {});
    if (this.online?.offline) { this._pauseOffline(); return this._retryOutcome(); }
    if (!this._connecting && !this._connected) {
      if (opened) this._connect(); // the backoff goes on where it was
      else this.wakeOnline(undefined, { asked: true });
    }
    const until = performance.now() + this.retryWaitMs;
    while (performance.now() < until && (this._connecting || (this._connected && this._link.state === 'awaiting-ack'))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return this._retryOutcome();
  }

  async _retryOutcome() {
    const link = await this.getLinkStatus();
    const result = link.up ? 'connected'
      : link.state === 'lost' ? 'lost'
        : link.state === 'offline' ? 'offline'
          : link.state === 'connecting' || link.state === 'awaiting-ack' ? 'trying' : 'failed';
    return { result, link };
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      if (this._dropSilentSocket()) return;
      this._sendHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    this._sendHeartbeat(); // immediate
  }

  /** Terminate a socket the portal stopped answering; its close handler reconnects. */
  _dropSilentSocket(now = Date.now()) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || !socketIsSilent(this._lastHeardAt, now)) return false;
    this.log.warn(`AgentConnectionService: no frame from the portal for ${Math.round((now - this._lastHeardAt) / 1000)}s; dropping the connection to reconnect`);
    this._lastCause = 'silent';
    try { ws.terminate(); } catch { try { ws.close(); } catch {} }
    this._endSocket?.('silent socket'); // whether or not the dead socket reports its own close
    return true;
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;
  }

  async _sendHeartbeat() {
    if (!this._connected || !this.ws || this.ws.readyState !== 1) return;
    try {
      const metrics = await this._collectMetrics();
      let rdpSvc = null;
      try {
        const p = this.appServer.getService('RemoteSessionService');
        rdpSvc = (p && typeof p.then === 'function') ? await p : p;
      } catch (err) {
        // ignore
      }
      await rdpSvc?.forgetEnded?.();
      const remoteSessions = rdpSvc ? await rdpSvc.listForPortal() : [];
      if (rdpSvc) this._noticeDesktops(remoteSessions.filter((session) => !this._creatingSessions?.has(session.sessionId)));
      const os = await import('node:os');
      const activeShadowUser = await this._getActivePhysicalUser();
      const consoleState = activeShadowUser ? 'active_desktop' : 'login_screen';
      this.ws.send(JSON.stringify({
        type: 'heartbeat',
        machineId: this.machineId,
        hostname: os.hostname(),
        agentVersion: '0.1.0',
        metrics,
        activeShadowUser,
        consoleState,
        remoteSessions,
        supernet: await this._supernetStatus(),
        // MageLink (access profiles, computer page): each login's linked identity, ids only.
        linkedLogins: await this._linkedLogins(),
        osVersion: await this._osVersion(),
        sessionModes: await this._sessionModes(),
        // This computer decides itself whether a viewer may have its desktop: ask-remote-session comes first.
        asksForDevices: true
      }));
    } catch (err) {
      this.log.warn('Heartbeat failed', err.message);
    }
  }

  async _handleFrame(frame) {
    if (frame.type === 'heartbeat-ack') {
      const wasUp = linkIsUp(this._link);
      if (!this._leaving && !this._left) this._refusedAt = undefined; // the portal knows it until the removal is answered
      this._setLink('connected', null, { lastAckAt: Date.now() });
      if (!wasUp) {
        const recovered = this._failures ? ` after ${this._failures} failed or lost connection(s) in ${Math.round((Date.now() - this._downSince) / 1000)}s` : '';
        this.log[recovered ? 'warn' : 'info'](`AgentConnectionService: the portal acknowledged this computer; link up${recovered}`);
        this._failures = 0;
        this._downSince = undefined;
        this._lostAt = undefined;
        // Device revocations missed while offline are fetched now.
        this._deviceTrustNotice({ type: 'link-up' }).catch(() => {});
        this.meshBridge?.linkUp().catch(err => this.log.warn(`Mesh link-up failed: ${err.message}`));
      }
      return;
    }
    if (frame.type === 'heartbeat-nack' && frame.code === MACHINE_LOST_CODE) {
      this._setLink('lost', null, { lastAckAt: 0 });
      // Neither waits for the other: locking never depends on a session closing.
      await Promise.all([this._endRemoteAccess(frame), this._lockLostMachine()]);
      return;
    }
    if (frame.type === 'heartbeat-nack') {
      this._setLink('rejected', 'refused', { lastAckAt: 0 });
      this.log.warn(`AgentConnectionService: the portal rejected this computer: ${String(frame.reason || 'no reason given').slice(0, 200)}`);
      await this._endRemoteAccess(frame);
      return;
    }
    if (this.meshBridge && MeshAgentBridge.handles(frame)) {
      await this.meshBridge.fromPortal(frame).catch(err => this.log.warn(`Mesh frame failed: ${err.message}`));
      return;
    }
    if (DeviceChannelRouter.handles(frame)) {
      await this._deviceChannels().handle(frame).catch(err => this.log.warn(`Device channel frame failed: ${err.message}`));
      return;
    }
    if (frame.type !== 'cmd') return;
    const { commandId, cmd, payload } = frame;
    let result = { commandId, ok: false };

    try {
      result = { commandId, ok: true, payload: await this._executeCommand(cmd, payload) };
    } catch (err) {
      this.log.warn(`Command ${cmd} failed: ${err.message}`);
      // A typed refusal keeps its code in front of the words (e.g. NETWORK_NOT_ISOLATED, HOST_QUARANTINED),
      // so the portal can act on it without parsing prose.
      const code = typeof err.code === 'string' && /^[A-Z][A-Z_]{2,40}$/.test(err.code) ? err.code : null;
      result = { commandId, ok: false, error: code ? `${code}: ${err.message}` : err.message, ...(code ? { code } : {}) };
    }

    if (this.ws?.readyState === 1) {
      this.ws.send(JSON.stringify({ type: 'cmd-result', ...result }));
    }
  }

  /**
   * The portal refused this computer (removed from its account, or reported lost): everything the
   * portal had let in from outside ends here, instead of living on until somebody closes it.
   *
   * Only this frame counts as a refusal: a heartbeat-nack naming this computer, on the connection
   * this computer signed in to. The portal sends it only after it looked the computer up. A lost
   * or silent connection, a close code and a refused connect (401, 403, 503) can also mean a fault
   * at the server or on the way, so they end nothing here.
   */
  async _endRemoteAccess(frame) {
    if (!this.machineId || frame.machineId !== this.machineId) return;
    this._refusedAt = this._connectGeneration || 0;
    // Before the connection goes: "revoked" also ends the Assistant turns those devices started.
    this._deviceChannelRouter?.closeAll('revoked');
    this._endingSessions ||= this._closeRemoteSessions({ keepOnFailure: true, except: this._creatingSessions })
      .then((closed) => {
        if (closed.length) this.log.warn(`AgentConnectionService: this computer was refused; ${closed.filter((s) => s.ok).length} of ${closed.length} remote session(s) closed`);
      })
      .finally(() => { this._endingSessions = null; });
    await this._endingSessions;
  }

  /** Closes every remote session; one result each, never throws. */
  async _closeRemoteSessions({ keepOnFailure = false, except = null } = {}) {
    try {
      const remoteSvc = await this.appServer.getService('RemoteSessionService');
      const sessions = ((await remoteSvc?.listActive()) || []).filter((session) => !except?.has(session.sessionId));
      return await Promise.all(sessions.map(async ({ sessionId }) => {
        try {
          await remoteSvc.closeSession(sessionId, { keepOnFailure });
          this._desktopGate?.release(sessionId);
          return { sessionId, ok: true };
        } catch (err) {
          this.log?.warn?.(`AgentConnectionService: closing remote session ${sessionId} failed: ${err.message}`);
          return { sessionId, ok: false, error: err.message };
        }
      }));
    } catch (err) {
      return [{ ok: false, error: err.message }];
    }
  }

  /** Beside the heartbeat, which doesn't wait for it; one at a time. */
  _noticeDesktops(sessions) {
    this._noticing ||= this._desktops().then((gate) => gate.notice(sessions))
      .catch((err) => this.log.warn(`The open remote desktops could not be followed: ${err.message}`))
      .finally(() => { this._noticing = null; });
  }

  /** Whether a viewer may have a remote desktop: the session of the person whose desktop it is says so. */
  async _desktops() {
    const remoteSvc = await this.appServer.getService('RemoteSessionService');
    return this._desktopGate ||= new DeviceDesktopGate({
      endSession: (id) => remoteSvc.closeSession(id, { keepOnFailure: true }),
      about: (id) => remoteSvc.about(id),
      accounts: async () => (await this.appServer.getService('CommandExecutionService')).accounts(),
      machinesOf: async (uid) => (await this.appServer.getService('CommandExecutionService')).machinesOf(uid),
      trialGuest: async (question) => (await this.appServer.getService('CommandExecutionService'))?.trialGuests?.admits(question) ?? null,
      showDesktop: (id) => remoteSvc.showDesktop(id),
      remember: (id, desktop) => remoteSvc.remember(id, desktop)
    }, this.appServer);
  }

  async _reconnectRemoteSession(payload) {
    const remoteSvc = await this.appServer.getService('RemoteSessionService');
    const gate = await this._desktops();
    const admission = await gate.reconnect(payload);
    try {
      const session = await remoteSvc.reconnectSession(payload, { desktopAllowed: admission.loginScreen === true && !admission.watch });
      await gate.opened(payload.sessionId, admission);
      return session;
    } catch (error) {
      gate.drop(admission);
      throw error;
    }
  }

  /** A session still being opened when the portal refuses this computer is closed once it is open. */
  async _createRemoteSession(payload) {
    const asked = this._connectGeneration || 0;
    const sessionId = String(payload?.sessionId || '').trim();
    // One at a time for a session: the second one gets the first one's desktop by the rule for resuming it.
    this._createTurns ||= new Map();
    const before = this._createTurns.get(sessionId);
    const turn = (async () => { await before?.catch(() => {}); return this._openRemoteSession(payload, sessionId, asked); })();
    this._createTurns.set(sessionId, turn);
    try { return await turn; } finally { if (this._createTurns.get(sessionId) === turn) this._createTurns.delete(sessionId); }
  }

  async _openRemoteSession(payload, sessionId, asked) {
    const remoteSvc = await this.appServer.getService('RemoteSessionService');
    const gate = await this._desktops();
    this._creatingSessions ||= new Set();
    this._creatingSessions.add(sessionId);
    let session, admission;
    try {
      admission = await gate.create({ ...payload, sessionId });
      session = await remoteSvc.requestSession({
        ...payload,
        // Always the server this computer enrolled with, whatever address the command carries.
        agentManagerUrl: this.agentManagerUrl
      });
      await gate.opened(sessionId, admission);
    } catch (error) {
      gate.drop(admission);
      throw error;
    } finally {
      this._creatingSessions.delete(sessionId);
    }
    if (this._refusedAt === undefined || this._refusedAt < asked) return session;
    gate.release(sessionId);
    await remoteSvc.closeSession(sessionId, { keepOnFailure: true });
    throw Object.assign(new Error('This computer is no longer in its account.'), { code: 'MACHINE_REFUSED' });
  }

  /**
   * The account reported this computer lost: through Root1's machine-lost-lock (polkit
   * org.appmage.machine-lost.lock: only the appmage-agent user without a prompt) lock every
   * session and, on an encrypted computer, wipe automatic unlock and power off after a minute so
   * the drive's key leaves memory (disk-encryption-and-home-storage.md §5.6; Root1 powers off once
   * per report). A fixed argv; nothing from the portal reaches it. Root1's answer counts only when
   * ok, sessions "locked" and tpm "wiped" or "not-encrypted"; a thrown, partial or
   * malformed answer is a failure, retried at the next verdict after LOST_RETRY_MS (heartbeats
   * come every 10 s). After a full lock it locks again at most once a minute, for sessions opened
   * since. A failure is logged, never thrown.
   */
  async _lockLostMachine() {
    const now = Date.now();
    const last = this._lostLock;
    if (last && now - last.at < (last.done ? LOST_RELOCK_MS : LOST_RETRY_MS)) return;
    this._lostLock = { at: now, done: false };
    this.log.warn('AgentConnectionService: the account reported this computer lost; locking every session and the drive');
    let answer = null;
    try {
      answer = await this._runRootctl(["machine-lost-lock"]);
    } catch (err) {
      this.log.error(`AgentConnectionService: locking the lost computer failed (exit ${err?.code ?? 'unknown'}); retrying`);
      return;
    }
    if (lostLockComplete(answer)) {
      this._lostLock.done = true;
      return;
    }
    const steps = answer && typeof answer === 'object' ? `sessions ${answer.sessions ?? 'missing'}, tpm ${answer.tpm ?? 'missing'}, poweroff ${answer.poweroff ?? 'missing'}` : 'malformed answer';
    this.log.error(`AgentConnectionService: locking the lost computer was incomplete (${steps}); retrying`);
  }

  /** Root1's parsed JSON answer, or null when the output is not a JSON object. */
  async _runRootctl(args) {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { stdout } = await promisify(execFile)(ROOTCTL, args, { timeout: 60_000, encoding: 'utf8' });
    try {
      const parsed = JSON.parse(String(stdout || '').trim());
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /** MageLink device channels go to the person's session; this end only passes frames. */
  _deviceChannels() {
    this._deviceChannelRouter ||= new DeviceChannelRouter({
      machineId: () => this.machineId,
      send: (frame) => {
        if (this.ws?.readyState !== 1) return false;
        this.ws.send(JSON.stringify(frame));
        return true;
      }
    }, this.appServer);
    return this._deviceChannelRouter;
  }

  /** In a user session: this session's DeviceTrustService. In the machine agent: every session. */
  async _deviceTrustNotice(message) {
    if (this.allowSystemUser) return { ok: true, sessions: await this._deviceChannels().broadcast(message) };
    const svc = await this.appServer.getService('DeviceTrustService');
    return message.type === 'device-revoked' ? svc.handleRevocation(message.payload) : svc.syncRevocations();
  }

  async _executeCommand(cmd, payload) {
    if (this.allowedCommands && !this.allowedCommands.has(cmd)) {
      throw new Error(`Command is not enabled for this agent: ${cmd}`);
    }
    switch (cmd) {
      case 'get-status': {
        const metrics = await this._collectMetrics();
        return { machineId: this.machineId, metrics, connected: this._connected, supernet: await this._supernetStatus(), remoteSessions: await this._liveRemoteSessions() };
      }
      case 'device-revoked': {
        // A portal-signed notice; each session's DeviceTrustService checks and applies it.
        return this._deviceTrustNotice({ type: 'device-revoked', payload });
      }
      case 'de-enroll-machine': {
        return this._deEnrollMachine();
      }
      case 'ask-remote-session': {
        return (await this._desktops()).ask(payload);
      }
      case 'cancel-ask-remote-session': {
        return (await this._desktops()).cancel(payload.sessionId);
      }
      case 'create-remote-session': {
        return this._createRemoteSession(payload);
      }
      case 'remote-session-signal': {
        const remoteSvc = await this.appServer.getService('RemoteSessionService');
        return remoteSvc.handleSignal(payload.sessionId, payload.signal);
      }
      case 'resize-remote-session': {
        const remoteSvc = await this.appServer.getService('RemoteSessionService');
        return remoteSvc.resizeSession(payload.sessionId, payload.displayTarget);
      }
      case 'reconnect-remote-session': {
        return this._reconnectRemoteSession(payload);
      }
      case 'close-remote-session': {
        const remoteSvc = await this.appServer.getService('RemoteSessionService');
        this._desktopGate?.release(payload.sessionId);
        return remoteSvc.closeSession(payload.sessionId);
      }
      case 'execute-job': {
        return this._executeJob(payload);
      }
      default:
        throw new Error(`Unknown command: ${cmd}`);
    }
  }

  /** What opens a screen or reaches into a virtual machine needs this computer's yes, as a job too. */
  async _executeJob(job) {
    const { operation, payload = {}, requestedBy = null } = job || {};
    if (operation === 'stream.start') return { ok: true, data: await this._createRemoteSession(payload) };
    if (operation === 'stream.stop') this._desktopGate?.release(payload.sessionId);
    const executor = await this.appServer.getService('CommandExecutionService');
    if (!MACHINE_JOBS.includes(operation) || !payload.name) return executor.executeJob(job);
    const creates = operation === 'machines.instance.create' ? await executor.accountOf(payload) : null;
    const step = operation.slice('machines.instance.'.length);
    const { owner, trialGuest } = await (await this._desktops()).job({ name: payload.name, ownerUser: payload.ownerUser || null, requestedBy }, { step, creates });
    // It runs in the account of the person it was decided for, whatever else the job names. Decided for nobody, it is in
    // nobody's: there a name could be the id of a machine whose owner is here and wasn't asked.
    const { username, ownerUser, ...rest } = payload;
    return executor.executeJob({ ...job, payload: { ...rest, ...(owner ? { ownerUser: owner } : {}) } }, { trialGuest });
  }

  /** The live remote sessions, for a (re)started AgentManager to adopt (2026-12-04). */
  async _liveRemoteSessions() {
    try {
      const svc = await this.appServer.getService('RemoteSessionService');
      return (await svc?.listForPortal()) || [];
    } catch (err) {
      this.log?.warn?.(`Could not list remote sessions: ${err.message}`);
      return [];
    }
  }

  /**
   * The account removed this computer: every remote session closes, the enrolment goes (the session's
   * OSSupernet.detach, or the machine agent's), and after the answer this connection ends for good.
   * Ok only when all of it is done. Otherwise it fails naming what is left, the connection stays,
   * and the same command again finishes it. Commands at the same time share one removal.
   */
  _deEnrollMachine() {
    this._leaving ||= this._leaveAccount().finally(() => { this._leaving = null; });
    return this._leaving;
  }

  async _leaveAccount() {
    this._refusedAt = this._connectGeneration || 0; // a session still being opened closes too
    this._deviceChannelRouter?.closeAll('revoked');
    const closedSessions = await this._closeRemoteSessions({ keepOnFailure: true, except: this._creatingSessions });
    const supernetSvc = await this.appServer.getService('OSSupernet');
    const detached = await supernetSvc.detach({ disconnectAgent: false });
    const left = [
      ...closedSessions.filter((session) => !session.ok).map((session) => `remote session ${session.sessionId || 'list'} is still open: ${session.error}`),
      ...(detached?.problems || [])
    ];
    if (left.length) throw Object.assign(new Error(`This computer was not removed completely: ${left.join('; ')}`), { code: 'REMOVAL_INCOMPLETE' });
    this._left = true;
    this.log.warn('AgentConnectionService: the account removed this computer; its enrolment is gone and it does not connect again');
    setTimeout(() => {
      this.disconnect({ reconnect: false });
      Object.assign(this, { agentManagerUrl: null, agentToken: null, machineId: null, subscriptionId: null });
    }, 250); // after the answer
    return { ok: true, detached, closedSessions };
  }

  sendRemoteSessionSignal(sessionId, signal) {
    if (!this._connected || !this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify({
      type: 'remote-session-signal',
      machineId: this.machineId,
      sessionId,
      signal
    }));
    return true;
  }

  /**
   * The heartbeat's metrics, from the one resource monitor (SystemMetricsService: the same
   * numbers the panel and Resources show, system-monitor-widgets.md, One resource monitor), never a second /proc or
   * statfs reader. Disk is the /var data pool, where everything people store lives.
   */
  async _collectMetrics() {
    try {
      const metricsSvc = await this.appServer.getService('SystemMetricsService');
      const [snapshot, storage] = await Promise.all([
        metricsSvc.sampleNow({ maxAgeMs: 15_000 }),
        metricsSvc.getStorage().catch((error) => { this._metricsFault(error); return null; }),
      ]);
      const s = snapshot?.summary || {};
      const gib = bytes => Math.round(bytes / (1024 * 1024 * 1024));
      const mib = bytes => Math.round(bytes / (1024 * 1024));
      const data = storage?.data;
      return {
        loadAvg1m: Array.isArray(s.loadAverage) ? s.loadAverage[0] ?? null : null,
        loadAvg5m: Array.isArray(s.loadAverage) ? s.loadAverage[1] ?? null : null,
        ramTotalMb: s.memory?.totalBytes ? mib(s.memory.totalBytes) : null,
        ramUsedMb: s.memory?.totalBytes ? mib(s.memory.usedBytes) : null,
        diskTotalGb: data?.totalBytes ? gib(data.totalBytes) : null,
        diskUsedGb: data?.totalBytes ? gib(data.usedBytes) : null,
        cpuPercent: s.cpuUsage != null ? Math.round(s.cpuUsage) : null
      };
    } catch (error) {
      this._metricsFault(error);
      return {};
    }
  }

  /** Says once per cause why the account shows no figures for this computer: a heartbeat goes out every 10 s. */
  _metricsFault(error) {
    const cause = error?.message || String(error);
    this._metricsFaults ||= new Set();
    if (this._metricsFaults.has(cause) || this._metricsFaults.size >= 20) return;
    this._metricsFaults.add(cause);
    this.log?.warn?.(`No resource figures for the account: ${cause}`);
  }

  /** The heartbeat's `supernet`: the mesh status object (appmage-mesh-network.md §7.6), without meshd's raw reply. */
  async _supernetStatus() {
    try {
      const svc = await this.appServer.getService('OSSupernet');
      const { raw: _raw, ...mesh } = (await svc.getStatus()).supernet || {};
      return mesh;
    } catch (err) {
      return { ok: false, code: 'MESH_UNAVAILABLE', error: err?.message || String(err) };
    }
  }

  /** [{localUser, portalUserId}] for the logins linked to an AppMage identity (owner-checked files). */
  async _linkedLogins() {
    const out = [];
    for (const { uid, portalUserId } of await readLinkedLogins(this.linkedLoginsDir)) {
      const localUser = await (this.userNameOf || userNameOf)(uid).catch(() => null);
      if (localUser) out.push({ localUser, portalUserId });
    }
    return out;
  }

  /** The image version (IMAGE_VERSION, else VERSION_ID) from os-release, or null. */
  /**
   * The kinds of remote session this computer can open. "input" only when the installed streaming
   * worker says so itself; asked again when that program changes (an update or a rollback).
   */
  async _sessionModes() {
    const worker = this.streamWorkerPath || '/usr/bin/appmage-streamd';
    const version = await stat(worker).then((s) => `${s.ino}:${s.mtimeMs}:${s.size}`, () => null);
    if (!this._workerModes || this._workerModes.version !== version) {
      const modes = version === null ? [] : await new Promise((resolve) => {
        // Through the launcher, which chooses the streaming engine.
        execFile(this.streamLauncherPath || '/usr/bin/appmage-remote-sessiond', ['--session-modes'], { timeout: 5000, encoding: 'utf8', env: childEnvironment() }, (err, stdout) => {
          try { resolve(err ? [] : JSON.parse(stdout)); } catch { resolve([]); }
        });
      });
      this._workerModes = { version, input: Array.isArray(modes) && modes.includes('input') };
    }
    return ['shadow', 'virtual', 'vm', ...(this._workerModes.input ? ['input'] : [])];
  }

  async _osVersion() {
    try {
      const text = await readFile(this.osReleasePath || '/etc/os-release', 'utf8');
      const field = (k) => new RegExp(`^${k}=("?)([^"\n]*)\\1$`, 'm').exec(text)?.[2]?.trim();
      const v = field('IMAGE_VERSION') || field('VERSION_ID');
      return v ? v.slice(0, 80) : null;
    } catch {
      return null;
    }
  }

  async _getActivePhysicalUser() {
    try {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      const { stdout } = await execFileAsync('loginctl', ['list-sessions', '--no-legend'], { timeout: 3000, encoding: 'utf8' });
      for (const line of stdout.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 4) {
          const [sessionId, uidStr, user, seat] = parts;
          const uid = Number(uidStr);
          // uid range: accounts of the installed system
          if (seat === 'seat0' && uid >= 1000 && uid < 65534) {
            try {
              const { stdout: sessionInfo } = await execFileAsync('loginctl', ['show-session', sessionId, '-p', 'Type', '-p', 'Active'], { timeout: 2000, encoding: 'utf8' });
              if (sessionInfo.includes('Active=yes') && (sessionInfo.includes('Type=wayland') || sessionInfo.includes('Type=x11'))) {
                return user;
              }
            } catch {
              return user;
            }
          }
        }
      }
    } catch {
      try {
        const { readdir } = await import('node:fs/promises');
        const userDirs = await readdir('/run/user');
        for (const dir of userDirs) {
          const uid = Number(dir);
          // uid range: accounts of the installed system
          if (uid >= 1000 && uid < 65534) {
            const files = await readdir(`/run/user/${dir}`).catch(() => []);
            if (files.some(f => f.startsWith('wayland-'))) {
              const { readFile } = await import('node:fs/promises');
              const passwd = await readFile('/etc/passwd', 'utf8').catch(() => '');
              for (const l of passwd.split('\n')) {
                const [u, , uId] = l.split(':');
                if (Number(uId) === uid) return u;
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  /**
   * The portal link as a person should see it: { up, state, reason, lastAckAt, agentManagerUrl }.
   * This process's own link when it holds the channel; otherwise the machine agent's status file
   * (delegation is decided once in initialize() and can lose a startup race with the enrolment
   * marker, so the file is always consulted). An old plain "connected" file, or a stale ack, is
   * not up: only a recently acknowledged heartbeat is.
   */
  async getLinkStatus(now = Date.now()) {
    if (this._link.state !== 'down' && !this._delegated) {
      return { ...this._link, up: linkIsUp(this._link, now), agentManagerUrl: this.agentManagerUrl || null };
    }
    let link = null;
    try {
      const text = await readFile(this.linkStatusPath || LINK_STATUS_PATH, 'utf8');
      try { link = JSON.parse(text); } catch {
        link = { state: 'awaiting-ack', code: 'waiting-ack' };
      }
    } catch {
      link = { state: 'down', code: this._delegated ? 'agent-down' : null };
    }
    const up = linkIsUp(link, now);
    if (!up && link.state === 'connected') {
      link = { ...link, state: 'unreachable', code: 'silent' };
    }
    // The words come from the code, also for a state file an older agent wrote raw text into.
    const reason = up || (link.state === 'down' && !link.code) ? null : CONTROL_CHANNEL_TEXT[controlChannelCode(link)];
    return { ...link, reason, up };
  }

  async isConnected() {
    return (await this.getLinkStatus()).up;
  }

  disconnect({ reconnect = false } = {}) {
    this.meshBridge?.linkDown();
    if (!reconnect) {
      this._connectGeneration++;
      // A deliberate disconnect (de-enroll, restart, shutdown) is not woken by the network.
      this.online?.stop();
      this.online = null;
    }
    this._stopHeartbeat();
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    clearTimeout(this._connectDeadline);
    this._connecting = false;
    this._connected = false;
    this._link = { state: 'down', code: null, reason: null, nextAttemptAt: null, lastAckAt: 0 };
    if (this.statusPath) this._queueStatus(() => unlink(this.statusPath));
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      if (!reconnect) ws.removeAllListeners?.('close');
      try { ws.close(); } catch {}
    }
  }

  async destroy() {
    this.disconnect({ reconnect: false });
    this._desktopGate?.stop();
    await this._statusWrite;
    await super.destroy();
  }
}
