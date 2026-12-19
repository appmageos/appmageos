// System-wide, admin-configured default for each permission category -- same
// file-per-service-settings convention as AIAgentSettingsStore.js (a small JSON file
// under /var/lib/appmage/, read/merge-write). One default applies to every user/thread
// unless a ThreadPermissionStore override says otherwise for a specific thread.
import path from "path";
import { PERMISSION_CATEGORIES, GLOBAL_POLICY_DEFAULTS, isValidPolicyValue } from "./PermissionCategories.js";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { AI_DEVICE_POLICY_DIR, writeAiDevicePolicy } from "../AiDevicePolicy.js";

const DEFAULT_SETTINGS_DIR = AI_DEVICE_POLICY_DIR;

export class PermissionPolicyStore extends BaseClass {
  /** @param {string} [settingsDir] - override for tests; production code should never
   * pass this and rely on the real system-wide default. */
  constructor(settingsDir = DEFAULT_SETTINGS_DIR, appServer = null) {
    super(appServer);
    this.settingsDir = settingsDir;
    this.settingsFile = path.join(settingsDir, "permission-policy.json");
  }

  async read() {
    const raw = await this.readJson(this.settingsFile, {}, { quarantineCorrupt: true });
    const merged = { ...GLOBAL_POLICY_DEFAULTS };
    for (const category of PERMISSION_CATEGORIES) {
      if (isValidPolicyValue(raw?.[category])) merged[category] = raw[category];
    }
    return merged;
  }

  /** @param {object} patch - { [category]: "approval"|"auto" }, unknown keys ignored. */
  async write(patch) {
    const current = await this.read();
    const merged = { ...current };
    for (const category of PERMISSION_CATEGORIES) {
      if (isValidPolicyValue(patch?.[category])) merged[category] = patch[category];
    }
    // Root-owned device policy (AiDevicePolicy.js); a test's own directory is written directly.
    if (this.settingsDir === DEFAULT_SETTINGS_DIR) await writeAiDevicePolicy(this.appServer, "permission-policy", merged);
    else await this.writeJson(this.settingsFile, merged, { mode: 0o644 });
    return merged;
  }
}
