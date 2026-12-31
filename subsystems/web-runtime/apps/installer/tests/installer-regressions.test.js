import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(appRoot, "../../../..");
const readApp = relative => fs.readFileSync(path.join(appRoot,
  /^(?:src\/server\/(?:defaults|services\/(?:OSElevationService|OSSupernet)|rpc\/SupernetRpc)|src\/client\/components\/OsQuickSettings)/u.test(relative) ? "../system-ui-server" : "", relative), "utf8");
const readRepo = relative => fs.readFileSync(path.join(repoRoot, relative), "utf8");

test("installer uses the shared AppMage logo in one persistent header", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");

  assert.match(source, /<header class="installer-topbar">/);
  // Regression: the in-page header used to hardcode "Install AppMageOS"
  // on every non-welcome view, duplicating the native window title bar
  // (which already says the same thing via the `title:` passed to
  // super()). stepTitle() gives the header real per-step context instead.
  assert.match(source, /<h1>\$\{this\.escape\(this\.stepTitle\(\)\)\}<\/h1>/);
  assert.match(source, /stepTitle\(\) \{/);
  assert.doesNotMatch(source, /<h1>\$\{this\.view === "welcome" \? "Welcome to AppMageOS" : "Install AppMageOS"\}<\/h1>/);
  assert.match(source, /src="\/public\/logo\.png"/);
  assert.doesNotMatch(source, /installer-product-label|>OS Installer</);
  // Opened from its icon it starts with Language, region and time, or at step 1 once that was confirmed.
  assert.match(source, /this\.view = this\.firstRun \|\| !regionConfirmed\(\) \? "language" : "how"/);
  assert.match(source, /<main class="installer-main /);
  assert.doesNotMatch(source, /<footer class="installer-footer">/);
  assert.match(source, /\.installer-page \{[^}]*flex-direction: column/);
  assert.match(source, /<nav class="installer-navigation"/);
  assert.match(source, /form: "installer-profile-form"/);
  assert.match(source, /form: "installer-language-form"/);
  assert.match(source, /\.installer-workspace \{ overflow: hidden/);
  assert.match(source, /\.installer-main \{[^}]*overflow-y: auto/);
  assert.match(source, /\.installer-main \{[^}]*align-content: center/);
  assert.match(source, /grid-template-columns:\s*minmax\(0, 1fr\) auto minmax\(0, 1fr\)/);
  assert.doesNotMatch(source, /bi-device-ssd-fill/);
  assert.doesNotMatch(source, /appmageos-mark\.svg/);
});

test("installer exposes context labels for every non-welcome flow", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");

  for (const view of ["language", "network", "how", "who", "review", "account", "\"try-or-install\""]) {
    assert.match(source.slice(source.indexOf("stepTitle() {")), new RegExp(`${view}\\s*:`));
  }
});



test("developer setup writes ordinary persistent etc state", () => {
  const daemon = readRepo("mkosi.extra/usr/lib/appmage/appmage-installerd.py");
  const unit = readRepo("mkosi.extra/usr/lib/systemd/system/appmage-installerd.service");

  assert.match(daemon, /return pathlib\.Path\("\/etc"\) \/ relative/);
  assert.match(daemon, /development_config_path\("systemd\/user\/graphical-session\.target\.wants"\)/);
  assert.match(unit, /ReadWritePaths=\/etc \/var/);
});

test("appmage-installerd.service's sandbox grants write access to the whole /run/appmage tree, not just one subpath", () => {
  const unit = readRepo("mkosi.extra/usr/lib/systemd/system/appmage-installerd.service");
  const daemon = readRepo("mkosi.extra/usr/lib/appmage/appmage-installerd.py");
  // Regression: ProtectSystem=strict makes everything read-only except
  // what's explicitly listed in ReadWritePaths. Only
  // /run/appmage/live-var-backing was ever listed -- both the
  // erase-install path (mktemp -d /run/appmage/var-mount.XXXXXX) and
  // the coexist-install path (mktemp -d
  // /run/appmage/coexist-var-mount.XXXXXX) create their own fresh
  // subdirectories under /run/appmage at install time, which were
  // silently denied by the sandbox -- confirmed live with
  // "org.appmage.Installer1.Error.WriteFailed: Command ['mktemp', '-d',
  // '/run/appmage/coexist-var-mount.XXXXXX'] returned non-zero exit
  // status 1", and reproduced/fixed-verified directly under an
  // identical systemd-run --property=ProtectSystem=strict sandbox.
  assert.match(unit, /ReadWritePaths=.*\/run\/appmage(?!\/live-var-backing)/);
  assert.match(daemon, /\/run\/appmage\/var-mount\.XXXXXX/);
  assert.match(daemon, /\/run\/appmage\/coexist-var-mount\.XXXXXX/);
});

test("etc is established in the initrd before the host boots", () => {
  const setup = readRepo("mkosi.initrd.include/mkosi.extra/usr/lib/appmage/appmage-initrd-etc-setup");
  const unit = readRepo("mkosi.initrd.include/mkosi.extra/usr/lib/systemd/system/appmage-initrd-etc-setup.service");

  assert.match(setup, /mount --bind "\$sysroot\/var\/lib\/appmage\/etc" "\$sysroot\/etc"/);
  assert.match(setup, /chroot "\$sysroot" \/usr\/lib\/appmage\/appmage-etc-sync --seed/);
  assert.match(unit, /^Before=.*\binitrd-switch-root\.target/m);
});

test("installer is system-bus activatable during early-session startup", () => {
  const activation = readRepo("mkosi.extra/usr/share/dbus-1/system-services/org.appmage.Installer1.service");
  const sync = readRepo("scripts/sync-all.sh");

  assert.match(activation, /^Name=org\.appmage\.Installer1$/m);
  assert.match(activation, /^User=root$/m);
  assert.match(activation, /^SystemdService=appmage-installerd\.service$/m);
  assert.match(sync, /system-services\/org\.appmage\.Installer1\.service/);
});

test("live installer qualification preserves the raw baseline with an ephemeral overlay", () => {
  const runner = readRepo("scripts/run-vm.sh");

  assert.match(runner, /--ephemeral\)/);
  assert.match(runner, /mktemp -d .*boot-\$\{INSTANCE_NAME\}/);
  assert.match(runner, /qemu-img create -q -f qcow2 -F raw -b/);
  assert.match(runner, /OVMF_VARS="\$BOOT_TMP_DIR\/OVMF_VARS\.fd"/);
  // One EXIT trap owns everything; only an ephemeral boot (BOOT_TMP_DIR set) deletes its overlay.
  assert.deepEqual(runner.match(/^\s*trap .* EXIT$/gm), ["trap cleanup_run_vm EXIT"]);
  const cleanup = runner.match(/^cleanup_run_vm\(\) \{\n([\s\S]*?)^\}/m)?.[1] || "";
  assert.match(cleanup, /if \[\[ -n "\$BOOT_TMP_DIR" \]\]; then\n\s+rm -f "\$BOOT_IMAGE" "\$OVMF_VARS"/);
  assert.match(runner, /^BOOT_TMP_DIR=""$/m);
});

