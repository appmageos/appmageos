import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
// Updating the system applies to an installed AppMageOS (the availability resolver).
import { assertAvailable } from '../helpers/availability.js';

/**
 * UpdateRpc -- Settings "Updates" panel + the system-update notification
 * action buttons, which only open that panel (openSettings): downloading and
 * installing need an administrator's approval, given there.
 *
 * The delta UpdateEngine (Root1 appmage_dbus_server.system_update) is the
 * authority; these are thin pass-throughs via OSUpdateService.
 */
export default class UpdateRpc extends BaseRpc {
  static agentScope = "global";
  static ownerApps = ["org.appmage.Settings"];

  /** Updates change the system for everyone here: an administrator's approval, which Root1 checks again. */
  async _administrator(context, message) {
    const elevation = await this.appServer.getService('OSElevationService');
    if (!elevation.verifyElevationToken(context?.elevationToken, { scopes: ['settings.system'] })) {
      throw Object.assign(new Error(message), { code: 'ADMIN_REQUIRED' });
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["how is the system update going", "is the update ready to install", "is my computer up to date"], description: 'Backend-authoritative AppMageOS update state (up-to-date / checking / available / downloading / preparing / verifying / ready-to-restart / failed / reverted). mode is installed, live or development; preview: true marks a development-image preview (checked, downloaded and verified, never installed)', schema: z.object({}).optional() })
  async getStatus(_, context) { return (await this.appServer.getService('OSUpdateService')).getStatus(); }

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["any updates for my computer", "is there an update", "is there a system update", "check for system updates", "is there a new version of AppMageOS", "are there updates"], description: 'Check now for updates to this computer itself: a newer AppMageOS release, the operating system (app updates are the App Center\'s). Checks only: does not download or install. On a development image this only works with the update preview turned on', schema: z.object({}).optional() })
  async checkNow(_, context) { return (await this.appServer.getService('OSUpdateService')).checkNow(); }

  @rpcMethod({ permission: "system-only", risk: "privileged", intents: ["download the system update", "get the update ready", "update my computer", "install the updates", "download it and get it ready to install"], description: 'Download the available AppMageOS update for this computer and get it ready (needs an administrator\'s approval): verified, then ready to install on the next restart (on a development image: the preview download and verification, never installed)', schema: z.object({}).optional() })
  async startUpdate(_, context) { await assertAvailable('feature:systemUpdates'); await this._administrator(context, 'Downloading a system update needs an administrator of this computer: unlock Settings first.'); return (await this.appServer.getService('OSUpdateService')).startUpdate(); }

  @rpcMethod({ permission: "system-only", risk: "privileged", description: 'Cancel an in-progress AppMageOS update (needs an administrator\'s approval). The current system is left unchanged.',
    intents: ["stop the running system update"], schema: z.object({}).optional() })
  async cancelUpdate(_, context) { await this._administrator(context, 'Cancelling a system update needs an administrator of this computer: unlock Settings first.'); return (await this.appServer.getService('OSUpdateService')).cancelUpdate(); }

  @rpcMethod({ permission: "system-only", risk: "privileged", description: 'Restart now to apply a staged AppMageOS update. Only ever called from an explicit user action; needs an administrator\'s approval while anyone else is signed in.', schema: z.object({}).optional() })
  async applyNow(_, context) {
    await assertAvailable('feature:systemUpdates');
    // Like a restart: the person alone at this computer may, everyone else needs an administrator. Root1 decides.
    try {
      return await (await this.appServer.getService('OSUpdateService')).applyNow();
    } catch (error) {
      if (!/administrator/iu.test(String(error?.message))) throw error;
      throw Object.assign(new Error('Someone else is signed in, so installing the update needs an administrator of this computer: unlock Settings first.'), { code: 'ADMIN_REQUIRED' });
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: 'AppMageOS update history (installed / reverted, most recent first)',
    intents: ["which system updates were installed", "when was the system last updated"], schema: z.object({}).optional() })
  async getHistory(_, context) { return (await this.appServer.getService('OSUpdateService')).getHistory(); }

  @rpcMethod({ risk: "read", permission: "system-only", description: 'Automatic-update preferences (check / notify / download, metered, devImagePreview on development images)', schema: z.object({}).optional() })
  async getPreferences(_, context) { return (await this.appServer.getService('OSUpdateService')).getPreferences(); }

  @rpcMethod({ permission: "system-only", risk: "privileged", description: 'Update automatic-update preferences (needs an administrator\'s approval)',
    intents: ["download system updates by themselves", "no system updates over a metered connection", "tell me before system updates are downloaded"], schema: z.object({
    checkAutomatically: z.boolean().optional(),
    notifyAvailable: z.boolean().optional(),
    downloadAutomatically: z.boolean().optional(),
    downloadOverMetered: z.boolean().optional(),
    // Development images only: check, download and verify the published release without installing it.
    devImagePreview: z.boolean().optional(),
  }) })
  async setPreferences(args, context) {
    await this._administrator(context, 'Changing update preferences needs an administrator of this computer: unlock Settings first.');
    return (await this.appServer.getService('OSUpdateService')).setPreferences(args);
  }

  @rpcMethod({ permission: "system-only", description: 'Open the Updates settings panel (notification action target)', schema: z.object({}).optional() })
  async openSettings(_, context) {
    return (await this.appServer.getService('OSUpdateService')).openSettings();
  }
}
