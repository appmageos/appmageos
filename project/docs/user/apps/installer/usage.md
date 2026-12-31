---
title: Installer workflows and safety
description: Non-mutating planning, exact-target execution and secret-safe setup discovery.
guide: user
version: 0.2.0
last_updated: 2026-12-29
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/installer/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Review before execution

Inspect availability first. On suitable live media collect the profile and exact
stable disk identity, generate the relevant plan, inspect its warnings/partition
changes, then obtain fresh authorization to execute that exact plan ID. Shrinking,
erase, reinstall/reset and portable persistence may overwrite data; never use
the current installed VM or a real user disk as a test fixture.

Track the same plan to confirmed completion or explicit failure. A dispatched
command, spinner or percentage alone is not success. When the
installer service can no longer be asked, the window says that it lost contact and
asks again; only a connection that ends after the last step counts as finished,
because the service stops itself there. That is not independent proof of
successful writes. Verify installed/provisioned output separately.

Reboot/poweroff belong to the global session RPC and require separate approval.
The UI's portable/automated previews and declared capabilities do not prove every
installation mode is qualified. Never log passwords, enrollment codes or profile
contents. Deliberate Installer state exposes presentation/readiness only.

# Errors and the USB stick

Every installer failure has a stable code. `appmage-installerd`
refuses with a D-Bus error whose message is `<CODE>: <detail>`, and a failed
background installation writes the code to its progress record.
`appmage-installerctl` prints `{"code", "detail"}` on stderr; `InstallerService`
logs the detail and gives the page only the code. The page shows the translated
sentence for that code (`installerErrors.js`), with the next step, and a generic
"restart from the USB stick" sentence for a code it does not know. A new code in
the daemon needs a sentence there; the installer tests fail otherwise.

The account password is at least 10 characters in the page, in `InstallerRpc`'s
schemas and in the daemon. Sizes are shown in decimal GB, as drives are sold.

After a disk installation nothing unmounts or powers off the USB stick: the live
system runs from it until the restart. The completion screen tells
the person to click Restart now and remove the stick once the screen goes dark;
the installed disk is first in the boot order either way. Portable setup keeps
using the stick and shows no removal notice.

# Try or Install and the AppMage Account

On a live boot the installer opens by itself once per boot (`tab=first-run`;
`InstallerService.claimTryOrInstall` decides) on its Try or Install first
screen: **Language, region and time** (the keyboard is applied at once), the network
step only when there is no internet (continuing offline is allowed), the
AppMage Account sign-in once online (optional, personal only), then **Try
AppMageOS** (closes the window to the desktop) or **Install AppMageOS** (on to
the install choices). Opened from the desktop icon it skips Try or Install and
starts with **Language, region and time**, then step 1; once that page was
confirmed in this live session (in the first screen or before), it starts at
step 1 and the page is one **Back** away.
Commands: `installer.first-run.try`, `installer.first-run.install` (it goes on
to step 1).

The pages before the install steps share one width and start their titles on
the same line. On the account step (**Optional**, "Your AppMage Account"), one
card lists what the account gives, then **Sign in to your AppMage Account**, the
large primary
button under three short benefits; **Not now** is a quiet text button. The
first Not now asks once, in the shared dialog, "Continue without your AppMage
Account?": without it there is no Assistant voice and chat unless you add your
own AI account, no settings and files following you to your other computers,
and no sign-in carried into the installed system; you can sign in, or add
your own AI account, any time in Settings. **Sign in** starts the sign-in,
only **Continue without** goes on; Escape or closing the question keeps you
on the step, and the next Not now asks again. Once answered, going back and
choosing Not now again does not ask again.

Signed in, Review's **Comes with you** row offers **Keep me signed in on the
installed system** (on by default) on every way to install, the USB drive
included; step 2 only signs in. Keeping your files on an earlier AppMageOS keeps
that account as it is, so the row says the sign-in isn't added instead. The sign-in is written
into the new home at install time and rotated at the first login;
the live session signs out after a successful install. Unticked, or when it
can't be used, the first login offers **Sign back in as <account>**. The page
never sees the token. Details: the architecture spec "AppMage Account sign-in",
section "Carried from the live session".

# The three steps

