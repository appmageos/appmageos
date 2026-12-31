---
title: Machines usage and safety
description: Understand scopes, tabs, lifecycle operations and independent compute verification.
guide: user
version: 0.4.0
last_updated: 2026-12-29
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
`os-cfg machines` and the Assistant wait up to 10 seconds for work on a machine. If it takes longer, the answer says
`stillRunning` with an operation id, and the work goes on: read its end with `machines operation inspect <id>` and don't
start it again. A second machine of the same name in the same workload is refused while the first is being made.
`unknown` there means that the engine has not said how it ended and may still be at work: look at the machine itself, and
delete the unfinished one before you make it again.
The window's own commands do the same after 12 seconds: they end with `stillRunning`, the bar at the bottom of the window names
the work until it is done, and the window then shows what is there. **Cancel** is there only for work that can be stopped
halfway, such as an image download. If it fails, the bar says so in a sentence until you dismiss it.
**Launch Virtual Machine** and **Launch Container** start the machine as soon as it is made.
If only the start fails, the machine is there with its disk, and Machines says that it didn't start.
Lifecycle verifiers read the owning backend; graphical controls read the native
viewer where supported. Fullscreen requests are not proof that the compositor
changed state. Terminal input verification proves admission, not command completion.
State readers return bounded deliberate summaries, not arbitrary private internals.

Do not delete a nonempty environment, the Default environment, unowned resources,
real images or an existing user's instances during tests. Blueprint deployment
and image pulls are real writes/downloads. Device scope and
privileged operations retain backend validation and native authorization.

## Shared Resources

Earlier versions let you add a shared volume, folder or network to a workload, but only noted it: no machine ever got it.
New ones are no longer offered. Where such entries are left, the workload's page lists them under **Shared Resources** so
that you can delete them. To give a virtual machine or system container a folder, open it and choose **Devices**; an app
container gets its folders and ports when you make it.

## Blueprints

A blueprint is a workload to make again. **Save as Blueprint** on a workload's page keeps, for each of its machines, the
image, size, environment variables, ports and the order in which they start. It doesn't keep what is inside the machines,
shared folders or devices, and a workload with Boxes can't be saved. The ports of a container made
from it are closed to the network, and a virtual machine has none.
**New Blueprint** makes one from scratch: each machine needs a name and its image, such as `docker.io/library/nginx` for an
app container or `ubuntu/24.04` for a system container or virtual machine. The Assistant can also give variables, ports and
what starts after what.
**Deploy** makes a new workload with these machines in the environment you choose, and asks for the values the blueprint
needs. The machines are made, not started. **Inspect** shows everything the blueprint says. No blueprints come with AppMageOS.

## Keyboard and dialogs

Tab reaches every card, row and menu entry; Enter or Space opens it. In a menu the
arrow keys move and Escape closes it. In a dialog Tab stays inside and Escape closes
it. A click beside a dialog does nothing, so what you entered is not lost.

## What happens to a VM's disk

A VM keeps its disk. Everything in it stays when you stop it, shut it down from
inside or restart this computer. Only **Delete** removes it, and Delete always asks.

For a trial you want gone afterwards, choose **Throwaway VM: delete it when it stops**
under **Storage & Mounts** when you create it. The VM is marked **Throwaway**. Stop, a
shutdown from inside or a restart of this computer then deletes it with everything
in it. **Stop** asks first, and so does restarting this computer. A shutdown from inside the
VM doesn't.

If a VM is running when you restart or shut down this computer, you are asked first. If you
go on, each VM gets a short time to shut down (30 seconds unless you set another) and is then cut
off, so save your work in it. A log out leaves VMs running.

**Reset to Clean Base** (in the ⋮ menu) makes a VM or container again from its image and
starts it. Everything in it is deleted, also its snapshots; shared folders are not touched.
It asks first. The old one is kept until the new one is ready, so if the image can't be
fetched or the disk is full, nothing is lost and Machines says why.
An app container also loses the data it keeps in its own volumes, such as a database: keep what you need in a shared folder.
Machines says this before it resets.

**Delete** removes a machine with everything in it. An app container also loses the data it keeps in its own volumes,
such as a database; the question says how much that is. A volume that you gave a name, or that another container uses,
stays. If such data can't be deleted, Machines says so.
Versions before 0.4 left these volumes behind. They are never deleted by themselves: `podman volume ls --filter dangling=true`
in Terminal lists the ones that no container uses now. Look what is in one before you delete it with `podman volume rm`.

