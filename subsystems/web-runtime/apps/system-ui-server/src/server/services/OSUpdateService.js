import { readFile, writeFile, mkdir } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { BaseService } from '../../../../user-session-server/src/runtime-kit/index.js';
import { appmageStateDir } from '../helpers/user-data-paths.js';
import { OnlineGate } from '../helpers/online-gate.js';
import { networkProblem, sessionConnectivity } from '../helpers/network-problem.js';
import { isOffline } from './PlatformCapabilityService.js';
import { serverText } from '../desktop/serverText.js';
import { updateFailureText, updateSize } from '../../client/components/OsUpdateFailure.js';
import { root1Interface, watchRoot1Signal } from '../helpers/system-bus.js';

const getUid = () => (typeof process.getuid === 'function' ? process.getuid() : 1000);
const NOTIFIED_STATE_PATH = `${appmageStateDir()}/update-notified.json`;
const ROOTCTL = '/usr/lib/appmage/appmage-rootctl';
const execFileAsync = promisify(execFile);

// The delta UpdateEngine (appmage_dbus_server.system_update) owns
// checking/staging on its own daily timer. This session-side service is a
// thin VIEW: it raises the right notification when the engine's
// backend-authoritative state changes. A failed update is told at once, from
// Root1's SystemUpdateFailed signal; the slow poll is the safety net
// and covers the other states. Applying an update (a reboot) still only ever
// happens on an explicit user action (spec §38).
const POLL_INTERVAL_MS = 15 * 60 * 1000;
const CHECK_TIMEOUT_MS = 300_000;
const FIRST_POLL_MS = 45_000;

// Why the last check ended without an answer (First-Run spec §2, §4). The panel words
// each one: offline, network-sign-in and portal-unreachable come from the one connectivity signal;
// verify (what came back is not a signed release), stale (it is, but past its expiry) and failed come from Root1's check.
export const CHECK_PROBLEMS = Object.freeze(['offline', 'network-sign-in', 'portal-unreachable', 'verify', 'stale', 'failed']);
const NETWORK_CHECK_PROBLEMS = new Set(['offline', 'network-sign-in', 'portal-unreachable']);

/** The problem of a failed check from Root1's code (update-check:<code> or lastCheckError) and the signal. */
export function checkProblem(rootCode, connectivity) {
  const code = String(rootCode || '');
  if (code === 'unreachable' || code === 'timeout') return networkProblem(connectivity);
  // A network sign-in page answers the update server's address with its own page: not "corrupt".
  if (code === 'verify') return connectivity?.state === 'blocked' ? 'network-sign-in' : 'verify';
  if (code === 'stale') return 'stale';
  return 'failed';
}

// state -> { notify: 'available'|'ready'|'failed'|'reverted'|null }
const NOTIFYING_STATES = {
  AVAILABLE: 'available',
  READY_TO_RESTART: 'ready',
  FAILED: 'failed',
  REVERTED: 'reverted',
};