**Language, region and time** holds every setting of this computer on one page.
Its first row is the network: "Connected to the internet", or offline "No
internet. Connect to set your time zone and formats automatically — or continue
without it." with **Connect** (the network step, then back). After connecting,
it says "Finding your time zone…" for up to 5 seconds while the location is
asked, and the time zone and formats you have not picked follow the answer,
marked **Suggested**. Below are language and keyboard, then time zone and
formats, two to a row (one when narrow), and a warning to plug in under 30%
battery. Time zone and formats look like the other drop-downs: the city and its
local time, the country and its short date; the full text is in the tooltip.
Opened, each is a search with its list floating over the page. The values are read
fresh from the live session each time the window is opened or shown again. The
install steps show only the logo and the steps above them. **Review** lists the
language and keyboard, time zone and formats, each with **Change**, which opens
the page; **Done** (or Back) returns to Review. When a setting changed there,
the plan is made again (an encrypted drive keeps the same recovery key).

**Language and keyboard.** The languages are every language AppMageOS is
translated into. The keyboard list has every layout the system knows, named in
your language where a translation exists; when a layout has variants (German
without dead keys, Tamil on the Indian layout), a second list, **Keyboard
variant**, offers them, with the layout's own first. A layout or variant you
pick is used at once. With a keyboard that has no letters a to z (Tamil, Arabic,
Russian), English (US) is added next to it. The account page starts with that
one, because the username and computer name need a to z; it shows the active
keyboard, and you change it with Super+Space or the button there (for your name,
for example). The login screen starts the same way. If a keyboard could not be
turned on, the page says so and offers **Try again**, on the account page too: a
password typed with another keyboard may not work after installing.
After installing, the login screen and your desktop use the same keyboard and
language (you can change them in Settings › Language & Region).

**Time zone.** Shown as the city and its local time ("Kolkata 5:32 PM").
Until you choose one, the installer uses the live system's time zone when it is
not UTC, or, once online, the time zone of where the computer roughly is (see
"Where your computer is" below), marked **Suggested**. Your language or keyboard
alone is not enough: the field then says **Choose your time zone**, and their
country's main time zone (an Indian keyboard: Kolkata) is only listed first.
Formats are then your language's own (English: United States), not Suggested;
once a time zone is set they follow its country. You can continue without one,
but Review shows the time zone as **Not set** and **Install now** stays off
("Choose a time zone first.") until you choose one. The live session's clock is
not changed until a zone is set. Once one is picked (or the location answer fills
it), the live system uses it at once, as Settings › Date & Time does: the panel
clock, the Assistant and notifications follow, with no password. Language,
keyboard and formats are applied to the live user as soon as they are picked.
Clicking the field opens one search field in place:
type a city ("Bengaluru", "San Francisco"), a country (every zone of that
country) or an offset ("+5:30"). Each result shows the local time and UTC
offset. Arrow keys move through the results, Enter picks the highlighted one,
Escape clears the search. With nothing typed the list shows only the
suggestion, your choice, recently used zones and the other time zones of your
country. A zone you picked is kept, even if the language changes later. The
same picker is in Settings › Date & Time.

**Where your computer is.** When the computer is online (and only then), the
installer asks Ubuntu's location service (`geoip.ubuntu.com`), the same one
Ubuntu's own installer uses, once per start of the computer. This tells Ubuntu
roughly where you are, from your internet address, as visiting any website
would. The answer (a time zone and a country) is used only to suggest the time
zone and formats; your address and position are never saved or logged.
Offline, behind a network sign-in page or when the service doesn't answer
within 5 seconds, nothing is suggested from it, and it is asked once more when
the network comes back. It never replaces a time zone you picked.

**Formats.** How dates, times, numbers, currency and measurements are written,
for example "Formats: India" (16/12/2026, 1,23,456.78). Until you choose, they
follow the country of the time zone in your language: English with Kolkata
gives Indian formats, English with London British ones, Spanish with Mexico
City Mexican ones. When this system has no formats for that country in your
language, the installer uses your language's own and says so. Change opens a
search by country or language; formats you picked are never changed for you,
apply to the live session at once and are written for the installed system.
The language of the menus stays as you chose it. Settings › Language & Region
shows and changes the same formats later.