**Force stop** (in the ⋮ menu) is for a machine that doesn't react to **Stop**. It is like
pulling the plug: the disk is kept, but work that isn't saved is lost. **Delete** stops a
running machine this way first.

If a VM or container is gone from this computer although Machines still lists it (it was
deleted with another tool, or its storage was lost), it is marked **Disk missing**. Machines
doesn't start it and never puts a new, empty one in its place by itself. A workload that
holds one is not started or restarted at all. Restore it from a backup, or choose
**Make it again** to get a new, empty one from its image; it asks first.

Before 0.3.1, the create dialog made every new VM a throwaway one unless you changed it.
Machines now makes those VMs keep their disk as soon as it starts. If that can't be
done, Machines doesn't stop the VM and says so.

Agents: `ephemeral` at creation is the throwaway choice, to be used only when the
person asked for it. A start refused with `DISK_MISSING` is for the person to decide: ask
before you reset it, because that gives an empty machine. Stopping a throwaway VM is refused; delete it after the person approves.
A reset continues in the background: read the component's health, "creating" until it runs again.

## Where systems and images come from

Linux systems for VMs and system containers come from the public image server
`images.linuxcontainers.org`, app containers from the registry in their name. An image that is
not on this computer yet is downloaded when the machine is made; a system with a desktop can be
more than 1 GB. One that is here is used as it is, also without a network.

Only Ubuntu and openSUSE are offered with a desktop, because the image server has no desktop
images of the others: they start as a server with a console. AppMageOS is on no public image
server, so it is offered only when its image (`appmageos` or `appmageos-dev`) is already here.

On the **Images** page, **Launch Instance** opens the dialog with that image chosen, and **Pull** downloads it for later.
**Pull Image** downloads any other one by its name. An installer file (ISO) isn't downloaded here: choose it when you make a
virtual machine. An image can't be deleted while a container that was made from it exists; delete that container first.
Virtual machines and system containers keep their own copy.

When an image can't be had, making the machine fails and says so. Another system is never
used in its place.

## Storage for virtual machines and system containers

Their disks share one storage area on this computer's disk. It starts at 20 GB and takes space only as it fills.
**Images** shows how much is used and free. **Make larger…** gives it a new size while machines keep running.
It can't be made smaller again, and Machines never lets it promise more than the disk can hold, less the free
space this computer needs for itself. App containers and Boxes keep their data elsewhere and aren't counted.

Before a machine is made from an image that must be downloaded first, Machines checks that the image fits: its
download on this computer's disk, and about twice that size, unpacked, in the storage. If it can't fit, nothing
is downloaded and Machines says which of the two is full. A download without a machine checks only the disk.
When a size isn't known, for example from an image server you added yourself, Machines tries it. If the space
runs out on the way, it says so.

Agents: `machines.storage.read` and `machines.storage.grow`; a terminal uses `os-cfg machines storage show` and
`storage grow <GiB>`. Growing is asked about, because it can't be undone. After `POOL_FULL` offer to grow it;
after `DISK_FULL` or `STORAGE_TOO_LARGE` the person has to free space first.

## What the component surfaces show

Every number and address on a component surface comes from the engine that runs
it (Podman or Incus) for that one component. When the engine gives no value,
the surface says **Not available**. It never shows an estimate, a host-wide
figure or a fixed default instead.

### What the state of a machine means

The same word and dot are used in every list:

| Word | Meaning |
|---|---|
| Running, Paused, Stopped | What the engine reports now |
| Starting, Stopping, Creating, Deleting | A change is under way; **Start** waits for it |
| Failed | The last change didn't work. The machine's page says what to do next |
| Creation failed | The machine was never made, so it has no disk yet. **Start** tries again |
| Disk missing | The machine's disk can't be found. Nothing new is made in its place |
| Unknown | The engine (Incus or Podman) doesn't answer, so the state isn't known |

When machines can't be read, the page says so and offers **Try again**; it never shows
them as none. "No machines here yet" appears only when the engine answered.

A download shows at the bottom of the window with **Cancel**. One that failed stays
there, with the reason, until you choose **Dismiss**.

News about one machine doesn't disturb what you have open: a screen, a terminal, a log
filter, typed hardware values, the scroll position and the focus stay. A screen whose own
machine stops says so, and connects again when it runs.

### When files of a machine are missing

After a power cut, an app container can have lost files, so it can't start. Data that it keeps in volumes of its own is still
there. **Reset** makes the container new, but deletes that data too. Save it first, in Terminal:

