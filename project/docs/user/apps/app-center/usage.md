---
title: App Center usage and safety
description: Catalog filters, task admission, administrator approval and limitations.
guide: user
version: 0.3.1
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/app-center/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safe operation

Discover lists available applications/content; Library (the `manage` view) shows
updates and installed records; My creations shows what you built. Each view
retains its search and filters. Inspect the current catalog before addressing a
record by its exact provider and ID. Details and repositories open dialogs inside
the workspace. Native chooser/administrator dialogs remain human decisions.
A link from another window, for example **Get LibreOffice** for a file no app opens, shows
the app's details here, with its size. It never installs anything.
When the app can't be shown or installed now (you are offline, Flatpak isn't ready, or no source knows
it), a line above the list names it, says why, and offers **Try again**. Agents: `linkedApp` in `appcenter.state`.

## The title bar

App Center's controls live in its title bar:

- **Discover / Library / My creations** switch views (`appcenter.view.set`). In
  a narrow window the unselected views show only their icons; on a phone the
  switch becomes a menu on the current view's name.
- **Search apps** (Ctrl+F) searches the current view (`appcenter.search.set`).
  It becomes a search button in a narrow window and opens over the whole bar;
  Escape closes it. My creations has no search.
- **The download badge** appears while something installs, updates or is
  removed, with the number of tasks; it opens the installation queue
  (`appcenter.tasks.list`).
- **The account button** shows who is signed in to the AppMage Account. Its
  menu opens the account in Settings (`appcenter.account.open`), goes to My
  creations, and holds **Unlock administrator mode**, the administrator unlock
  for host extensions. The unlock is always a human approval and never a command;
  the badge **Admin** shows while it is held.
- **≡** holds **Manage repositories**, **Manage Boxes** and **Refresh**. Choose **Manage Boxes** to open Machines and review access for an existing Box. The filters (content type,
  format or source, category) are one slim row of chips under the bar, on
  Discover and Library.

On a phone-sized window the bar is 44 px tall; minimize and maximize move into
**⋯** (its Window group) and Close stays visible.

**Cancel** shows next to the progress, on the card, in the details and in the queue, while
a change waits its turn or is still downloading. Nothing is left half installed, and an app
that was being updated keeps its version. Once the download is done the button goes away and
the change finishes. A Flatpak change can be cancelled until it ends. Agents:
`appcenter.task.cancel` with the task's id, while `appcenter.tasks` says it is `cancellable`.

Some apps carry a short note, on the card and in the details: who makes the
package, and what may not work. Steam and Heroic have one. Read it before you
install. The catalog state (`appcenter.catalog`) and `app plan` return it as
`notice`; an agent repeats it before installing.

**Remove** always asks first, and says when the app's own settings and files are
deleted with it (Windows and Android apps).

Install, uninstall, update and repository changes need explicit scope confirmation.
Operations requiring elevation fail closed if the user has not granted the
administrator unlock. Never use an agent control to bypass that approval.
Provider capabilities determine available operations; built-in/system records
must not be treated as ordinary removable packages on the immutable OS.

A verified change request means its task was admitted, not that installation
finished. Follow the task state and re-read installed records to confirm completion.
Failed/cancelled tasks are not successes. A change that failed is named on the
app's card or row, in its details and in the status line, with what to do next,
until it is tried again. A change that was cut off by a log out, a restart or a crash is
named the same way the next time, for up to a week; an update that was cut off leaves the
version you had. Agents: such a task has `problem: "INTERRUPTED"`. A Store update that needs more permissions is
reviewed in the app's details. Content application reports unsupported
independent verification where only service acceptance is available; do not
misrepresent that as observed success. Container logs and catalog/task summaries
are bounded. Launch verification observes a native window, not necessarily the
launched app's operational readiness: resolve that app separately before acting.

Library lists what is installed at once and says **Checking for updates…** until every
source has answered. Agents: `counts.checkingUpdates` in `appcenter.state`; until it is
false, `updates` may still grow. Discover lists up to 500 apps at a time and says so when
more match (`counts.total`); search or a filter finds the others.

Everything works from the keyboard: Tab goes to each app, Enter opens its details, and in a
dialog Tab stays inside and Escape closes it.

