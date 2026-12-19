const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");
const printError = (...args) => process.stderr.write(args.map(a => typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a, null, 2))).join(" ") + "\n");
import fs from 'fs';
import { execSync } from 'child_process';
import path from 'path';

const watchDirs = [
  'subsystems/web-runtime/apps/system-ui-server/src'
];

let timeout = null;
let isSyncing = false;

function sync(filePath) {
  // If it's a JS file and not an RPC file, check syntax
  if (filePath && filePath.endsWith('.js') && !filePath.includes('/rpc/')) {
    try {
      print(`[Auto-Sync] Checking syntax for ${filePath}...`);
      execSync(`node --check "${filePath}"`, { stdio: 'inherit' });
    } catch (e) {
      printError(`[Auto-Sync] Syntax error in ${filePath}. Sync aborted.`);
      return;
    }
  } else if (filePath) {
    print(`[Auto-Sync] Skipping syntax check for ${filePath}`);
  }

  if (isSyncing) return;
  isSyncing = true;

  let syncCmd = 'just sync -c -f -o';
  if (filePath && filePath.includes('/server/')) {
    print('[Auto-Sync] Server file changed. Enabling service restart.');
  } else {
    syncCmd += ' -n';
  }

  print(`[Auto-Sync] Triggering sync: ${syncCmd}`);
  try {
    execSync(syncCmd, { stdio: 'inherit' });
    print('[Auto-Sync] Sync complete. Waiting for changes...');
  } catch (e) {
    printError('[Auto-Sync] Sync failed.', e.message);
  } finally {
    isSyncing = false;
  }
}

print('[Auto-Sync] Starting auto-sync watcher...');
watchDirs.forEach(dir => {
  if (!fs.existsSync(dir)) return;
  print(`[Auto-Sync] Watching ${dir}...`);
  fs.watch(dir, { recursive: true }, (eventType, filename) => {
    if (!filename) return;
    const filePath = path.join(dir, filename);

    // Ignore vim swap files or directories
    if (filename.startsWith('.') || filename.endsWith('~')) return;

    if (timeout) clearTimeout(timeout);
    timeout = setTimeout(() => {
      sync(filePath);
    }, 500); // Debounce
  });
});