1. `podman volume ls` lists the volumes. `podman ps --all --filter volume=NAME` shows which container uses the volume `NAME`.
2. `podman volume export NAME --output saved.tar` writes everything in that volume to the file `saved.tar`.
3. Open `saved.tar` and check that your data is in it. Then reset the container.

### While a machine is busy

Stopping, starting or changing a machine can take some seconds. Meanwhile only that machine refuses the next change, with
**This machine is still being made or changed. Wait until that is done.** Work on a workload counts for every machine in it.
You can go on with other machines, change tabs and read logs and metrics. Work that takes long goes on by itself, also
when you change the tab.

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

The address is the machine's own IPv4 address as the engine reports it, not one made
inside it (by Docker, for example). A machine gets it some seconds after it starts, and
the window shows it then. Without a reported address it says **Not available**.

### Reaching a program in a machine

A virtual machine or system container is reached at its own address, for example `http://10.0.0.5:8080`. A port of this
computer can't be passed on to a virtual machine, so its dialog doesn't offer one and a request for it is refused.

An app container gets ports when you make it: **Host Port** 8080 to **Container Port** 80 makes its web server answer at
`http://localhost:8080`. Only this computer reaches the port. **Open to the network** lets others on your network reach it
too. If another machine or program uses the port already, the machine doesn't start and
its page says so. A start that failed holds the port for a moment, so the next Start waits up
to 15 seconds for it.

A container made with an earlier version may still have ports that are open to the network. Its page then says so:
**Others on your network can reach port 8080 of this machine, unless the firewall stops them.** Choose **Only this
computer** to change that. A system container goes on running. An app container is stopped, made again with everything in
it, also its volumes, and started again; you are asked first. Until the new one works and is
safely on the disk the old one is kept, so nothing is lost if it fails or the power goes. A container that was stopped
stays stopped: its program isn't started just to try the new one, so whether it works shows at your next Start. What was in the container is then listed under **Images** as `appmage-kept`, and goes when you delete
the container. Don't pass that image on: it holds everything that was in the container, passwords too.

This needs free space: twice what was written in the container, and 1 GB more. If there is less, nothing is changed. A
container that was made or changed with another program is not touched either.

If the computer goes off in the middle, the next Start or **Only this computer** finishes the work, or goes back to the
container as it was; its page then says that closing the ports was not finished. An image that was only half
written when the power went is deleted when Machines next lists the images, unless a container was made from it. If it isn't
certain which of the two containers is newer, for example because both were used after that, Machines deletes neither and
says that there are two copies. To keep the right
one, look at both in Terminal: `podman ps --all` lists them, and the second one's name ends in `-new`. Delete the one you
don't need with `podman rm` and its name.

A device file, **Host Network** and a port that is open to the network open this computer to the programs in the container.
You are asked before such a container is made. When the Assistant wants to make one, it asks you every time.

### Hardware and allocations

The CPU, memory and disk fields show the allocation stored for the component. If no
allocation is stored, the field is empty. **Apply Hardware** sends only the
values you changed, and does nothing if you changed none. After it runs, the
button shows the engine's answer: applied, or saved but not applied to the
running instance. A refusal is said below the fields.

A disk can only be made larger. If the engine does it at the next start of a
running machine, the window says so; if the engine refuses, the old size stays.
The system inside sees a larger disk. The ready-made systems then use the new space by
themselves; in a system you installed from a disc, enlarge its partition there.
App containers have no disk of their own, so they show no disk field.

### Environment policies

**Governance & Policies** of an environment holds what its machines share:

- **Start when you log in**: machines of the environment start by themselves at each login,
  in the given order, one after the other: each waits its own time after the one before, so
  the waits add up. A setting of the machine itself wins. They
  don't start before you log in, and a machine you stop stays off until the next login.
- **Resource limits**: the most CPU cores, memory and disk space all its machines may have
  together, and whether they may use 3D graphics. A new machine or a change that goes over is
  refused with the reason. Machines you already have stay as they are. Boxes and the disk
  space of app containers are not counted.

Agents: `machines.environment.policies.update`.

### Discs, folders and USB devices

The Metrics view of a virtual machine lists what is put into it, and changes it:

- **Insert disc** puts an installer file (`.iso`) in the drive, in place of the one in it; **Eject**
  takes it out. With **Start from this disc at the next start** the machine starts from the disc,
  not from its own disk. Eject it when the installation is done.
- **Share a folder** shows a folder of yours at a place in the machine. Programs there can read your files,
  and send them on if the machine has a network. They can change them only if you take the tick off.
  Only a folder that belongs to you can be shared. The system in the machine shows it when it runs the Incus agent, as the ready-made
  Linux systems do. **Stop sharing** leaves the folder as it is.