1. **How to install.** One card per way to install on this computer, with the
   recommended one selected: keep your files on an earlier AppMageOS, install
   alongside Windows or Linux (choose the space under the card), erase a
   drive, or keep using this USB drive. Drives that can't be used are listed
   with the reason. An encrypted or LVM drive can be erased, with a warning.
   Erasing a drive that holds another system or encrypted data is never the
   recommended choice. When there is too little room next to the other system,
   **Install alongside** is greyed out and says how much is missing.
   The slider under the card offers only sizes that fit. It starts with the most
   that leaves the other system's partition as it is, when there is enough free
   space for that. Free space in several pieces can't always be used in full; to
   get more, move the slider further right, and the other system's partition is
   made smaller. The page says to what size.
   It says **Checking…** while the Installer looks at the other system, which a
   slow drive takes up to two minutes for; you can choose another way meanwhile.
   It stays greyed out when the other system isn't ready, for example when
   Windows is hibernated or was cut off from power. The card then says what to
   do in that system. Do it, then choose **Check again**.
   A USB drive too small to keep AppMageOS on shows **Keep using this USB
   drive** greyed out: "This USB drive is too small to install on. Use one of
   at least 64 GB." Reinstalling is offered on a drive set up earlier with
   either **Erase** or **Install alongside**.
   The last card, **Choose partitions yourself**, lists the partitions and free
   space of a drive. Everything starts as **Keep**. Choose **Use for
   AppMageOS** for the space it may take, or **Format** to turn a partition
   into an empty drive (ext4, or exFAT to share with Windows). The page says
   how much space is still missing and what a choice means, such as "Windows
   will no longer start". Review lists what is erased, what stays and what is
   made before anything is written. If Windows uses BitLocker, have its
   recovery key ready: it may ask for it at its next start.
   The installer stops when another system on the drive is hibernated or
   wasn't shut down. It can't look into an encrypted one, so it asks you to
   confirm that you shut that system down completely.
   A Windows locked with BitLocker isn't offered under *Install alongside*;
   use *Choose partitions yourself*. An LVM partition can only be erased,
   not kept, because the installer can't tell whether its system is shut down.
2. **Your account.** Name, username, computer name and a password of at least
   10 characters. Keeping files on an earlier AppMageOS asks to confirm that
   account's password instead; when that drive is encrypted it asks for this
   computer's **recovery key** alone ("This drive is encrypted. Enter its
   recovery key to keep your files.").
3. **Review.** The summary (the drive by its name and size, as the drive list
   shows it, for example "QEMU HARDDISK · 34.4 GB"), one **Comes with you**
   row, the drive's warning (in red when it is erased), the drive's
   **Encryption** and, when it is encrypted, the recovery key.

   **Encryption** (spec "Disk Encryption and Home Storage"). On a computer
   with a working security chip (TPM2), **Encrypt this computer** is shown.
   The switch says whether it is on, and you can change it there. Turned on, everything on the drive is locked to the
   chip and opens by itself at startup, with no password, and **Install**
   first shows the recovery key to keep. While it is off, Review says "Your
   files won't be encrypted, so anyone who takes the drive out of this
   computer can read them." Without a chip (or with one that isn't working) nothing is
   asked and Review says the drive won't be encrypted. A USB drive kept with
   **Keep using this USB drive** is never encrypted. The summary row says
   "Encrypted (unlocks automatically)" or why it isn't.
   Secure Boot doesn't change any of this: an encrypted computer unlocks by
   itself with Secure Boot on or off. To set Secure Boot up anyway, see
   [Secure Boot and AppMageOS](/docs/user/getting-started/secure-boot).

   **Recovery key.** If this computer can't unlock its drive at startup (for
   example after a repair), you type this key at the startup screen. **Show
   recovery key** shows it (Hide closes it) with a QR code to scan, Print and
   **Save to a USB drive** (never the clipboard); it is never saved as a file in
   the live session's memory. **Install now** shows it first when you haven't
   looked at it yet, and doesn't install with a key that can't be read. Keep a copy away
   from this computer; administrators can see it again in Settings ›
   Security. Erasing a drive that was already encrypted makes a new key: "The
   old recovery key for this drive stops working."

   **Comes with you** says in one line what goes along, for example "Your
   files (2 GB), Your settings, Wi-Fi (Home-5G), English · English (US) ·
   Kolkata, signed in as you@example.com". Its **Change** opens the choices in
   place: files saved while trying (Desktop, Documents, Downloads, Pictures,
   Music, Videos; only when there are some; on when they fit, off over 8 GB
   with the reason), your settings (on), **Keep me signed in on the installed
   system** (when signed in, on), the saved Wi-Fi network names, and the
   language, keyboard, time zone and formats with their own Change. A switch
   makes the plan again with the same recovery key; choosing another drive or
   another username makes a new key. If you had already looked at (or saved)
   the earlier key, Review says "Your recovery key changed — the earlier one
   won't work." until you look at the new one; otherwise it says nothing. Keeping this USB drive makes a new account on
   it (not encrypted); the trial account is turned off, so files saved
   while trying stay behind there (Review says so). Opening the row brings
   its choices into view; on a small window the page scrolls (the buttons at
   the bottom stay). Apps installed while trying are reinstalled from App
   Center after the restart. Keeping your files on an earlier AppMageOS keeps
   that account as it is: the row says so, and files saved while trying are
   not taken along.

   There is no box to tick on Review. **Install now** (or **Set up this USB
   drive**) is ready once the plan is made and a time zone is set, and opens
   one confirmation: it names the drive, says exactly what happens to it, and
   has the button that does it: **Erase and install** (in red, when a drive or
   an earlier AppMageOS is erased), **Install** (alongside another system, or
   keeping your files) or **Set up this USB drive**. **Cancel** is selected, so
   Enter never starts an install, and cancelling changes nothing.

   If Review stays open for more than ten minutes, the installer checks the
   drive again and tells you so. Nothing has been installed; look through
   Review once more, then select the button again.