The result of something you do in an open dialog (a review, a report, a copied address, a
change that isn't possible) is shown in that dialog.

**Update all** above the list of updates starts every update there; two run at a time and
the others wait. Administrator mode is asked for once. Packages of a Linux Box are left
out, because you approve their exact changes one by one, and App Center says how many
were left. An update that fails doesn't stop the others. Agents:
`appcenter.updates.install`, which asks you every time, like every install.

## Automatic updates

Apps follow their publisher's newest version and update by themselves. **Update apps
automatically** at the top of Library turns that off for all apps; an app's details have the
same switch for that app alone. Agents: `appcenter.updates.automatic.set`, or
`app auto-updates` and `app auto-updates set` (state: `AppCenterRpc.getAutomaticUpdates`).

App Center looks a few minutes after you sign in and then every six hours, and updates one app
at a time. It waits while you are offline or on a connection known to be metered, on battery
at 30 % or less, or while another app is being changed, and it never updates an app you are
using. You see each update in the queue and can cancel it.

AppMageOS can't tell yet that a phone hotspot is metered, so updates go ahead there. Turn
**Update apps automatically** off if your data is limited.

Some updates need you. They stay under **Updates Available** with the reason, and one
notification says so:

- the new version asks for more permissions, comes from another publisher or address, or has
  another name;
- the app is a container that keeps data, because the version before may not be able to read
  that data after the update;
- Android apps, because Android can't go back to the version before;
- packages of a Linux Box, because you approve their exact changes.

A command-line tool waits until its new version is a day old, because taken-over packages are
usually withdrawn within hours. **Update** installs it at once.

If an update fails, the version you had stays, and App Center tries again after a day. A
command-line tool or a container is started once to see that it runs. App Center can't try a
desktop app for you: a version that is complete but broken shows when you open it.

Catalog I/O runs in the background so a slow provider does not keep the window
behind an opening loader. Loading/status state must be inspected before trusting
the current list. No installation is required merely to validate discovery.

## Containers

**Logs** shows the container's last lines and follows them while the view is open. If they
can't be read for a moment, the view says so and goes on trying.

**Update** shows when the container catalog names another image than the one you have, on
its card, in its details and under **Updates Available** in Library. That includes a new build
published under the same version name.

A container that keeps data stays on its major version, such as PostgreSQL 17. The next major
version is an app of its own, with its own data. Grafana, Vaultwarden and
code-server publish no such version: **Update** moves them to the newest one, whichever it is, so
back up their data first. Updating Ubuntu Toolbox or Node.js Toolbox keeps your files in its
workspace folder, but not programs you installed elsewhere in it; compiled Node.js modules may need
to be built again. When the publisher stops updating the version
you have, or an app leaves the catalog, App Center says so in Library and in the details; it
keeps working.

**CLI** opens the container's own command line (for example `redis-cli`) in a new Terminal
tab, while it runs. Agents: `appcenter.container.cli` or `AppCenterRpc.openContainerCli`.

An update of a container downloads the new version, starts it and watches it for a few
seconds. If it can't be downloaded, doesn't stay running or fails its own health check, the
version you had is put back and started again, and App Center says that the update failed.
If you log out or the computer stops in the middle, the version you had is put back the
next time App Center's service starts. When you press **Update** for a stopped container, it is not
started, so a problem in the new version only shows when you start it. An automatic update
starts it once to see that it runs, and stops it again.

The container's data stays where it is and isn't copied before an update. A new version
that changes its data (some databases do) can leave data the old one can't read, so back
up important data first.

## The AppMageOS store and My creations

The store is one of App Center's sources. Its apps, widgets and themes are
checked and reviewed before they are listed, and each is signed with its own
store key. An app installed from the store only takes updates signed with
that same key. When an update asks for more permissions than the installed
version, App Center lists them and waits for **Allow and update**. Your yes is for that list: if the
version that is then ready wants anything more, App Center asks again. Apps the
store pulls for safety are turned off on this computer within a few hours;
their data is kept. Details show the app's permissions, its ratings and
reviews (with the publisher's replies), and let you rate it once it is
installed, or report it or a review.

**My creations** lists what you built with the Assistant, one card each:
its name, kind, version and when it last changed, where it is in the store
(read from the store itself), one main action and more under the **⋯** menu.
Cards are grouped as Needs your attention, With the store, In the store and
Not published yet. Sign in with your AppMage Account there to publish: your
password goes only to that account, and this computer keeps only its sign-in.

**Publish** opens a review first: the version, the description and category
the store shows, the permissions it asks for and its screenshots. The store
needs at least one screenshot and recommends 3 to 5 (PNG or JPEG, at most
1 MiB each). **Take screenshots** opens the app's own window (or runs an
experience full screen) and takes a picture of it, once per click; themes,
widgets and applets use their check's light and dark pictures. **Add your
own** opens the file picker to choose a picture. Each picture taken or added
shows at once as a thumbnail with a note under **Screenshots**; if it can't be
taken, the dialog says why there. An app that isn't installed on this computer
offers **Install it here to take pictures** instead. If the store can't accept
the creation's id (ids starting with `org.appmage.` or `com.appmage.` are
reserved, and an app's id has three parts like `local.me.WaterTracker`), the
dialog offers a new id and **Change the id**. **Send to the store** then runs
the check and review, signs it with your publisher key for the account you are
signed in with, and sends it for review. Whatever the store answers, or
whatever goes wrong, is shown in that dialog with what to do next. When the
Assistant publishes or updates a listing for you, it asks first, and the
question names each picture that is sent, with its size.

**View review** (under **⋯**, and in the status and fix dialogs) shows the
store's review of your newest version: whether it passed, a short summary, and
five checks (Security and permissions, Privacy, Content policy, Works and
launches, Store listing), each Passed, Needs a look, Problem or Not checked,
with its severity and a note, plus the AI model and when it ran. When the
store's automatic review is on, a version is published without a person only
when the automatic checks and the AI review both pass; otherwise a store
reviewer decides, with this report. Your **Store apps** page on the AppMage
Account portal shows the same report.

**Publisher keys.** Each store account you publish with from this computer
gets its own publisher key, kept in your Wallet. It is made and registered the
first time you publish with that account ("Setting up publishing on this
computer…"), so switching accounts just works. A key from before this change
stays with the account it was registered to, and the apps installed from it
keep working. **Publisher keys on this computer** at the bottom of My creations
lists each key with its account, when it was made and its status, and
**Revoke** for each. Revoking stops the store accepting packages signed with
that key; the next publish with that account makes a new key. A key of another
account can be revoked only while signed in with that account. In the rare
case the store says your key belongs to another publisher, the dialog explains
it and offers **Set up a new key**; the old key is kept.

If an id is already in the store under another account (often an earlier
account of yours), the card reads **Published by** that publisher, offers
**View in store**, and publishing is refused before anything is sent. Sign in
with that account to update it. Each card shows where it is: in review,
published, changes requested or not accepted, with the reviewer's problems
and what to do next. For a live app of yours, **Update store screenshots**
changes its pictures, description and category without sending a new
version. You can also edit the description and category on the portal, under
your account's **Store apps** page. **Fix with the
Assistant** starts a conversation that fixes those problems; **Publish
again** resubmits. You can withdraw a submission, appeal a decision once, and
reply publicly to reviews of your apps; empty the reply to take it back.

Installing an unsigned app and signing in with an email and password stay yours to do:
neither has a command, and the Assistant can't do them.

Drafts you never installed are listed too. **Delete project** moves a
project's folder to the Trash; restore it from Files and ask the Assistant to
open it again. If the creation is installed, you choose to keep the installed
copy: it keeps working but can no longer be updated or rolled back from that
project (or uninstall it first). Deleting never removes anything you sent to
the store; withdraw that first if you want it gone.

[Overview](../app-center.md) · [Development](development.md)

## Where installed software lives

Library shows the software installed for your account. Your settings, documents, permissions and choices about which versions to use stay private. Use App Center to manage installed software.

Since 0.3 the desktop stores installation records and app data in your home folder (`~/.local/share/appmage/`), so they stay with your account. On an encrypted computer they, and Flatpak and Android apps outside the home, are all encrypted with the drive.

Apps and themes from the AppMageOS store are kept once for all accounts, in `/var/lib/appmage/app-content/`. Only the system can browse or change this folder. Other kinds of apps are installed separately for each account, so plan for their full size each time.

## Reviewing a Box installation

The confirmation dialog shows the destination, project access, available memory needed and temporary disk space required. An app download size excludes the runtime. If the source has no reliable download size the dialog shows **Unknown**. A moving progress indicator without a percentage means the provider cannot measure that stage yet.

A project grant lets every app in that Box read the project. Choose a different Box if you do not want to share those files. Changing the destination runs the space and memory checks again.

The repository picker lists sources that accept custom repositories. App Center does not list the apps of a repository you add: the catalog determines which apps appear in Discover. To install one of them, run `flatpak install --user <repository> <app-id>` in Terminal; the app then appears in Library. The dialog says so too, and `appcenter.repository.add` answers `appsListed: false`. A repository on another computer needs an `https` address; `http` works only for a server on this computer. **Remove repository** asks first: apps you installed from it stay, but get no more updates.

## Command-line tools

Select a catalog tool and choose the default Ubuntu Box or an existing named Linux Box. Create named Boxes in Machines. A named Box can give every installed tool read access to a project. Review that choice before installing. Updates keep the same destination. To change destinations, remove the tool and install it again. Removal also clears its managed sign-in profiles in the Box.

Launch opens a Terminal tab inside the Box. If the Box cannot start, the tool stays unavailable. App Center does not install the tool into your local shell.

## Android and Windows

Open the Android or Windows catalog, select a compatible application and choose Install. Follow progress in Tasks. The first install can require a large runtime download. Manage the resulting Box in Machines.

Launch the installed app from the desktop. If startup fails, check Tasks and the Box in Machines. Removing a Windows app also deletes its private Windows configuration and files; App Center says so and asks before removing any app. Back up anything you need before removal.

## Distribution packages

Choose Ubuntu or Arch Linux in the Discover format filter. If the runtime is missing, review its size and permissions and select **Create a new Box**. App Center loads the package list when setup finishes. If you chose a package from a saved list and App Center offered **Create a new Box**, select **Install** again after setup to review the package and its dependencies. If the Box can't be created, App Center says why. Agents: `setup` in `appcenter.state` names the Box a format needs, and `appcenter.box.create` creates it. If the image is already cached, installing a package can create the default Box after review. Stop a named Box before changing packages. For a default Box, close its apps and Terminal tabs when Tasks asks. The change continues automatically if you close them within two minutes. Select a package and review the destination, size and dependency changes. The first check in a new Box reads its package lists and can take a few minutes on a slow connection; the window says so, and Cancel ends it. An Arch transaction may update other packages together. If the plan changes, review it again before retrying.

Library says that everything is up to date only when every source with something installed could be asked. If one could not (no internet, its server doesn't answer, a stopped Box), Library names it, says that its updates could not be checked, and offers **Try again**. The updates it did find stay listed. The Assistant gets the same answer (`unchecked`) and must not call the computer up to date then.

Library checks each Box separately. If two Boxes have different versions of a package, only the older copy may need an update. Saved results from an unsuccessful refresh remain searchable but cannot trigger an update. App Center refuses a plan that would downgrade an installed package or dependency.

Choose **Manage Boxes** below **Manage repositories** in the App Center menu to open Machines. Review the list of shared folders and their permissions before installing. To choose narrower access first, create the Box in Machines and configure its shared folders.

New default Ubuntu and Arch Boxes start with **Display** enabled for every program, including command-line tools. Named Boxes start with it off. If you turn it off, later installs preserve your choice. For a supported graphical app in a default Box, choose **Enable display** to restore access for the entire Box (agents: `displayOff` in `appcenter.catalog`, then `appcenter.box.display.enable`). Manage access for any Linux Box in Machines.

Open the Box in Terminal to use the package. Library entries include the Box name. Some packages provide multiple commands or libraries and have no single launch command. Uninstall removes the selected package. Private file layers may continue to occupy space until the Box is deleted.

For a container with a web interface, choose **Start** and then **Open**.
The provider opens the current local address in your default browser. Hover
over the browser in the dock to preview the page. Closing the page leaves
the container running. Choose **Stop** in App Center to shut it down.
