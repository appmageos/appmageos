import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { notInForce } from "../settings-apply.js";

/**
 * When Settings > File search changes (the "file-index" group), the file name index
 * gets its new configuration.
 */
export default class FileIndex extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    this.boundSettingsName = "file-index";
  }

  async onSettingsChanged() {
    try { await (await this.appServer.getService("FileIndexService")).configure(); }
    catch (error) { throw notInForce("FILE_SEARCH_NOT_CHANGED", `The file index was not configured: ${error?.message}`, error); }
  }
}
