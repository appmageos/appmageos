---
title: Steam and games
description: What games need from the system, what AppMageOS has and lacks today, how Steam is installed, what the compositor can do, NVIDIA, anti-cheat limits and the test list.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: concept
---

# Steam and games

Requirement: a person installs Steam from App Center, signs in and plays, Linux games and Windows games through
Proton, with sound, controller, full screen and saved games, as well as on the usual gaming distributions on the same
computer. What cannot work is said before installing.

This is a study. What is built is in section 12; everything else is not. Sections 3 and 10 describe the state before that, on
24 December 2026.

Evidence is marked: **[read]** in our source, the shipped packages or upstream source at the shipped version;
**[run]** tried; **[source]** a dated outside source, listed in section 11. **No game and no Steam client has been run
on AppMageOS for this study.** Every statement about a game's behaviour is an expectation until section 9 is done.

## 1. Recommendation

1. **Steam as the Flatpak from Flathub, installed per account from App Center.** It brings its own 32-bit and 64-bit
   graphics libraries, so the immutable image needs none, and system updates and Steam stay independent.
2. **Fix the host around it:** controller rules, the kernel's NT synchronization device, the session's Vulkan block,
   variable refresh rate, a game mode that holds back updates, backups and notifications.
3. **Wayfire stays the desktop for games; gamescope is optional per game** (nested), for HDR, upscaling and games
   that misbehave with scaling. A separate full-screen gamescope session ("living-room mode") is a later, optional extension.
4. **NVIDIA's driver as a signed system extension tied to the exact kernel**, for RTX 20 and GTX 16 cards and newer.
   Until then NVIDIA cards run on the open Mesa driver and are not recommended for games.
5. **Never promise every game.** App Center shows the anti-cheat status from a maintained list.

## 2. What share of games is reachable

No Linux system runs every game. The figures measure different things and must not be mixed.

| Measure | Result | Date and source |
| --- | --- | --- |
| Windows games that at least start, from player reports | close to 90% | October 2025, Boiling Steam from ProtonDB [1] |
| Games rated for Steam Deck: Verified or Playable | 30,053 of 36,899 rated, 81% | end of August 2026, SteamDB as reported [2] |
| 100 most played games on Steam: ProtonDB rating | 35 platinum, 50 gold, 4 silver, 5 bronze, 6 borked | 24 December 2026, own query [3] |
| The same 100, by peak players: games marked Denied or Broken for anti-cheat | 7 games, 17% of the players | 24 December 2026, own query of [3] and [4] |
| Multiplayer games with anti-cheat (1,167 listed) | 196 supported, 281 running, 2 planned, 636 broken, 52 denied: 41% usable | list of 18 December 2026 [4] |
| Linux among Steam computers | 4.18%, of which SteamOS 21.7%, CachyOS 16.0%, Bazzite 7.7%, Arch 7.5%, Steam in Flatpak 2.9% | November 2026, Valve [5] |

So: about 85 of 100 popular games are a realistic goal on supported graphics cards. ProtonDB ratings come from players
who chose to report, a list of popular programs also holds a few tools that are not games, and "gold" can need a
setting. Of the games with anti-cheat, more than half do not work, and those hold many of the most played titles.

**The limit is the maker's decision, not a missing library.** Kernel-level protection made for Windows (for example Vanguard,
Ricochet, EA anti-cheat) has no Linux version, and Easy Anti-Cheat and BattlEye work under Proton only where the
game's maker switches it on. Listed as denied: Valorant, League of Legends, Battlefield 6, Call of Duty: Black Ops 7,
Apex Legends, Destiny 2, Rainbow Six Siege, Rust; GTA V for its online part. No distribution can change this. Working
around it breaks the game's terms and can cost a person the account, so AppMageOS never offers it.

### 2.1 Easy Anti-Cheat for Linux v2