test("portable live setup is disk-selection-free and removes the live UID collision", () => {
  const daemon = readRepo("mkosi.extra/usr/lib/appmage/appmage-installerd.py");
  const client = readRepo("mkosi.extra/usr/lib/appmage/appmage-installerctl");
  const liveUser = readRepo("mkosi.extra/usr/lib/sysusers.d/appmage-live.conf");
  const session = readRepo("mkosi.extra/usr/local/bin/appmage-live-session");

  assert.match(daemon, /operation": "persist-live-media"/);
  assert.match(daemon, /CreatePortablePlan/);
  assert.match(daemon, /"uid": 1000/);
  assert.doesNotMatch(daemon.match(/def CreatePortablePlan[\s\S]*?def ExecutePlan/)?.[0] || "", /stable_id|bootloader/);
  assert.match(client, /plan-portable/);
  assert.match(liveUser, /^u appmage \d+ /m);
  assert.match(session, /provisioning\/installed\.json/);
  assert.match(daemon, /findmnt.*SOURCE,FSTYPE.*LIVE_VAR_BACKING/);
  assert.match(daemon, /common_disks = root_disks & var_disks if \(root_disks and var_disks\) else \(root_disks or var_disks\)/);
  assert.match(daemon, /boot-media-read-only/);
});

test("unconfigured live boots reset var while portable boots preserve it", () => {
  const varSetup = readRepo("mkosi.initrd.include/mkosi.extra/usr/lib/appmage/appmage-initrd-etc-setup");
  const varSetupUnit = readRepo("mkosi.initrd.include/mkosi.extra/usr/lib/systemd/system/appmage-initrd-etc-setup.service");
  const persistentOverride = readRepo("mkosi.extra/usr/lib/systemd/system/appmage-persistent-storage.service.d/20-live-var.conf");
  const prepare = readRepo("mkosi.extra/usr/lib/appmage/appmage-live-storage-prepare");
  const unit = readRepo("mkosi.extra/usr/lib/systemd/system/appmage-live-storage-prepare.service");
  const preset = readRepo("mkosi.extra/usr/lib/systemd/system-preset/20-appmage-live.preset");

  // "live" is a boot-time kernel-cmdline mode (appmage.mode=live), not a
  // separate build profile with its own mkosi.conf -- see
  // project/docs/architecture/design/subsystems/provisioning/installation-and-cloud-init.md
  // section 12. The initrd selects persistent versus live state before
  // switch-root, so host PID 1 sees the final /var and /etc immediately.
  assert.match(varSetup, /installed\.json/);
  assert.doesNotMatch(varSetup, /^\s*systemd-repart/m);
  assert.match(varSetup, /mount -t tmpfs/);
  assert.match(varSetup, /MemTotal/);
  assert.match(varSetup, /live-var-backing/);
  assert.match(varSetup, /mount --bind "\$backing" "\$sysroot\/var"/);
  assert.match(varSetupUnit, /DefaultDependencies=no/);
  assert.match(varSetupUnit, /^Before=.*\binitrd-switch-root\.target/m);
  assert.match(persistentOverride, /ConditionPathExists=!\/run\/appmage\/live-var-size/);
  assert.doesNotMatch(persistentOverride, /systemd-growfs@var/);
  assert.match(prepare, /installed\.json/);
  assert.match(prepare, /live-var-baseline\.tar/);
  assert.match(prepare, /== "tmpfs"[\s\S]*\/usr\/lib\/appmage\/prepare-persistent-storage[\s\S]*exit 0/);
  assert.match(prepare, /installed\.json[\s\S]*\/usr\/lib\/appmage\/prepare-persistent-storage[\s\S]*exit 0/);
  assert.match(unit, /Before=.*greetd\.service/);
  assert.match(preset, /enable appmage-live-storage-prepare\.service/);
});

test("installer exposes the release-safe option order and executes portable setup", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");
  // "Try AppMageOS" is back, only on the live boot's first screen.
  assert.equal((source.match(/Try AppMageOS/g) || []).length, 1);
  assert.match(source.slice(source.indexOf("renderTryOrInstall() {")), /^renderTryOrInstall\(\) \{[\s\S]*?Try AppMageOS/);
  assert.doesNotMatch(source, /Developer setup|developerSetup|installer-developer-setup/);
  const options = readApp("src/client/components/InstallOptions.js");
  assert.match(options, /Keep using this USB drive/);
  // "Set up with a code" is gone; the AppMage Account is the only sign-in.
  assert.doesNotMatch(source, /Set up with a code|data-installer-view="automated"|installer-enrollment|enrollmentCode|automated-review/);
  assert.match(source, /InstallerRpc\.createPortablePlan/);
  assert.match(source, /InstallerRpc\.executePortablePlan/);
  assert.match(source, /if \(option\.kind === "portable"\) return this\.startPortableSetup\(\)/);
  assert.match(source, /localStorage\.getItem\("theme"\) \|\| "dark"/);
  assert.match(source, /id: "installer-install-now"/);
});

test("the Install AppMageOS card is not labelled experimental and does not claim writes are blocked", () => {
  // 0.2 installs for real (erase, alongside, reinstall). The first screen
  // shipped "Experimental" and "Disk writes are blocked." under it, telling
  // users installing doesn't work.
  const source = readApp("src/client/components/OsInstallerApp.js");
  const card = source.match(/id="installer-choose-install"[\s\S]*?<\/button>/)?.[0] || "";
  assert.match(card, /this\.t\("Install AppMageOS"\)/);
  assert.doesNotMatch(card, /Experimental|blocked|Technical Preview/i);
  assert.doesNotMatch(readApp("src/client/components/InstallOptions.js"), /Experimental|blocked|Technical Preview/i);
  assert.doesNotMatch(source, /Technical Preview 0\.1/);
});

test("Orion starts in dark mode without overriding a saved preference", () => {
  const defaults = JSON.parse(readApp("src/server/defaults/appearance.json"));
  const installer = readApp("src/client/components/OsInstallerApp.js");
  const settings = readApp("../settings/src/client/components/OsSettingsShell.js");
  assert.equal(defaults.themeId, "orion");
  assert.equal(defaults.theme, "dark");
  assert.match(installer, /localStorage\.getItem\("theme"\) \|\| "dark"/);
  assert.match(settings, /localStorage\.getItem\("theme"\) \|\| "dark"/);
});

test("PolicyKit authorization gates real disk installation for 0.2 by admin group membership, not a single hardcoded account", () => {
  const rule = readRepo("mkosi.extra/usr/share/polkit-1/rules.d/49-appmage-live-installer.rules");
  const rpc = readApp("src/server/rpc/InstallerRpc.js");
  const liveUser = readRepo("mkosi.extra/usr/lib/sysusers.d/appmage-live.conf");

  assert.match(rule, /org\.appmage\.installer\.execute/);
  // Two regressions in sequence: (1) the rule originally only granted
  // this action for subject.user === "appmage" -- the live account by
  // name -- which silently failed every D-Bus call from a
  // development-mode test account (no auto-grant, no visible prompt
  // either, since no polkit authentication agent runs in this
  // context). (2) The first fix over-corrected to grant unconditionally
  // to any local account, which a security review would rightly flag:
  // a genuinely unprivileged bystander account on a persistent,
  // not-yet-installed development machine could then call ExecutePlan
  // and erase a disk with zero authentication. The correct fix is
  // "wheel" group membership -- this OS's existing real admin trust
  // boundary (see mkosi.extra/etc/sudoers.d/wheel) -- which the live
  // "appmage" account is already a member of (see appmage-live.conf
  // below), so the live path still needs no interactive password,
  // while a non-admin account still hits PolicyKit's normal
  // interactive-auth fallback, same as any other admin action here.
  assert.doesNotMatch(rule, /subject\.user\s*===/);
  assert.match(rule, /subject\.isInGroup\("wheel"\)/);
  assert.match(liveUser, /^m appmage wheel$/m);
  assert.match(rpc, /executePortablePlan/);
  const daemon = readRepo("mkosi.extra/usr/lib/appmage/appmage-installerd.py");
  // 0.2: real disk installs are enabled -- this test now guards that
  // PolicyKit authorization and the re-validate-before-write safety
  // properties are still both present and still gate the execution
  // path, not that the flag itself stays off.
  assert.match(daemon, /DISK_INSTALL_ENABLED = True/);
  const planningBlock = daemon.match(/def CreateErasePlan[\s\S]*?def CreatePortablePlan/)?.[0] || "";
  assert.doesNotMatch(planningBlock, /if not DISK_INSTALL_ENABLED/);
  const executionBlock = daemon.match(/def ExecutePlan[\s\S]*?def main/)?.[0] || "";
  assert.match(executionBlock, /if not DISK_INSTALL_ENABLED/);
  assert.match(executionBlock, /self\.authorize\(sender\)/);
});

test("a real install is confirmed once, in Install now's dialog; Review has no acknowledgement box", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");
  const panel = readApp("src/client/components/CoexistencePanel.js");
  // The "I understand…" boxes are gone; the dialog every path opens is the
  // one confirmation. Install now waits only for a ready plan and a time zone.
  for (const text of [source, panel]) assert.doesNotMatch(text, /installer-erase-ack|reinstall-ack|coexist-ack|this\.ack\b|acknowledged/);
  assert.match(source, /disabled: this\.busy \|\| !this\.profile\.timezone \|\| !this\.plan \|\| this\.installComplete \}/);
  assert.match(source, /if \(!await this\.confirmInstall\(confirmation\)\) return; \} finally \{ this\._confirming = false; \}\n    if \(this\._installerDisposed \|\| this\.plan\?\.id !== confirmed\) return this\.render\(\);\n    if \(this\.planExpired\(\)\) return this\.renewPlan\(\);\n    if \(option\.kind === "portable"\) return this\.startPortableSetup\(\);\n    return this\.executePlanNow\(confirmed\);/);
  assert.doesNotMatch(source, /Installation is not enabled/);
});

