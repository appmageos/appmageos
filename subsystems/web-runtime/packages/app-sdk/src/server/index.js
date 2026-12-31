// Trusted backend SDK: the same runtime classes/metadata, never browser-served.
export {BaseClass, BaseRpc, BaseService, rpcMethod, z, Logger, writeAtomic, writeJsonAtomic, readJsonSafe, withFileLock, savedOrInPlace, ensureDir, childEnvironment, childInput} from "../../../../apps/user-session-server/src/runtime-kit/index.js";
export {AsyncSqliteDatabase} from "../../../../apps/system-ui-server/src/server/database/AsyncSqliteDatabase.js";
export {HeadlessDisplay} from "../../../../apps/system-ui-server/src/server/helpers/HeadlessDisplay.js";
export {readUserDirectories, standardUserDirectories, STANDARD_USER_DIRS} from "../../../../apps/system-ui-server/src/server/helpers/user-dirs.js";
export {userConfigHome, userDataHome, userStateHome, appmageStateDir, userStore, waydroidEnvironment, homeDataWarning} from "../../../../apps/system-ui-server/src/server/helpers/user-data-paths.js";
// The machine policy a profile set (cloud-try-compute-pool.md §9.2, §14.4): read-only, for any backend.
export { machineFeatureAllowed, assertMachineFeature, machineBootAllowed, machineLease, machineRestrictions, MACHINE_FEATURE_WORDS, MACHINE_POLICY_PATH } from "../../../../apps/system-ui-server/src/server/helpers/machine-policy.js";
// The one availability resolver: whether a feature applies here (live/installed, policy, network), with its words.
export { available, assertAvailable, environmentMedia, systemDrive } from "../../../../apps/system-ui-server/src/server/helpers/availability.js";
// CRYPT-03: a recovery key a backend received is kept here and only its revealId goes to the page.
// One path to the person's own Trash, never erased (the caller checks it is theirs).
export { moveToTrash } from "../../../../apps/system-ui-server/src/server/helpers/trash.js";
// Server-shown text (notifications) in the person's language, from the shared dictionaries.
export { serverText } from "../../../../apps/system-ui-server/src/server/desktop/serverText.js";
export { deposit as depositRecoveryKey, discard as discardRecoveryKey } from "../../../../apps/system-ui-server/src/server/helpers/recovery-key-vault.js";
// The one free-space helper and low-space threshold (system-monitor-widgets.md, One resource monitor): admission checks
// at a target path use freeSpaceAt, never their own statfs arithmetic.
export { freeSpaceAt, lowSpaceThreshold, isLowSpace, LOW_SPACE_FLOOR_BYTES, LOW_SPACE_FRACTION } from "./storage.js";