Since 2 December 2026 Fortnite runs on Linux as a beta with a second generation of Easy Anti-Cheat, which checks the boot
chain instead of loading a kernel module. As reported in the press [6][7] (the maker's own page needs a sign-in and was not
read) it needs:

| Needed | AppMageOS today |
| --- | --- |
| Secure Boot, TPM 2.0, measured boot | The signed unified kernel image and systemd-boot provide this once the person has enrolled the key [read] |
| Boot chain signed with a well-known key | **No.** Our own key is enrolled next to Microsoft's. Reports disagree on whether a key the person enrols in the firmware counts |
| Kernel lockdown in integrity mode, kexec off, both set at boot | kexec is off (`kernel.kexec_load_disabled`). Lockdown is compiled in; switching it on is open [read] |
| BPF security module active | Yes, `bpf` is in the kernel's list [read] |
| IOMMU on, no passthrough | Not checked per computer |
| Every kernel module signed with an accepted key | Yes without NVIDIA's driver; the packaged `nvidia-open` modules are unsigned [read] |
| Kernel 7.3 or newer | Yes, 7.3.9. This item and a processor requirement (AVX-512) come from [4] only |

An immutable, signed, measured system is the right shape for this kind of check. The open point is recognition of the key, which only
the maker can decide, or a boot chain through a Microsoft-signed shim. It is a project of its own, not part of the first steps.

## 3. State today

Versions are those of the 0.3.1 release and the package snapshot of 20 December 2026.

| Area | State | Verdict |
| --- | --- | --- |
| Kernel | `linux` 7.3.9, 1000 Hz, full preemption, `sched_ext` available, 32-bit programs allowed [read] | Good. No special gaming kernel or scheduler needed to start; measure first |
| `vm.max_map_count` | 1048576, from Arch's own file in the image [read] | Good |
| Open files | systemd's default, 1024 soft and 524288 hard; no file of ours changes it [read] | Good |
| NT synchronization (`ntsync`) | The module is in the image; nothing loads it, so `/dev/ntsync` is missing. Its number is dynamic, so opening the path does not load it either [read] | **Gap.** Proton falls back to slower ways |
| AMD | Mesa 26.3.2, `vulkan-radeon`, firmware, also for GCN 1 and 2 cards [read] | Good |
| Intel | `vulkan-intel`, `i915` and `xe` [read] | Good for the hardware's class |
| NVIDIA | `nouveau` with GSP firmware and `vulkan-nouveau` (NVK) [read] | **Weak**, section 7 |
| 32-bit graphics libraries on the host | None; the multilib repository is not used [read] | Correct with the Flatpak. A gap for any other way |
| Vulkan in the session | The session sets `VK_ICD_FILENAMES=/nonexistent` for the person's service manager, on virtual and real graphics cards alike. It is passed to started programs [read] | **Gap** for programs that run directly on the host. Flatpak 1.18.6 clears this variable, so Steam in Flatpak is not affected [read] |
| Shader cache | `MESA_SHADER_CACHE_DIR` points to a folder under `/var/lib/appmage`. Flatpak passes the variable on but not the folder, so the cache of a sandboxed program lands in a temporary place and is gone when it ends [read] | **Gap**: stutter after every start for launchers that set no cache of their own. To be confirmed in a run |
| Controllers, basic | `xpad`, `hid-playstation`, `hid-nintendo`, `hid-steam`; event devices open for the person at the screen (`uaccess`) [read] | Good over USB and Bluetooth, untested |
| Controllers, full (`hidraw`: gyro, touchpad, lights, updates) | The `steam-devices` rules are not in the image [read] | **Gap** |
| Steam Input | Needs `/dev/uinput`, which is not open to the person [read] | **Gap**, section 8.1 |
| Flatpak | 1.18.6, Flathub added per account; launches through the desktop's process service [read] | Good. App Center's curated catalogue lists Steam, Heroic, Lutris, Bottles and others |
| Wine Box | Wine 11.23. No graphics device, 512 processes, 3 GiB of memory; the image recipe holds a Vulkan loader but no Vulkan driver [read] | For Windows programs, **not for games** |
| Linux Box | No graphics device, 512 processes, 2 GiB of memory [read] | **Not for games** |
| Drives plugged in from outside | Opened with `noexec` [read] | A game library there cannot start games, section 8.3 |
| Do Not Disturb | A Gaming focus mode exists. It can switch on by itself for full-screen windows, but that is off by default, and it covers notifications only [read] | **Gap**: updates and backups are not held back |
| Power | Power modes through `power-profiles-daemon`; the screen does not turn off while a window is full screen [read] | Good. No automatic performance mode for games. A controller is not proven to count as activity |
| Memory pressure | zram; `systemd-oomd` ends programs only near the limit [read] | To be watched with large games |

