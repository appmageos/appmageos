import { BaseService } from '../../../../user-session-server/src/runtime-kit/index.js';
import { execFile } from 'node:child_process';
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
import { readFile, writeFile, unlink, chmod } from 'fs/promises';
import { existsSync } from 'fs';
import { DeviceChannelRouter } from '../ai/remote/DeviceChannelRouter.js';
import { MeshAgentBridge } from '../mesh/MeshAgentBridge.js';
import { OnlineGate } from '../helpers/online-gate.js';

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
 *   { type: 'heartbeat-nack', machineId, reason } the portal does not know this computer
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
 *   create-remote-session -> RemoteSessionService.requestSession(...)
 *   remote-session-signal -> RemoteSessionService.handleSignal(...)
 *   resize-remote-session -> RemoteSessionService.resizeSession(...)
 *   reconnect-remote-session -> RemoteSessionService.reconnectSession(...)
 *   close-remote-session  -> RemoteSessionService.closeSession(...)
 *   get-status          -> returns current metrics
 *   de-enroll-machine   -> close sessions, stop Supernet, remove local enrollment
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
    // 'rejected' | 'unreachable', with a reason a person can read when it isn't connected.
    this._link = { state: 'down', reason: null, lastAckAt: 0 };
    this._lastError = null;
    // Only the machine agent carries mesh frames (its UID is the one meshd accepts).
    this.meshBridge = config?.meshBridge ? new MeshAgentBridge({ send: (frame) => this._sendFrame(frame) }) : null;
  }

  _sendFrame(frame) {
    if (!this._connected || this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  _setLink(state, reason = null, extra = {}) {
    this._link = { ...this._link, state, reason, ...extra, updatedAt: Date.now() };
    if (!this.statusPath) return;
    // appmage-machine-agent.service runs with UMask=0077 (protects the agent token file this same
    // service writes), which masks the mode option to 0600 -- leaving the status file unreadable
    // to the delegated (non-root) reader it exists for. An explicit chmod bypasses the umask.
    const body = JSON.stringify({ ...this._link, agentManagerUrl: this.agentManagerUrl || null }) + '\n';
    writeFile(this.statusPath, body, { mode: 0o644 })
      .then(() => chmod(this.statusPath, 0o644))
      .catch(() => {});
  }

  async initialize() {
    await super.initialize();
    this.disconnect({ reconnect: false });
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    if (!this.allowSystemUser && existsSync(this.machineDelegationMarker)) {
      this._delegated = true;
      this.log.info('AgentConnectionService: machine agent owns the control channel');
      return;
    }
    if (uid < 1000 && !this.allowSystemUser) {
      this.log.info(`AgentConnectionService: disabled for system uid=${uid}`);
      return;
    }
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
    this._setLink('connecting', `Connecting to ${this.agentManagerUrl}`);
    // No reconnect attempts while offline; reconnect at once (backoff reset) when back.
    this.online?.stop();
    this.online = new OnlineGate(this.appServer, { onOnline: () => this.wakeOnline(), log: this.log }).start();
    this._connect();
  }

  /** The machine is online again: drop the backoff and connect now, unless the link is already up. */
  wakeOnline() {
    if (this._delegated || !this.agentManagerUrl || !this.agentToken) return false;
    if (this._connected && this.ws?.readyState === 1) return false;
    this._reconnectAttempt = 0;
    this._refusedStatus = null;
    this.log.info('AgentConnectionService: online again; connecting now');
    this._setLink('connecting', `Connecting to ${this.agentManagerUrl}`);
    this._connect();
    return true;
  }

  _connect() {
    const generation = ++this._connectGeneration;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    if (this.ws) {
      const oldWs = this.ws;
      oldWs.removeAllListeners?.('close');
      try { oldWs.close(); } catch {}
    }

    const wsUrl = `${this.agentManagerUrl.replace(/^http/, 'ws')}/agent/connect`;
    import('ws').then(({ default: WebSocket }) => {
      if (generation !== this._connectGeneration) return;
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${this.agentToken}` }
      });
      this.ws = ws;

      ws.on('open', () => {
        if (this.ws !== ws) return;
        this._reconnectAttempt = 0;
        this._refusedStatus = null;
        this._connected = true;
        this._lastHeardAt = Date.now();
        this._lastError = null;
        // A socket is not a link: up only once the portal acknowledges a heartbeat.
        this._setLink('awaiting-ack', 'Waiting for the portal to acknowledge this computer');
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
        this._connected = false;
        const closeReason = String(reasonBuf || '').trim();
        if (this._link.state !== 'rejected') {
          this._setLink('unreachable', code === 4001
            ? 'The agent manager refused this computer (Unauthorized)'
            : (this._lastError || closeReason || `Connection closed (${code || 'no code'})`));
        }
        this._stopHeartbeat();
        this.meshBridge?.linkDown();
        this._deviceChannelRouter?.closeAll('machine-offline');
        this.log.warn('AgentConnectionService: disconnected; scheduling reconnect');
        this._scheduleReconnect();
      });

      ws.on('error', err => {
        if (this.ws !== ws) return;
        this._refusedStatus = refusalStatusOf(err);
        this._lastError = this._refusedStatus === 401
          ? "The agent manager refused this computer: it is not enrolled in this account"
          : this._refusedStatus === 503
            ? "The agent manager can't confirm this computer right now; trying again later"
            : `Can't reach ${this.agentManagerUrl}: ${err.message}`;
        this.log.warn(`AgentConnectionService WS error: ${err.message}`);
      });
    });
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    if (this.online?.offline) {
      this.log.info('AgentConnectionService: offline; reconnecting when the computer is online again');
      return;
    }
    const delay = reconnectDelayMs(this._reconnectAttempt, this._refusedStatus || null);
    this._reconnectAttempt++;
    this.log.info(`AgentConnectionService: reconnect in ${Math.round(delay / 1000)}s (attempt ${this._reconnectAttempt}${this._refusedStatus ? `, refused ${this._refusedStatus}` : ""})`);
    this._reconnectTimer = setTimeout(() => this._connect(), delay);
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
    this._lastError = 'The portal stopped answering (connection lost, for example after sleep)';
    try { ws.terminate(); } catch { try { ws.close(); } catch {} }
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
      const remoteSessions = rdpSvc ? await rdpSvc.listActive() : [];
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
        osVersion: await this._osVersion()
      }));
    } catch (err) {
      this.log.warn('Heartbeat failed', err.message);
    }
  }

  async _handleFrame(frame) {
    if (frame.type === 'heartbeat-ack') {
      const wasUp = linkIsUp(this._link);
      this._setLink('connected', null, { lastAckAt: Date.now() });
      if (!wasUp) {
        this.log.info('AgentConnectionService: the portal acknowledged this computer; link up');
        // Device revocations missed while offline are fetched now.
        this._deviceTrustNotice({ type: 'link-up' }).catch(() => {});
        this.meshBridge?.linkUp().catch(err => this.log.warn(`Mesh link-up failed: ${err.message}`));
      }
      return;
    }
    if (frame.type === 'heartbeat-nack' && frame.code === MACHINE_LOST_CODE) {
      this._setLink('lost', 'This computer was reported lost by its account', { lastAckAt: 0 });
      await this._lockLostMachine();
      return;
    }
    if (frame.type === 'heartbeat-nack') {
      this._setLink('rejected', frame.reason || 'The portal does not know this computer', { lastAckAt: 0 });
      this.log.warn(`AgentConnectionService: the portal rejected this computer: ${this._link.reason}`);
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
      case 'create-remote-session': {
        const remoteSvc = await this.appServer.getService('RemoteSessionService');
        return remoteSvc.requestSession({
          ...payload,
          agentManagerUrl: payload?.agentManagerUrl || this.agentManagerUrl
        });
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
        const remoteSvc = await this.appServer.getService('RemoteSessionService');
        return remoteSvc.reconnectSession(payload);
      }
      case 'close-remote-session': {
        const remoteSvc = await this.appServer.getService('RemoteSessionService');
        return remoteSvc.closeSession(payload.sessionId);
      }
      case 'execute-job': {
        const executor = await this.appServer.getService('CommandExecutionService');
        return executor.executeJob(payload);
      }
      default:
        throw new Error(`Unknown command: ${cmd}`);
    }
  }

  /** The live remote sessions, for a (re)started AgentManager to adopt (2026-12-04). */
  async _liveRemoteSessions() {
    try {
      const svc = await this.appServer.getService('RemoteSessionService');
      return (await svc?.listActive?.()) || [];
    } catch (err) {
      this.log?.warn?.(`Could not list remote sessions: ${err.message}`);
      return [];
    }
  }

  async _deEnrollMachine() {
    let closedSessions = [];
    try {
      const rdpSvc = await this.appServer.getService('RemoteSessionService');
      const sessions = await rdpSvc.listActive();
      closedSessions = await Promise.all((sessions || []).map(async session => {
        try {
          await rdpSvc.closeSession(session.sessionId, session.port);
          return { sessionId: session.sessionId, ok: true };
        } catch (err) {
          return { sessionId: session.sessionId, ok: false, error: err.message };
        }
      }));
    } catch (err) {
      closedSessions = [{ ok: false, error: err.message }];
    }

    const supernetSvc = await this.appServer.getService('OSSupernet');
    const detachResult = await supernetSvc.detach({ disconnectAgent: false });

    setTimeout(() => this.disconnect({ reconnect: false }), 250);
    return { ok: true, detached: detachResult, closedSessions };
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
        metricsSvc.getStorage().catch(() => null),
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
    } catch {
      return {};
    }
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
        link = { state: 'awaiting-ack', reason: 'The machine agent has not reported an acknowledged link' };
      }
    } catch {
      link = { state: 'down', reason: this._delegated ? 'The machine agent is not connected' : null };
    }
    const up = linkIsUp(link, now);
    if (!up && link.state === 'connected') {
      link = { ...link, state: 'unreachable', reason: 'The portal stopped acknowledging this computer' };
    }
    return { ...link, up };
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
    this._connected = false;
    this._link = { state: 'down', reason: null, lastAckAt: 0 };
    if (this.statusPath) unlink(this.statusPath).catch(() => {});
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      if (!reconnect) ws.removeAllListeners?.('close');
      try { ws.close(); } catch {}
    }
  }

  async destroy() {
    this.disconnect({ reconnect: false });
    await super.destroy();
  }
}
