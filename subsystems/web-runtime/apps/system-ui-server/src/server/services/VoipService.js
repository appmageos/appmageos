import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile } from "child_process";
import crypto from "crypto";
import fs from "node:fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import BaresipControl from "../voip/BaresipControl.js";
import AgentVoiceSession from "../voip/AgentVoiceSession.js";
import VoipDatabase, { TRANSCRIPT_RETENTION_DAYS } from "../voip/VoipDatabase.js";
import { checkAssistantDial, classifyTarget, dialSettings, homeRegion, startOfToday } from "../voip/DialPolicy.js";
import { disclosureLine, personName } from "../voip/CallDisclosure.js";
import { callOutcome, describeOutcome, normalizeReport, parseTranscriptReport } from "../voip/CallOutcome.js";
import { CallPlanRunner } from "../ai/calls/CallPlanRunner.js";
import { SpeechGuard } from "../voip/SpeechGuard.js";
import { normalizePhoneIdentity, regionFromLocale } from "../contacts/PhoneIdentity.js";
import { assertMachineFeature } from "../helpers/machine-policy.js";
import { peerLabel } from "../../client/core/LinkTargets.js";
import { ringtoneEvent } from "../helpers/sound-events.js";
import { SoundSwitches, switchMicrophone } from "../helpers/sound-switches.js";
import { CONNECTIVITY_EVENT, isOffline } from "./PlatformCapabilityService.js";

const execFileAsync = promisify(execFile);
const CALL_STATES = new Set(["NEW", "OUTGOING", "DIALING", "RINGING", "EARLY_MEDIA", "INCOMING", "ESTABLISHED", "HELD", "TRANSFERRING", "ENDING", "ENDED", "FAILED"]);
const REGISTRATION_STATES = new Set(["DISABLED", "STARTING", "REGISTERING", "REGISTERED", "OFFLINE", "RETRYING", "AUTH_REQUIRED", "SERVER_UNREACHABLE", "DNS_ERROR", "TLS_ERROR", "DEGRADED", "PAUSED", "ERROR"]);
// How far a call has got. Events are handled concurrently (contact lookup is awaited), so a slow
// early event (ringing) can finish after a later one (answered): it never moves a call back.
const TRANSCRIPT_REPORT_MS = 15000; // the outcome read from a transcript is waited for this long
const CALL_STATE_RANK = { NEW: 0, INCOMING: 1, OUTGOING: 1, DIALING: 1, RINGING: 2, EARLY_MEDIA: 2, ESTABLISHED: 3, TRANSFERRING: 3, HELD: 3.5, ENDED: 4, FAILED: 4 };
const CALL_EVENT_STATES = {
  CALL_INCOMING: "INCOMING", CALL_OUTGOING: "OUTGOING", CALL_RINGING: "RINGING",
  CALL_PROGRESS: "DIALING", CALL_EARLY: "EARLY_MEDIA", CALL_ESTABLISHED: "ESTABLISHED",
  CALL_TRANSFER: "TRANSFERRING", CALL_CLOSED: "ENDED"
};
function safeText(value) {
  return String(value ?? "").replace(/[\r\n\0]/g, "").trim();
}

function quoteDisplayName(value) {
  return `"${safeText(value).replace(/["\\]/g, "")}"`;
}

