---
title: Machines usage and safety
description: Understand scopes, tabs, lifecycle operations and independent compute verification.
guide: user
version: 0.3.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/machines/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

The launchpad opens environments, image and blueprint catalogs. Each workspace
tab owns its scope, selected workload/component and details surface. A component
can expose overview, display, terminal, logs or metrics as supported by its runtime.
Human header/view/dialog callbacks and semantic commands share the same executor.
The existing UI queue serializes human requests; an uncertain mutating timeout
must be inspected, not automatically replayed.

Create an environment, then a workload and its components. Component provisioning
continues in the background: a created intent record is not a healthy guest.
Lifecycle verifiers read the owning backend; graphical controls read the native
viewer where supported. Fullscreen requests are not proof that the compositor
changed state. Terminal input verification proves admission, not command completion.
State readers return bounded deliberate summaries, not arbitrary private internals.

Do not delete a nonempty environment, the Default environment, unowned resources,
real images or an existing user's instances during tests. Blueprint deployment,
resource creation and image pulls are real writes/downloads. Device scope and
privileged operations retain backend validation and native authorization.

## What happens to a VM's disk

A VM keeps its disk. Everything in it stays when you stop it, shut it down from
inside or restart this computer. Only **Delete** removes it, and Delete always asks.

For a trial you want gone afterwards, choose **Throwaway VM: delete it when it stops**
under **Storage & Mounts** when you create it. The VM is marked **Throwaway**. Stop, a
shutdown from inside or a restart of this computer then deletes it with everything
in it. **Stop** asks first. A shutdown from inside the VM and a computer restart don't.
**Reset to Clean Base** makes a throwaway VM again from its image. A VM that keeps its
disk has no reset.

Before 0.3.1, the create dialog made every new VM a throwaway one unless you changed it.
Machines now makes those VMs keep their disk as soon as it starts. If that can't be
done, Machines doesn't stop the VM and says so.

Agents: `ephemeral` at creation is the throwaway choice, to be used only when the
person asked for it. Stopping a throwaway VM is refused; delete it after the person approves.

## What the component surfaces show

Every number and address on a component surface comes from the engine that runs
it (Podman or Incus) for that one component. When the engine gives no value,
the surface says **Not available**. It never shows an estimate, a host-wide
figure or a fixed default instead.

### Metrics

The Metrics surface asks the Machines service for a sample every 2 seconds
while it is open and the component is running. It stops asking when the
surface closes. A stopped component shows **Not running** and no numbers.

