export { BaseClass } from "./BaseClass.js";
export { BaseRpc } from "./BaseRpc.js";
export { BaseService, BaseMiddleware } from "./BaseService.js";
export { defineRpcMethod, getRpcMethods, rpcMethod } from "./ComponentMetadata.js";
export { Logger } from "./Logger.js";
export { childEnvironment, personEnvironment, reachesPerson, reachesPrograms } from "./ChildEnvironment.js";
export { childInput } from "./ChildInput.js";
export { isSecretName, serverSecret, takeServerSecrets } from "./ServerSecrets.js";
export { SharedStores } from "./SharedStores.js";
export { idPath, isPlainId } from "./PlainId.js";
export { endsIn, hasEnded, sinceStart, timeLeft } from "./TimeSinceStart.js";
export { validate } from "./Validation.js";
export { z } from "zod";

export {
  Scope,
  ALL_SCOPES,
  isValidScope,
  normalizeScope,
  assertValidScope
} from "./Scope.js";

export {
  writeAtomicSync,
  writeAtomic,
  writeJsonAtomicSync,
  writeJsonAtomic,
  readJsonSafe,
  deleteJsonSafe,
  keepMode,
  withFileLock,
  savedOrInPlace,
  onUnconfirmedSave,
  fileLockRegistry
} from "./AtomicPersistence.js";

import { mkdir, access, writeFile as fsWriteFile, readFile as fsReadFile } from "node:fs/promises";
import { Logger } from "./Logger.js";

const kitLogger = Logger.fromComponent("os-core:runtime-kit");

export const ensureDir = async (dirPath) => {
  try {
    await mkdir(dirPath, { recursive: true });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return true;
    kitLogger.error(`Error ensuring directory: ${dirPath}`, { error: err.message });
    return false;
  }
};

export const exists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

export const writeFile = async (filePath, content) => {
  try {
    await fsWriteFile(filePath, content, { encoding: 'utf-8' });
    return true;
  } catch (error) {
    kitLogger.error(`Error writing to file: ${filePath}`, { error: error.message });
    return false;
  }
};

export const readFile = async (filePath) => {
  try {
    const content = await fsReadFile(filePath, { encoding: 'utf-8' });
    return content;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    kitLogger.error(`Error reading file: ${filePath}`, { error: error.message });
    return null;
  }
};

