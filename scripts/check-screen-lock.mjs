#!/usr/bin/env node
// The compositor holds the screen lock, and only the right password gives it back
// (project/docs/architecture/design/subsystems/web-runtime/apps/lock-screen-app.md). Fails when a part of that is missing:
// the plugin in both copies of wayfire.ini and for existing people, the service that starts the lock screen again,
// the one place that takes and gives back the lock, and that logind is told, because root's service asks logind.
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SHELL = "subsystems/web-runtime/shell/src";
const INI = ["mkosi.extra/etc/skel/.config/wayfire.ini", "mkosi.extra/usr/share/factory/etc/skel/.config/wayfire.ini"];
const PREPARE = "mkosi.extra/usr/lib/appmage/appmage-compositor-prepare";
const PAGES = "subsystems/web-runtime/apps/desktop-shell/src/client/components";
const SERVER = "subsystems/web-runtime/apps/system-ui-server/src/server";
const DISKS = "mkosi.extra/usr/lib/appmage/appmage_dbus_server/removable_media.py";
const UNIT = "mkosi.extra/usr/lib/systemd/user/os-shell-lock.service";
const COMPOSITOR = "subsystems/wayfire-remote/src";
const PROGRAMS = [["mkosi.extra/usr/lib/appmage", /^[^.]+$|\.(?:py|sh)$/u], ["mkosi.extra/usr/lib/systemd", /\.(?:service|conf)$/u], ["subsystems/web-runtime/apps/system-ui-server/src/server", /\.m?js$/u], [SHELL, /\.rs$/u]];
const ACCOUNTS = "mkosi.extra/usr/lib/systemd/system/systemd-homed.service.d/10-appmage-restart.conf";

