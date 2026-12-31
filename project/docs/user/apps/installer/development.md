---
title: Installer development
description: App-private frontend/backend loading with unchanged native installation boundaries.
guide: developer
version: 0.2.0
last_updated: 2026-12-29
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/installer/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/first-run-experience-and-connectivity.md`

# Ownership

This package owns its root/layout, the step helpers (`BeforeYouStart.js`,
`InstallOptions.js`, `ComesWithYou.js`), disk/coexistence/network render helpers, the
time zone wrapper (`TimezonePicker.js`: installer ids and the guess before a choice, over the
shared `@appmage/app-sdk/timezone-picker`, which Settings › Date & Time also uses), the
formats wrapper (`FormatsPicker.js`, over the shared `@appmage/app-sdk/region-formats`, which
Settings › Language & Region also uses),
showcase data, RPC and session service, linked Markdown and tests. Shared branding,
SystemRpc/network control, session actions, root installer daemon/CLI, polkit and
image/provisioning tools remain with the OS. No app-specific vendor bundle or
second AI description/catalog is introduced.

Host availability consumers use the generated lazy service's qualified identity;
there is no global compatibility alias. Installed-marker checks use [asynchronous
filesystem APIs](https://nodejs.org/api/fs.html). Status reports unavailable on
installed systems, whose launcher/launch path hides and refuses Installer;
planning and mutation still refuse before
calling the existing privileged installerctl. Runtime Zod and polkit remain
authoritative. No installation algorithm or daemon permissions change here.

`just test-app org.appmage.Installer` covers real client strategy calculations,
existing installer/image guard regressions, shared command/state execution and
private service availability. `just test-installer-live <instance> <uid>` is
read-only: installed systems verify backend/launcher/launch denial, live systems verify
welcome/language presentation. It never plans or executes, enters passwords,
changes networking/language settings or reboots. Actual erase,
coexistence, portable setup and power transitions require separately authorized
owned-disk tests through the existing installer E2E tooling.

# The three steps and what they call

`OsInstallerApp` keeps one view per step (`how`, `who`, `review`) plus
the first-run views and the Change targets (`language`, `timezone`, `formats`, `network`,
which return to `returnView`). `installOptions(disks, status)` decides the
cards and the recommendation; the daemon re-checks everything when it makes the
plan. Step 2's Continue opens Review, reads `getCarryOver` and makes the plan
(`createErasePlan`, `createCoexistPlan`, `createManualPlan`, `createReinstallPlan` with
`profile.carry: {files, settings}` and `profile.keepSignedIn`, or
`createPortablePlan` with `profile.keepSignedIn`); Review executes it.

Review's **Comes with you** row (`ComesWithYou.js`, since 2026-12-16; it
replaced the old step 3) renders one line of real values and a Change that
opens the choices in place (`carryOpen`): files (only when some were saved;
`filesCarryable()`), settings, Keep me signed in (`#installer-keep-signed-in`,
the only copy of that control), saved Wi-Fi names (`summary.wifi.names`) and the
region values with their Change. Each switch calls `changeCarry()`, which makes
the plan again. `planProfile()` sends `previousPlan` (the last plan's id only) and
`appmage-installerd`'s `plan_key()` reuses that plan's recovery key when the
target, the username and the D-Bus caller are the same (a reinstall-keep plan
carries it forward unused); otherwise it makes a new key and the plan says
`recoveryKeyChanged`: a key was made before, and this is another one. While an
installation runs, and after it failed, the daemon keeps the used plan's key (no
password, no account), so trying again keeps the key; a success drops it.

The person must have looked at exactly the key that will lock the drive. The window
remembers the key it last showed (module scope only, `seenRecoveryKey`) and compares
it with the plan's key; no flag or plan id stands in for that. Install now shows the
key first when they differ, and doesn't install when the key can't be read or shown.
Review's key row then says that the key changed, until the new one was shown (Save
to a USB drive is inside that screen). A window opened again knows no earlier key and
takes the daemon's `recoveryKeyChanged`. After a failure, Install now makes a new plan
by itself, because a plan runs once. Opening
"Comes with you" calls `revealCarryPanel()` (`scrollIntoView`, instant under
reduced motion); the page scrolls, never a box inside the row. The row, its panel,
list and rows are flex, not grid: WebKitGTK sized the nested grid rows from a
near-zero width and drew the open panel blank. Review has no acknowledgement box:
`installNow()` asks once on every path with `installConfirmation()` (the drive's
`driveName()`, the same "model · size" the picker shows, what happens as the
message and items, the action as the primary label, `destructiveDialog` only for
erase and reinstall-reset) and `focusCancel: true` in the shared dialog. The
daemon still checks the plan when it runs. While a
browser sign-in is open the page waits for `appmage-account-changed` (sent on every
end of the flow) and looks once more at the 10-minute deadline; it does not poll. `planProfile()` is the one place that adds `keepSignedIn`, on
every path, when signed in and the path can carry it; `signInCarryReason()`
gives the reason when it can't (keeping an earlier AppMageOS account). The
portable USB path carries the sign-in the same way: `InstallerService.withAccount`,
`CreatePortablePlan`'s `carried()` and `apply_portable_profile` sending
`appmageAccount` to `appmage-userctl create` on stdin.

