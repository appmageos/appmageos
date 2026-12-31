---
title: Release Notes
description: What changed in each published AppMageOS release, newest first.
guide: user
version: 0.4.0
last_updated: 2026-12-31
maturity: implemented
---

# Release Notes

This page lists every published AppMageOS release, newest first. See
[Downloads](/downloads) for the current release image.

## v0.4.0 — 2026-12-31 {#v0-4-0}

AppMageOS 0.4 is about daily work. Unsaved work comes back after a crash, Mail, Files, Chat, Calendar and Office do much more, and laptops work with a second monitor or a projector. It also contains security improvements, so please install it on every computer that runs an earlier 0.3 version.

[Download AppMageOS-0.4.0-x86_64.img.xz](/artifacts/public/AppMageOS-0.4.0-x86_64.img.xz)
([SHA-256](/artifacts/public/AppMageOS-0.4.0-x86_64.img.xz.sha256),
[signature](/artifacts/public/AppMageOS-0.4.0-x86_64.img.xz.sig),
[download signing key](/artifacts/public/AppMageOS-download-signing-key.pem)).
This is the current release; [Downloads](/downloads) always points here too. How to
check the signature is in [Download and Verify](./getting-started/download-and-verify.md).
If you already have 0.3.0 or 0.3.1, open Settings > Updates instead. A 0.2 computer can't
update: back up your files and install from the download.

**Before you update from 0.3, unplug every other USB stick or drive that has AppMageOS on it**, also the stick you installed from. With one connected, 0.3 can choose the wrong drive for the update. From 0.4 on this doesn't matter any more.

### The biggest changes

- **Unsaved work comes back after a crash** in Office, Text Editor, Photos, Draw and the screenshot editor.
- **Files does what you expect.** USB sticks, cards and disks appear by themselves, and Eject says when you can pull them out. Undo takes back a rename, a move or a move to the Trash. Copies show their progress and can be cancelled, and pictures and videos have small previews.
- **Mail for every day.** All new mail arrives, not just the newest 50. Mail works offline, waits a few seconds after Send so that you can undo, and can send later, snooze, sort by rules and block a sender. Unsent mails wait in an Outbox with the reason.
- **Second monitors and projectors.** `Super+P` chooses laptop screen, same picture, extended desktop or second display. Presentation mode keeps the screen on and holds notifications back. Panels, workspaces and brightness can be set for each monitor.
- **Office works on real files.** Sort, Filter, Print, Export as PDF, comments and templates work. Track Changes marks what you change. Highlights, notes and drawings are saved in the PDF. Before Office saves a Word document, it says what it can't keep.
- **Chat** has voice messages, forwarding, pasted pictures, mute, mark as unread and group members, and sends several files at once.
- **Calendar and Contacts stay the same as your account on both sides**, also with Nextcloud and other CalDAV and CardDAV servers. Reminders appear, and events can repeat every weekday or every few weeks.
- **The Assistant can do more, and asks before what matters.** It works with documents, spreadsheets and PDFs, Browser tabs and downloads, mail and most of Settings. Installing from the store, publishing, erasing a drive or pairing a device gets a card that names exactly what will happen, each time.
- **App Center keeps apps up to date by itself**, with one button to update everything and a switch to turn it off.
- **More memory stays free:** about 260 MB more right after you sign in on a laptop with 8 GB.

### Two faults of 0.3.1 you should know about

- **Power mode and automatic network time had no effect in 0.3.1.** The system refused the change, although the power tile showed the new mode. Both work now. Changing the power mode needs you at the computer's own screen; an administrator approves turning network time off or on.
- **Closing a Machines window could end the desktop in 0.3.1.** When the window showed the display of a virtual machine, the whole session could end with every open app. This is repaired.

### Desktop

