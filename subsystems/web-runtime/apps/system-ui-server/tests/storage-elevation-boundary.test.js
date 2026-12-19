import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source=fs.readFileSync(new URL("../src/server/rpc/StorageRpc.js",import.meta.url),"utf8");
const elevation=fs.readFileSync(new URL("../src/server/services/OSElevationService.js",import.meta.url),"utf8");

test("every privileged storage mutation is app and scope bound",()=>{
  assert.match(source,/this\.appId="org\.appmage\.Settings"/);
  assert.match(elevation,/"storage\.manage"/);assert.match(elevation,/"security\.manage"/);
  assert.match(source,/verifyElevationToken\(context\?\.elevationToken, \{ appId: this\.appId, scopes: \["storage\.manage"\] \}\)/);
  const privileged=["addAccount","importStagedAccount","validateAccount","revokeAccount","createDrive","setDriveEnabled","removeDrive","createSyncPolicy","initializeSyncPolicy","runSyncPolicy","setSyncPolicyEnabled","removeSyncPolicy","createHomeSync","initializeHomeSync","runHomeSync","setHomeSyncEnabled","createBackup","initializeBackup","runBackup","refreshBackupSnapshots","maintainBackup","checkBackup","stageBackupRestore","openBackupBrowser","closeBackupBrowser"];
  for(const name of privileged)assert.match(source,new RegExp(`async ${name}\\([^)]*context\\)[\\s\\S]*?this\\.mutate\\(context`),name);
});