/** `read(path)` gives a file's text; `shell` and `compositor` are the source files of the shell and of our compositor plugin, `programs` those of the services and scripts. */
export async function screenLockProblems(readFrom, shell, compositor, programs) {
  const read = async (file) => { try { return await readFrom(file); } catch (error) { if (error?.code === "ENOENT") return ""; throw error; } };
  const problems = [];
  // Whoever locks starts the lock's service: its result says whether the screen is locked.
  for (const file of programs) {
    if (/["']lock-sessions?["']|^[^#`\n]*\bloginctl\s+lock-sessions?\b/mu.test(await read(file))) problems.push(`${file}: lock with os-shell-lock.service (in Root1: lock_screens()), not with loginctl`);
  }
  for (const file of INI) {
    const plugins = /^plugins\s*=((?:[^\n]*\\\n)*[^\n]*)/mu.exec(await read(file))?.[1] || "";
    if (!/(?:^|\s)session-lock(?:\s|$)/u.test(plugins)) problems.push(`${file}: \`plugins\` does not load session-lock`);
  }
  if (!/for required in \([^)]*'session-lock'/u.test(await read(PREPARE))) problems.push(`${PREPARE}: does not add session-lock to a wayfire.ini that lacks it`);

  const unlocked = /pub const UNLOCKED: i32 = (\d+);/u.exec(await read(`${SHELL}/lock.rs`))?.[1];
  if (!unlocked || !/if WAS_UNLOCKED\.with\(Cell::get\) \{ UNLOCKED \} else \{ 1 \}/u.test(await read(`${SHELL}/lock.rs`))) problems.push(`${SHELL}/lock.rs: only unlocking may end with UNLOCKED`);
  const unit = await read(UNIT);
  for (const line of ["Type=notify", "Restart=always", "StartLimitIntervalSec=0", `RestartPreventExitStatus=${unlocked}`]) {
    if (!unit.split("\n").includes(line)) problems.push(`${UNIT}: needs \`${line}\``);
  }

  // The service that knows the accounts starts again after a failure, without the units that need it.
  const accounts = (await read(ACCOUNTS)).split("\n");
  for (const line of ["Restart=on-failure", "RestartMode=direct"]) {
    if (!accounts.includes(line)) problems.push(`${ACCOUNTS}: needs \`${line}\``);
  }

  // In the lock layer, or above it, a surface can lie above what stops the input while the lock program is away.
  const holder = `${COMPOSITOR}/outputs/under-lock.hpp`;
  for (const file of compositor) {
    if (file !== holder && /\blayer::LOCK\b|node_for_layer\([^)]*\bDWIDGET\b/u.test(await read(file))) problems.push(`${file}: only under-lock.hpp puts something into the lock layer or above it`);
  }
  const under = await read(holder);
  for (const method of ["find_node_at", "keyboard_refocus"]) {
    if (!new RegExp(`return open\\(\\) \\? floating_inner_node_t::${method}\\(`, "u").test(under) || !/return output && !output->is_inhibited\(\);/u.test(under)) problems.push(`${holder}: ${method} refuses while the session is locked`);
  }

  for (const file of shell) {
    const text = await read(file);
    const name = path.basename(file);
    if (name !== "session_lock.rs" && /gtk_session_lock_/u.test(text)) problems.push(`${file}: only session_lock.rs calls the session lock library`);
    if (name !== "session_lock.rs" && name !== "lock.rs" && /\bsession_lock::/u.test(text)) problems.push(`${file}: only lock.rs takes the session lock`);
  }
  const lock = await read(`${SHELL}/lock.rs`);
  if (!/session_lock::is_supported\(\)/u.test(lock)) problems.push(`${SHELL}/lock.rs: does not use the compositor's session lock`);
  // The one way out: the page's "unlock" message, which it sends after the password was right.
  if ((lock.match(/\bWAS_UNLOCKED\.with\(\|done\| done\.replace\(true\)\)/gu) || []).length !== 1 || (lock.match(/\.lock\.unlock\(\)/gu) || []).length !== 1) {
    problems.push(`${SHELL}/lock.rs: the lock is given back in one place, after the page's "unlock"`);
  }
  // Ready only once every monitor has shown a picture of the lock screen: a suspend waits for exactly that.
  if ((lock.match(/\bnotify_ready\(\);/gu) || []).length !== 1 || !/let done = ready\(&shown, began\.elapsed\(\)\);[\s\S]{0,500}?if !done \{\s*return [\w:]+Continue;\s*\}[\s\S]{0,300}?\bnotify_ready\(\);/u.test(lock)) {
    problems.push(`${SHELL}/lock.rs: notify_ready() is called in one place, after the lock screen was shown on every monitor`);
  }
  // Wayfire reports a picture that fills its monitor only with the window's next one: without another picture every
  // suspend waits for the whole time limit.
  if (!/if done \|\| \*shown \|\| body\.has_css_class\(SHADE\) \{\s*body\.remove_css_class\(SHADE\);\s*\} else \{\s*body\.add_css_class\(SHADE\);/u.test(lock)) {
    problems.push(`${SHELL}/lock.rs: a window sends another picture until the compositor reports it as shown`);
  }
  // A page that did not answer in time is hidden and shown again, and GTK does not give it the keyboard back.
  const stuck = (await read(`${SHELL}/responsiveness.rs`)).split(".set_visible(false);");
  if (stuck.length > 2 || (stuck.length === 2 && !(/let had_keyboard = root[\s\S]{0,400}$/u.test(stuck[0]) && /^[\s\S]{0,300}?\.set_visible\(true\);\s*if had_keyboard && view\.root\(\)\.is_some_and\(\|root\| root\.focus\(\)\.is_none\(\)\) \{\s*view\.grab_focus\(\);/u.test(stuck[1])))) {
    problems.push(`${SHELL}/responsiveness.rs: a page that is hidden for a moment gets the keyboard back`);
  }
  // Tab that leaves the page takes the keyboard with it until someone clicks.
  for (const page of [`${PAGES}/lock/OsLockScreen.js`, `${PAGES}/login/OsLoginShell.js`]) {
    if (!/this\._stopTab = keepTabInside\(document, root\);/u.test(await read(page))) problems.push(`${page}: Tab stays inside the page (TabRing.js)`);
  }
  // Ending a locked session goes through the one strict check, before anything else is looked at.
  const session = await read("subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopSessionService.js");
  if (!/async requestAction\(action, context = \{\}\) \{(?:\s*\/\/[^\n]*)*\s*const ending = normalizeAction\(action\);\s*if \(ending && \(context\?\.atLockScreen === true \|\| await sessionLocked\(this\.appServer\) !== false\)\) return this\.endLockedSession\(ending\);/u.test(session)) {
    problems.push("DesktopSessionService.js: requestAction starts with the check of a locked screen (LockedExit.js)");
  }
  if (!/requestAction", \{ action, atLockScreen: true \}/u.test(await read(`${PAGES}/lock/SessionPowerMenu.js`))) problems.push(`${PAGES}/lock/SessionPowerMenu.js: says that the lock screen asks`);
  // The session server reads the mark: it is there before the service is ready, and gone before the compositor unlocks.
  if (!/lock_mark::set\(\)[\s\S]{0,400}?ready_when_shown\(/u.test(lock) || !/lock_mark::clear\(\)[\s\S]{0,200}?\.lock\.unlock\(\)/u.test(lock)) {
    problems.push(`${SHELL}/lock.rs: the lock's mark is set before ready_when_shown() and cleared before unlock()`);
  }

  // Root's service opens no disk behind a lock and learns of the lock from logind only: without these it would never know.
  if (!/session\.get\("LockedHint"\)/u.test(await read(DISKS))) problems.push(`${DISKS}: a disk is opened without asking logind whether the screen is locked`);
  if (!/\.SetLockedHint\(locked\)/u.test(await read(`${SERVER}/desktop/LockedHint.js`))) problems.push(`${SERVER}/desktop/LockedHint.js: does not tell logind that the screen is locked`);
  const windows = await read(`${SERVER}/services/DesktopWindowService.js`);
  if (!/this\.lockedHint = new LockedHint\(/u.test(windows) || !/onLockUnit: \(unit\) => this\.lockedHint\.unitChanged\(unit\)/u.test(windows)) problems.push(`${SERVER}/services/DesktopWindowService.js: the lock screen's state does not reach logind`);
  // loginctl lock-session: logind only passes the request on. Its "Unlock" is never followed, only the password opens the screen.
  if (!/new LockSignal\(\{[^\n]*requestAction\("lock"\)/u.test(windows) || !/member='Lock'`/u.test(await read(`${SERVER}/desktop/LockSignal.js`))) problems.push(`${SERVER}/desktop/LockSignal.js: a lock that logind asks for does not lock the screen`);
  for (const file of programs) {
    if (/member\s*={2,3}\s*["']Unlock["']|member=["']?Unlock\b|connect_unlock\b|["']Unlock["']\s*,\s*["']org\.freedesktop\.login1/u.test(await read(file))) problems.push(`${file}: follows logind's Unlock; only the password opens the screen`);
  }
  if (!/onLockUnit\?\.\(\{ state, mark \}\)/u.test(await read(`${SERVER}/ai/notify/SessionPresenceSource.js`))) problems.push(`${SERVER}/ai/notify/SessionPresenceSource.js: does not pass on the lock screen's state`);
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const shell = (await readdir(path.join(root, SHELL), { recursive: true })).filter((name) => name.endsWith(".rs")).map((name) => `${SHELL}/${name}`);
  const compositor = (await readdir(path.join(root, COMPOSITOR), { recursive: true })).filter((name) => /\.[ch]pp$/u.test(name)).map((name) => `${COMPOSITOR}/${name}`);
  const programs = [];
  for (const [folder, wanted] of PROGRAMS) {
    for (const entry of await readdir(path.join(root, folder), { recursive: true, withFileTypes: true })) {
      const file = path.relative(root, path.join(entry.parentPath, entry.name));
      if (entry.isFile() && wanted.test(entry.name) && !/node_modules|__pycache__|\.transpiled\./u.test(file)) programs.push(file);
    }
  }
  const problems = await screenLockProblems((file) => readFile(path.join(root, file), "utf8"), shell, compositor, programs);
  if (problems.length) {
    process.stderr.write(`check-screen-lock: ${problems.length} problem(s)\n${problems.map((problem) => `  ${problem}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write("check-screen-lock: ok\n");
}