- Choose a place for a window with a right-click on its title bar or Alt+Space: a half, a third, a quarter, or all windows tiled.
- Several keyboard layouts, switched with Super+Space, in the panel or on the sign-in screen.
- The brightness and microphone keys of a laptop work, and media keys control whatever plays. A small display shows the new level.
- Files on the desktop can be selected together, renamed, copied and dragged.
- The panel calendar shows events and other months. The weather is for your own city.
- Night light has a warmth and times. The clock can be set by hand.
- The launcher finds apps every time and opens faster. Search in Files works again; in 0.3.1 every search failed.
- Global shortcuts you choose in Settings work at once and stay. A background you choose stays too.
- Log out, restart and shut down ask one question about unsaved work in all apps.
- The lock screen has a power button, and your photo can be on the sign-in screen.
- Your phone companion MageLink is now called **AppMage Link**. Paired phones and browsers stay paired.

### Apps

- **Help** is an app of its own. It searches the guides of every app and works without the internet.
- **Browser:** spell check in English and Spanish, bookmarks from and to other browsers, a whole page saved in one file, and every window brings back its own tabs. It searches with the engine you chose.
- **Text Editor** prints, compares your text with a version that changed on the disk, and keeps a file's line endings and encoding.
- **Photos** shows folders and slideshows and keeps your edits when you switch tabs.
- **Media** has subtitles, your own library folders and playlists you can reorder, and goes on when a file can't be played.
- **Camera** records sound, and a recording is saved when you close the window. Screen recordings can include your camera.
- **Studio** takes your own videos, pictures and music, with titles, fades, undo, split and captions you type.
- **Wallet** imports passwords from other browsers and password managers, and the Browser offers them.
- **Scanner** puts several pages into one PDF. **Draw** takes pictures and Excalidraw files. **Calculator** has percent, degrees and radians, and its wrong answers are repaired.
- **Phone** shows numbers instead of technical addresses, and finds people on the dial pad by name.
- **Terminal** asks before it closes a tab with a running program. A program that runs out of memory ends alone.

### Machines and Boxes

- Virtual machines start on installed computers. You can change one later: installer discs, shared folders, USB devices, a larger disk. A security chip (TPM), which Windows 11 needs, is available.
- Programs that expect Docker work without setting anything up.
- Boxes, Android and virtual machines use the internet and your network. If one needs a service on this computer, an administrator allows it in Settings > Firewall.
- Folders you share with a machine are for reading unless you choose otherwise. Machines you already have keep their setting.

### Voice

- "Hey AppMage" wakes by mistake far less often, and sound that the computer plays no longer wakes the Assistant.
- If you like, the Assistant can speak with a voice that runs on this computer. It is in English and off until you turn it on in Settings > AI Agent > Voice on this computer.

### Installing

- You can choose partitions yourself.
- Next to Windows or another Linux, the installer offers only sizes that really fit, and makes the other system smaller only when that is needed. It refuses when that would be unsafe, for example when Windows is hibernated. It says why and what to do.
- The recovery key question at startup says why it appears. A slow security chip gets a second chance before the question comes.

### After you update

- **Update all your computers.** 0.4 no longer deletes settings, apps or accounts on your other computers by mistake. If a computer with 0.3 loses its list, your 0.4 computers bring larger losses back and tell you.
- **Containers you made in Machines:** open the page of each one once and check who can reach its ports.
- Phone opens with `Super+Shift+D` now, because `Super+P` opens the projector menu.
- Chat works with WhatsApp in this version. More services, such as Telegram, Teams and Signal, are planned for later versions.
- Some choices in Settings that did nothing are gone, for example the dock icon size, a firewall block for a single app and dynamic workspaces.

### Known limits

