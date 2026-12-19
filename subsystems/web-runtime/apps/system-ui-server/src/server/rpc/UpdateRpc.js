import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
// Updating the system applies to an installed AppMageOS (the availability resolver).
import { assertAvailable } from '../helpers/availability.js';

/**
 * UpdateRpc -- Settings "Updates" panel + the system-update notification
 * action buttons (OSNotificationService.ACTION_ALLOWLIST must list every
 * rpc referenced from a notification action: applyNow, startUpdate,
 * openSettings).
 *
 * The delta UpdateEngine (Root1 appmage_dbus_server.system_update) is the
 * authority; these are thin pass-throughs via OSUpdateService.
 */
export default class UpdateRpc extends BaseRpc {
  static agentScope = "global";
  static ownerApps = ["org.appmage.Settings"];

  @rpcMethod({ permission: "system-only", intents: ["how is the system update going", "is the update ready to install", "is my computer up to date"], description: 'Backend-authoritative AppMageOS update state (up-to-date / checking / available / downloading / preparing / verifying / ready-to-restart / failed / reverted). mode is installed, live or development; preview: true marks a development-image preview (checked, downloaded and verified, never installed)', schema: z.object({}).optional() })
  async getStatus(_, context) { return (await this.appServer.getService('OSUpdateService')).getStatus(); }

  @rpcMethod({ permission: "system-only", intents: ["any updates for my computer", "is there a system update", "check for system updates", "is there a new version of AppMageOS"], description: 'Check now for updates to this computer itself: a newer AppMageOS release, the operating system (app updates are the App Center\'s). Checks only: does not download or install. On a development image this only works with the update preview turned on', schema: z.object({}).optional() })
  async checkNow(_, context) { return (await this.appServer.getService('OSUpdateService')).checkNow(); }

  @rpcMethod({ permission: "system-only", intents: ["download the system update", "get the update ready", "update my computer", "download it and get it ready to install"], description: 'Download the available AppMageOS update for this computer and get it ready: verified, then ready to install on the next restart (on a development image: the preview download and verification, never installed)', schema: z.object({}).optional() })
  async startUpdate(_, context) { await assertAvailable('feature:systemUpdates'); return (await this.appServer.getService('OSUpdateService')).startUpdate(); }

  @rpcMethod({ permission: "system-only", description: 'Cancel an in-progress AppMageOS update. The current system is left unchanged.', schema: z.object({}).optional() })
  async cancelUpdate(_, context) { return (await this.appServer.getService('OSUpdateService')).cancelUpdate(); }

  @rpcMethod({ permission: "system-only", description: 'Restart now to apply a staged AppMageOS update. Only ever called from an explicit user action.', schema: z.object({}).optional() })
  async applyNow(_, context) { await assertAvailable('feature:systemUpdates'); return (await this.appServer.getService('OSUpdateService')).applyNow(); }

  @rpcMethod({ permission: "system-only", description: 'AppMageOS update history (installed / reverted, most recent first)', schema: z.object({}).optional() })
  async getHistory(_, context) { return (await this.appServer.getService('OSUpdateService')).getHistory(); }

  @rpcMethod({ permission: "system-only", description: 'Automatic-update preferences (check / notify / download / restart, metered, maintenance window, devImagePreview on development images)', schema: z.object({}).optional() })
  async getPreferences(_, context) { return (await this.appServer.getService('OSUpdateService')).getPreferences(); }

  @rpcMethod({ permission: "system-only", description: 'Update automatic-update preferences', schema: z.object({
    checkAutomatically: z.boolean().optional(),
    notifyAvailable: z.boolean().optional(),
    downloadAutomatically: z.boolean().optional(),
    restartAutomatically: z.boolean().optional(),
    downloadOverMetered: z.boolean().optional(),
    onlyWhenIdle: z.boolean().optional(),
    // Development images only: check, download and verify the published release without installing it.
    devImagePreview: z.boolean().optional(),
    maintenanceWindow: z.object({ start: z.string(), end: z.string() }).optional(),
  }) })
  async setPreferences(args, context) {
    // Machine-wide policy: an administrator's approval here, then Root1 through the session agent
    // (authorize_admin, org.appmage.system.update.policy).
    const elevation = await this.appServer.getService('OSElevationService');
    if (!elevation.verifyElevationToken(context?.elevationToken, { scopes: ['settings.system'] })) {
      throw Object.assign(new Error('Changing update preferences needs an administrator of this computer: unlock Settings first.'), { code: 'ADMIN_REQUIRED' });
    }
    return (await this.appServer.getService('OSUpdateService')).setPreferences(args);
  }

  @rpcMethod({ permission: "system-only", description: 'Open the Updates settings panel (notification action target)', schema: z.object({}).optional() })
  async openSettings(_, context) {
    return (await this.appServer.getService('OSUpdateService')).openSettings();
  }
}