## 4. Wayfire as the compositor for games

Read in Wayfire 0.11.0 (27 July 2026) and wlroots 0.20.3, the shipped versions. The protocol list was also taken from a
running headless Wayfire 0.11.0 (with wlroots 0.20.2) on the OpenGL renderer **[run]**.

| Subject | Finding |
| --- | --- |
| Direct scan-out in full screen | **Yes, with conditions.** The window must be opaque, exactly cover the monitor and be the topmost surface. A full-screen window is raised above the panel's layer. Anything visible in the overlay layer, or an active screen filter or magnifier, sends the picture through the compositor again |
| The same with display scaling | **No.** The check compares the surface's whole-number scale with the monitor's scale. At 125% neither a Wayland game nor an X11 game passes, so every frame is copied once |
| Tearing | **No.** wlroots supports it, Wayfire does not offer the protocol. A request is open upstream (issue 2695) |
| Variable refresh rate | **Yes, per monitor,** always on or off (`vrr` in the output's section, default off). There is no "only in full screen", and Settings has no switch |
| Explicit sync | **Yes** when driver and renderer support it, also on the scan-out path |
| Pointer lock and relative movement | **Yes,** both protocols |
| X11 games (most Proton games) with scaling | Drawn at the monitor's real pixels, so sharp; old interfaces look small |
| Several monitors | Independent outputs. Which one an X11 game takes as main, and the pointer staying inside, need a run |
| HDR and colour | The code exists (`hdr` per output, colour protocol version 2) but needs the Vulkan renderer, which wlroots itself calls experimental. On the default OpenGL renderer the colour protocol is **not offered** [run]. The Vulkan renderer cannot start in our session today because of the variable in section 3, and two of our own plugins have parts that work on OpenGL only |
| Frame pacing helpers | The protocols for FIFO and commit timing, and the content-type hint, are not offered |

### 4.1 gamescope

Valve's gamescope 3.17.2 is packaged (BSD licence, 5 MB).

| | Nested, per game | Own session |
| --- | --- | --- |
| What it is | A window of the desktop that holds one game | A separate login session, the way SteamOS starts |
| Gains | Fixed resolution and upscaling, frame limit, a game that behaves under scaling, pointer kept inside | All of that plus tearing, HDR, refresh rate per game, no desktop in between |
| Costs | One more composition step; no HDR as long as Wayfire offers no colour protocol | Our notifications, Assistant, remote desktop, screen lock and first-run rules do not exist there; every one needs an answer |
| With Steam in Flatpak | The Flathub extension works only with compatibility tools packaged for Flatpak | Needs Steam outside Flatpak in practice |
| NVIDIA | Known problems reported in 2026 | The same |

**Decision proposed:** desktop first. Improve Wayfire where the finding is small and general (scan-out under scaling, tearing,
variable refresh rate in full screen only) and offer the changes upstream. Offer nested gamescope as a per-game option. Look at an own session after
the desktop path passes section 9, for computers at a television.

## 5. Ways to install Steam

| | Flatpak from Flathub | Linux Box | System extension or in the image |
| --- | --- | --- | --- |
| 32-bit libraries | In the runtime, matched to the card, NVIDIA included | Inside the Box | Must be added to the image: about 140 MB installed for Mesa's four 32-bit packages, plus some twenty other libraries |
| Works with today's system | Yes by reading; host rules missing | No: no graphics device, too little memory, too few processes | No: multilib is not used |
| Updates | Independent of the system | Independent | Tied to each system version |
| Steam's own sandbox for games | Works through Flatpak's service | Needs nested user namespaces | Works |
| Controllers | Needs our rules on the host | Needs devices passed in | Needs the same rules |
| Game folders on other disks | `/mnt`, `/media` and `/run/media` are allowed already | Folder grants | Free |
| Virtual reality | Possible with workarounds, described as unstable | No | Better |
| Isolation | Own home folder; sees all devices | Strongest | None |
| Who maintains it | Volunteers on Flathub, **not verified by Valve** | We | We |

The Flatpak's launcher is 36 MB to download; Steam then fetches its own client, and the runtime with graphics
libraries adds several hundred MB. Flathub counts 5.8 million installs in total [8].

**What others chose.** SteamOS has Steam in the image because the whole system is built around it. Bazzite, an image-based system like ours,
first ran Steam in a container on its desktop version, and now ships it as a package in the image, for one way to support on
handheld and desktop [9][10]. CachyOS, Nobara and Arch install the distribution's package. These systems are built for games
and use a package base with 32-bit libraries. AppMageOS is a general system, and a person who doesn't play should not carry them.

**When to change the decision:** if the runs in section 9 show the Flatpak clearly behind a native install on the same computer (frame rate
more than 3% lower, starts failing, controllers missing), build the system extension.

### 5.1 Steam's terms, name and logo

This is an engineer's reading, not legal advice.

- The Steam Subscriber Agreement (last updated 10 September 2026 [11]) licenses the client for personal use and forbids copying and
  distributing it without written consent. A client **preinstalled in our image is distribution** and needs Valve's consent. In
  early 2013 Valve was reported to allow repackaging by distributions; that text was not found in the package read for this study.
- With the Flatpak, or with an installer that fetches from Valve like Debian's, **we ship nothing of Valve's.** The person
  downloads it and accepts the terms in Steam itself. App Center must not click through any terms for the person.
- The controller rules (`steam-devices`) are under the MIT licence and may be shipped.
- Valve's branding rules are written for its partners. They want approved artwork, no suggestion of approval by Valve, and no Steam mark as a
  prominent feature of other material [12]. So: name Steam in plain text where it is the fact ("Install Steam"), show the icon only as the app's own icon
  in App Center and the launcher, never call AppMageOS "Steam certified" or similar, and no logo in marketing without consent.

## 6. Other stores, launchers, emulators, cloud gaming

All below exist on Flathub, ask for all devices, and gain from the same host fixes.

| What | Way | Note |
| --- | --- | --- |
| Epic, GOG, Amazon | Heroic (`com.heroicgameslauncher.hgl`, 324 MB) | Best first choice after Steam. Community-made, not by the stores |
| Everything, scripts | Lutris (`net.lutris.Lutris`, 334 MB) | Powerful, for people who like to adjust |
| Windows programs and games by hand | Bottles (`com.usebottles.bottles`, 179 MB) | Overlaps with our Wine Box; not promoted |
| itch.io | `io.itch.itch` (272 MB) | Many native games |
| Emulators | RetroArch (`org.libretro.RetroArch`, 416 MB), Dolphin, PPSSPP | Say plainly that games and system files must be the person's own; never link to any |
| Streaming from another computer | Moonlight as client (8 MB) | Sunshine as server captures the screen and creates input devices; it must not go around our permission question |
| GeForce NOW | Own Linux app, out of beta since August 2026, officially for Ubuntu, distributed as a Flatpak | Try this before the browser |
| Xbox and other cloud services in a browser | Reported to need Edge or another Chromium browser | A Chromium-based browser from App Center is the safe answer |

Cloud gaming in our own Browser needs WebRTC video, Media Source, hardware decoding of H.264, HEVC or AV1, the Gamepad interface, pointer lock,
full screen and keyboard lock, and a service that accepts the engine. The engine is built with WebRTC and gamepad support
[read], pointer lock is asked for per site [read]. No service was tried.

## 7. NVIDIA

| Card | Today | Best possible |
| --- | --- | --- |
| RTX 20, GTX 16 and newer | nouveau with NVK. Works for light games; still clearly slower than NVIDIA's driver in most games (July 2026 [13]) | NVIDIA's driver with the open kernel modules (620.85 in the package snapshot) |
| GTX 700 to 10 (Maxwell, Pascal), Volta | nouveau; no usable power management on most of them, so slow | Branch 580 is the last one for them, not in Arch's official packages; the open modules do not support them |
| Kepler and older | Display only in practice | Nothing current |

**How it fits an immutable, signed image.** The driver has two halves that must match exactly: kernel modules (10 MB) and user libraries
(1.06 GB installed, plus 0.6 GB in 32 bits, which the Flatpak runtime brings itself).

1. Build one system extension per system version, holding `nvidia-open` for exactly that kernel and `nvidia-utils`. Sign it like every
   other extension. It must be fetched **before** an update restarts the computer; otherwise the computer starts with nouveau.
2. The modules reach a computer only inside the signed extension. If kernel lockdown is part of the plan (section 2.1), they also need a
   signature the kernel trusts, which means building our own kernel with our key inside, and the modules in the same build.
3. nouveau must be kept from taking the card, only on computers where the extension is active and the card is supported. A failed start must fall back to nouveau.
4. The Flatpak runtime needs NVIDIA's libraries in the same version (391 MB download). Flathub follows new versions within days, so a driver is released only after its Flathub part exists.
5. Installer and Settings recognize the card and offer the driver with its size. Nothing is downloaded silently.

**Licence.** The kernel modules are MIT and GPL 2. NVIDIA's licence for the user libraries allows distribution for use with open source kernels if the files are unmodified
and the licence goes with them [14]. That covers an extension; the person should still see the licence.

The next open kernel driver (nova) is not switched on in the shipped kernel [read] and is reported as not ready for end users.

## 8. Design of the host side

### 8.1 Controllers and `uinput`

Ship the controller part of the `steam-devices` rules (`hidraw` for known controllers). Reviewed as data, updated with the package snapshot.

The same file also opens `/dev/uinput` to every program of the person at the screen. Steam Input needs it to create virtual controllers. It also lets any
program running directly on the system create a keyboard, which Wayland otherwise prevents. Proposed: the image does **not** open it by default. Installing
Steam asks once ("Steam wants to create virtual controllers"), and root opens it for that person, with a switch in Settings to take it back. Sandboxed apps without the devices permission never see it.

### 8.2 Game mode

One owner in the session server, no second detector. A game counts as running when a full-screen window belongs to an app whose category is Game or to Steam's process group. While it runs:

- the Gaming focus mode is on (existing code, `auto.fullscreen`, limited to games);
- system updates, app updates, backups, indexing and local AI work wait; security updates still download afterwards;
- the performance power mode is held on mains power and given back when the game ends, also after a crash;
- the screen neither dims nor locks through controller play.

A small sign in Quick Settings shows that it is on and what waits. The Assistant sees the same state.

### 8.3 Libraries on other disks

- **External disk:** opened `noexec` by design ([removable media](../../../specs/removable-media.md)). Proposed: a choice for one disk, "Use for games", asked
  each time a new disk is named, for file systems that keep owners (ext4, Btrfs, XFS), without lifting `nosuid` and `nodev`.
- **Second internal disk:** needs a permanent mount by an administrator under `/mnt` or `/media`; both are visible to the Flatpak.
- **Existing Windows partition:** technically possible, but Valve discourages libraries on NTFS and warns of games that fail to start or crash [15]. Offer to **copy** games over; don't share the folder. A Windows that is hibernated or uses Fast Startup must stay read-only.

### 8.4 Before installing a game

Show "Works", "Needs a setting", "Does not work: blocked by its maker" with source and date. Sources: Are We Anti-Cheat Yet? (public data file) and Valve's own rating on the store page. Check the licence of each data set before
shipping it, cache through our service, and treat the text as untrusted. A missing entry reads "not known", never "works".

### 8.5 The Assistant

Find, install, start and close go through the existing app commands. Buying, accepting terms and signing in stay with the person. Installed Steam games appear as launcher entries of the Flatpak, so search finds them without a second list; to be confirmed in a run.

## 9. Test list

Rules: same computer, same driver generation, same settings, three runs, compared with a current gaming distribution from a second disk. Recorded: starts yes or no, average and
1% low frame rate, frame times (MangoHud), input delay (high-speed camera or a photo diode), direct scan-out yes or no, temperature. A software renderer or a virtual machine proves starting only, never speed.

### 9.1 Without any account

| # | Test | Kind | Proves |
| --- | --- | --- | --- |
| 1 | `vulkaninfo`, `vkcube` | Vulkan | Driver found on the host and in Flatpak |
| 2 | vkmark | Vulkan | Presentation and raw speed |
| 3 | glmark2 | OpenGL, Wayland and X11 | OpenGL path, cost of Xwayland |
| 4 | Basemark GPU (Flathub, free for personal use) | Vulkan and OpenGL | Heavy load, comparable numbers |
| 5 | Unigine Superposition | OpenGL | Long load, heat, power mode |
| 6 | GravityMark | Vulkan, ray tracing | Ray tracing on new cards |
| 7 | FurMark (Flathub) | OpenGL and Vulkan | Stability at full load |
| 8 | SuperTuxKart | native | Controller, sound, full screen |
| 9 | Xonotic | native, OpenGL | Fast pointer, high frame rate, input delay |
| 10 | 0 A.D. | native | Processor load, long session |
| 11 | Veloren | native, Vulkan | Modern engine, shader cache |
| 12 | Luanti | native | Small windows, scaling |
| 13 | OpenArena (Quake3e) | native | Very high frame rates, tearing, refresh rate |
| 14 | Hedgewars | native, 2D | 2D and network play |
| 15 | Mindustry | native, Java | Java games |
| 16 | RetroArch with a free test program | emulator | Exact frame pacing, controller mapping |
| 17 | A Direct3D 11 and a Direct3D 12 sample in Proton's Wine | Wine, DXVK, vkd3d | Translation without Steam |
| 18 | `evtest` and a gamepad test page | controller | USB, Bluetooth, vibration, Browser |
| 19 | `/dev/ntsync` test of Wine | kernel | NT synchronization used |
| 20 | Pointer lock and VRR test program | Wayland | Section 4 on real monitors |

### 9.2 With the person's own Steam account, free games

The person signs in and accepts each game's terms. ProtonDB rating of 24 December 2026 in brackets.

| # | Game | Kind | Proves |
| --- | --- | --- | --- |
| 21 | Counter-Strike 2 (gold) | native, Vulkan, VAC | Most played game, input delay |
| 22 | Dota 2 (gold) | native, Vulkan | Long session, voice |
| 23 | Team Fortress 2 (gold) | native | Older engine |
| 24 | War Thunder (gold) | native, BattlEye | Anti-cheat of a native game |
| 25 | Combat Master (platinum) | native | Controller and pointer |
| 26 | tModLoader (gold) | native, .NET | Needs the Terraria licence; replace if missing |
| 27 | THE FINALS (gold) | Proton, Easy Anti-Cheat, D3D 12 | Anti-cheat through Proton |
| 28 | Overwatch (platinum) | Proton, D3D 11 | Shader compiling, second sign-in |
| 29 | Marvel Rivals (gold) | Proton, D3D 12 | Heavy modern game |
| 30 | Warframe (gold) | Proton | Launcher inside a game |
| 31 | Path of Exile (gold) | Proton, Vulkan | Vulkan game for Windows |
| 32 | Brawlhalla (gold) | Proton, 2D | Several controllers on one computer |
| 33 | Yu-Gi-Oh! Master Duel (platinum) | Proton, Unity | Video and text input |
| 34 | World of Tanks Blitz (gold) | Proton | Weak graphics cards |
| 35 | VRChat (gold) | Proton, Easy Anti-Cheat | Microphone and voice, without a headset |
| 36 | Goose Goose Duck (gold) | Proton | Microphone permission |
| 37 | SMITE (silver) | Proton, Easy Anti-Cheat | Honest middle case |
| 38 | Apex Legends (denied by its maker) | negative | Our notice before installing appears |
| 39 | PUBG (broken) | negative | The same for "broken" |
| 40 | Fortnite through Heroic or Epic's launcher | Easy Anti-Cheat v2 | Section 2.1, only for a decision |

Prepared steps for the person: install Steam from App Center, sign in, switch on Steam Play for all titles, install 21, 25, 27 and 34 first (they cover native, controller, anti-cheat and weak
cards), play ten minutes each with the MangoHud log on, then suspend and wake once, unplug a controller, change the monitor's scale, and send the log folder.

### 9.3 Computers needed

| Class | Why |
| --- | --- |
| AMD, integrated | The common laptop case; light games |
| AMD, dedicated, RDNA 2 or newer | Reference for comparison, ray tracing, HDR |
| NVIDIA, RTX 20 or newer | Section 7 cannot be built without it |
| Intel, integrated Xe or Arc | Third driver |
| Monitor with variable refresh rate, 120 Hz or more, HDR | Section 4 |
| Controllers: Xbox, DualSense, Switch Pro | Rules, Bluetooth, gyro |

## 10. Gaps in order

Size: S up to half a day of agent work, M one to two days, L three days or more, each with tests, specs and app docs, not counting time on test computers.

| # | Gap | Size |
| --- | --- | --- |
| 1 | Load `ntsync` at start: **built, section 12** | S |
| 2 | Set the Vulkan block and the shader cache path only where they are needed: virtual graphics cards, and never for started programs | S |
| 3 | Controller rules for `hidraw`: **built, section 12**; `uinput` asked for on installing Steam: open | S, then M |
| 4 | First run of 9.1 on an AMD computer, then of 9.2 with the person | M |
| 5 | Steam and Heroic in App Center's catalogue say what may not work: **built, section 12** | S |
| 6 | Game mode: updates, backups, notifications, power | M |
| 7 | Refresh rate and variable refresh rate per monitor in Settings | M |
| 8 | Anti-cheat status before installing | M |
| 9 | Wayfire: scan-out under scaling, variable refresh rate in full screen only, tearing | L |
| 10 | External disk for games; copying from a Windows partition | M |
| 11 | NVIDIA extension with installer, Settings and fallback | L |
| 12 | Graphics device for Linux and Wine Boxes, with Vulkan drivers in the recipe | L |
| 13 | HDR through the Vulkan renderer, our plugins included | L |
| 14 | gamescope session | L |
| 15 | Easy Anti-Cheat v2: lockdown, own kernel build, recognized key | L, and a decision by others |

Item 2 changes the start of every session and needs a run on a virtual and a real graphics card first, because the block was added against a real fault in virtual machines.

## 11. Sources

1. [Boiling Steam, compatibility from ProtonDB](https://boilingsteam.com/windows-games-compatibility-on-linux-is-at-a-all-time-high/), 26 October 2025.
2. [TechPowerUp, over 30,000 Verified and Playable games](https://www.techpowerup.com/352197/steam-tops-30-000-steam-deck-playable-and-verified-games), 31 August 2026.
3. Steam's public list of most played games (first 100) and the ProtonDB summary of each, read 24 December 2026.
4. [Are We Anti-Cheat Yet?](https://areweanticheatyet.com/), data file, last change 18 December 2026.
5. [Steam Hardware and Software Survey](https://store.steampowered.com/hwsurvey/?platform=linux), November 2026.
6. [Hardware Busters on Easy Anti-Cheat Linux v2](https://hwbusters.com/news/fortnite-on-linux-is-coming-and-easy-anti-cheat-v2-wants-secure-boot-a-tpm-and-not-your-steam-deck/), 14 October 2026.
7. [IT-Connect on the Fortnite beta](https://www.it-connect.tech/fortnite-comes-to-linux-beta-with-a-kernel-free-easy-anti-cheat/), 7 December 2026.
8. [Steam on Flathub](https://flathub.org/apps/com.valvesoftware.Steam) and its [build files](https://github.com/flathub/com.valvesoftware.Steam) and [wiki](https://github.com/flathub/com.valvesoftware.Steam/wiki), read 24 December 2026.
9. [Bazzite, project page](https://github.com/ublue-os/bazzite), read 24 December 2026.
10. The reason for Bazzite's change is known from a public discussion by its developers, found through a search summary only.
11. [Steam Subscriber Agreement](https://store.steampowered.com/subscriber_agreement/).
12. [Steam branding guidelines](https://partner.steamgames.com/doc/marketing/branding).
13. [Phoronix on NVK with Mesa 26.2](https://phoronix.com/news/NVK-Mesa-26.2-Performance), July 2026, read as a search summary.
14. [NVIDIA driver licence](https://www.nvidia.com/en-us/drivers/nvidia-license/), section 1.1(d).
15. [Proton wiki on NTFS](https://github.com/ValveSoftware/Proton/wiki/Using-a-NTFS-disk-with-Linux-and-Windows), contributed by users.

## 12. What is built

**ntsync.** `/usr/lib/modules-load.d/appmage-ntsync.conf` loads the module at boot. The kernel itself gives the device its rights. A
program sees it when its sandbox shows devices, as Steam's does.

**Game controllers.** `71-appmage-game-controllers.rules` lets the person at the screen use `hidraw` of listed controllers: gyro, touchpad,
lights, battery, vibration. Rules:

- One line per product, by the exact vendor and product number, over USB and Bluetooth. Never a whole vendor: some makers also sell keyboards.
- Never keyboards, security keys, generic chips, raw USB devices or `/dev/uinput`. The rules others ship open some of these;
  controllers without a number of their own therefore work as plain gamepads only.
- Access follows the seat: it moves with the active session and is not given to somebody signed in from afar.
- A new number is added in the rules **and** in `tests/test_game_controller_rules.py`, after looking it up. The test fails on any
  other kind of line, on a listed number that is not reviewed, and when a keyboard or security key would match.
- An allowed controller is open to every program of that person outside a sandbox, and to sandboxed apps that may use all devices.

**Steam and Heroic.** Both were listed already. Each now carries a `notice`: who makes the package, and that some online games don't
run on Linux because their makers don't allow it. The text is in `FlatpakSource.notices`, shown on the card and in the details in
the person's language, and part of the answers of `app search`, `app browse`, `app plan`, `app list` and `appcenter.catalog`. The
Assistant repeats it before it installs. Steam's own terms stay between the person and Steam.

**The Assistant.** Module and rules have no command: there is nothing to choose, and a program cannot give itself access to a device.
Finding, installing and opening use the existing `app` commands with their usual questions. Roles and policy are unchanged: the
catalogue policy decides whether these apps are offered.

**Not tried yet:** a real controller, Steam and a game. The steps are part of section 9.