test("planTarget and reviewCoexistPlan both send the full profile including password", () => {
  const clientSource = readApp("src/client/components/OsInstallerApp.js");
  const rpcSource = readApp("src/server/rpc/InstallerRpc.js");
  // Regression (found live, twice): reviewCoexistPlan() originally
  // copied planTarget()'s `const { password: _password, ...profile } =
  // this.profile` pattern, stripping the password before calling
  // InstallerRpc.createCoexistPlan -- fixed same-day. planTarget()
  // itself carried the identical stripping pattern into
  // createErasePlan(), on the (wrong) assumption that the erase path
  // never needs a password up front -- it does, since the daemon
  // stores it alongside the plan for firstboot provisioning, same as
  // coexist. This second copy of the bug survived an entire manual
  // install attempt before being caught, because InstallerRpc.js's own
  // createErasePlan schema ALSO never declared profile.password at
  // all -- Zod silently stripped the field before the handler ever saw
  // it, so even sending it from the client wouldn't have helped until
  // the schema itself was fixed too. All three must agree: the client
  // must send it, and the schema must declare it, for both paths.
  // Since the step layout every plan is made by createPlan() from planProfile() (the whole
  // profile, password included, plus Review's "Comes with you" choices).
  const createPlan = clientSource.match(/async createPlan\(\)[\s\S]*?\n  \}/)?.[0] || "";
  const planProfile = clientSource.match(/planProfile\(\) \{[\s\S]*?\n  \}/)?.[0] || "";
  assert.match(planProfile, /const profile = \{ \.\.\.this\.profile \}/);
  assert.doesNotMatch(planProfile, /password/);
  for (const method of ["createErasePlan", "createCoexistPlan", "createReinstallPlan", "createPortablePlan"]) {
    assert.match(createPlan, new RegExp(`InstallerRpc\\.${method}", \\{[^}]*profile`));
  }
  const createErasePlanSchema = rpcSource.match(/Create a non-mutating erase-install plan\.[\s\S]*?async createErasePlan/)?.[0] || "";
  assert.match(createErasePlanSchema, /password: z\.string\(\)/);
});