- **Connect a USB device** gives a device of this computer to the machine. This computer can't use it
  until you choose **Disconnect**. A USB disk that this computer runs from or has open is refused: eject it
  first. Keep the keyboard and mouse you are using.

If a shared folder is gone, or this computer has a machine's USB disk open, the machine is not started,
restarted or reset, and Machines says why. A running machine that you restart keeps running in that case.

A folder given to a new virtual machine, system container or app container is also only read unless you take
the tick off. Machines you already have keep their setting.

A system container takes USB devices only, and an app container nothing. If the engine can't make a change
while the machine runs, Machines asks you to stop it first. **Reset** makes the machine again with the
folders and USB devices it has now, and with the installer disc it was made with.

The Assistant reads what a machine uses now with `machines.component.metrics.read`, and which USB devices could be
connected in the answer of `machines.component.devices.list`. It uses `machines.component.devices.list`, `.iso.insert`, `.folder.add`, `.usb.connect` and
`.device.detach`; a terminal uses `os-cfg machines component devices`, `insert-iso`, `share-folder`,
`connect-usb` and `remove-device`. Sharing a folder and connecting a USB device are asked about each time.

### USB devices for a new machine

**Detect Host USB** in the dialog for a new VM lists what is plugged in. Choose one or more;
nothing is filled in for you. A device that is not listed can be typed as `046d:c52b`.

### What this computer can give a virtual machine

A security chip (TPM), Secure Boot, USB devices and 3D graphics each need a part of AppMageOS. When a part is
missing, its switch in the dialog for a new VM is off and says why, and a system that needs it (Windows needs the
TPM) can't be launched. A VM that already has such a device isn't started without the part. Nothing is left out
silently. Updating AppMageOS brings the part.

Agents: such a request is refused with `NOT_AVAILABLE_HERE` and the sentence to say. Repeat it; don't make the
machine without the device unless the person says so.

### Logs

The Logs surface shows the last 200 lines the engine has for the component, and
reads them again every 5 seconds while the machine runs. **Clear View** hides what
is there and shows only what comes after; **Copy** takes the lines you see, after
the filter and the search. If the runtime has no log support, or the request
fails, it says so. It never shows made-up lines.

### Display

A virtual machine's display normally runs in its own viewer. When that can't start,
Machines shows the display as a video instead: keys, Ctrl+Alt+Del and
Ctrl+Alt+Backspace work there too, a screenshot of only the machine doesn't.

### Terminal

The terminal opens a shell only inside the component's own instance. That
instance is found by its runtime name, which the Machines service generates
from lowercase letters, digits and hyphens. The display name you chose is never
used to find an instance and never placed in a shell command. If the runtime
name is missing or has any other character, the terminal refuses to open. The
terminal does not start a stopped instance: use **Start**, which goes through
the same checked lifecycle as every other start.

Closing a tab, several tabs or the window asks first when a program may be
running in a machine's terminal and would end with it. That depends on
Terminal's setting for closing: with "keep until log out" the program runs on
and nothing is asked. A shell that waits at its prompt inside the machine can't
be told from a running program, so it is asked about too. A machine that is open
in another tab keeps its terminal. For agents `machines.tab.close` fails with
`PROGRAM_RUNNING` then; `endProgram: true` ends the program, only when the
person asked for that.

See [development/testing](development.md) for implementation and evidence limits.

## Linux Boxes

In Machines, choose **New → Box** and pick Ubuntu or Arch. **Boxes** on the Launchpad opens the ones you have, or this form when there are none. To put a Box in a workload of your own, select the workload first; **Add Component → Box** there does the same. Leave the name empty for the distribution default. The word `default` is reserved. Give a separate Box a unique name to keep its files and tools apart. A Box belongs to one user and one workload.

The project picker defaults to no access. Selecting a managed project gives every program in that named Box read access to the folder at `/project`. Programs can send data over the network. Keep private projects out of Boxes that contain untrusted software. To change or revoke access, stop the named Box, use the project selector to choose another project or **None**. The Box keeps its home directory and installed tools. A failed change blocks startup until you retry **Apply access**. Stop the Box, remove its tools in App Center and delete the Box to discard its storage. Deleting the Box leaves the host project intact. Copies made by programs outside the Box remain outside its control.