| Metric | Meaning | Source |
| --- | --- | --- |
| CPU | Share of one CPU core used since the previous sample. 100% is one full core, so a busy component with several cores can show more than 100%. | The engine's cumulative CPU time for the component (Podman `CPUNano` from `libpod/containers/stats`, Incus `state.cpu.usage`), divided by the time between two samples. The first sample has nothing to compare with, so CPU shows **Measuring…** until the second one. |
| Memory used | Memory the component is using now. | Podman `MemUsage`; Incus `state.memory.usage`. A running component always uses some memory, so a zero or missing value means the engine did not measure it (for example a VM without its guest agent): **Not available**. |
| Memory limit | The most memory the engine lets the component use. | Podman `MemLimit` (the host's memory when no limit is set); Incus `state.memory.total`. Missing: **Not available**, and the memory bar is not drawn. |
| Network in / out | Bytes per second received and sent. | The sum of the engine's byte counters over the component's interfaces, loopback excluded, divided by the time between two samples. Rootless Podman networks often have no per-container counters: **Not available**. |

If the engine cannot be asked (it is stopped, busy or refuses), the surface
shows **Not available** with the engine's reason. Host process lists and host
network totals are never used for a component.

### Network address

The address is the IPv4 address the engine reports for the component. A
component with no reported address shows **Not available**.

### Hardware and allocations

The CPU and memory fields show the allocation stored for the component. If no
allocation is stored, the field is empty. **Apply Hardware** sends only the
values you changed, and does nothing if you changed none. After it runs, the
button shows the engine's answer: applied, or saved but not applied to the
running instance.

### Logs

The Logs surface shows only what the engine returned for the component. If the
runtime has no log support, or the request fails, it says so. It never shows
made-up lines.

### Terminal

The terminal opens a shell only inside the component's own instance. That
instance is found by its runtime name, which the Machines service generates
from lowercase letters, digits and hyphens. The display name you chose is never
used to find an instance and never placed in a shell command. If the runtime
name is missing or has any other character, the terminal refuses to open. The
terminal does not start a stopped instance: use **Start**, which goes through
the same checked lifecycle as every other start.

See [development/testing](development.md) for implementation and evidence limits.

## Linux Boxes in the 0.3 preview

In Machines, open an environment and select a workload. Choose **Add Component → Box** and pick Ubuntu or Arch. Leave the name empty for the distribution default. The word `default` is reserved. Give a separate Box a unique name to keep its files and tools apart. A Box belongs to one user and one workload.

The project picker defaults to no access. Selecting a managed project gives every program in that named Box read access to the folder at `/project`. Programs can send data over the network. Keep private projects out of Boxes that contain untrusted software. To change or revoke access, stop the named Box, use the project selector to choose another project or **None**. The Box keeps its home directory and installed tools. A failed change blocks startup until you retry **Apply access**. Stop the Box, remove its tools in App Center and delete the Box to discard its storage. Deleting the Box leaves the host project intact. Copies made by programs outside the Box remain outside its control.

For Ubuntu and Arch Linux, **Display** starts on in a new default Box and off in a named Box. This applies even when the first program is a command-line tool. To change it manually, stop the Box and use **Display** in Machines. Turning it on lets every program in the Box show windows on your desktop and send desktop notifications. It can use the keyboard, the pointer and the clipboard only while one of its own windows is in use, and it can never see the screen or other windows. Notifications from these programs carry a **(Box)** label. Their action buttons work while the program is running. Only enable it for software you trust. It does not grant camera, microphone or GPU access. Turn it off to remove the display connection while keeping your packages.

In a graphical Linux or Wine Box, apps using the desktop file chooser can open files only in shared folders. Saving requires write access. Choosing a file outside those folders leaves the Box permissions unchanged.

Apps using Secret Service share a private keyring within that Box. Use separate Boxes for apps that should never share credentials. Deleting the Box also deletes its keyring.

Starting a Box can require a download at first creation. Follow its progress in Tasks. Stop ends processes, while delete also removes private files. Remove installed tools before deleting a Box and delete Boxes before deleting their workload.

## Android and Windows Boxes

Choose Android or Windows (Wine) in the New Box dialog. Each user has one default Box of each kind. App Center can create it on the first compatible install. You can stop the Box without removing installed apps. Remove the apps in App Center before deleting their Box.

To see Android home, select the Android Box and choose **Open Desktop**, or choose **Android** under **Desktops** in Launcher. Opening it again brings the existing desktop forward. Individual installed apps still have their own launcher entries. Stopping the Box closes both the desktop and its apps.

The Android Box shows the last startup, graphics service and app list checks. The timestamp tells you when they ran. Opening the panel does not wake Android. If a check fails, retry **Start**. If Android still does not respond, save any open work before choosing **Stop**.

**Known issue in 0.3** — Android graphics can restart and close an app or return you to Android home. Save work often. Reopen the app from Launcher. If necessary, save work in other Android apps before stopping and restarting the Box.

Android follows the desktop light or dark setting. An app with its own theme preference may look different. The Android session shares the desktop clipboard. If older text appears, switch to the source window, copy again, then switch to the destination before pasting. Check the text before sending it. Avoid copying sensitive text while running apps you do not trust. Stop the Box to end the session.

Android uses one system image on the device. Choose the image before first start. Default uses the existing variant or Vanilla on a new device. Only one user can run Android at a time. Balanced suspends idle Android apps. Always running requests startup at login and keeps background activity available.

Wine prepares its runtime on first creation. Each installation has a separate Windows configuration and virtual C drive. Programs share the permissions of the Wine Box. This preview has no full Windows desktop or host home drive.

Under **Apps** in the Wine Box, each installation shows the Wine version, its private drive size at the last setup and the Windows version it reports to programs. For an older app, close it and choose a different **Windows version**. Machines starts the Box if necessary and checks the change on a private copy. This needs temporary space for a second copy of the app and its files. If verification fails, the previous copy stays active. Other apps keep their settings. To free the space used by one app, remove it in App Center.

To give Windows apps access to a managed project, choose it when creating the Wine Box. Every program in that Box can read the project on drive **P:**. Save changes elsewhere. The default is no project. Stop the Wine Box and use the project selector to change the project or select **None** to revoke it. Windows installations and private drives stay in place.

Select a workload when creating a Box, or keep Default to use the Boxes workload. Select the Box in the Components column to review the owning environment and workload, the access assigned to the Box and the apps installed through App Center. Viewing the Box leaves a stopped Box asleep. Each Machines tab remembers which component you selected. Selecting the workload again returns to its overview.

Close a Windows program before updating it. The update needs enough disk space for a second copy of its virtual C drive. Machines keeps the original until the replacement passes its executable check and App Center saves the new record.

### Network access

Ubuntu, Arch and Wine start with networking on. Choose **Network → Off** when creating a Box or stop it and change **Network** in its settings. This affects every program in the Box. Your files stay in place. When offline, apps can communicate over loopback inside the Box. Online apps can reach your local network. No ports are published by default.

App Center can still download software and run isolated Linux package maintenance while the Box is offline. A Windows installer that needs an internet connection inside Wine may fail. Shared folders remain accessible according to their own settings. Android manages networking separately.

### Shared folders

Select a stopped Box and open **Settings → Shared folders** in its details. Use **Add folder** to choose a visible folder in your home. Set read-only or read/write access, or remove a folder, then choose **Apply access**. Ubuntu and Arch expose the folders under `/files`. Windows apps see them on drive **F:**. Removing access leaves your original files intact.

A Box does not start when one of its shared folders was replaced by another folder with the same name. To share the new one, remove the folder, choose **Apply access**, then add it again. The same applies after a restart to folders on a file system that keeps no creation time, such as some network drives.

### Sound and microphone

Android Boxes, Wine Boxes and Linux Boxes with display access have **Sound** and **Microphone** settings in their details. Sound is on and the microphone is off for a new Box. Each Box has its own sound connection: its apps can play to your current output, but cannot see or change other apps' sound. Changes apply at once and end any sound or recording the Box has open.

When an app in a Box tries to record while its microphone is off, a notification asks whether to allow it. **Allow** turns the microphone on for that Box only; turn it off again in the Box's details. Recording also needs sound to be on. Minimal Ubuntu and Arch Boxes include no sound libraries; apps that bring their own (or Wine programs) can play and record.

The **Camera** setting (off for a new Box) works the same way, including the notification when an app asks. It serves apps that use the desktop camera portal and PipeWire, such as Firefox, Chromium and GStreamer-based apps. Turning it off stops the Box's camera streams at once. Windows programs and most other Linux apps open a camera device directly. Boxes never get camera devices, so camera apps that open the device directly don't work in a Box yet.

An Android Box's **Camera** setting (also off for a new Box) decides whether Android sees the camera at all. Android keeps what it had when it started, so a change applies the next time the Box starts. Android apps ask nothing while it is off; turn it on in the Box's details.

### Where Windows and Android apps save files

When a Wine Box shares Documents, Downloads, Pictures, Music or Videos, the matching Windows folders (for example *Documents* in a program's Save dialog) are those home folders. What you save lands in your home, encrypted with it. If a Windows folder already held files before this, it stays inside the Box and is not replaced.

A new Android Box shares Downloads, Documents, Pictures, Music and Videos read/write. Android's own **Download**, **Documents**, **Pictures**, **Music** and **Movies** folders are those home folders, so files Android apps save land in your home. Other folders you share appear under **Internal storage → AppMage**. Android apps still need permission to open files.

An Android Box created before 0.3 keeps its saved files in Android's own storage. To move them into your home, stop the Box and choose **Move Android files into home** in its details. At the next start, the files move into the matching home folders. A file with the same name as one already in your home is kept as *name (Android)*; nothing is overwritten. Android then refreshes its media list.

Installed Windows programs and Android apps, with their own app data, are stored on this computer outside your home, so a backup of your home does not include them. On a computer installed with **Encrypt this computer** they are encrypted with the rest of the drive, like your home; on a computer without that, neither is. Keep your documents in the shared home folders.

New default Ubuntu, Arch and Wine Boxes can read and write existing standard Documents, Downloads, Pictures, Music, Videos and Projects folders. Clear the sharing checkbox during creation to opt out. Named Boxes start with no shared folders. These permissions apply to every app and tool in the Box. A program can copy files over the network and write access allows deletion. Hidden files inside a shared folder are included. The Projects folder in your home is distinct from a managed project.
