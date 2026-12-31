---
title: Hardware Enablement and Device Management
status: active
date: 2026-06-29
description: Technical preview documentation for Hardware Enablement and Device Management.
guide: architecture
version: 0.2.0
last_updated: 2026-12-24
maturity: concept
---

# Hardware Enablement and Device Management

## Product boundary

AppMageOS uses Arch Linux kernel drivers, firmware, and established Linux
device services. It does not replace hardware protocols with custom daemons.
Custom code provides web-native user interfaces, narrowly scoped privileged
operations, policy, persistence, and diagnostics.

Settings owns network, Bluetooth, display/GPU information, firmware updates,
and printer configuration. Camera, Scanner, and Print Queue are standalone
applications because they operate on media or jobs rather than configuring the
OS. Quick Settings exposes only common Wi-Fi, Bluetooth, airplane-mode, camera,
and microphone state.

## Hardware service stack

| Area | Kernel and firmware | Service API | AppMage surface |
|---|---|---|---|
| Wi-Fi | cfg80211/mac80211 and vendor firmware | iwd D-Bus; systemd-networkd; systemd-resolved | Settings Wi-Fi panel, installer, and Quick Settings |
| Bluetooth | Bluetooth USB/PCI drivers and firmware | BlueZ D-Bus; PipeWire/WirePlumber for audio | Settings Bluetooth panel and Quick Settings |
| Graphics | DRM/KMS drivers, Mesa, vendor Vulkan and media drivers | sysfs, DRM, Vulkan, VA-API | Settings Displays/About diagnostics |
| Camera | UVC/V4L2 or libcamera pipeline | PipeWire and Camera portal | Camera app and Settings privacy controls |
| Printing | USB or IPP transport | CUPS/IPP and Avahi discovery | Settings Printers panel and Print Queue app |
| Scanning | USB or network transport | SANE, sane-airscan, ipp-usb | Scanner app |
| Firmware | fwupd-supported devices | fwupd D-Bus | Settings Firmware panel |

Frontends must use typed RPC and event contracts. They must not parse output
from `iwctl`, `bluetoothctl`, `lpadmin`, or similar interactive tools. A system
hardware broker performs privileged mutations through polkit and the upstream
D-Bus or library API. Read-only state is forwarded to the user session as a
sequenced event stream.

## Settings modularity contract

`OsSettingsShell` is a navigation and panel host. Each panel is a separate
component with metadata (`id`, label, icon, keywords, privilege scope), a
render/mount lifecycle, optional save operation, and cleanup operation. Panels
own their RPC subscriptions and must release them when navigation changes.

Wi-Fi, Network, and Bluetooth are separately discovered modules. Wi-Fi owns
radio state and access-point discovery; Network owns wired, VPN, and proxy
configuration. Their immediate D-Bus operations do not expose a redundant
Apply button. Initial remaining hardware panels are Printers, Firmware, Privacy,
and Hardware Diagnostics. Existing panels migrate incrementally through the
same registry; new hardware work must not add more conditional rendering to the
monolithic shell.

## Image profiles and development workflow

The default `dev` profile is hardware-capable and composes QEMU development
support with physical-device support. It retains qemu-guest-agent, XWayland,
virtio, and development conveniences while adding the full Arch firmware set
and standard device services. The standalone `vm` and `hardware` profiles
remain reusable composition layers; production `live` and `release` retain
their independent boot and security contracts.

Hypervisor guest integrations are explicit profiles rather than universal
base packages:

| Profile | Guest integration |
|---|---|
| `vm` | QEMU/KVM (`qemu-guest-agent`) |
| `vmware` | VMware (`open-vm-tools`) |
| `virtualbox` | VirtualBox (`virtualbox-guest-utils-nox`) |
| `hyperv` | Microsoft Hyper-V (`hyperv`) |

This keeps the default and physical-hardware images free of inactive guest
agents while preserving a documented, reproducible build path for each
supported hypervisor.