For Ubuntu and Arch Linux, **Display** starts on in a new default Box and off in a named Box. This applies even when the first program is a command-line tool. To change it manually, stop the Box and use **Display** in Machines. Turning it on lets every program in the Box show windows on your desktop and send desktop notifications. It can use the keyboard, the pointer and the clipboard only while one of its own windows is in use, and it can never see the screen or other windows. Notifications from these programs carry a **(Box)** label. Their action buttons work while the program is running. Only enable it for software you trust. It does not grant camera, microphone or GPU access. Turn it off to remove the display connection while keeping your packages.

In a graphical Linux or Wine Box, apps using the desktop file chooser can open files only in shared folders. Saving requires write access. Choosing a file outside those folders leaves the Box permissions unchanged.

Apps using Secret Service share a private keyring within that Box. Use separate Boxes for apps that should never share credentials. Deleting the Box also deletes its keyring.

Starting a Box can require a download at first creation. Follow its progress in Tasks. Stop ends processes, while delete also removes private files. Remove installed tools before deleting a Box and delete Boxes before deleting their workload.

## Android and Windows Boxes

Choose Android or Windows (Wine) in the New Box dialog. Each user has one default Box of each kind. App Center can create it on the first compatible install. You can stop the Box without removing installed apps. Remove the apps in App Center before deleting their Box.

To see Android home, select the Android Box and choose **Open Desktop**, or choose **Android** under **Desktops** in Launcher. Opening it again brings the existing desktop forward. Individual installed apps still have their own launcher entries. Stopping the Box closes both the desktop and its apps.

The Android Box shows the last startup, graphics service and app list checks. The timestamp tells you when they ran. Opening the panel does not wake Android. If a check fails, retry **Start**. If Android still does not respond, save any open work before choosing **Stop**.

**Known issue** — Android graphics can restart and close an app or return you to Android home. Save work often. Reopen the app from Launcher. If necessary, save work in other Android apps before stopping and restarting the Box.

Android follows the desktop light or dark setting. An app with its own theme preference may look different. The Android session shares the desktop clipboard. If older text appears, switch to the source window, copy again, then switch to the destination before pasting. Check the text before sending it. Avoid copying sensitive text while running apps you do not trust. Stop the Box to end the session.

Android uses one system image on the device. Choose the image before first start. Default uses the existing variant or Vanilla on a new device. Only one user can run Android at a time. Balanced suspends idle Android apps. Always running requests startup at login and keeps background activity available.

Wine prepares its runtime on first creation. Each installation has a separate Windows configuration and virtual C drive. Programs share the permissions of the Wine Box. A Wine Box has no full Windows desktop and no drive for your whole home folder.

Under **Apps** in the Wine Box, each installation shows the Wine version, its private drive size at the last setup and the Windows version it reports to programs. For an older app, close it and choose a different **Windows version**. Machines starts the Box if necessary and checks the change on a private copy. This needs temporary space for a second copy of the app and its files. If verification fails, the previous copy stays active. Other apps keep their settings. To free the space used by one app, remove it in App Center.

To give Windows apps access to a managed project, choose it when creating the Wine Box. Every program in that Box can read the project on drive **P:**. Save changes elsewhere. The default is no project. Stop the Wine Box and use the project selector to change the project or select **None** to revoke it. Windows installations and private drives stay in place.

Select a workload when creating a Box, or keep Default to use the Boxes workload. Select the Box in the Components column to review the owning environment and workload, the access assigned to the Box and the apps installed through App Center. Viewing the Box leaves a stopped Box asleep. Each Machines tab remembers which component you selected. Selecting the workload again returns to its overview.

Close a Windows program before updating it. The update needs enough disk space for a second copy of its virtual C drive. Machines keeps the original until the replacement passes its executable check and App Center saves the new record.

### Network access

Ubuntu, Arch and Wine start with networking on. Choose **Network → Off** when creating a Box or stop it and change **Network** in its settings. This affects every program in the Box. Your files stay in place. When offline, apps can communicate over loopback inside the Box. Online apps can reach your local network. No ports are published by default.

Boxes, Android and virtual machines don't reach the services on this computer itself, such as a web server you are testing. To let them:

- **One port:** open **Settings › Firewall** and add a rule that allows the port. This opens it to your network and to every Box, Android and virtual machine. The service has to listen on all addresses.
- **Everything, for virtual machines or Android:** in **Settings › Firewall**, under **Workload Zone Isolation**, choose **Customize** and allow **Host Access** for that kind.

Both need an administrator. Containers from App Center and containers you start with Podman do reach this computer. Shared folders work in either case.

If Machines says that the firewall doesn't cover a Box's network, stop the Box and open it again. This happens when a Box was started another way, for example with Podman in Terminal.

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