function safeAtom(value, field) {
  const atom = safeText(value);
  if (!atom || /[<>;"\\\s]/.test(atom)) throw new Error(`SIP ${field} contains unsupported characters`);
  return atom;
}

function quoteParameter(value) {
  return `"${safeText(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function effectiveSipPort(transport, configuredPort) {
  const port = Number(configuredPort || 0);
  // Repair accounts created by the earlier presets, which paired TLS with
  // the clear-text SIP default port. Explicit non-default ports remain intact.
  if (transport === "tls" && port === 5060) return 5061;
  return port || (transport === "tls" ? 5061 : 5060);
}

// baresip 4.6 (libre sipreg) has no keepalive of its own on a TCP/TLS registration: CRLF
// pings start only with RFC 5626 outbound, and only when the registrar answers
// "Require: outbound" (re/src/sipreg/reg.c start_outbound), which hosted SIP
// providers such as Telnyx do not. Re-registration is then the only traffic on
// the connection. With regint=600 a NAT or middlebox dropped the idle flow
// silently between refreshes (test laptop, 2026-12-09: "mwi: subscription closed:
// Connection timed out", the line RETRYING about every 10 min, calls stuck on
// CALLING), and libre keeps writing to the dead connection until its 900 s idle
// timer closes it, so recovery took about 6 min. Refreshing at most every
// 120 s (sent at 90 %, ~108 s) keeps the flow alive below common NAT idle
// timeouts, the interval RFC 5626 itself uses for stream keepalives.
const STREAM_KEEPALIVE_REGISTRATION_INTERVAL = 120;

function registrationIntervalFor(transport, configured) {
  const interval = Number.isFinite(Number(configured)) && Number(configured) >= 0 ? Math.floor(Number(configured)) : 600;
  if (interval === 0) return 0;
  if (transport === "tcp" || transport === "tls") return Math.min(interval, STREAM_KEEPALIVE_REGISTRATION_INTERVAL);
  return interval;
}

function normalizeUri(target, domain = "") {
  const value = safeText(target);
  if (/^sips?:/i.test(value)) {
    if (value.includes("@") || !domain) return value;
    const match = value.match(/^(sips?:)([^;?]+)(.*)$/i);
    return match ? `${match[1]}${match[2]}@${domain}${match[3]}` : value;
  }
  if (!value) throw new Error("A call target is required");
  // A phone number as people write it ("+1 202 555 0147", "(202) 555-0147"): only its digits and a leading +.
  // Dialled as written, baresip read up to the first space and called "sip:+1" (Phone's contact chip, 2026-12-09).
  if (/^\+?[\d\s().\-]+$/u.test(value) && /\d/u.test(value)) {
    const digits = value.replace(/[\s().\-]/gu, "");
    return `sip:${digits}${domain ? `@${domain}` : ""}`;
  }
  return `sip:${value}${value.includes("@") || !domain ? "" : `@${domain}`}`;
}

function comparableUri(value) {
  return safeText(value).toLowerCase().replace(/;[^@\s>]*/g, "");
}

export default class VoipService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.accounts = new Map();
    this.calls = new Map();
    // Each call has its own microphone switch in the engine. It is off when the person muted that call (`call.muted`)
    // or when the computer's microphone is off. What is shown is the engine's answer for that very call, never the wish.
    this.engineMicrophones = new Map(); // callId -> "on" | "off" | "unknown" (asked, and no answer)
    this._microphoneTurn = Promise.resolve();
    this.switches = new SoundSwitches(appServer, (now, before) => {
      // The computer's microphone switched on again brings the voice back; a held call stays as it was left.
      if (before.microphoneOff && !now.microphoneOff) for (const call of this.calls.values()) if (call.state === "ESTABLISHED") call.muted = false;
      if (!this._activeCalls().length) return;
      this._publishState("switches-changed");
      void this._followMicrophone().catch(error => this.log.warn(`Unable to mute or unmute the call: ${error.message}`));
    });
    this.history = [];
    this.forgottenCalls = new Set(); // deleted from the history while their outcome was still being written
    this.database = config.database || new VoipDatabase();
    this.baresipCallIds = new Map();
    this.agentSessions = new Map();
    this.voicemail = new Map();
    this.control = config.control || new BaresipControl();
    this.userAccounts = null;
    this.contacts = null;
    this.notifications = null;
    this.running = false;
    this.connected = false;
    this.networkOnline = true;
    this.lastError = null;
    this.stateSequence = 0;
    this.stateEpoch = crypto.randomUUID();
    this.foregroundCallId = null;
    this.networkTimer = null;
    this.terminationTimers = new Map();
    this.provisionedAccountIds = new Set();
    this.accountFingerprints = new Map();
    this.provisionedAors = new Map();
    this.accountIdentities = new Map();
    this.runtimeConfigFingerprint = null;
    this.ringtone = null; // { token, sessionId } while a call rings (AudioEngineService.playEvent)
    this.ringtoneEvents = new Map();
    this._reconcilePromise = null;
    this._reconcileQueued = false;
    this.clock = config.clock || (() => new Date());
    this.callLimits = new Map();
    this.outcomeWaiters = new Map(); // callId -> resolve(outcome), for the plan runner
    // The Assistant's approved call plans, one call at a time (Assistant phone calls design §3.3).
    this.callPlans = config.callPlans || new CallPlanRunner({
      voip: { dial: (options) => this.assistantDial(options), waitForOutcome: (callId) => this.waitForOutcome(callId) },
      deliver: (plan, text, meta) => this._deliverPlanReport(plan, text, meta),
      sleep: config.planSleep || null, gapSec: config.planGapSec ?? undefined, log: this.log,
    });
    this.retentionTimer = null;
    this._onAccountsChanged = () => this.scheduleReconcile().catch(error => this.log.error(error.message));
    // The one connectivity signal: re-register only when "can reach the internet" flips.
    this._onNetworkChanged = connectivity => {
      const online = !isOffline(connectivity);
      if (online === this.networkOnline) return;
      this.setNetworkState(online, { connectivity: connectivity?.state || "unknown", reason: connectivity?.reason || null });
    };
  }

  /** Follows the computer's microphone and sound switches; they are read when a call begins. */
  followSwitches() { this.switches.follow(); }

  async initialize() {
    await this.database.init();
    this.followSwitches();
    // Transcripts and outcomes of the Assistant's calls are kept 30 days (design §8.4): swept now
    // and once a day.
    const sweep = () => Promise.resolve(this.database.sweep?.(TRANSCRIPT_RETENTION_DAYS, this.clock())).catch(error => this.log.warn(`Call transcript retention sweep failed: ${error.message}`));
    sweep();
    this.retentionTimer = setInterval(sweep, 86_400_000);
    this.retentionTimer.unref?.();
    this.userAccounts = await this.appServer.getService("UserAccountService");
    const optionalService = async name => {
      try { return (await this.appServer.getService(name)) || null; }
      catch { return null; }
    };
    [this.contacts, this.notifications, this.configService, this.agentService] = await Promise.all([
      optionalService("UnifiedContactsService"),
      optionalService("OSNotificationService"),
      optionalService("OSConfigurationService"),
      optionalService("AIAgentService"),
    ]);
    this.appServer?.io?.on?.("online-accounts-changed", this._onAccountsChanged);
    const localEvents = this.appServer?.getEventManager?.()?.local;
    localEvents?.on?.("online-accounts-changed", this._onAccountsChanged);
    localEvents?.on?.(CONNECTIVITY_EVENT, this._onNetworkChanged);
    optionalService("PlatformCapabilityService").then(platform => platform?.getConnectivity?.()).then(connectivity => {
      if (connectivity) this._onNetworkChanged(connectivity);
    }).catch(() => {});
  }

  // Deferred: the SIP/baresip account reconciliation can take ~20s on a
  // cold start and must not sit on the socket-bind path (nor block the
  // desktop's own hydration RPCs). initialize() above has already opened
  // the DB + resolved dependencies so getUiState/getServiceStatus RPCs
  // work immediately (returning "no accounts yet" until this completes).
  async onServerStart() {
    // scheduleReconcile(), not reconcileAccounts() directly -- this is the
    // service's own single-flight guard (_reconcilePromise). Calling
    // reconcileAccounts() directly bypassed it, and combined with
    // ServiceRegistry retrying a timed-out load by constructing a brand-new
    // instance (the old instance's in-flight reconcileAccounts() keeps
    // running orphaned, never cancelled -- JS promises can't be cancelled),
    // repeated backoff-triggered retries piled up multiple concurrent
    // reconcileAccounts() executions across instances, each doing real
    // synchronous-ish work -- confirmed 2026-09-02 as why the event-loop
    // freeze grew *worse* across retries (25.5s) instead of staying
    // constant. This alone doesn't fix the cross-instance orphaning (a
    // ServiceRegistry-level gap, tracked separately), but it stops this
    // service's own onServerStart from ever running two reconciles at once.
    await this.scheduleReconcile().catch(error => {
      this.lastError = error.message;
      this.log.error(`Initial VoIP reconciliation failed; background retry remains active: ${error.message}`);
    });
  }

  async destroy() {
    if (this.networkTimer) clearTimeout(this.networkTimer);
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    for (const callId of Array.from(this.callLimits.keys())) this._clearCallLimit(callId);
    for (const timer of this.terminationTimers.values()) clearTimeout(timer);
    this.terminationTimers.clear();
    this.appServer?.io?.off?.("online-accounts-changed", this._onAccountsChanged);
    const localEvents = this.appServer?.getEventManager?.()?.local;
    localEvents?.off?.("online-accounts-changed", this._onAccountsChanged);
    localEvents?.off?.(CONNECTIVITY_EVENT, this._onNetworkChanged);
    this.switches.stop();
    this.control.disconnect();
    this._stopRingtone();
    await Promise.all(Array.from(this.agentSessions.values()).map(session => session.close({ restoreHuman: false }).catch(() => {})));
    this.agentSessions.clear();
    await this.database.close();
  }

  _runtimeDir() {
    return path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? os.userInfo().uid}`, "appmage", "voip");
  }

  _enabledAccounts() {
    // Guard: getUiState / getServiceStatus RPCs can arrive before
    // initialize() has resolved UserAccountService (this service is
    // non-boot-critical). Return empty rather than throwing.
    if (!this.userAccounts) return [];
    return this.userAccounts.listAccounts().filter(account => account.providerId === "sip-voip" && account.services?.voip?.enabled !== false && !account.paused);
  }

  /**
   * The ringtone is a system sound event (the account's choice, or the style's
   * phone-incoming-call), played in a loop by AudioEngineService: communication volume, mute,
   * Reduce Sounds (a call still rings) and the theme apply. The focus mode was decided by the
   * caller (silencesCall: people a mode lets through still ring).
   */
  _startRingtone(accountId) {
    const event = this.ringtoneEvents.get(accountId) || this.ringtoneEvents.values().next().value || ringtoneEvent("theme");
    if (this.ringtone) return;
    const ring = { token: crypto.randomUUID(), sessionId: null };
    this.ringtone = ring;
    Promise.resolve(this.appServer?.getService?.("AudioEngineService"))
      .then(audio => audio?.playEvent?.(event, { category: "communication", loop: true, focusChecked: true }))
      .then(result => {
        if (!result?.played) { if (this.ringtone === ring) this.ringtone = null; return; }
        if (this.ringtone === ring) ring.sessionId = result.sessionId;
        else this._stopRingtoneSession(result.sessionId); // the call was answered or ended meanwhile
      })
      .catch(error => { if (this.ringtone === ring) this.ringtone = null; this.log.warn(`Ringtone playback failed: ${error.message}`); });
  }

  _stopRingtone() {
    const ring = this.ringtone;
    this.ringtone = null;
    if (ring?.sessionId) this._stopRingtoneSession(ring.sessionId);
  }

  _stopRingtoneSession(sessionId) {
    Promise.resolve(this.appServer?.getService?.("AudioEngineService"))
      .then(audio => audio?.stopPlay?.({ sessionId }))
      .catch(error => this.log.warn(`Ringtone stop failed: ${error.message}`));
  }

  async _writeRuntimeConfiguration(accounts) {
    const dir = this._runtimeDir();
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);
    this.ringtoneEvents.clear();
    // baresip plays no ring itself (ring_aufile none); its audio_path stays a private directory.
    const ringtoneDir = path.join(dir, "ringtones");
    await fs.mkdir(ringtoneDir, { recursive: true, mode: 0o700 });
    for (const account of accounts) this.ringtoneEvents.set(account.id, ringtoneEvent(safeText(account.config?.ringtone || "theme")));
    const config = [
      "poll_method epoll", "module_path /usr/lib/baresip/modules", "net_af ipv4", "dns_getaddrinfo yes",
      "sip_cafile /etc/ssl/certs/ca-certificates.crt", "sip_capath /etc/ssl/certs", "sip_verify_server yes",
      "call_max_calls 8", "call_hold_other_calls yes",
      "audio_player pipewire", "audio_source pipewire,echo-cancel-source", "audio_alert pipewire",
      `audio_path ${ringtoneDir}`, "ring_aufile none",
      "hangup_aufile none", "menu_message_tone no",
      "audio_srate 48000", "audio_channels 1", "ctrl_dbus_use session",
      "module g711.so", "module g722.so", "module opus.so", "module pipewire.so",
      "module stun.so", "module turn.so", "module ice.so", "module srtp.so", "module dtls_srtp.so",
      "module_app account.so", "module_app menu.so", "module_app mwi.so", "module_app ctrl_dbus.so", "module_app netroam.so"
      ,"module_app appmage_voip.so"
    ].join("\n") + "\n";
    const accountLines = [];
    const renderedAccounts = new Map();
    this.accountIdentities.clear();
    for (const account of accounts) {
      const _t1 = performance.now();
      const credentials = await this.userAccounts.getCredentials(account.id);
      const _ms1 = Math.round(performance.now() - _t1);
      if (_ms1 >= 200) this.log?.warn?.(`VoipService: userAccounts.getCredentials(${account.id}) took ${_ms1}ms`, { ms: _ms1 });
      const server = safeAtom(credentials.server || account.config?.server, "server");
      const username = safeAtom(credentials.username || account.username, "username");
      const callerIdNumber = safeText(account.config?.callerIdNumber || credentials.callerIdNumber);
      if (callerIdNumber && !/^\+[1-9]\d{6,14}$/.test(callerIdNumber)) throw new Error(`SIP account ${account.id} outbound caller ID must use E.164 format`);
      this.accountIdentities.set(account.id, {
        aor: normalizeUri(username, server),
        username: username.toLowerCase(),
        authUsername: username.toLowerCase(),
        outboundAor: callerIdNumber ? normalizeUri(callerIdNumber, server) : null,
        outboundUser: callerIdNumber || username,
        inboundUsers: callerIdNumber ? [callerIdNumber, callerIdNumber.replace(/^\+/, "")] : [username]
      });
      const status = this.accounts.get(account.id);
      if (status) {
        status.aor = this.accountIdentities.get(account.id).aor;
        status.effectiveConfig = this._effectiveAccountConfig(account, credentials);
      }
      const lines = [this._renderAccount(account, credentials)];
      if (callerIdNumber) {
        lines.push(this._renderAccount(account, credentials, { aorUser: callerIdNumber, registrationInterval: 0, transportNeutral: true }));
        const digitsOnlyDid = callerIdNumber.replace(/^\+/, "");
        if (digitsOnlyDid !== callerIdNumber) lines.push(this._renderAccount(account, credentials, { aorUser: digitsOnlyDid, registrationInterval: 0, transportNeutral: true }));
      }
      accountLines.push(...lines);
      renderedAccounts.set(account.id, { lines, aors: [normalizeUri(username, server), ...(callerIdNumber ? [normalizeUri(callerIdNumber, server), normalizeUri(callerIdNumber.replace(/^\+/, ""), server)] : [])] });
    }
    await Promise.all([
      fs.writeFile(path.join(dir, "config"), config, { mode: 0o600 }),
      fs.writeFile(path.join(dir, "accounts"), accountLines.join("\n") + (accountLines.length ? "\n" : ""), { mode: 0o600 }),
      fs.writeFile(path.join(dir, "contacts"), "", { mode: 0o600 })
    ]);
    this.lastWrittenConfigFingerprint = crypto.createHash("sha256").update(config).digest("hex");
    return renderedAccounts;
  }

  _effectiveAccountConfig(account, credentials = {}) {
    const configured = account.config || {};
    return {
      server: safeText(credentials.server || configured.server),
      port: effectiveSipPort(safeText(credentials.transport || configured.transport || "tls").toLowerCase(), credentials.port || configured.port),
      transport: safeText(credentials.transport || configured.transport || "tls").toLowerCase(),
      authUsername: safeText(credentials.authUsername || credentials.username || account.username),
      callerIdNumber: safeText(configured.callerIdNumber || credentials.callerIdNumber),
      callerIdDisplayName: safeText(configured.callerIdDisplayName || credentials.callerIdDisplayName),
      ringtone: safeText(configured.ringtone || "theme"),
      callWaiting: configured.callWaiting !== false,
      ringTimeoutSeconds: Math.max(10, Math.min(120, Number(configured.ringTimeoutSeconds) || 30)),
      voicemailEnabled: Boolean(configured.voicemailEnabled),
      voicemailTarget: safeText(configured.voicemailTarget),
      agentAccess: account.agentAccess?.enabled === true && (account.agentAccess.services || []).includes("voip"),
      agentIncomingPolicy: safeText(configured.agentIncomingPolicy || (configured.agentReceiveCalls ? "agent-auto" : "human"))
    };
  }

  _renderAccount(account, credentials = {}, overrides = {}) {
    const server = safeAtom(credentials.server || account.config?.server, "server");
    const username = safeAtom(credentials.username || account.username, "username");
    const password = safeText(credentials.password);
    if (!server || !username || !password) throw new Error(`SIP account ${account.id} is missing server, username, or password`);
    const requestedTransport = safeText(credentials.transport || account.config?.transport || "tls").toLowerCase();
    const transport = requestedTransport === "auto" ? "tls" : requestedTransport;
    const port = effectiveSipPort(transport, credentials.port || account.config?.port);
    const authUser = safeAtom(credentials.authUsername || username, "authentication username");
    const callerIdNumber = safeText(account.config?.callerIdNumber || credentials.callerIdNumber);
    if (callerIdNumber && !/^\+[1-9]\d{6,14}$/.test(callerIdNumber)) throw new Error(`SIP account ${account.id} outbound caller ID must use E.164 format`);
    const aorUser = safeAtom(overrides.aorUser || username, "SIP address user");
    const displayName = account.config?.callerIdDisplayName || credentials.callerIdDisplayName || credentials.callerId || account.displayName || account.label || username;
    const codecs = safeText(account.config?.codecs || "opus/48000/2,G722/16000/1,PCMA/8000/1,PCMU/8000/1");
    const outboundProxy = safeText(credentials.outboundProxy || account.config?.outboundProxy || "");
    const configuredStunServer = safeText(credentials.stunServer || account.config?.stunServer || "");
    const configuredTurnServer = safeText(credentials.turnServer || account.config?.turnServer || "");
    const requestedNat = safeText(credentials.natTraversal || account.config?.natTraversal || "auto");
    // Telnyx and major SBC providers handle NAT traversal server-side via Symmetric RTP
    // (RFC 3581 / RFC 4961). Client-side STUN dnsdisc triggers IPv6 EAFNOSUPPORT [97] failures.
    const nat = (server.includes("telnyx.com") || requestedNat === "auto") ? "auto" : requestedNat;
    const encryption = safeText(credentials.mediaEncryption || account.config?.mediaEncryption || "auto").replace("dtls-srtp", "dtls_srtp");
    const registrationInterval = overrides.registrationInterval ?? registrationIntervalFor(transport, account.config?.registrationInterval || 600);
    const options = [`auth_user=${authUser}`, `auth_pass=${quoteParameter(password)}`, `regint=${registrationInterval}`, `fbregint=${registrationInterval === 0 ? 0 : Number(account.config?.fallbackRegistrationInterval || 120)}`, `audio_codecs=${codecs}`, `dtmfmode=${safeText(credentials.dtmfMode || account.config?.dtmfMode || "auto")}`];
    if (outboundProxy) options.push(`outbound=${quoteParameter(outboundProxy)}`);
    if (["ice", "stun", "turn"].includes(nat)) options.push(`medianat=${nat}`);
    if (encryption !== "auto" && encryption !== "none") options.push(`mediaenc=${encryption}`);
    const stunServer = nat === "turn" ? (configuredTurnServer || configuredStunServer) : (configuredStunServer || configuredTurnServer);
    if (stunServer && ["stun", "turn"].includes(nat)) {
      const scheme = nat === "turn" ? "turn" : "stun";
      const normalizedStun = /^(stuns?|turns?):/i.test(stunServer) ? stunServer : `${scheme}:${stunServer}`;
      options.push(`stunserver=${quoteParameter(normalizedStun)}`);
    }
    const turnUsername = safeText(credentials.turnUsername || account.config?.turnUsername || "");
    const turnPassword = safeText(credentials.turnPassword || "");
    if (turnUsername) options.push(`stunuser=${quoteParameter(turnUsername)}`);
    if (turnPassword) options.push(`stunpass=${quoteParameter(turnPassword)}`);
    const transportParameter = overrides.transportNeutral ? "" : `;transport=${transport}`;
    return `${quoteDisplayName(displayName)} <sip:${aorUser}@${server}:${port}${transportParameter}>;${options.join(";")}`;
  }

  async _systemctl(action) {
    const uid = process.getuid?.() ?? os.userInfo().uid;
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
    await execFileAsync("systemctl", ["--user", action, "appmage-voip.service"], {
      timeout: 15_000,
      env: childEnvironment({
        XDG_RUNTIME_DIR: runtimeDir,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDir}/bus`
      })
    });
  }

  // 20x150ms (3s) was too tight against a cold boot's many competing services --
  // live-confirmed 2026-08-29 losing the race against baresip's own D-Bus name
  // registration. The 30s periodic reconcile is a real second chance regardless,
  // but there's no reason to make the common case (an ordinary boot) rely on it.
  async _connectControl(retries = 40) {
    if (this.connected) return;
    let lastError;
    for (let attempt = 0; attempt < retries; attempt++) {
      const _t = performance.now();
      try {
        await this.control.connect(event => this._handleBaresipEvent(event), () => {
          this.connected = false;
          this.scheduleReconcile().catch(error => this.log?.warn?.(`VoipService: the session bus was lost; reconnecting failed: ${error.message}`));
        });
        this.connected = true;
        this.lastError = null;
        return;
      } catch (error) {
        const _ms = Math.round(performance.now() - _t);
        if (_ms >= 200) this.log?.warn?.(`VoipService: _connectControl attempt ${attempt} took ${_ms}ms`, { attempt, ms: _ms, error: error?.message });
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
    throw lastError || new Error("baresip D-Bus interface did not become available");
  }

  async reconcileAccounts() {
    const _t = performance.now();
    const _mark = (label) => {
      const ms = Math.round(performance.now() - _t);
      if (ms >= 200) this.log?.warn?.(`VoipService: reconcileAccounts reached '${label}' at +${ms}ms`, { label, ms });
    };
    const allSipAccounts = this.userAccounts.listAccounts().filter(item => item.providerId === "sip-voip");
    const allSipAccountIds = new Set(allSipAccounts.map(item => item.id));
    for (const id of Array.from(this.accounts.keys())) {
      if (!allSipAccountIds.has(id) && this.userAccounts.accountState?.(id) === "removed") {
        this.accounts.delete(id);
        this.voicemail.delete(id);
        this.accountIdentities.delete(id);
      }
    }
    const enabled = this._enabledAccounts();
    const enabledIds = new Set(enabled.map(account => account.id));
    const activeCalls = Array.from(this.calls.values()).filter(call => !["ENDED", "FAILED"].includes(call.state));
    for (const account of allSipAccounts) {
      const state = account.paused || account.services?.voip?.enabled === false ? "PAUSED" : (this.accounts.get(account.id)?.state || "STARTING");
      this.accounts.set(account.id, {
        ...(this.accounts.get(account.id) || {}), accountId: account.id, label: account.label,
        aor: this._accountAor(account), state,
        voicemail: {
          enabled: Boolean(account.config?.voicemailEnabled),
          target: safeText(account.config?.voicemailTarget)
        }
      });
    }
    if (!enabled.length && !activeCalls.length) {
      if (this.running) await this._systemctl("stop").catch(() => {});
      this.running = false;
      this.connected = false;
      this.control.disconnect();
      this.provisionedAccountIds.clear();
      this.accountFingerprints.clear();
      this.provisionedAors.clear();
      this._emit("voip-service-state-changed", { state: "IDLE" });
      return this.getServiceStatus();
    }
    _mark("before-writeRuntimeConfiguration");
    const renderedAccounts = await this._writeRuntimeConfiguration(enabled);
    _mark("after-writeRuntimeConfiguration");
    const configFingerprint = this.lastWrittenConfigFingerprint;
    const desiredFingerprints = new Map(Array.from(renderedAccounts, ([id, rendered]) => [id, crypto.createHash("sha256").update(rendered.lines.join("\n")).digest("hex")]));
    const wasRunning = this.running;
    // `systemctl start` is idempotent and does not restart an active daemon.
    // Issuing it on every reconciliation also recovers if baresip exited
    // cleanly before D-Bus became available, where Restart=on-failure alone
    // intentionally would not respawn it.
    const runtimeConfigChanged = wasRunning && this.runtimeConfigFingerprint && this.runtimeConfigFingerprint !== configFingerprint;
    const adoptExistingDaemon = !wasRunning && !activeCalls.length;
    if ((runtimeConfigChanged || adoptExistingDaemon) && !activeCalls.length) {
      this.control.disconnect();
      this.connected = false;
      await this._systemctl("restart");
    } else {
      await this._systemctl("start");
    }
    _mark("after-systemctl-start-or-restart");
    this.runtimeConfigFingerprint = configFingerprint;
    if (!wasRunning) {
      this.provisionedAccountIds = enabledIds;
      this.accountFingerprints = desiredFingerprints;
      this.provisionedAors = new Map(Array.from(renderedAccounts, ([id, rendered]) => [id, rendered.aors]));
    }
    this.running = true;
    await this._connectControl();
    _mark("after-connectControl");
    for (const account of enabled) {
      const alreadyProvisioned = this.provisionedAccountIds.has(account.id);
      const changed = alreadyProvisioned && this.accountFingerprints.get(account.id) !== desiredFingerprints.get(account.id);
      if (alreadyProvisioned && !changed) continue;
      if (changed && activeCalls.some(call => call.accountId === account.id)) continue;
      if (changed) {
        for (const previousAor of this.provisionedAors.get(account.id) || []) await this.control.invoke(`uadel ${previousAor}`).catch(() => {});
      }
      for (const line of renderedAccounts.get(account.id).lines) await this.control.invoke(`uanew ${line}`);
      this.provisionedAccountIds.add(account.id);
      this.accountFingerprints.set(account.id, desiredFingerprints.get(account.id));
      this.provisionedAors.set(account.id, renderedAccounts.get(account.id).aors);
    }
    for (const accountId of Array.from(this.provisionedAccountIds)) {
      if (enabledIds.has(accountId)) continue;
      const status = this.accounts.get(accountId);
      const accountHasActiveCall = activeCalls.some(call => call.accountId === accountId);
      if (accountHasActiveCall) continue;
      for (const aor of this.provisionedAors.get(accountId) || (status?.aor ? [status.aor] : [])) await this.control.invoke(`uadel ${aor}`).catch(() => {});
      this.provisionedAccountIds.delete(accountId);
      this.accountFingerprints.delete(accountId);
      this.provisionedAors.delete(accountId);
    }
    _mark("before-reconcileRegistrations");
    await this._reconcileRegistrations();
    _mark("after-reconcileRegistrations");
    this._emit("voip-service-state-changed", { state: "RUNNING" });
    return this.getServiceStatus();
  }

  async scheduleReconcile() {
    if (this._reconcilePromise) {
      this._reconcileQueued = true;
      return this._reconcilePromise;
    }
    this._reconcilePromise = this.reconcileAccounts();
    try { return await this._reconcilePromise; }
    finally {
      this._reconcilePromise = null;
      if (this._reconcileQueued) {
        this._reconcileQueued = false;
        queueMicrotask(() => this.scheduleReconcile().catch(() => {}));
      }
    }
  }

  _accountAor(account) {
    const provisioned = this.accountIdentities.get(account.id)?.aor;
    if (provisioned) return provisioned;
    const server = account.config?.server || "";
    const username = account.username || account.config?.username || "";
    return username ? normalizeUri(username, server) : "";
  }

  async _reconcileRegistrations() {
    let response = "";
    try { response = await this.control.invoke("reginfo"); } catch {}
    for (const account of this._enabledAccounts()) {
      const status = this.accounts.get(account.id) || { accountId: account.id };
      const identity = this.accountIdentities.get(account.id);
      const usernames = [identity?.username, identity?.authUsername, safeText(account.username).toLowerCase()].filter(Boolean);
      const registered = usernames.some(username => response.toLowerCase().includes(username)) && /OK|registered|200/i.test(response);
      status.state = registered ? "REGISTERED" : (this.networkOnline ? "REGISTERING" : "OFFLINE");
      status.lastAttemptAt = new Date().toISOString();
      if (registered) status.lastRegisteredAt = status.lastAttemptAt;
      this.accounts.set(account.id, status);
    }
  }

  setNetworkState(online, details = {}) {
    this.networkOnline = Boolean(online);
    if (this.networkTimer) clearTimeout(this.networkTimer);
    if (!this.networkOnline) {
      for (const status of this.accounts.values()) if (status.state !== "PAUSED") status.state = "OFFLINE";
      this._emit("voip-network-recovery-changed", { state: "OFFLINE", ...details });
      return;
    }
    this._emit("voip-network-recovery-changed", { state: "STABILIZING", ...details });
    this.networkTimer = setTimeout(() => this._reconcileRegistrations().catch(() => {}), 3000);
    this.networkTimer.unref?.();
  }

  _findAccountId(aor) {
    const normalized = safeText(aor).replace(/^sips?:/i, "").toLowerCase();
    for (const [accountId, identity] of this.accountIdentities) {
      const candidates = [identity.username, identity.authUsername, identity.outboundUser, ...(identity.inboundUsers || []), identity.aor, identity.outboundAor]
        .filter(Boolean).map(value => safeText(value).replace(/^sips?:/i, "").toLowerCase());
      if (candidates.some(candidate => normalized.includes(candidate))) return accountId;
    }
    return null;
  }

  async _resolveContact(peerUri) {
    if (!this.contacts) return null;
    if (typeof this.contacts.resolvePhoneIdentity === "function") return this.contacts.resolvePhoneIdentity(peerUri);
    const identity = normalizePhoneIdentity(peerUri, regionFromLocale(process.env.LANG));
    const results = await this.contacts.searchContacts({ query: identity.canonical || identity.addressUser, limit: 10 });
    const contact = results.length === 1 ? results[0] : null;
    return { identity, contact, confidence: contact ? "legacy-exact" : "none", ambiguous: results.length > 1 };
  }

  async _handleBaresipEvent({ type, payload }) {
    const data = payload && typeof payload === "object" ? payload : {};
    if (/MWI|MESSAGE_WAITING/i.test(type)) {
      const accountId = this._findAccountId(data.accountaor || data.aor);
      if (!accountId) return;
      const detail = safeText(data.param || data.message || "");
      const countMatch = detail.match(/(?:voice-message\s*:\s*)?(\d+)\s*\/\s*(\d+)/i);
      const status = {
        accountId,
        waiting: /yes|true|waiting/i.test(detail) || Number(countMatch?.[1] || 0) > 0,
        newMessages: Number(countMatch?.[1] || 0),
        oldMessages: Number(countMatch?.[2] || 0),
        updatedAt: new Date().toISOString()
      };
      this.voicemail.set(accountId, status);
      this._emit("voip-voicemail-changed", status);
      return;
    }
    if (type.startsWith("REGISTER_")) {
      const accountId = this._findAccountId(data.accountaor);
      if (!accountId) return;
      const state = type === "REGISTER_OK" ? "REGISTERED" : (/401|403|auth/i.test(data.param || "") ? "AUTH_REQUIRED" : "RETRYING");
      const status = { ...(this.accounts.get(accountId) || {}), accountId, state, reason: safeText(data.param) || null, lastAttemptAt: new Date().toISOString() };
      if (state === "REGISTERED") status.lastRegisteredAt = status.lastAttemptAt;
      this.accounts.set(accountId, status);
      this._emit("voip-registration-changed", { accountId, state });
      return;
    }
    const transferFailed = type === "TRANSFER_FAILED"; // the engine names this one without "CALL_"
    if (!type.startsWith("CALL_") && !transferFailed) return;
    const baresipId = safeText(data.id);
    const terminalEvent = type === "CALL_CLOSED";
    // Baresip can emit a preliminary incoming offer without its stable call ID.
    // Wait for the identified event so one native leg maps to one canonical call.
    if (!baresipId && !terminalEvent) return;
    let callId = this.baresipCallIds.get(baresipId);
    if (!callId && (data.direction !== "incoming" || terminalEvent)) {
      const peer = comparableUri(data.peeruri);
      const candidates = Array.from(this.calls.values()).filter(call => !["ENDED", "FAILED"].includes(call.state)
        && (!peer || comparableUri(call.peerUri) === peer));
      const match = terminalEvent
        ? (candidates.length === 1 ? candidates[0] : candidates.find(call => call.accountId === this._findAccountId(data.accountaor)))
        : candidates.find(call => call.state === "DIALING");
      if (match) callId = match.callId;
    }
    // A terminal event that cannot be attributed must not manufacture a new
    // ended call while leaving the real active leg stuck in every UI.
    if (terminalEvent && !callId) return;
    if (!callId) {
      callId = crypto.randomUUID();
    }
    if (baresipId) this.baresipCallIds.set(baresipId, callId);
    const existing = this.calls.get(callId) || { callId, baresipCallId: baresipId, createdAt: new Date().toISOString(), muted: false, held: false, mediaOwner: "human" };
    let told = CALL_EVENT_STATES[type];
    // The other number was not reached: the call is still ours, as it was before.
    if (transferFailed && existing.state === "TRANSFERRING") told = existing.held ? "HELD" : "ESTABLISHED";
    // Terminal signaling is latency-sensitive and the call already carries
    // the identity resolved when it was created. Never hold UI teardown behind
    // Contacts/database work after the far end has closed the native leg.
    const resolution = (terminalEvent || existing.contactId) ? null : await this._resolveContact(data.peeruri).catch(() => null);
    const contact = resolution?.contact || null;
    // What happened to the call while the lookup ran (found on the loopback simulator, 2026-12-12:
    // a ringing event finishing after the answer erased establishedAt, so a 90 s conversation was
    // reported as "no answer").
    const latest = this.calls.get(callId);
    if (latest && latest !== existing) Object.assign(existing, latest);
    // An event that says nothing about the state leaves the one the call has now, e.g. "on hold" since the lookup began.
    let state = told || existing.state || "NEW";
    if (latest && !transferFailed && (CALL_STATE_RANK[latest.state] ?? 0) > (CALL_STATE_RANK[state] ?? 0)) state = latest.state;
    const call = {
      // A close event may not say the direction: it never turns an incoming call into an outgoing one.
      ...existing, state, direction: data.direction ? (data.direction === "incoming" ? "incoming" : "outgoing") : existing.direction || "outgoing",
      accountId: existing.accountId || this._findAccountId(data.accountaor), peerUri: safeText(data.peeruri),
      displayName: contact?.displayName || existing.displayName || safeText(data.peeruri), contactId: contact?.id || existing.contactId || null,
      avatarUrl: contact?.avatarUrl || contact?.photoUrl || existing.avatarUrl || null,
      normalizedPeer: resolution?.identity?.canonical || existing.normalizedPeer || null,
      identityMatch: resolution?.confidence || existing.identityMatch || "none",
      updatedAt: new Date().toISOString(), reason: safeText(data.param) || existing.reason || null
    };
    if (state === "ESTABLISHED" && !call.establishedAt) call.establishedAt = call.updatedAt;
    this.calls.set(callId, call);
    if (!existing.state) this._emit("voip-call-added", { callId });
    else this._emit("voip-call-updated", { callId });
    if (state === "INCOMING") {
      // Explicit, per-account opt-in (Settings > Phone, or the quick toggle in the
      // agent panel) -- an account with this off behaves exactly as before (rings
      // for the human). Separate from and in addition to the outbound "agentAccess"
      // gate: a user may want the agent dialing out but never auto-answering, or
      // vice versa.
      const accountConfig = this._accountConfig(call.accountId);
      const incomingPolicy = safeText(accountConfig?.agentIncomingPolicy || (accountConfig?.agentReceiveCalls === true ? "agent-auto" : "human"));
      const activeOtherCall = this._activeCalls().find(activeCall => activeCall.callId !== call.callId && activeCall.state !== "INCOMING");
      if (activeOtherCall && accountConfig?.callWaiting === false) {
        call.disposition = "busy";
        await this.reject(call.callId);
        return;
      }
      if (incomingPolicy === "agent-auto") {
        call.mediaOwner = "agent";
        call.requestedAgentId = "default";
        // No caller ever declares an intent for an inbound call -- this per-account
        // free-text field is the starting point until something smarter (e.g.
        // caller-ID-based routing) is worth building. See PhoneSettingsPanel.
        call.intent = safeText(accountConfig.agentIncomingInstructions) || "Answer this call, find out why the caller is calling, and take a message if you can't resolve it yourself.";
        call.transcript = [];
        this.calls.set(callId, call);
        await this.notifications?.addNotification({
          id: `voip:${call.callId}`, category: "incoming-call", urgency: "normal", persistent: false,
          title: `Agent answering call from ${peerLabel(call.displayName || call.peerUri)}`, text: peerLabel(call.peerUri),
          appName: "Dialer", appId: "org.appmage.Phone",
        }).catch(() => {});
        this.answer(callId).catch(error => this.log.warn(`Agent auto-answer failed for ${callId}: ${error.message}`));
      } else {
        // The focus mode on now decides, so people it lets through still ring.
        const dnd = typeof this.notifications?.silencesCall === "function"
          ? Boolean(this.notifications.silencesCall({ name: call.displayName || "", address: call.peerUri || "", phone: call.peerUri || "" }))
          : Boolean(this.notifications?.isDndEnabled?.());
        if (!dnd) this._startRingtone(call.accountId);
        await this._notifyIncoming(call, { silent: dnd });
        if (incomingPolicy === "agent-if-unanswered") {
          const timeout = Math.max(10, Math.min(120, Number(accountConfig?.ringTimeoutSeconds) || 30)) * 1000;
          const timer = setTimeout(() => {
            this.terminationTimers.delete(`agent-answer:${call.callId}`);
            if (call.state !== "INCOMING") return;
            call.mediaOwner = "agent";
            call.requestedAgentId = "default";
            call.intent = safeText(accountConfig?.agentIncomingInstructions) || "Answer this call, find out why the caller is calling, and take a message if needed.";
            call.transcript = [];
            this.calls.set(call.callId, call);
            this.answer(call.callId).catch(error => this.log.warn(`Delayed agent answer failed for ${call.callId}: ${error.message}`));
          }, timeout);
          timer.unref?.();
          this.terminationTimers.set(`agent-answer:${call.callId}`, timer);
        }
      }
    }
    if (["INCOMING", "RINGING", "ESTABLISHED"].includes(state)) {
      Promise.resolve(this.appServer?.getService?.("AudioEngineService"))
        .then(ae => ae?.duckMedia?.("phone-call", 0.15))
        .catch(() => {});
    }
    if (["ESTABLISHED", "ENDED", "FAILED"].includes(state)) this._stopRingtone();
    if (type === "CALL_ESTABLISHED") {
      this.switches.read().then(() => this._followMicrophone()).catch(error => this.log.warn(`Unable to mute the call: ${error.message}`));
    }
    // Only the answer itself attaches the agent: a late event kept at ESTABLISHED (above) must not
    // start a second session (2026-12-12: three engines spoke the disclosure on one call).
    if (type === "CALL_ESTABLISHED" && call.mediaOwner === "agent" && !this.agentSessions.has(callId)) {
      this.attachAgent(callId, { agentId: call.requestedAgentId || "default", mode: "agent" }).catch(error => this.log.warn(`Unable to attach agent to ${callId}: ${error.message}`));
    }
    if (state === "ENDED") this._finishCall(call);
  }

  async _notifyIncoming(call, { silent = false } = {}) {
    this._emit("voip-incoming-call", { callId: call.callId });
    const policy = this._accountConfig(call.accountId)?.agentIncomingPolicy;
    const actions = [{ id: "answer", label: "Answer", rpc: "VoipRpc.answer", params: { callId: call.callId } }];
    if (policy === "manual-agent") actions.push({ id: "agent-answer", label: "Let agent answer", rpc: "VoipRpc.answerWithAgent", params: { callId: call.callId } });
    actions.push({ id: "reject", label: "Decline", rpc: "VoipRpc.reject", params: { callId: call.callId } });
    await this.notifications?.addNotification({
      id: `voip:${call.callId}`, category: "incoming-call", urgency: silent ? "normal" : "critical", persistent: true,
      title: `Incoming call from ${peerLabel(call.displayName || call.peerUri)}`, text: peerLabel(call.peerUri),
      appName: "Dialer", appId: "org.appmage.Phone",
      actions
    });
  }

  _finishCall(call) {
    if (call.endedAt) return;
    const terminationTimer = this.terminationTimers.get(call.callId);
    if (terminationTimer) clearTimeout(terminationTimer);
    this.terminationTimers.delete(call.callId);
    const agentAnswerTimer = this.terminationTimers.get(`agent-answer:${call.callId}`);
    if (agentAnswerTimer) clearTimeout(agentAnswerTimer);
    this.terminationTimers.delete(`agent-answer:${call.callId}`);
    call.endedAt = call.updatedAt;
    this.engineMicrophones.delete(call.callId);
    call.duration = call.establishedAt ? Math.max(0, Math.round((Date.parse(call.endedAt) - Date.parse(call.establishedAt)) / 1000)) : 0;
    if (call.direction === "incoming" && !call.establishedAt && !call.disposition) call.disposition = "missed";
    this.history.unshift({ ...call });
    this.history = this.history.slice(0, 1000);
    Promise.resolve(this.database.saveCall(call)).catch(error => this.log.error(`Failed to persist call ${call.callId}: ${error.message}`));
    if (!this._activeCalls().length) {
      Promise.resolve(this.appServer?.getService?.("AudioEngineService"))
        .then(ae => ae?.unduckMedia?.("phone-call"))
        .catch(() => {});
    }
    Promise.resolve(this.appServer?.getService?.("AudioFocusService"))
      .then(audioFocus => audioFocus?.release?.(call.callId, "PHONE"))
      .catch(() => {});
    this._emit("voip-call-ended", { callId: call.callId });
    const agentSession = this.agentSessions.get(call.callId);
    this._noteAssistantTime(call);
    this._clearCallLimit(call.callId);
    if (agentSession) agentSession.close({ restoreHuman: false }).catch(() => {});
    this.agentSessions.delete(call.callId);
    for (const id of [`voip-handoff:${call.callId}`, `voip-consult:${call.callId}`]) this.notifications?.dismissNotification?.(id);
    if (call.assistantInvolved) this._recordAssistantCall(call);
    this.notifications?.dismissNotification?.(`voip:${call.callId}`);
    if (call.disposition === "missed") {
      this.notifications?.addNotification?.({
        id: `voip-missed:${call.callId}`, category: "missed-call", urgency: "normal", persistent: true,
        title: `Missed call from ${peerLabel(call.displayName || call.peerUri)}`, text: peerLabel(call.peerUri),
        appName: "Dialer", appId: "org.appmage.Phone", icon: "bi-telephone-x-fill",
        actions: [{ id: "call-back", label: "Call back", rpc: "VoipRpc.dial", params: { target: call.peerUri, accountId: call.accountId } }]
      }).catch?.(() => {});
    }
  }

  _activeCalls() { return this.listCalls().filter(call => !["ENDED", "FAILED"].includes(call.state)); }
  getUiState() {
    const calls = this._activeCalls();
    if (!calls.some(call => call.callId === this.foregroundCallId)) {
      this.foregroundCallId = calls.find(call => call.state === "INCOMING")?.callId
        || calls.find(call => call.state !== "HELD")?.callId
        || calls[0]?.callId
        || null;
    }
    return {
      sequence: this.stateSequence,
      epoch: this.stateEpoch,
      voicemail: this.getVoicemailStatus(),
      foregroundCallId: this.foregroundCallId,
      calls,
      accounts: this.listAccounts(),
      service: this.getServiceStatus(),
      capabilities: {
        multipleCalls: true, callWaiting: true, hold: true, swap: true,
        dtmf: true, blindTransfer: true, attendedTransfer: false,
        conference: false, audioRouting: true, agentMedia: true
      }
    };
  }
  _publishState(reason, callId = null) {
    this.stateSequence += 1;
    this.appServer?.io?.emit("voip-state-changed", { ...this.getUiState(), reason, callId });
  }
  _emit(name, payload) {
    // events: voip-agent-progress, voip-agent-state-changed, voip-call-added, voip-call-ended, voip-call-updated, voip-incoming-call, voip-network-recovery-changed, voip-registration-changed, voip-service-state-changed, voip-voicemail-changed
    this.appServer?.io?.emit(name, payload);
    if (name !== "voip-state-changed") this._publishState(name, payload?.callId || null);
  }
  getServiceStatus() {
    const enabledAccountCount = this._enabledAccounts().length;
    const state = !enabledAccountCount && !this.running ? "STOPPED" : (this.running ? (this.connected ? "RUNNING" : "DEGRADED") : "STARTING");
    return { state, running: this.running, controlConnected: this.connected, enabledAccountCount, activeCallCount: this.listCalls().filter(c => !["ENDED", "FAILED"].includes(c.state)).length, networkOnline: this.networkOnline, lastError: this.lastError };
  }
  listAccounts() { return Array.from(this.accounts.values()).map(status => ({ ...status, state: REGISTRATION_STATES.has(status.state) ? status.state : "ERROR" })); }
  // listAccounts() above returns the registration-status cache (accountId/label/aor/
  // state/voicemail only, refreshed by reconcileAccounts) -- it never carries `config`,
  // so agentAccess/agentReceiveCalls checks must go through the live account records
  // (_enabledAccounts/userAccounts.listAccounts) instead, or they silently see nothing.
  listAgentEligibleAccounts() { return this._enabledAccounts().filter(account => account.agentAccess?.enabled === true && (account.agentAccess.services || []).includes("voip")); }
  _accountConfig(accountId) { return this.userAccounts.listAccounts().find(account => account.id === accountId)?.config || null; }
  getAccountStatus(accountId) { return this.accounts.get(accountId) || null; }
  listCalls() { return Array.from(this.calls.values(), call => this._told(call)); }
  getCall(callId) { const call = this.calls.get(callId); return call ? this._told(call) : null; }
  /** A call as others see it, alone or in the list. `muted` is what the engine last answered for this call. */
  _told(call) {
    const live = call.state === "ESTABLISHED", microphone = this.engineMicrophones.get(call.callId);
    return { ...call, state: CALL_STATES.has(call.state) ? call.state : "FAILED", muted: live && microphone === "off", microphoneUnknown: live && microphone === "unknown", soundOff: this.switches.soundOff };
  }
  async getHistory({ limit = 100, offset = 0, search = "", missed = false } = {}) { return this.database.history({ limit, offset, search, missed }); }
  async clearHistory() {
    for (const call of this.calls.values()) if (call.endedAt) this.forgottenCalls.add(call.callId);
    await this.database.clear();
    this.history = [];
    this._publishState("history-changed");
    return { success: true };
  }
  async deleteCall(callId) {
    const call = this.calls.get(callId);
    if (call && !call.endedAt) throw Object.assign(new Error("The call is still going on"), { code: "CALL_ACTIVE" });
    if (!await this.database.deleteCall(callId)) throw Object.assign(new Error(`Call not found: ${callId}`), { code: "TARGET_NOT_FOUND" });
    this.forgottenCalls.add(callId);
    this.history = this.history.filter(item => item.callId !== callId);
    this._publishState("history-changed");
    return { success: true, callId };
  }
  getVoicemailStatus() { return Array.from(this.voicemail.values()); }

  _requireCall(callId) { const call = this.calls.get(callId); if (!call) throw new Error(`Call not found: ${callId}`); return call; }
  _requireAccount(accountId) {
    const enabled = this._enabledAccounts();
    const account = accountId ? enabled.find(item => item.id === accountId) : enabled[0];
    if (!account) throw new Error(accountId ? `Enabled SIP account not found: ${accountId}` : "No enabled SIP account is available");
    return account;
  }
  async _assertAgentAccess(account, agentId) {
    if (!account?.id) throw new Error("Agent calls require an explicit SIP account");
    const credentials = await this.userAccounts.getCredentials(account.id);
    const allowed = account.agentAccess?.enabled === true && (account.agentAccess.services || []).includes("voip");
    if (!allowed) throw new Error(`SIP account ${account.id} does not allow AI agent access`);
    const configuredAgent = safeText(account.config?.defaultAgentId || credentials.defaultAgentId);
    if (configuredAgent && configuredAgent !== safeText(agentId)) throw new Error(`SIP account ${account.id} is restricted to agent ${configuredAgent}`);
    return { incomingPolicy: safeText(account.config?.agentIncomingPolicy || credentials.agentIncomingPolicy || "human"), defaultAgentId: configuredAgent || null };
  }
  async dial({ target, accountId, mediaOwner = "human", agentId = null, intent = null, initiatorThreadId = null, brief = null, planId = null }) {
    await assertMachineFeature(["voip", "calls"]);
    if (mediaOwner === "agent" && !accountId) throw new Error("Agent calls require an explicit SIP account ID");
    // One Assistant call at a time in v0.3 (maxConcurrentAssistantCalls = 1, design §3.3).
    if (mediaOwner === "agent" && this._activeCalls().some((c) => c.mediaOwner !== "human" && c.direction === "outgoing")) throw Object.assign(new Error("The Assistant is already on a call; calls run one after another."), { code: "ASSISTANT_BUSY" });
    const account = this._requireAccount(accountId);
    if (mediaOwner === "agent") await this._assertAgentAccess(account, agentId);
    const credentials = await this.userAccounts.getCredentials(account.id);
    // The Assistant never dials emergency, premium or (unless the line allows it) international
    // numbers, never outside the callee's calling hours, and never past its minute caps (design
    // §8.2). The person's own calls are not limited here.
    const policy = mediaOwner === "agent" ? await this._checkAssistantDial(account, credentials, target) : null;
    if (policy && !policy.allowed) throw Object.assign(new Error(policy.reason), { code: policy.code });
    const server = safeAtom(credentials.server || account.config?.server, "server");
    const uri = normalizeUri(target, server); const callId = crypto.randomUUID();
    const resolution = await this._resolveContact(uri).catch(() => null);
    const contact = resolution?.contact || null;
    this.calls.set(callId, { callId, baresipCallId: null, state: "DIALING", direction: "outgoing", accountId: account.id, peerUri: uri,
      displayName: contact?.displayName || uri, contactId: contact?.id || null, avatarUrl: contact?.avatarUrl || contact?.photoUrl || null,
      normalizedPeer: resolution?.identity?.canonical || null, identityMatch: resolution?.confidence || "none",
      mediaOwner, requestedAgentId: agentId, intent: brief?.objective || intent, brief, planId, initiatorThreadId, transcript: [], muted: false,
      ...(policy ? { assistantInvolved: true, limitSeconds: brief ? Math.min(policy.limitSeconds, brief.maxDurationSec) : policy.limitSeconds, normalizedTarget: policy.target?.e164 || null, handoffs: [] } : {}), held: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    this._emit("voip-call-added", { callId });
    Promise.resolve(this.appServer?.getService?.("AudioFocusService"))
      .then(af => af?.acquire?.(callId, "PHONE", { mediaOwner, target: uri }))
      .catch(() => {});
    try {
      const cuser = safeAtom(account.config?.callerIdNumber || credentials.callerIdNumber || credentials.username || account.username, "outbound identity");
      const transport = safeText(credentials.transport || account.config?.transport || "tls").toLowerCase();
      const dialUri = /;transport=/i.test(uri) || transport === "auto" ? uri : `${uri};transport=${transport}`;
      const response = safeText(await this.control.invoke(`dialdir ${dialUri} audio=sendrecv video=inactive cuser=${cuser}`));
      const nativeId = response.match(/call\s+id\s*:\s*([^\s]+)/i)?.[1];
      if (!nativeId || /invalid argument|error processing command|command failed/i.test(response)) {
        throw new Error(response || "Baresip did not return a call ID");
      }
      const call = this.calls.get(callId);
      call.baresipCallId = nativeId;
      call.updatedAt = new Date().toISOString();
      this.baresipCallIds.set(nativeId, callId);
    }
    catch (error) { const call = this.calls.get(callId); call.state = "FAILED"; call.reason = error.message; call.updatedAt = new Date().toISOString(); this._finishCall(call); throw error; }
    return { success: true, callId, target: uri, accountId: account.id, mediaOwner };
  }
  async setForegroundCall(callId) { this._requireCall(callId); this.foregroundCallId = callId; this._publishState("foreground-changed", callId); return { success: true, callId }; }
  _commandFailed(response) { return /command not found|not found|invalid argument|error processing|command failed|no active call/i.test(safeText(response)); }
  async _invokeCallCommand(call, targetedCommand, fallbackCommand) {
    let response;
    try { response = await this.control.invoke(`${targetedCommand} ${call.baresipCallId}`); }
    catch (error) {
      response = error.message;
    }
    if (!this._commandFailed(response)) return response;
    const fallback = await this.control.invoke(fallbackCommand);
    if (this._commandFailed(fallback)) throw new Error(safeText(fallback) || `Baresip rejected ${targetedCommand}`);
    return fallback;
  }
  async answer(callId) {
    const call = this._requireCall(callId);
    this._stopRingtone();
    Promise.resolve(this.appServer?.getService?.("AudioFocusService"))
      .then(af => af?.acquire?.(callId, "PHONE", { mediaOwner: call.mediaOwner }))
      .catch(() => {});
    await this._invokeCallCommand(call, "appmage_answer", "a");
    this.notifications?.dismissNotification?.(`voip:${callId}`);
    this.foregroundCallId = callId;
    this._publishState("answer-requested", callId);
    return { success: true, callId };
  }
  async answerWithAgent(callId, agentId = "default") {
    const call = this._requireCall(callId);
    await this._assertAgentAccess(this._requireAccount(call.accountId), agentId);
    const config = this._accountConfig(call.accountId) || {};
    call.mediaOwner = "agent"; call.requestedAgentId = agentId;
    call.intent = safeText(config.agentIncomingInstructions) || "Answer this call, find out why the caller is calling, and take a message if needed.";
    call.transcript = [];
    return this.answer(callId);
  }
  _completeLocalTermination(before, reason) {
    const call = this.calls.get(before.callId) || before; // an event may have written it anew
    // A successful targeted hangup response means the native engine accepted
    // the command. Reflect that accepted transition immediately; some Baresip
    // paths do not subsequently emit CALL_CLOSED. A late close event remains
    // harmless because _finishCall() is idempotent.
    call.state = "ENDED";
    call.reason = reason;
    call.updatedAt = new Date().toISOString();
    this._finishCall(call);
  }
  async reject(callId) { const call = this._requireCall(callId); this._stopRingtone(); call.disposition ||= "rejected"; await this._invokeCallCommand(call, "appmage_hangup", "b"); this.notifications?.dismissNotification?.(`voip:${callId}`); this._completeLocalTermination(call, call.disposition === "busy" ? "busy locally" : "declined locally"); return { success: true, callId }; }
  async hangup(callId) { const call = this._requireCall(callId); this._stopRingtone(); await this._invokeCallCommand(call, "appmage_hangup", "b"); this._completeLocalTermination(call, "ended locally"); return { success: true, callId }; }
  /** After the engine did it: an event may have written the call's record anew meanwhile, so the one there now is changed. */
  _changeCall(callId, change) {
    const call = this._requireCall(callId);
    if (call.endedAt) throw new Error("The call is over");
    Object.assign(call, change);
  }
  async hold(callId) { const call = this._requireCall(callId); await this.control.invoke(`appmage_hold ${call.baresipCallId}`).catch(() => this.control.invoke("hold")); this._changeCall(callId, { held: true, state: "HELD" }); this._publishState("held", callId); return { success: true, callId }; }
  async resume(callId) { const call = this._requireCall(callId); await this.control.invoke(`appmage_resume ${call.baresipCallId}`).catch(() => this.control.invoke("resume")); this._changeCall(callId, { held: false, state: "ESTABLISHED" }); this.foregroundCallId = callId; this._publishState("resumed", callId); void this._followMicrophone().catch(error => this.log.warn(`Unable to mute the call: ${error.message}`)); return { success: true, callId }; }
  async setMuted(callId, muted) {
    const call = this._requireCall(callId);
    // A held call sends no microphone sound; what was set for it stays and counts again once it is resumed.
    if (call.state !== "ESTABLISHED") throw new Error("Only the connected call's microphone can be muted");
    const before = call.muted === true;
    // Unmute with the computer's microphone off switches that on too, else the call would stay silent.
    if (!muted && this.switches.microphoneOff) await switchMicrophone(this.appServer, true);
    // The record may be written anew while something is awaited: always the one there now.
    this._requireCall(callId).muted = Boolean(muted);
    try { await this._followMicrophone(callId); }
    catch (error) {
      const now = this.calls.get(callId);
      if (now) now.muted = before;
      this._publishState("muted-changed", callId);
      throw error;
    }
    this._publishState("muted-changed", callId);
    return { success: true, callId, muted: this._told(this._requireCall(callId)).muted };
  }

  /** Makes the engine's switch of each connected or held call (or of this one) what it should be, one change after
   *  the other. By call and by value, never the engine's own "mute": that one acts on whichever call it has selected. */
  _followMicrophone(callId = null) {
    const turn = this._microphoneTurn.then(async () => {
      let failed = null, asked = false;
      for (const id of callId ? [callId] : [...this.calls.keys()]) {
        const call = this.calls.get(id);
        if (!["ESTABLISHED", "HELD"].includes(call?.state)) continue;
        const wanted = call.muted === true || this.switches.microphoneOff ? "off" : "on";
        const known = this.engineMicrophones.get(id) || "on";
        if (known === wanted) continue;
        asked = true;
        const answer = await this.control.invoke(`appmage_mute ${call.baresipCallId} ${wanted === "off" ? "on" : "off"}`).catch(error => error.message);
        const now = /^\s*microphone (on|off)\s*$/u.exec(String(answer))?.[1] || "unknown";
        if (!this.calls.get(id)?.endedAt) this.engineMicrophones.set(id, now);
        if (now !== wanted) failed = new Error("The microphone could not be changed");
      }
      if (asked) this._publishState("microphone-changed", callId);
      if (failed) throw failed;
    });
    this._microphoneTurn = turn.catch(() => {});
    return turn;
  }
  async holdAndAnswer(activeCallId, incomingCallId) { await this.hold(activeCallId); try { return await this.answer(incomingCallId); } catch (error) { await this.resume(activeCallId).catch(() => {}); throw error; } }
  async endAndAnswer(activeCallId, incomingCallId) { await this.hangup(activeCallId); return this.answer(incomingCallId); }
  async swapCalls(foregroundCallId, heldCallId) { await this.hold(foregroundCallId); try { return await this.resume(heldCallId); } catch (error) { await this.resume(foregroundCallId).catch(() => {}); throw error; } }
  async sendDtmf(callId, digits) { const call = this._requireCall(callId); for (const digit of safeText(digits)) await this.control.invoke(`appmage_dtmf ${call.baresipCallId} ${digit}`).catch(() => this.control.invoke(digit)); return { success: true, callId }; }
  /** An extension or a number alone is one at the call's own server, as when dialling: without it nobody could be reached. */
  async transfer(callId, target) { const call = this._requireCall(callId); const account = this._requireAccount(call.accountId); const { server } = await this.userAccounts.getCredentials(account.id); const uri = normalizeUri(target, safeAtom(server || account.config?.server, "server")); await this.control.invoke(`appmage_transfer ${call.baresipCallId} ${uri}`).catch(() => this.control.invoke(`transfer ${uri}`)); this._changeCall(callId, { state: "TRANSFERRING" }); return { success: true, callId, target: uri }; }
  async retryRegistration(accountId) { this._requireAccount(accountId); await this.control.invoke("reginfo"); await this._reconcileRegistrations(); return this.getAccountStatus(accountId); }
  async testAccount(accountId) {
    this._requireAccount(accountId);
    const transport = await this.userAccounts.testConnection(accountId);
    if (transport?.healthy === false) return { ...transport, registrationSuccessful: false };
    await this.scheduleReconcile();
    const started = Date.now();
    let status = this.getAccountStatus(accountId);
    while (Date.now() - started < 8000 && !["REGISTERED", "AUTH_REQUIRED", "TLS_ERROR", "DNS_ERROR", "SERVER_UNREACHABLE", "ERROR"].includes(status?.state)) {
      await new Promise(resolve => setTimeout(resolve, 250));
      await this._reconcileRegistrations();
      status = this.getAccountStatus(accountId);
    }
    return {
      ...transport,
      registrationSuccessful: status?.state === "REGISTERED",
      registrationState: status?.state || "ERROR",
      registrarRespondedInMs: Date.now() - started,
      tlsVerified: String((await this.userAccounts.getCredentials(accountId)).transport || "tls").toLowerCase() === "tls" ? transport?.healthy !== false : null,
      reason: status?.reason || transport?.message || null
    };
  }
  async getAudioRoutes() {
    const state = await this.configService?.getAudioState?.();
    return { inputs: state?.sources || [], outputs: state?.sinks || [], defaultInputId: state?.defaultSourceId ?? null, defaultOutputId: state?.defaultSinkId ?? null, role: "Communication" };
  }
  async setInputDevice(deviceId) { const current = await this.configService.getSettings("audio"); await this.configService.saveSettings("audio", { ...current, defaultSourceId: Number(deviceId) }); return this.getAudioRoutes(); }
  async setOutputDevice(deviceId) { const current = await this.configService.getSettings("audio"); await this.configService.saveSettings("audio", { ...current, defaultSinkId: Number(deviceId) }); return this.getAudioRoutes(); }
  async attachAgent(callId, { agentId = "default", mode = "agent" } = {}) {
    const call = this._requireCall(callId);
    const account = this._requireAccount(call.accountId);
    await this._assertAgentAccess(account, agentId);
    if (!this.agentService) throw new Error("AI agent voice service is unavailable");
    if (this.agentSessions.has(callId)) return this.getAgentMediaState(callId);
    // One session per call even when two attaches race past the check above (the disclosure
    // lookup below is awaited before the session is registered).
    this._attaching ||= new Map();
    if (this._attaching.has(callId)) return this._attaching.get(callId);
    const attaching = this._attachAgentNow(call, { agentId, mode });
    this._attaching.set(callId, attaching);
    try { return await attaching; } finally { this._attaching.delete(callId); }
  }

  async _attachAgentNow(call, { agentId, mode }) {
    const callId = call.callId;
    const assist = mode === "assist";
    // How the Assistant comes on the line decides its opening line: it placed the call, it
    // answered it, or the person handed it a call already under way.
    const entry = call.mediaOwner === "agent" && !call.agentAttachedBefore ? (call.direction === "outgoing" ? "outgoing" : "incoming") : "takeover";
    const disclosure = assist ? null : await this._disclosureFor(call, entry).catch(() => null);
    const session = new AgentVoiceSession({ appServer: this.appServer, call, runtimeDir: this._runtimeDir(), agentService: this.agentService, control: this.control, agentId, log: this.log, disclosure,
      speechGuard: SpeechGuard.forBrief(call.brief),
      onSpeechBlocked: (kinds) => this.noteSpeechBlocked(callId, kinds),
      onEnd: (status, summary) => this.endWithOutcome(callId, status, summary),
      labelAnswer: (words) => this.agentService?.labelCallAnswer?.(words),
      onProgress: (text) => { this._emit("voip-agent-progress", { callId, text }); this._callMailbox(callId, "progress", text); },
    });
    this.agentSessions.set(callId, session);
    call.mediaOwner = assist ? "assist" : "agent";
    call.agentSessionId = session.threadId;
    call.assistantInvolved = true;
    call.agentAttachedBefore = true;
    call.agentAttachedAt = Date.now();
    call.handoffs ||= [];
    if (entry === "takeover") call.handoffs.push({ at: new Date().toISOString(), from: "person", to: "assistant" });
    this._setFocusOwner(callId, call.mediaOwner);
    if (!assist) this._armCallLimit(call);
    this._emit("voip-agent-state-changed", { callId, state: "ATTACHED" });
    // A call agent attached from a SIP event (an answered outgoing call) runs outside any request:
    // it runs as the session's user, or its first model turn finds no user (found on the loopback
    // simulator, 2026-12-12: "Authenticated OS user context is required").
    const asOwner = (fn) => (typeof this.agentService?._runAsOwner === "function" ? this.agentService._runAsOwner(fn) : fn());
    try { await asOwner(() => session.open(assist ? "assist" : "agent")); }
    catch (error) {
      this.agentSessions.delete(callId);
      this._clearCallLimit(callId);
      call.mediaOwner = "human"; call.agentSessionId = null;
      this._setFocusOwner(callId, "human");
      await session.close().catch(() => {});
      throw error;
    }
    return this.getAgentMediaState(callId);
  }
  /** The person takes the call back (Take over). The call goes on, so nothing is reported yet. */
  async detachAgent(callId) {
    const call = this._requireCall(callId);
    const session = this.agentSessions.get(callId);
    this._noteAssistantTime(call);
    this._clearCallLimit(callId);
    this.agentSessions.delete(callId);
    if (session) await session.close();
    if (session && call.mediaOwner !== "human") (call.handoffs ||= []).push({ at: new Date().toISOString(), from: "assistant", to: "person" });
    call.mediaOwner = "human"; call.agentSessionId = null;
    call.pendingConsult = null; call.pendingHandoff = null;
    for (const id of [`voip-handoff:${callId}`, `voip-consult:${callId}`]) this.notifications?.dismissNotification?.(id);
    this._setFocusOwner(callId, "human");
    this._emit("voip-agent-state-changed", { callId, state: "DETACHED" });
    return { success: true, callId };
  }

  // --- the Assistant's own call: limits, records, in-call commands ---

  async _checkAssistantDial(account, credentials, target) {
    const config = account.config || {};
    const callerIdNumber = safeText(config.callerIdNumber || credentials.callerIdNumber) || null;
    const now = this.clock();
    const info = classifyTarget(target, { region: homeRegion(callerIdNumber), emergencyNumbers: dialSettings(config).emergencyNumbers });
    const usage = await Promise.resolve(this.database.assistantUsageSince?.(startOfToday(now).toISOString(), { accountId: account.id, normalizedPeer: info.e164 || null })).catch(() => null) || {};
    return checkAssistantDial(target, { config, callerIdNumber, now, usage });
  }

  async _disclosureFor(call, entry) {
    const config = this._accountConfig(call.accountId) || {};
    const settings = (await this.agentService?.settingsStore?.read?.().catch?.(() => null)) || {};
    let user = null;
    try { user = this.agentService?.identity?.requireCurrentUser?.() || null; } catch { user = null; }
    return disclosureLine({ entry, name: personName({ addressAs: settings.addressAs, user }), transcribed: TRANSCRIPT_RETENTION_DAYS > 0, setting: safeText(config.agentDisclosure) || "on", customText: config.agentDisclosureText });
  }

  _setFocusOwner(callId, mediaOwner) {
    Promise.resolve(this.appServer?.getService?.("AudioFocusService"))
      .then(audioFocus => audioFocus?.setPhoneOwner?.(callId, mediaOwner))
      .catch(() => {});
  }

  _noteAssistantTime(call) {
    if (!call.agentAttachedAt) return;
    call.assistantSeconds = (call.assistantSeconds || 0) + Math.max(0, (Date.now() - call.agentAttachedAt) / 1000);
    call.agentAttachedAt = null;
  }

  /** The per-call and daily caps while the Assistant has the call: a closing line, then a hard stop. */
  _armCallLimit(call) {
    this._clearCallLimit(call.callId);
    const limit = call.limitSeconds || dialSettings(this._accountConfig(call.accountId) || {}).maxCallSeconds;
    const left = Math.max(5, Math.round(limit - (call.assistantSeconds || 0)));
    const owned = () => this.agentSessions.get(call.callId);
    const warn = setTimeout(() => owned()?.instruct("The call's time limit is reached. Say one short closing line that repeats the key facts, then hang up with call hangup."), Math.max(0, left - 20) * 1000);
    const stop = setTimeout(() => {
      if (!owned()) return;
      this.log.info(`The Assistant's call ${call.callId} reached its ${limit}s limit; ending it`);
      this.hangup(call.callId).catch(error => this.log.warn(`Ending ${call.callId} at its limit failed: ${error.message}`));
    }, left * 1000);
    warn.unref?.(); stop.unref?.();
    this.callLimits.set(call.callId, [warn, stop]);
  }

  _clearCallLimit(callId) {
    for (const timer of this.callLimits.get(callId) || []) clearTimeout(timer);
    this.callLimits.delete(callId);
  }

  /** Once, at the real end of a call the Assistant spoke on: the stored outcome and transcript, and the one report. */
  _recordAssistantCall(call) {
    if (call.outcomeRecorded) return;
    call.outcomeRecorded = true;
    // Hung up on before it reported: the outcome comes from the transcript (bounded), not "partial".
    const heardThem = (call.transcript || []).some((t) => t.speaker === "user" && t.text);
    if (!call.report && call.establishedAt && call.brief && !call.endReason && call.handoffs?.at(-1)?.to !== "person" && heardThem
      && typeof this.agentService?.reportCallFromTranscript === "function") {
      let timer;
      Promise.race([
        Promise.resolve(this.agentService.reportCallFromTranscript(call.brief, call.transcript)).catch(() => null),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), TRANSCRIPT_REPORT_MS); timer.unref?.(); }),
      ]).then((reply) => {
        clearTimeout(timer);
        const report = parseTranscriptReport(reply);
        if (report) call.report = report;
      }).finally(() => this._recordAssistantCallNow(call));
      return;
    }
    this._recordAssistantCallNow(call);
  }

  _recordAssistantCallNow(call) {
    const transcript = (call.transcript || []).slice();
    const said = transcript.filter((t) => t.speaker === "assistant").map((t) => t.text).join(" ");
    call.sharedLabels = (call.brief?.share || []).filter((item) => said.includes(item.value)).map((item) => item.label);
    const outcome = callOutcome(call, { report: call.report || null, brief: call.brief || null });
    const usage = { callId: call.callId, accountId: call.accountId, startedAt: call.createdAt, assistantSeconds: call.assistantSeconds || 0,
      direction: call.direction, normalizedPeer: call.normalizedTarget || call.normalizedPeer || null };
    Promise.resolve(this.forgottenCalls.has(call.callId) ? this.database.saveUsage?.(usage) : this.database.saveOutcome?.({
      ...outcome, ...usage, peerUri: call.peerUri,
      initiatorThreadId: call.initiatorThreadId || null, intent: call.intent || null, brief: call.brief || null, planId: call.planId || null,
      duration: call.duration || 0, endedAt: call.endedAt,
    }, transcript)).catch(error => this.log.error(`Failed to store the outcome of ${call.callId}: ${error.message}`));
    Promise.resolve(this._callAgents()?.finishCall(call.callId, describeOutcome(outcome), { failed: outcome.status === "failed" }))
      .catch((error) => this.log.warn(`Call mailbox result failed for ${call.callId}: ${error.message}`));
    const waiter = this.outcomeWaiters.get(call.callId);
    this.outcomeWaiters.delete(call.callId);
    if (waiter) { waiter(outcome); return; } // a plan's call: the plan runner reports it
    if (call.initiatorThreadId && this.agentService?.deliverCallSummary) {
      Promise.resolve(this.agentService.deliverCallSummary({
        initiatorThreadId: call.initiatorThreadId, callId: call.callId, intent: call.intent, target: call.peerUri,
        transcript, outcome: outcome.status, duration: call.duration || 0, content: describeOutcome(outcome), result: outcome,
      })).catch(error => this.log.warn(`Failed to deliver call summary: ${error.message}`));
    }
  }

  /** A plan's call: dials the brief's number for the plan's conversation (the gate approved the plan). */
  async assistantDial({ brief, accountId = null, threadId, planId = null }) {
    let account = accountId;
    if (!account) {
      const eligible = this.listAgentEligibleAccounts();
      if (eligible.length !== 1) throw new Error(eligible.length ? "Several lines allow the Assistant; the plan must name one." : "No line allows the Assistant to call (Settings > Phone).");
      account = eligible[0].id;
    }
    const placed = await this.dial({ target: brief.target.number, accountId: account, mediaOwner: "agent", agentId: threadId, initiatorThreadId: threadId, brief, planId });
    // The call joins the conversation's sub-agent mailbox (kind "call", design §3.3).
    await this._callAgents()?.registerCall(threadId, { callId: placed.callId, name: `Call: ${brief.target.label || brief.target.number}`, task: brief.objective })
      .catch((error) => this.log.warn(`Unable to register call ${placed.callId} with its conversation: ${error.message}`));
    return placed;
  }

  /** The conversation's sub-agent mailbox (SubAgentManager), when the Assistant runs here. */
  _callAgents() {
    try { return this.agentService?._subAgents?.() || null; } catch { return null; }
  }

  _callMailbox(callId, type, text, options) {
    Promise.resolve(this._callAgents()?.callEvent(callId, type, text, options))
      .catch((error) => this.log.warn(`Call mailbox event failed for ${callId}: ${error.message}`));
  }

  /**
   * send_message to a call (kind "call"): the answer to its open question, or else an instruction
   * the call agent hears from its conversation. Returns how it was delivered, or null.
   */
  messageToCall(callId, text, from = "parent") {
    const call = this.calls.get(callId);
    if (!call || ["ENDED", "FAILED"].includes(call.state) || !this.agentSessions.get(callId)) return null;
    if (call.pendingConsult) { this.answerConsult(callId, text); return "answer"; }
    this.agentSessions.get(callId).instruct(`[${from === "user" ? "The person" : "Your conversation"} says, not the other party] ${safeText(text)}`);
    return "instruction";
  }

  /** Resolves with the call's outcome at its real end (the plan runner waits on this). */
  waitForOutcome(callId) {
    return new Promise((resolve) => this.outcomeWaiters.set(callId, resolve));
  }

  /** call report: what the call agent says it achieved, checked against the call at its end. */
  reportOutcome(callId, report) {
    const call = this._requireCall(callId);
    call.report = normalizeReport(report);
    return { ok: true, callId, status: call.report.status, note: "Now say your closing line and call hangup." };
  }

  /** The service ends a call with a known outcome (a phone-menu loop, the time limit). */
  async endWithOutcome(callId, status, summary) {
    const call = this.calls.get(callId);
    if (!call || ["ENDED", "FAILED"].includes(call.state)) return;
    call.endReason = { status, summary };
    await this.hangup(callId).catch((error) => this.log.warn(`Unable to end ${callId}: ${error.message}`));
  }

  /** The Assistant kept a detail off the call (SpeechGuard): noted on the outcome and shown to the person. */
  noteSpeechBlocked(callId, kinds) {
    const call = this.calls.get(callId);
    if (!call) return;
    call.blockedKinds = [...new Set([...(call.blockedKinds || []), ...kinds])];
    this.log.warn(`Kept ${kinds.join(", ")} off call ${callId}`);
    this.notifications?.addNotification?.({
      id: `voip-guard:${callId}`, category: "agent-call", urgency: "normal",
      title: "The Assistant kept a detail off the call", text: `It did not say ${kinds.join(", ")}.`,
      appName: "Assistant", appId: "org.appmage.Agent", icon: "bi-shield-lock",
    })?.catch?.(() => {});
  }

  async _deliverPlanReport(plan, text, { outcome = null, note = null } = {}) {
    if (!this.agentService?.deliverCallSummary) return;
    await Promise.resolve(this.agentService.deliverCallSummary({ initiatorThreadId: plan.threadId, callId: outcome?.callId || null, content: text, result: outcome, planId: plan.id, note }))
      .catch((error) => this.log.warn(`Failed to report the call plan: ${error.message}`));
  }

  _requireAgentSession(callId) {
    const session = this.agentSessions.get(callId);
    if (!session) throw new Error(`The Assistant is not on call ${callId}`);
    return session;
  }

  /** call wait: silent until a phrase, the next thing said, or the timeout (hold queues, IVR prompts). */
  agentWait(callId, { phrase = null, untilSpeech = !phrase, maxSec = 120 } = {}) {
    const session = this._requireAgentSession(callId);
    const max = Math.max(5, Math.min(1200, Number(maxSec) || 120));
    session.flushTx();
    session.hold({ phrase, untilSpeech, maxSec: max, label: "wait", onTimeout: `You waited ${max} s. Wait again (call wait) or close the call politely.` });
    this._emit("voip-agent-state-changed", { callId, state: "WAITING" });
    return { ok: true, callId, waiting: true, maxSec: max, until: phrase ? `"${phrase}"` : untilSpeech ? "the next thing said" : "the timeout" };
  }

  /** call handoff: the person's devices are asked to take the call; the Assistant stays silent meanwhile. */
  async requestHandoff(callId, reason, { timeoutSec = 60 } = {}) {
    const call = this._requireCall(callId);
    const session = this._requireAgentSession(callId);
    const max = Math.max(10, Math.min(300, Number(timeoutSec) || 60));
    call.pendingHandoff = { reason: safeText(reason), at: new Date().toISOString() };
    session.hold({ label: "handoff", maxSec: max, onTimeout: "Nobody could take the call. Take a message instead: ask for their name, a callback number (read it back digit by digit) and the reason, read it back, then close the call." })
      .then(({ reason: why }) => { if (why === "timeout") { call.pendingHandoff = null; this.notifications?.dismissNotification?.(`voip-handoff:${callId}`); } });
    await this.notifications?.addNotification?.({
      id: `voip-handoff:${callId}`, category: "incoming-call", urgency: "critical", persistent: true,
      title: "The Assistant asks you to take this call", text: `${peerLabel(call.displayName || call.peerUri)}: ${safeText(reason)}`,
      appName: "Phone", appId: "org.appmage.Phone",
      actions: [{ id: "take", label: "Take call", rpc: "VoipRpc.detachAgent", params: { callId } }, { id: "end", label: "End call", rpc: "VoipRpc.hangup", params: { callId } }],
    });
    this._emit("voip-agent-state-changed", { callId, state: "HANDOFF_REQUESTED" });
    return { ok: true, callId, askedPerson: true, waitsUpToSec: max };
  }

  /** call consult: a question to the person mid-call; their answer (or the timeout) comes back to the call agent. */
  async consult(callId, question, { options = [], timeoutSec = 45 } = {}) {
    const call = this._requireCall(callId);
    const session = this._requireAgentSession(callId);
    const max = Math.max(10, Math.min(300, Number(timeoutSec) || 45));
    const choices = (Array.isArray(options) ? options : []).map(safeText).filter(Boolean).slice(0, 3);
    call.pendingConsult = { id: crypto.randomUUID(), question: safeText(question), options: choices, at: new Date().toISOString() };
    session.hold({ label: "consult", maxSec: max, onTimeout: "The person did not answer in time. Decline politely and say they will call back." })
      .then(({ reason }) => { if (reason === "timeout") { call.pendingConsult = null; this.notifications?.dismissNotification?.(`voip-consult:${callId}`); } });
    await this.notifications?.addNotification?.({
      id: `voip-consult:${callId}`, category: "incoming-call", urgency: "critical", persistent: true,
      title: "The Assistant asks you, during a call", text: `${peerLabel(call.displayName || call.peerUri)}: ${safeText(question)}`,
      appName: "Phone", appId: "org.appmage.Phone",
      actions: [...choices.map((answer, index) => ({ id: `answer-${index}`, label: answer, rpc: "VoipRpc.answerConsult", params: { callId, answer } })),
        { id: "take", label: "Take over", rpc: "VoipRpc.detachAgent", params: { callId } }],
    });
    this._emit("voip-agent-state-changed", { callId, state: "CONSULTING" });
    this._callMailbox(callId, "question", `The call asks the person: "${safeText(question)}"${choices.length ? ` (suggested answers: ${choices.join(" / ")})` : ""}. Ask the person now and pass on only their own answer with send_message; never answer it yourself. They may also answer from the notification or take the call over.`);
    return { ok: true, callId, asked: true, waitsUpToSec: max };
  }

  /** The question a call's Assistant asked the person, with the answer that would be passed on as theirs. */
  consultQuestion(callId, answer, t) {
    const call = this._requireCall(callId);
    if (!call.pendingConsult) return { refused: "The Assistant is not waiting for an answer on this call." };
    return t("On the call with {person} the Assistant asks you: \"{question}\" Pass on this answer as yours: \"{answer}\"?", { person: peerLabel(call.displayName || call.peerUri), question: call.pendingConsult.question, answer: safeText(answer) });
  }

  /** The person's answer to a consult question, back to the call agent at once. */
  answerConsult(callId, answer) {
    const call = this._requireCall(callId);
    const pending = call.pendingConsult;
    if (!pending) throw new Error("The Assistant is not waiting for an answer on this call");
    const session = this._requireAgentSession(callId);
    call.pendingConsult = null;
    this.notifications?.dismissNotification?.(`voip-consult:${callId}`);
    Promise.resolve(this._callAgents()?.callAnswered(callId)).catch(() => {});
    session.release("answered", { instruction: `The person answered your question ("${pending.question}"): "${safeText(answer)}". Continue the call within that answer.` });
    this._emit("voip-agent-state-changed", { callId, state: "ATTACHED" });
    return { success: true, callId };
  }
  getAgentMediaState(callId) { const session = this.agentSessions.get(callId); return { callId, attached: Boolean(session), agentId: session?.agentId || null, speaking: Boolean(session?.speaking), processing: Boolean(session?.processing), holding: session?.holding || null, sampleRate: session?.sampleRate || null, channels: session?.channels || null, rxBytes: session?.rxBytes || 0, rxPeak: session?.rxPeak || 0 }; }
}