- **Processor:** AppMageOS runs on 64-bit Intel and AMD PCs.
- **Secure Boot:** turn it off, or enroll AppMageOS's key from the USB stick's boot menu. See [Secure Boot and AppMageOS](./getting-started/secure-boot.md).
- **Encryption** is offered during installation and isn't on by default. If you use it, keep the recovery key somewhere safe.
- **The Assistant can make mistakes,** and its control of the apps isn't fully checked yet. Look at important changes it makes.
- **Office** can't show or edit presentations. `.doc` and `.odt` files open in another app, such as LibreOffice, which App Center offers. PDFs with a password can't be opened.
- **Microsoft accounts** can be connected in Settings, but this wasn't tried with a real mailbox yet. A work or school account usually needs its administrator's permission first.
- **Metered networks:** a phone's hotspot isn't recognised as one. Turn off automatic app updates and backups while your data is limited.
- **Scanner and Print Queue** weren't tried with a real scanner or printer yet.
- There is no VPN, no Wi-Fi hotspot and no company or university Wi-Fi with a user name yet, and no typing of Chinese, Japanese or Korean.
- Encrypted USB sticks don't open in Files.
- Apps installed from the store each have a page process of their own, so one that hangs leaves the others alone. An open one needs more memory for it.
- If the screen turns off during a recording, the rest of the video can flicker. Keep the screen on while you record.
- Windows apps run through Wine, and one person at a time can use Android on a computer.

## v0.3.1 — 2026-12-24 {#v0-3-1}

This is a security release. Please install it on every computer that runs 0.3.0. It also repairs faults in remote desktop, Boxes, Mail, Chat and Calendar. We'll describe the security repairs in detail once people have had time to update.

[Download AppMageOS-0.3.1-x86_64.img.xz](/artifacts/public/AppMageOS-0.3.1-x86_64.img.xz)
([SHA-256](/artifacts/public/AppMageOS-0.3.1-x86_64.img.xz.sha256),
[signature](/artifacts/public/AppMageOS-0.3.1-x86_64.img.xz.sig),
[download signing key](/artifacts/public/AppMageOS-download-signing-key.pem)).
How to
check the signature is in [Download and Verify](./getting-started/download-and-verify.md).
If you already have 0.3.0, open Settings > Updates instead. A 0.2 computer can't
update: back up your files and install from the download.

### Before you update

- **Virtual machines.** In 0.3.0, a virtual machine made with the recommended setting is erased with its disk when it stops, also when the computer restarts. Restarting into this update does that one last time: copy the files you need out of it while it still runs. From 0.3.1 on, a virtual machine keeps its disk when it stops.
- **A computer you use from far away.** After the update, its desktop needs one yes on its own screen for each new phone or browser. A phone you allowed there before keeps working with a current phone app. Do the rest while you're at the computer, or ask somebody there. If nobody is there, open a new private desktop with the computer's password and set Settings > Paired devices > Devices this computer can't recognise to Allow. Then anyone signed in to your account can open that desktop.
- **Programs that other computers reach.** The firewall now closes every port that AppMageOS doesn't need itself. If other computers use a server on this one, also in a container or virtual machine, allow its port in Settings > Firewall. Remote login (SSH) stays open if you turned it on.

### Pair a phone or browser once

- A new phone or browser is asked about once: "Pair this device?", with switches for Screen and control and for the Assistant. If you allow and remember it, it connects without a question after that.
- The camera of a phone allowed for Screen and control starts without a question too, also if you allowed the phone in 0.3.0. The panel shows a sign while it is on.
- Settings > Paired devices shows every device. Set each part to Allow, Ask or Off, or choose Forget this device.
- Private browser windows and older versions of the phone app are asked about each time.

### What asks now

- Downloading a system update, starting or stopping a subsystem, and adding, removing or pausing a printer ask for an administrator. Automatic updates and printing go on without a question.
- Clearing a conversation with the Assistant, clearing a drawing, removing an app and emptying the Trash in Settings ask first.
- The Assistant asks before it sends anything in your name, and before it opens a web address it put together after reading your mail, files or a page. Reminders and jobs from 0.3.0 may ask once more.
- An installed app names each site it uses and asks before its first request. An app that asked only for network access has no internet until its maker publishes an update.
- Only you can install an unsigned app, in App Center > My creations, with a warning each time.
- Another program that wants to record the screen has to ask you. For websites you may see two questions.
- Mail connects only to servers with a valid certificate. With a self-signed one it stops with a message. Calendar and cloud servers outside your local network need https.

### Repaired

