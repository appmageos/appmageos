import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class WallpaperRpc extends BaseRpc {
  /** The login screen is everybody's: an administrator's open approval, which Root1 checks again. */
  async requireAdministrator(context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    if (!elevationService.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["settings.system"] })) {
      throw new Error("Permission Denied: Administrator elevation is required.");
    }
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], risk: "read", permission: "system-only", loginScreen: true,
    description: "Get the current desktop and login wallpapers.",
    schema: z.object({}).optional()
  })
  async getWallpapers(params, context) {
    const service = await this.appServer.getService("WallpaperService");
    return await service.getWallpapers(context);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], destinations: { config: "fetch" }, permission: "system-only",
    description: "Save background configuration for desktop or login targets.",
    schema: z.object({
      target: z.enum(["desktop", "login"]),
      config: z.any()
    })
  })
  async saveBackgroundSettings({ target, config }, context) {
    if (target === "login") await this.requireAdministrator(context);
    const service = await this.appServer.getService("WallpaperService");
    const identity = await this.appServer.getService("OSIdentityService");
    const user = identity.getCurrentUser();
    return await service.saveBackgroundSettings(target, config, user);
  }

  @rpcMethod({ permission: "system-only",
    description: "Change the desktop background (wallpaper) now. The everyday answer to \"change my background\" or \"new wallpaper\". When the person describes the picture they want (\"something calm and dark\", \"bright and colourful\", \"a blue space one\"), pass their words as `match`: every candidate (the computer's wallpapers and the online collection) is measured from its pixels (luminance, contrast, colourfulness, colours) and only one that meets every described trait (dark/light/bright, calm/colourful, a colour, nature/space/city/ocean/abstract...) is chosen. Returns {changed, picture, looks, chosen:{luminance, colourfulness, colours}, reason}: changed false says honestly that nothing matched, with the closest look. Tell the person what it looks like (\"a dark, calm blue picture\").",
    schema: z.object({
      match: z.string().max(200).optional().describe("The person's description of the picture, in their words, e.g. \"calm and dark\"")
    }).optional()
  })
  async changeDesktopWallpaper(params, context) {
    const service = await this.appServer.getService("WallpaperService");
    const identity = await this.appServer.getService("OSIdentityService");
    const user = identity.getCurrentUser();
    return await service.changeDesktopNow(user, { match: params?.match || "" });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List the wallpapers to choose from with what each looks like, measured from its pixels: luminance (0 dark .. 1 light), contrast, colourfulness, main colours and words (dark, light, bright, calm, colourful, blue, nature...). `match` keeps and ranks only those fitting a description (\"calm and dark\"); `online` adds a page of the online collection.",
    schema: z.object({
      match: z.string().max(200).optional(),
      online: z.boolean().optional(),
      limit: z.number().int().positive().max(200).optional()
    }).optional()
  })
  async findWallpapers(params, context) {
    const service = await this.appServer.getService("WallpaperService");
    const identity = await this.appServer.getService("OSIdentityService");
    const user = identity.getCurrentUser();
    return await service.findWallpapers(user, { match: params?.match || "", online: params?.online === true, limit: params?.limit || 24 });
  }

  @rpcMethod({ risk: "privileged", permission: "system-only",
    description: "Change the login screen background now: switches to the next picture, no arguments needed. Needs an administrator's approval.",
    schema: z.object({}).optional()
  })
  async changeLoginWallpaper(params, context) {
    await this.requireAdministrator(context);
    const service = await this.appServer.getService("WallpaperService");
    return { url: await service.rotateWallpaperForTarget("login", null, true, true) };
  }
}