test("installer shows a native confirmation before executing a destructive plan, and never gates on an app-level admin password", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");
  const rpc = readApp("src/server/rpc/InstallerRpc.js");
  const elevationService = readApp("src/server/services/OSElevationService.js");
  // Regression 1: executePlanNow() originally called InstallerRpc.executePlan
  // with no confirmation at all; the dialog now comes from installNow() on every path.
  assert.match(source, /return destructive \? this\.destructiveDialog\(message, options\) : this\.confirmDialog\(message, options\);/);
  // Regressions 2-4, in order discovered live: (a) InstallerRpc.executePlan/
  // ejectMedia originally always required a generic OSElevationService
  // admin-password token, which the live "appmage" account can never
  // satisfy (no password); (b) fixing that by skipping the check only
  // for status.mode === "live" broke every OTHER mode (e.g. development,
  // tested live) by silently never requesting a token there either,
  // surfacing as "Administrator elevation is required"; (c) fixing THAT
  // by requesting one used a scope ("installer.execute") that was never
  // added to OSElevationService's own allowlist, failing with
  // "Unsupported elevation scope". The user's explicit direction cut
  // through all three: the installer must complete an install entirely
  // on its own on ANY mode, live or development -- no account's
  // password should ever be asked for, matching how every other real OS
  // installer's live/setup session runs with implicit privilege. Real
  // authorization now lives entirely at the D-Bus/PolicyKit layer inside
  // appmage-installerd.py (see the PolicyKit rule test above) -- there is
  // no Node-level elevation check left to bypass incorrectly for any mode.
  assert.doesNotMatch(rpc, /OSElevationService/);
  assert.doesNotMatch(rpc, /verifyElevationToken/);
  assert.doesNotMatch(source, /ensureInstallerElevation/);
  assert.doesNotMatch(source, /requestElevationForApp/);
  // The "installer.execute" scope itself stays in the allowlist --
  // DesktopAppRegistryService.js's org.appmage.Installer entry
  // (pre-existing, unrelated to this fix) declares it for elevating the
  // installer *app's own launch*, a separate mechanism from the RPC-level
  // check removed above.
  assert.match(elevationService, /"installer\.execute"/);
});