- Remote desktop: it connects again, also when the screens are asleep, the picture appears at once, and with several monitors it shows the main one. Scrolling and gestures from a phone feel like on a laptop touchpad.
- Unsaved work: Cancel and Escape in the question about it keep the window open. Save closes only once the file is stored.
- Office: saving writes the whole document, and spreadsheets can be saved. A file Office can't read shows why instead of sample content. If an earlier version emptied a document, Office offers its content back when it still has a copy. Often it doesn't; then use a backup.
- Draw and Text Editor: a file they can't store without damage is no longer written over. Draw refuses it, and Text Editor opens text that isn't UTF-8 for reading only.
- Office: text documents no longer mix. Neither the offer to restore unsaved text nor the version history shows another document's text, and saving keeps a file's permissions.
- Boxes: Arch Boxes install packages again, and Boxes with shared folders start after a restart.
- Calendar and Mail: changing one event of a series leaves the others alone, guests stay invited, and mail goes out only from the account you chose, to the people and with the files the draft shows.
- Chat: chats are no longer deleted when the list of accounts can't be read, and an attached file stays with its own chat.
- Browser: deleting the last hour of history keeps the older history.
- Apps that vanished from the launcher after you allowed a new publisher are back. Apps you set to start at login now really start; turn them off in Settings > Startup Applications.
- Other programs can open web links, HTML files, folders, pictures and text files again.
- Two monitors: panel and menus appear however the monitors are arranged, and the arrangement stays after the monitors slept.
- Encrypted computers with a slow security chip no longer ask for the recovery key at every start, or stop at the start picture. Going back to 0.3.0 brings that fault back, so keep your recovery key.

### Known limits

- If 0.3.1 doesn't start on your computer, 0.3.0 starts again by itself with everything in place. Settings may go on saying that 0.3.1 is being tried.
- Not every fault we know in the built-in apps is repaired yet. Keep a copy of important files, and save before you close anything.
- Alt+F4, Close in the dock and logging out don't ask about unsaved work. Text you never saved can be lost in a crash. Closing a terminal ends the program in it.
- Files: a copy or move that takes longer than 25 seconds is shown as failed although it goes on. With more than 50 items, the rest isn't started. Check the result before you delete the originals.
- Mail: attachments you receive aren't shown, and only the newest 50 mails are. Drafts, and mails that couldn't be sent, can be lost.
- Calendar: a new event can be missing from your online calendar or be there twice. Beyond 250 events some aren't shown, and a reminder can be missed.
- Chat: a message that couldn't be sent loses its text. Starting a chat that already exists resets it.
- Photos: edits are lost when you switch tabs or choose Save while closing. Save first.
- Camera: closing the app or changing the camera loses a running recording.
- Screenshots: Escape drops what you drew on one.
- Browser: closing a tab doesn't ask about text you typed in a page.
- Contacts: correcting a synced contact can add it a second time.
- A mail, phone or chat link in another program opens the app, but without the address.
- Office keeps no recovery copy: unsaved changes are lost if it or the computer stops unexpectedly. The version history of a text document covers only the time it is open.
- Office can't open presentations, and comments in a text document aren't saved. Draw can't open files made with Excalidraw.
- Claude Code and Codex don't work in the Assistant yet. Open them from App Center to use them in the Terminal.
- Right after signing in, the question about a new device may need a mouse click before the keyboard works.
- Disk encryption protects your files when the drive is taken out of the computer. It doesn't promise the same against someone who has the whole computer.
- USB sticks and drives don't open by themselves in Files yet, and Safe Eject there doesn't work. An administrator can open them in Settings > Disks & Partitions.
- "Start at login" doesn't work yet for programs that aren't AppMageOS's own: it opens an AppMageOS window instead of the program.
- A shared desktop nobody looks at closes after 10 minutes. A private desktop stays open.
- Sharing your screen with a website often fails or shows a black picture. Try again, or restart the Browser. AppMageOS's own recordings, screenshots and remote desktop aren't affected.
- If the screen turns off during a recording, the rest of the video can flicker or stay black. Keep the screen on while you record.
- When one screen share or recording ends, others running at the same time can end too. Start them again if that happens.

## v0.3.0 — 2026-12-19 {#v0-3-0}