While an install runs, restart, shut down, sleep and log out are refused with
"AppMageOS is being installed. Restart once it finishes." The installer
service also blocks them in logind. Closing the window doesn't stop the
install; a notification says how to see its progress again. The percentage is
for the whole installation and counts what the drive has really written: it
never goes back, and 100% means it is done. On a slow drive it can stand still
for a while; the window then says what it is waiting for. Opened again during
an install, the window goes straight to the progress. If the installer service
doesn't answer, it says that it is checking and offers **Check again**; an
install that is running continues. The Done screen
lists the windows that close on restart.

# Using the keyboard

Every page works with the keyboard alone. When a page opens, its heading is
read out first; **Tab** then goes through the page's own controls in order,
ending with **Back** and **Continue**. **Enter** presses **Continue**, **Done**
or **Install now** unless you are in a field, list or button that uses Enter
itself (Install now still asks before it writes to a drive). **Alt+Left** is
**Back**. **Escape** closes an open time zone or formats list and returns to
its field; it never closes the installer. In the time zone and formats lists,
type to search, use the arrow keys, **Home** and **End**, and press **Enter**
to choose. The arrow keys move through the Wi-Fi networks and between the
ways to install. A focus ring shows only while you use the keyboard.

## With the Assistant

The Assistant can read which page the Installer shows, which ways to install
are offered here, why installing isn't possible and how far an installation is.
That view holds no name, password or drive. When you ask about your drives, it
can look up the list the installer uses.
It can set the language, keyboard, time zone, formats and what comes along,
refresh the drives, and go back and on between the first pages.

The way to install, partitions, space, encryption, your account, making the
plan, installing and showing the recovery key are always your own clicks. If
the Assistant changes something you had already reviewed, the installer goes
back to **Your account**, so you look through the review again.

## If another system stops the installation

The installer checks the other system before it writes anything, and names what is wrong.

- **Hibernated, crashed or not shut down:** start that system once and shut it down
  normally. In Windows, hold Shift while you choose Shut down.
- **Windows wants to check its disk:** let it, then start and shut Windows down once more.
- **A note of a hibernated system that isn't on any connected drive:** if that system still
  exists, connect its drive, start it and shut it down. If it is gone, tick the box under
  **How to install** that says so.
- **Checking the drive took too long:** choose **Check again**. If it happens again, the drive
  may be failing; copy your files from it first.
- **The EFI partition wasn't closed cleanly:** start the other system once and shut it
  down normally. If the message stays, that partition needs a check. In Linux, find it
  with `findmnt /boot/efi`, then run `sudo umount /boot/efi` and `sudo fsck.vfat -a` with the
  device it showed, and restart. If AppMageOS is the only system on the drive, this
  mark doesn't stop you from reinstalling it.

When you have put it right without restarting, choose **Check again**.