Carrying files: `InstallerService.carryOverSummary()` (`InstallerRpc.getCarryOver`,
read-only) sizes the live home's folders within a deadline; `withCarry()` turns
the choice into `carryFiles` and `portableSettings` (the snapshot from
`AccountSyncService.portableSettingsSnapshot()`). `appmage-installerd`
(`carried_files`) reads only the D-Bus caller's own live home, keeps the private
`_carry` with the plan, and passes it to `appmage-userctl create`, which writes
it into the homed skeleton (`users.carry_over_skeleton`). Keep `CARRY_FOLDERS`
and the 8 GB limit the same in `InstallerService.js` and the daemon. The settings
file is `.config/appmage/pending/portable-settings.json`, applied once by
`helpers/portable-settings-carry-over.js` in the session server.

What step 1 offers comes from the daemon (2026-12-17 end-to-end fixes on a test VM): `GetStatus`'s
`portableSetupReason` is `drive-too-small` when the boot stick is smaller than
`portable_required_bytes()` (computed from the slot constants, never a hard-coded size), and
`installOptions()` shows the portable card disabled with that reason (`PORTABLE_REASONS` in
`InstallOptions.js`); `CreatePortablePlan` refuses it with `PORTABLE_DRIVE_TOO_SMALL`. Reinstall
cards follow `detectedOperatingSystems`; `CreateReinstallPlan` finds the install with
`find_existing_appmageos_partitions()`, which also recognises an erase-installed disk (no
XBOOTLDR; its UKI is on its own ESP, refreshed with `replace-boot-images`). See
[Image size and partition layout](/docs/architecture/specs/image-size-and-partition-layout) §5.

Power and closing during an install: the daemon's `start_execution` holds a
logind block inhibitor for the run; `DesktopSessionService.requestAction`
refuses session-end and power actions while `getExecutionProgress()` says
running; the window's `AppMageWindow.onClose` hook calls
`InstallerRpc.windowClosed`, which notifies only while an install runs.

# The window

The installer always runs in its own shell process (`/usr/bin/shell --app-mode
--client-decorated --app-id org.appmage.Installer`, the `forceNative` branch of
`DesktopAppRegistryService.launchApp`) so a real install outlives the desktop
shell. It has no GTK header bar: like every other app it draws the
`OsAppShellBase` title bar (`titlebar: { title }`, no app menu) with the shared
`TitlebarControls`. Minimize, maximize, close, drag and edge resize go through
the same `AppMageWindow.control` bridge an in-shell window uses
(`setup_window_bridge` in `shell/src/supervisor.rs`), acting on the process's
own GTK toplevel. The close button closes the native window, so the
`AppMageWindow.onClose` → `InstallerRpc.windowClosed` notice runs as before.

# The page layout

Under the title bar every screen uses one layout (`OsInstallerApp.render()` and
its `styles`): a header row (`.installer-topbar`: brand, then the stepper on the
four install steps, then the Offline pill, never on the steps), one centred scrolling column
(`.installer-main` > `.installer-column`, width `--installer-column`) and a
footer bar (`.installer-navigation`) with Back at the start and the next action
at the end, aligned with the column. Each screen shows one visible title: its
own `h2`. The header `h1` (`stepTitle()`) is kept for assistive technology only,
and the install steps add "Step n of 3" above the heading. The live boot's first
screen (`isWelcomeView()`) is the brand moment above Language, region and time
(`renderLanguageForm()`, view `language`): one card with the rows stacked, the
shared time zone and formats pickers inline (`popup`, search opened by Change),
the network row first (`renderNetworkLine(phase, { finding })`, `BeforeYouStart.js`;
"Finding your time zone…" while `findingTimezone()`, at most `GEO_FINDING_MS`) and
the battery warning. The pickers' open lists float (`placeRegionList`,
`TimezonePicker.js`: fixed to the window, ≥ 320 px, upward when there is no room
below, mirrored in RTL); the region card has no backdrop filter and its column
only fades in, since either would carry the fixed list. First-run pages
(`isFirstRunPage()`, class `installer-page--first-run`) share the 820 px column
and top line, a centred heading and one card (the network page's notices, toolbar and
Wi-Fi list sit in `installer-network-card`); the footer's buttons sit on the column's edges. It is shown first from the icon too until confirmed this live session
(`regionConfirmed()`, localStorage in the in-memory live home). Review's Change
opens it with `returnView = "review"`; `backToReview()` makes a new plan when
`regionOf(profile)` differs from the plan's. Short first-run screens are centred vertically, and the install steps
start at the top so the heading stays in place between steps. The entrance
animation plays only when the screen changes, never on a redraw, and
`prefers-reduced-motion` turns it off. Spacing and sizes use `clamp()`, and the
CSS uses logical properties only, so the layout also works right to left.