[Download AppMageOS-0.3.0-x86_64.img.xz](/artifacts/public/AppMageOS-0.3.0-x86_64.img.xz)
([SHA-256](/artifacts/public/AppMageOS-0.3.0-x86_64.img.xz.sha256),
[signature](/artifacts/public/AppMageOS-0.3.0-x86_64.img.xz.sig),
[download signing key](/artifacts/public/AppMageOS-download-signing-key.pem)). How to check the signature is in
[Download and Verify](./getting-started/download-and-verify.md). The download
signing key's SHA-256 fingerprint is
`886df6bb2dd1c7d9cb220929ccff72ff3e0524d2542fe51cbc20ed638088ba90`.

AppMageOS 0.3 replaces 0.2. Your computers now work together through one
AppMage Account, and the Assistant can take on longer work.

**Coming from 0.2: please reinstall**

- A 0.2 computer cannot update to 0.3. We moved release signing to new keys
  kept in a hardware key, and 0.2 only trusts the old ones. We're sorry: we
  promised 0.2 would keep updating, and it can't. Back up your files, then
  install 0.3 from a new download. Your AppMage Account stays as it is: sign
  in during setup and the computer joins it again.
- From 0.3 on, updates are signed with the new keys, so this won't happen
  again.

**AppMage Account and your computers**

- The account is now called **AppMage Account** on your computer and
  **MageLink** on the web. Add it in Settings → AppMage Account; the computer
  joins on its own.
- **Sync between computers.** Choose what follows you: bookmarks and tabs,
  settings, apps, Wi-Fi and online accounts. History and copied text are off
  until you turn them on. Unlock a new computer by approving it on another
  device or with your recovery code.
- If your account reports a computer lost, it locks every session on it.
- **Use your phone with your computer** through MageLink: as a touchpad,
  keyboard or webcam (it asks first), to chat with the Assistant and to get
  its notifications. Manage devices in Settings → Connected devices.
- **AppMage mesh** connects your computers directly where it can, and through
  a relay where it can't. Its status is in Settings and Quick Settings.

**The Assistant**

- Choose how much it may do on its own: **Assisted** asks before changes,
  **Auto** has a reviewer check each step, **Locked** keeps it read-only. It
  asks once, up front, for what a task needs.
- It remembers past conversations, searches the web, and shows its sources.
- It can hand parts of a task to helpers, keep working after you close its
  window, and wake up on a schedule or when something happens.
- **Voice**: say "Hey AppMage", or "Hey Spark" for the avatar, or press
  Super+Shift+A. Talk over a reply to change course.
- It can place phone calls for you, after you approve the call plan.
- **AppMage Cloud** is the default AI service, through your account. Settings
  shows how much you use.

**Make your own**

- Ask the Assistant to make an app, widget or theme. It builds and installs
  it, and you can publish it from App Center → **My creations**.
- Install a website as an app, with its own icon and window.
- **Studio**, a new app for making videos on your computer: timeline,
  captions, narration and sound.
- **Projects** keeps tasks, documents and milestones together, and the
  Assistant can manage them for you.

**Apps in Boxes**

- Install Android, Windows and Linux (Ubuntu or Arch) apps from App Center.
  They run in **Boxes**, which you manage in Machines. App Center shows the
  download size and permissions before the first install.
- A Box reaches only the folders you share with it, and keeps its own
  secrets.

**Desktop**

- Arrange windows in slots and tiles, snap them to a grid, and save
  layouts. Windows remember where they were.
- Live previews when you hover over the dock, Quick Look from search and the
  file picker, a keyboard shortcut sheet and clipboard history.
- New themes, and themes and extensions you make yourself.
- Focus modes for notifications, reply from a notification, and a short
  summary of a busy stack.
- A new screen starts at a comfortable size worked out from how big it really is, instead of a tiny 100 %. Change it any time in Settings → Display.
- Every built-in app has the same title bar, with its main actions in it.
- Screenshots and screen recordings of a screen, a window or a webcam.
- Text Editor and Office show changes from the Assistant at once.
- Menus and panels open faster: under 150 ms, and Files and Settings in
  about a second.

**Accessibility**