The development image has a writable ext4 root and persistent Btrfs `/var`. A
fresh image boots directly to the installer surface. Applying Developer Setup
fetches the host profile, configures `appmage`, persists its marker under
`/var/lib/appmage/provisioning`, removes greetd's one-shot initial session, and
switches the user-session target from the installer window to the desktop
shell. The next boot shows the normal login screen; the change survives further
reboots until the image is rebuilt or its provisioning state is reset.

QEMU may additionally attach a disposable QCOW2 disk for destructive installer
planning. The running disk remains protected. In-place Developer Setup is the
same-disk development installation path and does not repartition or clone the
root. USB devices are passed through by stable vendor/product ID. `run-vm`
resolves the current USB bus node and grants the invoking user a temporary ACL
before QEMU starts, avoiding dependence on a changing bus address.

The normal loop is:

1. Build `dev`, which now includes VM and hardware packages.
2. Run it with `just instance create --name default --type vm --installer --usb VENDOR:PRODUCT && just instance start --name default`.
3. Iterate with `just sync --app-only` or the full sync. Container-enabled
   development images are selected explicitly with
   `just instance create --name default --type vm --image-kind dev-container`.
4. Use `just run --instance <name> -- <cmd>` for the VM or a remote physical test machine.
5. Validate immutable live media only after behavior works in development.

UI operation and readiness use the OS UI Controller documented in
`project/docs/design/subsystems/web-runtime/os-ui-controller.md`. Installer,
greeter, desktop, shell roles, and standalone apps register distinct controller
instances. This makes hardware UI work replayable without manual pointer
interaction.

Concurrent named development VMs use independent endpoints. A named instance
without an explicit SSH port receives a stable collision-probed port in
22000–22999, and the device registry records its QEMU Guest Agent socket.
Automation must pin both `APPMAGE_DEVICE_NAME` and `QGA_SOCKET_PATH` throughout
one workflow. Ordinary full sync preserves an authenticated desktop session;
the explicit `just sync-restart-session` path deliberately restarts greetd for
login/session qualification.

## Remote development and SSH keys

Development builds enable OpenSSH and receive a workspace-local public key
generated under `.runtime/ssh/`. Private keys never enter an image or Git. The
device command wrapper supports VM port forwarding or a remote hardware host,
uses an OpenSSH ControlMaster connection with keepalives, and recreates the
master automatically after disconnects. Production images do not contain this
development authorization.

Remote selection registers a named `type: hardware` instance rather than
hard-coding a host per invocation:

```bash
just instance create --name my-device --type hardware --host 192.0.2.20 --user root
just run --instance my-device -- "systemctl status iwd"
```

## Smart cards and signing keys

- **Packages:** `ccid` (the driver for USB readers and for keys with a card in them) and `opensc` (the PKCS#11 module
  `/usr/lib/opensc-pkcs11.so` and tools such as `opensc-tool -l`). Its tray program is removed from the image.
- **Runs only when needed:** `62-appmage-smart-cards.rules` starts `pcscd.socket` when a reader is connected, also when it
  is there at the start. The service itself starts when a program asks for it and ends when nobody has used it for a while.
  Without a reader there is neither. A few old readers without the USB class for smart cards don't start it; for them,
  `systemctl start pcscd.socket`.
- **Who reaches it:** the device belongs to the service's own account. For each program the service asks polkit; its policy
  allows the person at the screen and refuses everybody else: other accounts, SSH and remote desktop. No rule of ours
  may change that (`tests/test_smart_cards.py`).
- **GnuPG** uses the same service (`/etc/gnupg/scdaemon.conf`) instead of taking the USB device for itself. It still uses
  a card alone while it has it open, and others wait; `gpgconf --kill scdaemon` gives it back. Its shared mode
  (`pcsc-shared`) is off, because its manual calls it dangerous.
- **Not included:** Boxes, installed apps and the Assistant's sandbox don't see the service. Passkeys (FIDO) don't use it.

## Installer safety and readiness

Development and live installer sessions share the `/install` UI and privileged
installer daemon. QEMU attaches a distinct target with serial
`APPMAGE-INSTALLER-TARGET`; the installer must reject the boot source, mounted
disks, read-only disks, undersized disks, and disks without stable identity.

