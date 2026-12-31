// Small previews for the grids of Files and Photos (project/docs/architecture/specs/picture-previews.md).
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class ThumbnailRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Files", "org.appmage.Photos"];

  @rpcMethod({ paths: { filePath: "read" }, permission: "system-only", agent: false, risk: "read",
    description: "A small preview of one picture or video for a file grid: { picture } as a data: address, or null with the reason when it has none.",
    schema: z.object({ filePath: z.string().min(1).max(4096) })
  })
  async get({ filePath }) {
    const service = await this.appServer.getService("ThumbnailService");
    const { picture, reason } = await service.preview(filePath);
    return picture ? { picture: `data:image/webp;base64,${picture.toString("base64")}` } : { picture: null, reason };
  }
}