- A magnifier that follows your typing, colour filters, larger pointers,
  live captions, and a screen reader switch. Built-in apps name their
  controls for screen readers.

**Security**

- On computers with a security chip, the installer can encrypt the whole
  computer. It is off by default in 0.3: turn it on in the installer's Review
  step. It unlocks by itself at startup, and the installer shows you one
  recovery key before it starts, which opens the drive if that ever fails.
  Administrators can see it again in Settings › Security. All home folders
  share the drive's space.
- Web pages run in a sandbox again, and an old way of running unchecked code
  in the panel is gone.
- Commands that run code always ask, and some approvals can only be given by
  a person.
- Settings → Security no longer claims protection it doesn't give.

**Known limitations**

- **Secure Boot**: most PCs trust only Microsoft's keys, so either turn Secure Boot off or enroll
  AppMageOS's key from the USB drive's boot menu and keep it on. See
  [Secure Boot and AppMageOS](getting-started/secure-boot.md).
- **64-bit Intel and AMD PCs only.** ARM devices come later.
- **Windows apps** run through Wine. A full Windows virtual machine for apps
  that need more is planned.
- Only one person at a time can run **Android** on a computer.
- Some firewall options for the private network (sharing your local network,
  internet gateway) are gone for now and return in a later
  release.
- The Assistant's control of individual apps has not yet been formally
  qualified on an installed system: the release check reports 2 of 27
  built-in apps qualified for 0.3.0. Check important changes the Assistant
  makes.
- **Encryption is off by default.** On some computers the security chip
  doesn't always unlock the drive at startup, and then only the recovery key
  opens it. If you turn encryption on, keep that key somewhere safe. Saving
  it to your AppMage Account comes in a later release.

## v0.2.0 — 2026-12-01 {#v0-2-0}

[Download AppMageOS-0.2.0-x86_64.img.xz](/artifacts/public/AppMageOS-0.2.0-x86_64.img.xz)
([SHA-256](/artifacts/public/AppMageOS-0.2.0-x86_64.img.xz.sha256),
[signature](/artifacts/public/AppMageOS-0.2.0-x86_64.img.xz.asc),
[release signing key](/artifacts/public/AppMageOS-release-signing-key.asc)).
How to check the signature is in
[Download and Verify](./getting-started/download-and-verify.md).

AppMageOS 0.2 is the release you can install, live in and keep up to date. It
replaces the 0.1 Technical Preview.

**The Assistant**

- An assistant built into the system. Ask in plain words and it works across
  the desktop and the built-in apps: finding files, changing settings,
  drafting messages, or carrying on with a longer task. It shows every step it
  takes, remembers your conversations, and can schedule itself to come back to
  a task later.
- **Spark**, the Assistant's animated companion on the desktop, for live
  conversations by voice or text.
- Use the AI provider you prefer, or run a model on your own computer.
- Talk to it with no account or internet service: speech recognition and the
  voice run on your computer. A wake word is available when you turn it on in
  Settings.

**New and rebuilt apps**

- **Mail** — every account in one inbox, with conversations kept together and
  fast search.
- **Contacts** — people from all your accounts in one address book, with
  duplicates easy to merge.
- **Chat & Phone** — conversations in one place, including WhatsApp, and calls
  from the desktop over your own phone service.
- **Media** — music, video and internet radio.
- **Office**, rebuilt from the ground up for documents, spreadsheets and
  presentations.
- **Browser** — part of the system, with the same look, shortcuts and dialogs
  as everything else.
- **Machines** (preview) — virtual machines and containers on your own
  computer, from one app: create them by hand or deploy a ready-made setup,
  then open each one's screen, terminal, logs and usage.
- **Experience Center** — live, interactive 3D scenes on your desktop: the
  solar system, the human body from real anatomical models, space flight and
  racing. Models are credited on screen and anything illustrative is labelled.

**Installing and updating**

- **Installing is no longer experimental.** Erase a drive and install, install
  alongside Windows or Linux and choose at startup, or reinstall over an
  existing AppMageOS — keeping your files or starting fresh. See
  [Install on Your Computer](./getting-started/manual-install.md).