Booting to the installer does not imply that disk mutation is ready. Execution
remains locked until the installed payload, initial `systemd-homed` user
provisioning, boot validation, and reboot validation are complete. Development
must not weaken this gate.

## Validation matrix

Every supported device path requires evidence for discovery, driver and
firmware loading, daemon state, UI state, hotplug, suspend/resume, failure
reporting, and persistence across reboot. Graphics additionally requires proof
of DRM renderer, OpenGL, Vulkan, video decode where supported, and absence of
software-rendering fallback.

## Development validation evidence

On 2026-06-30, `appmageos-dev_1.0.3.raw` booted with
`appmage.mode=development`, an ext4 `/`, and persistent Btrfs `/var`. The UI
Controller detected the installer, reported a visible Developer Setup error,
and replayed the corrected setup. After reboot it detected the greeter under
UID 966, submitted `appmage/appmage`, detected the desktop under UID 1000, and
then detected a separately launched `app:settings` window. The installer user
unit remained inactive after login and the desktop shell was active.

QEMU passed through Realtek `0bda:c820`. The guest loaded it as `wlan0` plus
BlueZ controller `hci0`; iwd successfully scanned and listed nearby protected
networks. CUPS reported a running scheduler. No printer or scanner was attached,
so job and scan-device validation remains pending. Passing Quanta `0408:a061`
created `/dev/video0`, `/dev/video1`, and `/dev/media0` through `uvcvideo`; a
single V4L2 mmap capture produced a 173,906-byte frame.

On 2026-06-30 the session backend was changed to use iwd's ordered-network API
instead of enumerating objects with a fabricated signal value. Against the
passed-through adapter it returned ten real access points with raw dBm and
derived percentages; for example `shwetha` at -68 dBm/64%. BlueZ reported the
real `hci0` adapter. The combined control state reported Wi-Fi, Bluetooth, and
wired availability, a live volume value, and no battery. Consequently the VM
panel and Quick Settings omit the battery indicator instead of displaying the
former fake 100% value. The controller captured the modular Wi-Fi Settings
panel populated from this scan.

The old session-side code that constructed `/var/lib/iwd/*.psk` files was
removed. AppMageOS now registers `net.connman.iwd.Agent`, supplies a passphrase
only for the active connection request, and lets iwd persist known-network
credentials and apply automatic reconnection policy. A live VM connection to
the protected `Merlyne` network was verified as both `connected: true` and
`known: true`. Do not reintroduce shell-built credential files.

Association alone is not online readiness. The image ships
`25-wireless.network`, matching `wl*`, enabling DHCPv4/v6 and resolved
integration, and assigning Wi-Fi route metric 600. Wired DHCP uses metric 100,
so an Ethernet link becomes primary automatically while associated Wi-Fi stays
available as fallback; loss of carrier returns routing to Wi-Fi. The VM received
`10.0.0.14/24`, installed its DHCP default route and DNS server, and returned
HTTP 200 from `https://archlinux.org`. Settings additionally exposes saved
networks, iwd AutoConnect, Forget, and hidden-network join. Hotspot remains
disabled until adapter access-point capability and the iwd AP transition are
validated; the UI must not present it as an operable action before then.

The virtio GPU exposes `/dev/dri/card1` and `/dev/dri/renderD128`, and EGL loads
Mesa. Vulkan enumeration currently fails in the VM's virgl configuration. This
is an open VM graphics issue; physical Intel/AMD Vulkan support is packaged but
still requires real-hardware validation.

## Camera, printing, and scanning implementation

Camera, Scanner, and Print Queue are registered built-in applications with
independent route layouts. The trusted Camera app is the only built-in app
whose native WebKit host automatically grants a user-media request; arbitrary
web applications retain the normal portal/permission path. Camera supports
device enumeration, live preview, JPEG capture, and WebM recording. Capture
data remains in the media/download path and is not sent through JSON RPC.
Camera discovery and preview selection can be semantic live commands:
the device ID is runtime-only and selection succeeds only when the selected
video track is live and bound to the current preview. MediaRecorder events,
`canvas.toBlob()` and a synthetic browser download click are not proof that
the browser persisted a readable photo or video. Until a download-completion
readback exists, agent control must label capture as dispatched/unverified,
not qualify photo or recording as an installed-success job. Browser camera
permission remains authoritative.

