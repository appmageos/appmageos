import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";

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
    const index = await this.appServer?.getService?.("FileIndexService").catch(() => null);
    await index?.configure?.();
  }
}