- **Portable USB** — turn the drive you started from into your own AppMageOS
  that you can carry, and that receives updates.
- **System updates** download only what changed, are signed and verified, keep
  going through a dropped connection, and roll back on their own if a new
  version fails to start. See [System Updates](./settings/system-updates.md).
- Release images are now signed; the signing key's fingerprint is
  `6299 0B43 58F3 CADE EDBD  1369 F137 CA40 0AAE 9516`.

**Everywhere else**

- Every app and setting in **English, Spanish, Arabic, Tamil and Hindi**.
- **Search** from the desktop for apps, files, settings and people, with quick
  answers for sums, unit conversions and time zones.
- **Cloud drives** appear as ordinary folders, stay in sync, and can be shared
  with the other people on your computer.
- **Bluetooth** devices show up, pair, and reconnect on their own.
- Display changes now apply right away, with a countdown that puts the old
  settings back if the new ones don't work.
- Built on a fresh base: Linux 7.3, systemd 262 and WebKitGTK 2.54.

**Security**

- Accounts created on 0.1 shared one publicly known key for their default
  keyring. 0.2 replaces it with a fresh key the first time it starts, without
  losing anything stored in it.
- Administrator approval is now tied to the app that asked for it and is
  withdrawn when you lock the screen; another app can no longer reuse it.
- Installing and managing the Android and Windows subsystems goes through a
  dedicated, verified system service instead of general-purpose
  administrator access.
- **Remote login (SSH) is off by default.** Turn it on or off in Settings →
  Firewall when you need to sign in from another device; it asks for an
  administrator.

**Known limitations**

- **Secure Boot** must be turned off on most PCs before starting AppMageOS. A
  guided way to keep it on is planned.
- **Set up with a code** (installing a machine an organization has prepared)
  is a preview: it shows the setup but doesn't install yet.
- **Windows apps** run through Wine; an isolated Windows environment for the
  ones that need more is still in development.
- **64-bit Intel and AMD PCs only.** ARM devices come later.
- The Assistant's control of individual apps has not yet been formally
  qualified on an installed system: the release check reports 0 of 26
  built-in apps qualified for 0.2.0. App-by-app qualification is planned
  for 0.3; until then, check important changes the Assistant makes.

## v0.1.0 — 2026-08-14 {#v0-1-0}

[Download AppMageOS-0.1.0-x86_64.img.xz](/artifacts/public/AppMageOS-0.1.0-x86_64.img.xz)
([SHA-256](/artifacts/public/AppMageOS-0.1.0-x86_64.img.xz.sha256)).

The first published release of AppMageOS: a Technical Preview built on
Arch Linux, with a native Rust/GTK4/WebKitGTK desktop shell and a
web-native application platform.

**What's included:**

- **Live-boot installer** with a first-boot choice of trying AppMageOS
  without changing your computer, persisting to the USB drive you booted
  from, or installing to disk.
- **App Center** — one catalog and install/update/uninstall/launch flow
  across Flatpak, OCI/Podman containers, CLI tools, Windows apps (via
  Wine), and Android apps (via Waydroid), with live progress and
  disk-space checks before an install starts.
- **A full desktop environment** — panel, dock, launcher, right-click
  desktop menu, resizable widgets, and a theming system with several
  built-in presets.
- **Android and Windows subsystems** you can install, enable, disable, and
  uninstall like any other app.
- **Settings** covering display, keyboard, sound, network, timezone/locale,
  theming, user accounts, and portal connectivity.
- **Files, Terminal, and an Office/CryptPad integration** as first-party
  apps, plus native multi-user remote desktop sessions.
- **OSPortal integration** for device provisioning and remote management.

**Known limitations in this preview:**

- Flatpak install and disk-space checks use a general size estimate
  rather than each app's exact download size — an install can still fail
  partway through on a nearly-full disk even after passing the initial
  check.
- Flatpak runtimes install per-user rather than shared system-wide, so
  disk usage is higher than it needs to be with multiple user accounts.

As a Technical Preview, expect rough edges. See [Downloads](/downloads)
for the image and installation instructions.