test("installer shows real, polled step/percent progress during execution, not a fake bar", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");
  const rpc = readApp("src/server/rpc/InstallerRpc.js");
  const service = readApp("src/server/services/InstallerService.js");
  const daemon = readRepo("mkosi.extra/usr/lib/appmage/appmage-installerd.py");
  // ExecutePlan's coexist-install branch runs on a background thread and
  // returns {started: true} immediately -- otherwise dbus-python's
  // single-threaded GLib mainloop can't answer GetExecutionProgress
  // polls at all while the (potentially minutes-long) install is still
  // running synchronously in the same handler.
  // Every run starts through start_execution (a background thread holding the logind inhibitor).
  assert.match(daemon, /threading\.Thread\(target=held, daemon=True\)/);
  assert.match(daemon, /self\.start_execution\(self\._run_coexist_execution, plan\)/);
  assert.match(daemon, /def GetExecutionProgress/);
  assert.match(daemon, /def dd_with_progress/);
  assert.match(rpc, /getExecutionProgress/);
  assert.match(service, /getExecutionProgress/);
  assert.match(source, /pollExecutionProgress/);
  assert.match(source, /installer-progress-bar-fill/);
  // An outright poll failure is success only right after the daemon's
  // final working step (it stops itself once the install completes);
  // anywhere earlier it is lost contact, never success.
  // Behaviour is covered in installer-component.test.js.
  assert.match(source, /if \(isFinalExecutionStep\(lastProgress\)\) return \{ rebootRequired: true \};/);
  assert.doesNotMatch(source, /catch \{\s*if \(this\._installerDisposed\) throw [^\n]+\n\s*return \{ rebootRequired: true \};/);
});

