---
title: Settings
description: Inspect and configure user, desktop, hardware and system settings safely.
guide: user
version: 0.2.0
last_updated: 2026-12-17
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Settings

Prefer structured OS commands and RPCs for backend-only work. Open Settings when
the user's visible panel should change; its URL `/settings` is the entrypoint,
not a URL route for every panel. Discover panel IDs and semantic command/state
schemas from the generated app contract. Resolve an exact live window/controller
and generation, then verify the panel load phase: `ready`, `locked` or `unavailable`.
A locked panel is navigable, not authorized for mutation. An unavailable one doesn't
apply to this computer; the result and `settings.panels` give the reason. Never automatically approve a
native elevation request or retry an uncertain write.

Sidebar filtering and human typing use the same actual search input and rendered
buttons. Search changes no saved OS configuration. State summaries expose panel,
load phase, search (query, results, highlighted result), elevation and the last save
(`saveState`, `lastSave`), not private account records or credential data.

## Searching

Start typing anywhere outside a field, or press Ctrl+F. The sidebar shows only the pages that match
(by name or by what is on them, such as "battery" for Power), and the top match is highlighted.
Nothing opens while you type. Up and Down move the highlight, Enter opens the highlighted page and
outlines the setting on it that matches, if there is one. Escape clears the search and leaves you
on the page you were on. Clicking a page opens it. When nothing matches, the sidebar says so and
Enter does nothing. Agents use `settings.search.set`, read `settings.state`, and open the
highlighted result with `settings.search.open`.

## The title bar

The window's title bar holds Back (to the page you were on before), where you are
(`Section › Page`) and the search box (Ctrl+F, or just start typing outside a field). The lock
at the end unlocks administrator mode through the system's own password prompt. Commands:
`settings.panel.back`, `settings.search.set`, `settings.search.open`; the lock is for people only.
There is no Apply button.

## Every change applies at once

A change takes effect the moment you make it, as on a phone: a switch, a list, a slider (when you
let go), a wallpaper or a colour. A text field is saved when you leave it or press Enter, not on
every key. Settings shows "Saved" for a moment at the bottom of the page; if the change could not
be made, it says why and the page goes back to the value that is really stored. A change that
needs the administrator password asks for it at that moment.

"Saved" also means that the change works. When this computer does not accept it, for example a
screen that can't show a resolution, Settings says "That did not work, so the earlier setting is
back" and why. "Saved, but not in force everywhere" means that the change stays, but another part,
such as other programs, did not take it over. Some changes take longer: Settings then says that the
change is still being applied, and a notification tells you if it does not work. A keyboard layout
can need a new sign-in, and Settings says so.

For the firewall, the screen lock and closing the lid, Settings shows what this computer really does.
If one of them is chosen but does not work, its switch is off and the page says "Not protected" and
what to do. A notification tells you when the screen does not lock by itself.

Display changes (resolution, scale, refresh rate, rotation, position, turning a screen on or off)
also apply at once, then ask "Keep these display settings?". Without Keep within 15 seconds, or
with Revert or Escape, the previous settings come back. They also come back when you close
Settings without an answer.

You can close Settings right after a change: the window waits until it is stored, and asks if that
takes more than 3 seconds. If the change can't be stored, Settings stays open and a
message says so.

Things that only make sense together keep their own Save or Cancel inside the form: changing a
password, connecting to a new network, adding a user or an account, account details, cloud drive,
sync and backup set-up, environment variables and a Focus mode.

## What the Assistant asks you first

The Assistant can do on these pages what you can do. What matters most it asks you on a card each time, such as
erasing a drive or changing what the Assistant itself may do. Your yes counts for that one change only.
Claude Code and Codex, used as the Assistant, can't ask you this way, so they are refused such changes.

Passwords, recovery keys and the sync code are only yours to type or read. For such a step the Assistant opens the
right page with `settings.person-step.start`, points at the control, and hears only whether the step was done.

With `settings.sign-in-photo.show` it shows your photo on the sign-in screen, after you said yes.

## Saving and changes made elsewhere

A page saves only what you changed on it. If something else (the Assistant, Quick Settings, the
desktop panel or another Settings window) changed the same group of settings after the page opened,
your change keeps their changes to other options. If they changed the same option you did, nothing is
saved: Settings says the setting was changed elsewhere, names it, and reloads the page with the
current values so you can choose again. Contract: the Settings architecture spec (`settings-app.md`),
"Saving settings and concurrent writers".

When you open another page, the change you just made is saved first. If that takes longer than a few
seconds, Settings stays on the page and says that your last change is still being saved.

When a page can't read its settings, it says so and shows no controls, only **Try again**. Nothing
can be saved from it, so what is stored (for example your firewall rules) stays as it is.

Names that come from outside (Wi-Fi networks, Bluetooth devices, printers, accounts, apps, users)
are always shown as plain text.

## Settings that don't apply here

Some settings don't apply on every computer. While you try AppMageOS from its install drive,
nothing is kept after a restart, so sync, folder sync, new backup plans, your password,
adding people, publishing to the Store, system updates and Android and Windows apps
are greyed out. A computer's profile can turn things off too, and some need the internet. A greyed
page or option says why and, where there is one, offers the next step, such as Install AppMageOS
or Open Wi-Fi settings. It comes back by itself when it applies again.

- [Panel guides](settings/panels/index.md)
- [Package ownership and development](settings/development.md)

## This computer's encryption

**Security** shows whether this computer's drive is encrypted: "This computer's drive is encrypted. It unlocks automatically when it starts.", or that it is not encrypted and why (no security chip, or encryption was turned off when it was installed). Everyone sees that line. Only administrators can see the recovery key.

On an encrypted computer an administrator can choose **Show recovery key** (after confirming with an administrator password) to see it again and print it or save it to a file or a USB drive; it is never copied to the clipboard. **Make a new recovery key** replaces it: the new key is shown and the old one stops working. If Settings says that the key may have changed, choose **Show recovery key** and write down the key it shows. If the computer was reported lost, or automatic unlock could not be set up again after a startup that asked for the key, **Turn automatic unlock back on** appears. The Assistant can say whether the drive is encrypted, but it can't show or change the recovery key.

## Back up Box files

In **Backup & Restore**, choose **Set up Backup**, then **Customize**. Under **My Box homes**, select your Linux or Wine Boxes. To exclude the host home and all other sources, check **Back up only the selected Box homes**. Stay signed in and stop those Boxes before the backup runs. The archive includes guest home files and Wine prefixes. Files in linked project folders and packages installed into the guest system need separate protection. Selecting **Android data** also requires stopping Android first.

**Backup recovery key.** A backup is locked with a key sealed to this computer. When you create a plan, Settings shows a **recovery key for this backup** once, with the **backup ID**: save both away from this computer. Plans made before 0.3 show **No recovery key** and a **Create recovery key** button. If this computer's disk fails or you reinstall, choose **Attach an existing backup** on the new installation, pick the same cloud account, and type the backup ID and recovery key. Nothing in the backup changes; its snapshots appear so you can restore.

After restoring a snapshot, select **Scan staged restore data before release** and approve the scan. Once the scan passes, open **Machines** to restore the Box home. Large Box homes are scanned in groups. A single file that exceeds the scanner limit, currently 256 MiB including archive headers, blocks release of the restore. Keep a separate copy of large files.