Tests: `tests/installer-region-page.test.js` (the page, both entry paths, no
strip, Review's Change), `tests/installer-steps.test.js` (steps, reasons, carry, network line, Done
screen, close notice), `tests/installer-first-run.test.js` (Review's Comes with
you per state, Keep me signed in on every path), `tests/ui/eval/installer-account-step-fit.js`
(live: no page scrolling on step 2 and on Review with the row open), `tests/test_installer_inhibitor.py`,
`system-ui-server/tests/install-running-power-guard.test.js` and
`recovery-key-qr.test.js`.

# Time zone guess and regional formats

- **Location guess:** `loadInstallerGeo` calls `SystemRpc.guessLocation` when the installer
  opens and again when the network step's model reports online. The session server
  (`RegionService`, `helpers/geoip-location.js`) sends `GET https://geoip.ubuntu.com/lookup`
  only while the connectivity signal is `available`, with a 5 s deadline, once a boot (one
  more try on the next change to `available` after a failure), validates the XML
  (`<Status>OK`, `<TimeZone>`, `<CountryCode>`), keeps `{ timezone, countryCode }` in
  `$XDG_RUNTIME_DIR/appmage/location-guess.json` and logs only a code (`ok`, `timeout`,
  `http-503`, `invalid`). `suggestTimezone` ranks it after a non-UTC system zone and before
  language and keyboard; `timezoneChosen` stops every guess.
- **Formats:** `profile.formats` (`en_IN.UTF-8`) follows `formatsLocaleFor(language, zone
  country, SystemRpc.listFormatLocales)` until `formatsChosen`. A picked value is applied to the
  live session as `locale.formats` (`OSConfigurationRpc.setSetting`) and carried with the
  portable settings. The plan's profile carries `formats` (the four plan schemas declare it;
  Zod strips undeclared keys); `appmage-installerd` checks it with `LOCALE_PATTERN` and writes
  `localectl set-locale LANG=<language> LC_TIME= LC_NUMERIC= LC_MONETARY= LC_MEASUREMENT=
  LC_PAPER=<formats>` (`locale_assignments`, the portable path) and puts it in
  `firstboot-provision.json`, where `appmage-firstboot` does the same on disk installs.
- **Which formats exist:** the image generates every UTF-8 locale glibc lists for the UI
  languages (`scripts/image-size-guard.py locale-gen`: `en_IN`, `en_GB`, `es_MX`, `ar_AE`,
  `ta_LK` and so on), so no locale is added for this; one the system lacks is never offered.

## Refusals: one source for window, `os-cfg` and Assistant

`InstallerRpc.listDisks` answers at once and gives each drive with another system
`alongside: { checking: true }`. The window then asks `InstallerRpc.checkAlongside` for one
drive after the other: `refused` is null or the code with which `createCoexistPlan` would
refuse now, `reason` the sentence. When nothing is refused, `space` has the sizes that can really be
installed (`choices`: `bytes`, and `toBytes` when the other system's partition has to be made smaller for it).
`appmage-installerd` tries each one with the rule that places the partitions, so free space in several pieces is
never counted as one. The slider offers only these sizes; do not work out sizes in the window. While a check runs nothing is recommended that its answer
could change, and a late answer never changes a choice. Every error of the service has a code and, as its message, the sentence from
`installerErrors.js`, which the service reads too (`InstallerService.sentence()`). A failed
installation's progress has the sentence in `reason`. A new code needs its sentence only there.

## Choosing partitions yourself

`ManualPartitionsPanel.js` only shows what the installer service answers. The page
sends the choices (`{"p3": "use"}`) to `InstallerRpc.checkPartitionChoices` after
every change; the service returns the rows, the lists for Review, the problems that
stop the plan and the notices. The plan itself (`createManualPlan`) uses the same code.
The rules and the partition table write are in `appmage_manual_partitions.py`, which
starts no program and works on a disk image file, so
`tests/test_installer_manual_partitions.py` can cut the write after every sector.
Specification: `project/docs/architecture/specs/installer-manual-partitioning.md`.
