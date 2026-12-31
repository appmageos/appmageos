import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { requireMachineAdmin } from "../helpers/machine-account-admin.js";
import * as ask from "../helpers/settings-questions.js";

/**
 * SupernetRpc (OS system-ui-server)
 *
 * Exposes enrollment, status, and configuration to the OS Settings UI. The mesh itself
 * (status, peers, on/off) is MeshRpc; getStatus carries its §7.6 status object as `supernet`.
 * The portal URL is predetermined in the OS build (defaults/supernet.json or
 * APPMAGE_PORTAL_URL env var) and surfaced to the UI via getStatus().
 * Users can override it via setPortalUrl() for self-hosted deployments.
 */
// A plain http:// (non-HTTPS) portal URL is only ever accepted for a small,
// explicit allowlist of known local/dev addresses -- never an arbitrary
// hostname, since that would let a portal override silently downgrade a
// real deployment off TLS. `os-dev.appmage.online` added 2026-09-16: a
// real, stable DNS name for a team dev OSPortal instance (verified live to
// resolve to a real LAN address, genuinely served over plain http on this
// team's own dev network) -- the SAME kind of named exception
// localhost/127.0.0.1/10.0.2.2 already are, not a new class of bypass.
// Kept as one shared pattern (both setPortalUrl and validatePortalUrl need
// the identical rule) so it can't drift into two different allowlists.
const HTTP_PORTAL_URL_ALLOWLIST_PATTERN = /^http:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2|os-dev\.appmage\.online)(:|\/|$)/;

export default class SupernetRpc extends BaseRpc {
  @rpcMethod({ ownerApps: ["org.appmage.Settings"], risk: "read", permission: "system-only", description: 'This computer\'s account enrolment, portal link and mesh status (the mesh status object as supernet)', schema: z.object({}).optional() })
  async getStatus(_, context) {
    return (await this.appServer.getService('OSSupernet')).getStatus();
  }

  /** "Try again" beside the control channel (Quick Settings, Settings, os-cfg, the Assistant). */
  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "SupernetRpc.getStatus",
    description: 'Try the control channel (this computer\'s link to its AppMage Account) again now. Checks the internet first and tries nothing without it. Safe to repeat. Answers { result: connected|trying|offline|failed|lost|agent-down|not-joined, message, status }.',
    schema: z.object({ opened: z.boolean().optional().describe('A view that shows the link was opened while it is down, nobody pressed: tries at most every 15 s') }).strict().optional() })
  async retryConnection({ opened = false } = {}) {
    const answer = await (await this.appServer.getService('OSSupernet')).retryLink({ opened });
    // Not for a view that was opened: the event repaints views, which would then ask again.
    if (!opened) this.appServer?.io?.emit?.('pro-status-changed', answer.status);
    return answer;
  }

  /**
   * Enroll this machine.
   * @param {string} joiningKey   - XXXXX-XXXXX-XXXXX-XXXXX
   * @param {string} [portalUrl]  - Optional override; omit to use the OS build default
   */
  @rpcMethod({ destinations: { portalUrl: "fetch" }, risk: "privileged", permission: "system-only", check: "SupernetRpc.getStatus",
    description: 'Enroll machine with a joining key. Needs an administrator of this computer (approved in Settings with their password; never by the Assistant).',
    schema: z.object({
      joiningKey: z.string(),
      portalUrl: z.string().optional()
    })
  })
  async attachWithKey({ joiningKey, portalUrl }, context) {
    await requireMachineAdmin(this.appServer, context?.elevationToken);
    const svc = await this.appServer.getService('OSSupernet');
    const result = await svc.attachWithKey(joiningKey, portalUrl || null);
    await this.broadcastStatus(svc);
    return result;
  }

  @rpcMethod({ risk: "privileged", permission: "system-only", check: "SupernetRpc.getStatus", description: 'Remove local enrollment. Needs an administrator of this computer.', schema: z.object({}).optional() })
  async detach(_, context) {
    await requireMachineAdmin(this.appServer, context?.elevationToken);
    const svc = await this.appServer.getService('OSSupernet');
    const result = await svc.detach();
    await this.broadcastStatus(svc);
    return result;
  }

  /**
   * Override the portal URL for self-hosted deployments.
   * Pass null to revert to the build-time default.
   */
  @rpcMethod({ ownerApps: ["org.appmage.Settings"], destinations: { url: "fetch" }, permission: "system-only", check: "SupernetRpc.getStatus", asksPerson: { says: ask.portal },
    description: 'Override the portal URL (for self-hosted deployments)',
    schema: z.object({
      url: z.string().url().refine(value => value.startsWith('https://') || HTTP_PORTAL_URL_ALLOWLIST_PATTERN.test(value), {
        message: 'Use HTTPS, or a local development endpoint.'
      }).nullable()
    })
  })
  async setPortalUrl({ url }, context) {
    // The desktop's administrator approval (Settings unlock); Root1 checks it again through the
    // session agent (Root1's authorization table, org.appmage.system.portal.policy).
    const elevation = await this.appServer.getService('OSElevationService');
    if (!elevation.verifyElevationToken(context?.elevationToken, { scopes: ['settings.system'] })) {
      throw Object.assign(new Error('Changing the portal needs an administrator of this computer: unlock Settings first.'), { code: 'ADMIN_REQUIRED' });
    }
    const svc = await this.appServer.getService('OSSupernet');
    await svc.setPortalUrl(url || null);
    await this.broadcastStatus(svc);
    return { ok: true, portalUrl: await svc.getPortalUrl() };
  }

  /**
   * Test-connection check for a candidate OSPortal URL, before it's saved
   * via setPortalUrl() or used for installer subsystem/app-catalog access
   *. Never mutates state -- safe to call as the user types.
   */
  @rpcMethod({ risk: "read", destinations: { url: "fetch" }, permission: "system-only",
    description: 'Validate that a URL is a real OSPortal deployment, without saving it',
    schema: z.object({
      url: z.string().url().refine(value => value.startsWith('https://') || HTTP_PORTAL_URL_ALLOWLIST_PATTERN.test(value), {
        message: 'Use HTTPS, or a local development endpoint.'
      })
    })
  })
  async validatePortalUrl({ url }, context) {
    const svc = await this.appServer.getService('OSSupernet');
    return svc.validatePortalUrl(url);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: 'List active remote sessions on this machine', schema: z.object({}).optional() })
  async getRemoteSessions(_, context) {
    let svc = null;
    try {
      const maybeSvc = this.appServer.getService('RemoteSessionService');
      svc = (maybeSvc && typeof maybeSvc.then === 'function') ? await maybeSvc : maybeSvc;
    } catch {}
    return svc ? svc.listActive() : [];
  }

  async broadcastStatus(svc = null) {
    try {
      const supernet = svc || await this.appServer.getService('OSSupernet');
      const status = await supernet.getStatus();
      this.appServer?.io?.emit('pro-status-changed', status);
      return status;
    } catch (err) {
      this.appServer?.log?.warn?.('[SupernetRpc] Failed to broadcast status:', err.message);
      return null;
    }
  }
}