export default class OSUpdateService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this._pollTimer = null;
    this._lastNotifiedFor = null; // "<state>:<targetVersion>"
  }

  async initialize() {
    this._lastNotifiedFor = await this._readNotifiedState();
    // A check that failed for the network is done again once, at once, when the signal is back
    // (spec §2 rule 2); nothing retries while offline.
    this._checkProblem = null;
    this._online = new OnlineGate(this.appServer, { log: this.log, onOnline: () => this._recheckAfterReconnect() }).start();
    this._pollTimer = setInterval(
      () => this._pollOnce().catch(err => this.log.warn?.(`OSUpdateService: poll failed: ${err.message}`)),
      POLL_INTERVAL_MS);
    if (this._pollTimer.unref) this._pollTimer.unref();
    // Each time the watch is in place, one poll catches what failed before it was.
    this._startTimer = setTimeout(() => {
      this._stopWatching = watchRoot1Signal('SystemUpdateFailed', () => this._updateFailed(),
        { onWatching: () => this._pollOnce().catch(() => {}) });
    }, FIRST_POLL_MS);
    this._startTimer.unref?.();
  }

  async destroy() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    clearTimeout(this._startTimer);
    this._stopWatching?.();
    this._online?.stop();
  }

  // ---- RPC surface --------------------------------------------------
  /** Root1's state, with checkProblem when the last check ended without an answer. */
  async getStatus() {
    const status = await this._rootctl(['system-update-status'], 15_000);
    if (status?.state !== 'IDLE') return status;
    // A later successful check (Root1's own timer) replaces what this session remembered.
    if (this._checkProblem && Number(status.lastCheckedAt) > this._checkProblem.at) this._checkProblem = null;
    const problem = this._checkProblem?.code
      || (status.lastCheckError ? checkProblem(status.lastCheckError, await sessionConnectivity(this.appServer)) : null);
    return problem ? { ...status, checkProblem: problem } : status;
  }

  /**
   * Check now. Always ends (spec §2 rule 3): offline or behind a network sign-in page it does not
   * start and says so; otherwise Root1 checks within CHECK_TIMEOUT_MS. A failure is answered as the
   * state with checkProblem, never thrown as raw text.
   */
  async checkNow() {
    const connectivity = await sessionConnectivity(this.appServer);
    if (isOffline(connectivity)) return this._checkEnded(networkProblem(connectivity));
    try {
      const result = await this._rootctl(['system-update-check'], CHECK_TIMEOUT_MS);
      this._checkProblem = null;
      await this._reactTo(result);
      return result;
    } catch (error) {
      const root = /update-check:([a-z-]+)/u.exec(String(error?.stderr || error?.message || ''))?.[1]
        || (error?.killed || error?.signal ? 'timeout' : 'failed');
      this.log.warn?.(`OSUpdateService: update check failed (${root}): ${String(error?.stderr || error?.message || error).trim()}`);
      return this._checkEnded(checkProblem(root, await sessionConnectivity(this.appServer)));
    }
  }

  async _checkEnded(code) {
    this._checkProblem = { code, at: Date.now() };
    const status = await this._rootctl(['system-update-status'], 15_000).catch(() => ({ state: 'IDLE' }));
    return { ...status, state: status?.state && status.state !== 'CHECKING' ? status.state : 'IDLE', checkProblem: code };
  }

  async _recheckAfterReconnect() {
    if (!NETWORK_CHECK_PROBLEMS.has(this._checkProblem?.code)) return;
    this.log.info?.('OSUpdateService: back online, checking for updates again');
    await this.checkNow();
  }
  // These three and the preferences change the system for everyone: they go through the session agent's
  // administrator window (Root1's authorization table), because polkit cannot ask this service's caller.
  async startUpdate()  { return this._asAdministrator(['system-update-start'], 'System update'); }
  async cancelUpdate() { return this._asAdministrator(['system-update-cancel'], 'System update'); }
  /** Restart into the downloaded update, through the same gate as every other restart: what is
   * unsaved or busy is asked about first. Not answered yet -> { accepted: false, code }. */
  async applyNow() {
    const apply = () => this._asAdministrator(['system-update-apply'], 'System update');
    const ending = await this.appServer.getService('SessionEndService');
    const gate = await ending.begin('reboot', { origin: 'update', perform: apply });
    if (!gate.proceed) return { accepted: false, code: gate.code, requestId: gate.requestId, message: gate.message };
    await ending.lastChanges().catch((error) => this.log.warn('OSUpdateService: the windows were not told', { error: error?.message }));
    return apply();
  }
  async getHistory()       { return this._rootctl(['system-update-history'], 30_000); }
  async getPreferences()   { const api = await this._root1(); return this._parse(await this._call(api, 'GetUpdatePreferences')); }
  async setPreferences(p)  { return this._asAdministrator(['system-update-set-preferences', JSON.stringify(p || {})], 'Update preferences'); }
  // Ending a verification may take a minute and a half.
  async _asAdministrator(args, domain) { return (await this.appServer.getService('Root1ClientService')).run(args, { timeout: 180_000, domain }); }
  async openSettings() {
    const registry = await this.appServer.getService('DesktopAppRegistryService');
    const result = await registry.launchApp('org.appmage.Settings', { tab: 'updates' });
    if (result?.success !== true || typeof result.windowInstanceId !== 'string' || !result.windowInstanceId) {
      throw Object.assign(new Error('Updates settings launch was not confirmed'), { code: 'LAUNCH_NOT_CONFIRMED' });
    }
    return { ...result, phase: 'launch-requested', verificationScope: 'launch-receipt' };
  }

  // ---- polling + notifications ------------------------------------
  async _pollOnce() {
    const status = await this.getStatus().catch(() => null);
    if (status) await this._reactTo(status);
  }

  /**
   * Root1 says an update failed just now. Nothing starts an update by itself, so the person asked for it and is told
   * each time, also when a second try fails the same way.
   */
  async _updateFailed() {
    const status = await this.getStatus().catch(() => null);
    // Already past it (tried again at once): the next signal or poll tells the rest.
    if (status?.state === 'FAILED') await this._reactTo(status, { again: true });
  }

  async _reactTo(status, { again = false } = {}) {
    const state = status?.state;
    const kind = NOTIFYING_STATES[state];
    if (!kind) return;
    const key = `${kind}:${status.targetVersion || ''}`;
    if (this._lastNotifiedFor === key && !again) return;
    // Not marked as told: with the switch on again, the next look tells about this version.
    if (kind === 'available' && !await this._tellsAvailable()) return;
    this._lastNotifiedFor = key;
    await this._writeNotifiedState(key);
    await this._notify(kind, status);
  }

  /** "Notify me when updates are available"; told when the setting can't be read. */
  async _tellsAvailable() {
    try { return (await this.getPreferences())?.preferences?.notifyAvailable !== false; }
    catch (err) { this.log.warn?.(`OSUpdateService: preferences not read: ${err.message}`); return true; }
  }

  /** The buttons only open Settings > Updates: downloading and installing ask an administrator there. */
  async _notify(kind, status) {
    const t = await serverText(this.appServer);
    const v = status.targetVersion || 'update';
    const specs = {
      available: {
        title: t('AppMageOS {v} is available', { v }),
        text: status.downloadBytesEstimate
          ? t('Download required: about {size}.', { size: this._mb(status.downloadBytesEstimate) })
          : t('A new AppMageOS version is available.'),
        actions: [{ id: 'view', label: t('View update'), rpc: 'UpdateRpc.openSettings' }],
      },
      ready: {
        title: t('AppMageOS {v} is ready', { v }),
        text: t('Restart to finish updating.'),
        actions: [
          { id: 'view', label: t('View update'), rpc: 'UpdateRpc.openSettings' },
          { id: 'later', label: t('Later') },
        ],
      },
      failed: {
        title: t("Couldn't prepare AppMageOS {v}", { v }),
        text: `${updateFailureText(t, status)} ${t('Your current system was not changed.')}`,
        actions: [{ id: 'details', label: t('View details'), rpc: 'UpdateRpc.openSettings' }],
      },
      reverted: {
        title: t('AppMageOS update was reverted'),
        text: t('The system returned to {r} because {v} did not finish starting successfully.', { r: status.runningVersion || t('the previous version'), v }),
        actions: [{ id: 'details', label: t('View details'), rpc: 'UpdateRpc.openSettings' }],
      },
    };
    // A development-image preview is downloaded and verified, never installed: no restart offered.
    if (status.preview === true && kind === 'ready') {
      specs.ready = {
        title: t('AppMageOS {v} is ready (preview)', { v }),
        text: t('Downloaded and verified. This development image never installs it.'),
        actions: [{ id: 'details', label: t('View update'), rpc: 'UpdateRpc.openSettings' }],
      };
    }
    const spec = specs[kind];
    try {
      const notifications = await this.appServer.getService('OSNotificationService');
      await notifications.addNotification({
        // One failure notice: a newer one takes the place of the older.
        ...(kind === 'failed' ? { id: 'system-update-failed' } : {}),
        ...spec, appName: t('System Update'), category: 'system-update',
        urgency: kind === 'reverted' ? 'critical' : 'normal', persistent: kind !== 'available',
      });
    } catch (err) {
      this.log.warn?.(`OSUpdateService: notify(${kind}) failed: ${err.message}`);
    }
  }

  _mb(bytes) { return updateSize(bytes); }

  async _readNotifiedState() {
    try { return JSON.parse(await readFile(NOTIFIED_STATE_PATH, 'utf8'))?.key ?? null; }
    catch { return null; }
  }

  async _writeNotifiedState(key) {
    try {
      await mkdir(appmageStateDir(), { recursive: true, mode: 0o700 });
      await writeFile(NOTIFIED_STATE_PATH, JSON.stringify({ key, at: new Date().toISOString() }));
    } catch (err) { this.log.warn?.(`OSUpdateService: persist notified state failed: ${err.message}`); }
  }

  async _rootctl(args, timeout) {
    const { stdout } = await execFileAsync(ROOTCTL, args, { timeout: timeout || 30_000, maxBuffer: 1024 * 1024 });
    const text = stdout.trim();
    return text ? JSON.parse(text) : {};
  }

  async _root1() {
    return root1Interface();
  }
  async _call(api, method, ...args) { return api[method](...args); }
  _parse(s) { try { return JSON.parse(s); } catch { return {}; } }
}