The common image, including live media, contains CUPS, cups-filters, cups-pdf,
Ghostscript, Avahi, ipp-usb, SANE, sane-airscan, libcamera, and the PipeWire
libcamera plugin. `appmage-print-to-pdf.service` idempotently creates
`Print_to_PDF` and selects it as the default destination. Modern network and HP
multifunction devices use IPP Everywhere plus DNS-SD and AirScan/eSCL; legacy
vendor PPD databases are intentionally excluded from the common image.

Printers Settings reports configured destinations and opens Print Queue. Print
Queue reports destinations and jobs and supports cancellation. Scanner reports
AirScan/SANE devices, filters the SANE V4L webcam pseudo-device, exposes color
mode and resolution, and streams `scanimage` output directly to
`~/Pictures/Scans` rather than through RPC payloads.
The scan RPC must not report success merely because `scanimage` exits zero:
the PNG stream must finish writing, contain a valid PNG header and nonzero
bytes, and be published under a unique user-owned filename. A failed scan
must clean up only its own unpublished partial file. The returned path and
byte count are completion evidence, while an agent's installed qualification
still requires a separate readback of that exact artifact; UI status text is
not verification. Scanner IDs are rediscovered from SANE before use.
The Scanner UI must escape device identity and vendor/model/type strings
before inserting SANE output into HTML. Translated color-mode labels must
retain the fixed SANE/RPC values (`Color`, `Gray`, `Lineart`) independently of
the displayed locale; otherwise a UI-selected mode can fail runtime Zod
validation even when the scanner supports it.

Print Queue job discovery must use CUPS' documented `lpstat -W completed -o`
and `lpstat -W not-completed -o` filters, not `-W all` (which is not a valid
filter). The owning RPC keeps its array response and labels each returned
job with its queried CUPS category. This is verification evidence for whether
a job remains not-completed, **not** a claim that a completed-category job was
successfully printed rather than canceled. An empty response after CUPS query
failure is not proof of an empty queue. A separate typed job snapshot returns
the same job data plus per-filter query success, so agents fail closed on
partial/unavailable CUPS observations while the existing UI array contract
stays backward compatible. See the [CUPS lpstat manual](https://www.cups.org/doc/man-lpstat.html).
Mutating CUPS RPCs validate one observed job ID or destination name, rejecting
option-shaped leading `-` targets and whitespace/slash/hash before invoking
`cancel`, `lp -i`, `cupsdisable`, or `cupsenable` with `execFile` arguments.
This avoids an input such as `-a` being interpreted as `cancel`'s all-jobs
option; it does not replace CUPS' own user/administrator operation policy.

The printers of a computer are everyone's. Adding, removing, pausing or resuming one, and
changing someone else's job, goes through Root1 `PrinterManage` with an administrator's
approval (polkit `org.appmage.printers.manage`); `appmage_dbus_server/printers.py` fixes the
programs, their options and the kinds of address. `PrinterDiscover` lists what is there and
changes nothing. CUPS' `SystemGroup` holds only root (`mkosi.postinst`), so a program of an
administrator can't change a printer unasked, and CUPS' own web administration can't either.
Printing, one's own jobs and one's own default (`lpoptions -d`) need no approval.
See the [cancel manual](https://www.cups.org/doc/man-cancel.html) and
[lp manual](https://www.cups.org/doc/man-lp.html).

On 2026-06-30 an `ippeveprinter` IPP Everywhere endpoint was created in the VM,
CUPS configured `TestPrinter`, accepted the bundled A4 PDF as job
`TestPrinter-1`, and the typed peripheral RPC returned the destination and job.
The attached UVC device remained available as `/dev/video0`, `/dev/video1`, and
`/dev/media0`. No physical scanner was advertised, and the webcam-only SANE
entry was correctly excluded. Print-to-PDF cannot be installed into the
already-running mutable dev root because its package keyring is intentionally
read-only; it must be validated from the next rebuilt image where the package
is composed normally.