test("erase-install also runs threaded with real byte-level progress, not a synchronous blocking write", () => {
  const daemon = readRepo("mkosi.extra/usr/lib/appmage/appmage-installerd.py");
  // Regression: ExecutePlan's erase-install branch originally ran a raw
  // os.read()/os.write() copy loop directly inside the D-Bus handler --
  // fully synchronous, with zero write_execution_progress() calls
  // anywhere in it. The exact "frozen/fake progress" problem already
  // fixed for coexist-install was never carried over to erase-install
  // at all, confirmed by reading the code directly, not assumed.
  assert.match(daemon, /def execute_erase_install\(plan\)/);
  assert.match(daemon, /self\.start_execution\(self\._run_erase_execution, plan\)/);
  // Source is the live boot medium's own partitions, copied one by one
  // into the installer's own slot layout (erase_layout(),
  // image-size-and-partition-layout.md §5), not a staged payload file.
  // partition_copy() decides how many bytes (the payload, or a FAT ESP's used
  // clusters) and whether a zero-block skip is safe (§5.1).
  assert.match(daemon, /partition_copy\(part\["copyFrom"\], part\["copyBytes"\]/);
  assert.match(daemon, /dd_with_progress\(part\["copyFrom"\], devices\[part\["role"\]\], copy_bytes/);
  assert.doesNotMatch(daemon, /while chunk := os\.read\(source_fd/);
});

test("the window shows the daemon's one overall percent as it is, in the bar and in the text", () => {
  // Regression, recorded live 2026-12-17: the window gave every step an equal share and put the
  // step's own percent inside it, so an erase install went 39% -> 20% -> 40% and ended at 120%.
  // The share of each step is the daemon's to know (appmage_install_progress.py).
  const source = readApp("src/client/components/OsInstallerApp.js");
  const render = source.match(/\n  renderInstallProgress\(\) \{[\s\S]*?\n  \}/)?.[0] || "";
  assert.match(render, /inline-size:\$\{percent \?\? 0\}%/);
  assert.match(render, /\$\{percent\}%/);
  assert.doesNotMatch(render, /stepSpan|stepPercent|100 \/ progress\.stepTotal/);
});

test("installer keeps language, keyboard, time zone and formats on one page, and computer name is only ever derived from the user's own name", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");
  assert.match(source, /renderLanguageForm/);
  assert.doesNotMatch(source, /renderTimezoneForm|installer-timezone-form/, "the time zone is a row of Language, region and time");
  assert.doesNotMatch(source, /renderRegionForm/);
  // Regression: a random-name default (e.g. "arjun-pc") contradicted the
  // computer-name field's own promise ("Suggested from your name") --
  // must start empty and only ever be auto-filled by the fullName input
  // handler below, never a hardcoded literal or a random generator.
  assert.match(source, /computerName: ""/);
  assert.doesNotMatch(source, /computerName: "appmage"/);
  assert.doesNotMatch(source, /generateComputerName/);
  assert.match(source, /data-password-toggle/);
  assert.match(source, /this\.appClient\?\.tx\?\.setLanguage/);
});

test("the time zone screen uses the shared picker (search by city or country), not a region-grouped <select>", () => {
  // The 400-row region <select> was "ancient". The installer and Settings share
  // OsTimezonePicker (tests: system-ui-server/tests/timezone-picker.test.js, installer-timezone.test.js).
  const source = readApp("src/client/components/TimezonePicker.js");
  assert.match(source, /from "@appmage\/app-sdk\/timezone-picker"/);
  assert.match(source, /idPrefix: "installer-timezone"/);
  assert.doesNotMatch(source, /<select|optgroup/);
});

test("coexistence panel renders a real disk-usage bar reflecting the current selection, not a bare slider", () => {
  const source = readApp("src/client/components/CoexistencePanel.js");
  assert.match(source, /export function diskUsageSegments/);
  assert.match(source, /installer-disk-usage-bar/);
  assert.match(source, /data-usage-appmage/);
  assert.match(source, /data-usage-free/);
  assert.match(source, /refreshUsageBar/);
});

test("installer shows a real feature showcase during execution, not a fake progress percentage", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");
  const showcase = readApp("src/client/components/featureShowcase.js");
  assert.match(source, /renderInstallProgress/);
  assert.match(source, /showcaseTimer/);
  assert.doesNotMatch(source, /progress.*value=.*%|%.*complete/i);
  assert.match(showcase, /export const FEATURE_SHOWCASE/);
});

test("installer wires the coexistence flow through reusable components, not inline in the mega-component", () => {
  const source = readApp("src/client/components/OsInstallerApp.js");
  assert.match(source, /import \{ installOptions, renderInstallOptions, attachInstallOptionEvents, awaitsCheck, optionText, driveName, eraseWarningText \} from "\.\/InstallOptions\.js";/);
  assert.match(source, /import \{ defaultStrategy, renderStrategyForm, attachStrategyEvents, renderReview, canConfirmStrategy, renderReinstallReview \} from "\.\/CoexistencePanel\.js";/);
  assert.match(source, /InstallerRpc\.createCoexistPlan/);
  // The stick the live system runs from is never unmounted or powered off.
  assert.doesNotMatch(source, /InstallerRpc\.ejectMedia|autoEjectMedia/);
  assert.match(source, /option\?\.kind === "coexist" && this\.coexistStrategy \? renderStrategyForm/);
  assert.match(source, /option\.kind === "coexist"\) details = renderReview\(/);
  assert.doesNotMatch(source, /class="installer-disk[^"]*"><div class="installer-disk-icon">/); // disk cards must come from the shared component, not be re-inlined here
});

test("coexistence components exist and stay decoupled from the installer app shell", () => {
  const diskSelector = readApp("src/client/components/DiskTargetSelector.js");
  const coexistPanel = readApp("src/client/components/CoexistencePanel.js");
  assert.doesNotMatch(diskSelector, /OsAppShellBase|OsInstallerApp/);
  assert.doesNotMatch(coexistPanel, /OsAppShellBase|OsInstallerApp/);
  assert.match(diskSelector, /export function renderDiskList/);
  assert.match(diskSelector, /export function attachDiskListEvents/);
  assert.match(coexistPanel, /export function renderStrategyForm/);
  assert.match(coexistPanel, /export function renderReview/);
  assert.match(coexistPanel, /export function canConfirmStrategy/);
});

test("Quick Settings can persist a validated OSPortal override above the image default", () => {
  const quick = readApp("../desktop-shell/src/client/components/overlays/OsQuickSettings.js");
  const addressCard = readApp("../settings/src/client/components/panels/ServerAddressCard.js");
  const rpc = readApp("src/server/rpc/SupernetRpc.js");
  const service = readApp("src/server/services/OSSupernet.js");

  // The address is edited on Settings › AppMage Account (ServerAddressCard.js), never in Quick
  // Settings, whose account detail has one button that opens that page.
  assert.match(quick, /data-open-settings="appmage-account"/);
  assert.doesNotMatch(quick, /portal-connection|Portal Connection/);
  assert.match(addressCard, /SupernetRpc\.setPortalUrl/);
  assert.match(rpc, /Use HTTPS, or a local development endpoint/);
  // Portal URL resolution moved to Root1 (system_config.resolve_portal_url())
  // as the single machine-wide source of truth -- both this session-layer
  // call and the OS-update engine (no user session to ask) resolve through
  // it. No per-user OSConfigurationService override anymore.
  assert.match(service, /system-portal-get/);
  assert.match(service, /BUILD_DEFAULT_PORTAL_URL/);
});
