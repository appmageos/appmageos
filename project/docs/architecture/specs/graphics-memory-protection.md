---
schemaVersion: 1
id: architecture/specs/graphics-memory-protection
title: Graphics Memory Protection
description: What keeps the desktop alive when web pages or other programs fill the graphics memory — hidden pages give memory back, web pages are closed in a fixed order before the limit, and the compositor ends on purpose if the graphics context is lost.
guide: architecture
version: 0.1.0
created: 2026-12-17T15:49:56.789Z
updated: 2026-12-17T15:49:56.789Z
tags: []
links: []
last_updated: 2026-12-17
maturity: preview
---
# Graphics Memory Protection

Status: **draft.** 3.3 is written and tested in a headless compositor only; nothing is installed on a machine. Figures are
assumptions unless the text says measured.

## 1. Requirement

- The protection must not make the desktop stall or slow down.
- Memory monitoring is fast and belongs to the task-monitoring service the Resources app uses.
- It must not use idle CPU.
- It is driven by kernel events, like the CPU and memory checks.
- The event works on virtual and physical graphics cards alike, and Resources can use it too.

Everything below is an **addition**: the mechanism, the order and the numbers.

## 2. What happens today when graphics memory is full

Measured on a laptop with 3.6 GB of shared graphics memory (GTT) and 512 MB of its own (2026-12-17):

- The kernel moves buffers back and forth, and the screen stands still for about 3 s.
- The kernel then rejects drawing commands. Programs that had nothing to do with it end: a browser's main process, our
  streaming service and a page process ended with "Not enough memory for command submission".

Why, from the sources (Mesa 26.3.2, wlroots 0.20.3, Wayfire 0.11.0, GTK 4.22, WebKitGTK 2.54.5): Mesa ends a program after
a rejected command unless the program asked for a context that may be lost.

| Program | Asked for it? | After a rejected command |
|---|---|---|
| Compositor (Wayfire on wlroots) | yes | wlroots reports "lost" and refuses the frame. Wayfire draws into it anyway and **crashes**; the whole session ends. Shown with a forced fault (`just test-renderer-lost --plugin-ref HEAD`), not yet seen on a machine. |
| Shell (GTK), page processes (WebKitGTK) | no such option found in their context code | End. Observed for a page process. |

## 3. Three layers

**What 0.3 ships (2026-12-17):** less than this section describes. `MemoryPressureService` starts at login and has no timer and
reads nothing until there is a hidden web page that could be closed. Then one timer: 5 to 15 s while healthy, 5 s from the first
limit, 2 s when tight. Totals come from `SystemMetricsService`. Main memory keeps its limits; graphics memory has its own: 60 %
(look more often), 75 % (close hidden tabs, one at a time, the longest unused first) and 88 % (close them faster), each ending
5 points lower. These percentages are an addition. Live check on
a test laptop (7.3 GB of memory, graphics limit 3.6 GB), 2026-12-17, with five heavy pages opened one after another: hidden tabs were closed from 75 % on, the peak
was 2.8 GB, the tab with typed text stayed, and the closed ones loaded again when shown. In a first run, with 2.1 GB
already in use before the pages opened, it still reached 3.6 GB: the visible tab and the two used last are always kept. One look costs under 1 ms of processor time: at most 0.02 % of
one core while healthy, 0.05 % when tight, nothing without a hidden tab. Not checked: a 4 GB machine, and tabs with sound or a call. Pinned tabs and tabs with typed text, sound, a call or
a transfer are not closed. If two closed tabs in a row give back under 30 MB each, other programs hold the memory and no
more tabs are closed for that reason. The visible page is never closed by this, so one page that fills the memory alone isn't stopped.
Section 3.3 is built too. The kernel event, the root helper, a source per driver, the pressure signal in the shell and
the native last step follow after 0.3.

1. **Give back:** pages nobody sees release what they only keep for the next frame.
2. **Close in order:** web pages are closed before the memory is full, the visible one last.
3. **End on purpose:** if the compositor still loses its context, the session ends with a named reason instead of a crash.

### 3.1 Give back (engine patch 0018, draft)

- 10 s after a page is hidden or its window is minimised, and at once when it is kept for going back, it releases its
  filter and mask buffers. Painted tiles stay, so it shows again without repainting.
- Upstream has a similar timer on macOS only. It would not help here: on GTK a hidden tab still counts as "in its window",
  and the timer skips pages kept for going back.
- A page kept for going back **inside the same process** (the same site) does not reach this code. First measurement
  (one run, 2026-12-17): the process held 669 MB with one such page and 675 MB with two, so leaving it open cost
  almost nothing there. The pages share one buffer cache with the visible page. To be confirmed with heavier pages.
- It joins the engine recipe only after a measurement shows the gain.

### 3.2 Close in order

**Where:** the decision extends what exists and adds no second policy. `MemoryPressureService` samples every 5 s and
`BrowserControllerService` already picks a background tab to discard. Two things are missing there: graphics memory, and
speed when it gets tight. So:

- **One reader in the server:** `SystemMetricsService`, which Resources uses, reads the graphics memory totals, the card's own
  (VRAM) and the shared part (GTT). Resources shows both. `readTotals()` reads only the totals of main and graphics memory,
  without a subscriber and without the process scan.
- `MemoryPressureService` gets main and graphics memory from there and keeps deciding. Above the first limit it uses the
  existing discard. If the totals are not readable it decides nothing.
- `MemoryPressureService` must run from the start of the session. Found in the source on 2026-12-17: it is loaded only when
  something asks for it, and nothing does. To be confirmed on a machine.
- The last steps run natively in the process that hosts the web pages and stay **separate on purpose**: at that moment the
  server may itself be stuck or slow, and so may the page that would have to answer. They read the same files with the same
  definition of "used" and "limit" (`graphicsFill`), and a test checks that both agree.

**When do we look?** Events first; a timer only as a safety net.

| | Kernel event `amdgpu_bo_create` (recommended, trial pending) | Patch in the engine | Timer |
|---|---|---|---|
| Covers | every program, also WebGL and video | web pages only; WebGL, video and Skia's own buffers need extra hooks | every program |
| Idle | nobody wakes up | nobody wakes up | constant wake-ups |
| Effort | small root service and a signal to the session | at least four places, and an engine build | least |
| Risk | not a guaranteed kernel interface, root only, AMD only | carried through every engine update | a fast page can slip through |

- The driver reports every new graphics buffer with its size; the kernel filters by size, and a reader sleeps until then.
  On a separate graphics card `amdgpu_bo_move` is needed too, for memory pushed out of VRAM.
- `mem_info_gtt_used` cannot wake a reader: kernfs wakes only after a notify, and the amdgpu files for it have none. `dmem`
  has no events file, and amdgpu registers only VRAM there (Linux 7.4-rc7 source).
- The root part does one thing: wait for the event, read the total, and send a level ("normal", "tight", "critical") when it
  changes. No process names, sizes or user data leave it, and it takes no input from a session. Root1 carries it if that
  wakes Root1 no more often; otherwise a separate small hardened unit. A security review comes before any build.
- It listens only while web pages are open in some session. A session must not be able to switch it off for another person;
  how that is signalled is part of the review.
- The kernel filters by size and groups the events if possible. Worst cases to measure: video, WebGL, resizing, a game.
- Event missing (other driver, lockdown, changed kernel): the slow timer while web pages are open, and one log line. A test
  covers this, because trace events may change with any kernel update.
- Main memory: the kernel's pressure signal (PSI), which works without root in windows of 2 s. The shell waits for it and
  wakes the server, because the server's runtime has no clean way to wait for it.
- Safety net: a timer runs only while web pages are open **and** use is already above the first limit.
- The server has one timer for main memory: 5 to 15 s while healthy, depending on how much is free, 2 s when tight. It is
  the fallback where the kernel signal is missing or the shell is not running. Graphics memory is not read at all without a hidden page to close.
- The Browser's prepared new tab depended on the regular samples. It stays off (`preparedNewTab`) unless a measurement
  shows that it is worth a further page in memory.
- Clients hear "memory-pressure" only when the level changes; a new window gets the present state once.

**Every card, one signal.** The rest of the system sees one level and one definition of "used" and "limit". Underneath there is
one source per driver, from the Linux 7.4-rc7 source; only the machines marked "tested" have been tried (none yet).

| Driver | Event for new buffers | Totals | Where the memory is, and what happens when it is full | Protected by |
|---|---|---|---|---|
| AMD (amdgpu) | `amdgpu_bo_create`, `amdgpu_bo_move` | VRAM and GTT in sysfs | own limit; screen stalls, then commands are rejected (measured, section 2) | event |
| Intel (i915), graphics in the processor | `i915_gem_object_create` | none in sysfs | ordinary memory that the kernel can swap out (shmem, shrinker) | main memory signal |
| Intel (xe) | `xe_bo_create`, `xe_bo_move` | by ioctl, unless the driver restricts it to administrators | shared limit of TTM, then swapping; has a shrinker | event, to be tested; else main memory signal |
| Intel card with its own memory | as above | i915: free part only with special rights | own memory, overflows into main memory | event, to be tested |
| NVIDIA (nouveau) | none in the files checked | VRAM used, by ioctl | limit of TTM, then swapping | slow check or main memory signal, to be tested |
| NVIDIA (its own driver) | not checked; the image ships only nouveau | not checked | not checked | slow check, untested |
| virtio-gpu, no host acceleration | none for buffers | none | ordinary guest memory (shmem) | main memory signal |
| virtio-gpu with host acceleration | none for buffers | none | partly on the **host**, invisible to the guest | main memory signal for the guest's part only |
| VMware, VirtualBox | none in the files checked | none found | VirtualBox: the card's fixed memory; VMware: not yet settled | main memory signal, to be tested |
| Hyper-V | none in the files checked | none | ordinary guest memory (shmem) | main memory signal |

- **For 0.3 only what we can test is built:** the AMD event, the main memory signal and the slow check. All other drivers use one
  of the last two until we have hardware for them. That also keeps the root part small.
- No general candidate is enough. `gpu_mem_total` exists and Arch's kernel has it switched on, but none of the drivers checked
  calls it. The fdinfo statistics are per process, have no signal and are missing in several drivers. `GPUActive` in
  `/proc/meminfo` counts for all TTM drivers, but a laptop with kernel 7.0 reported 121 GB there: not reliable.
- In a VM the host's graphics memory can fill up without the guest seeing it. The guest can only give back its own pages. When the
  host refuses a command, the guest's driver logs an error; it is no early warning.
- Every machine ends up with the event, the main memory signal, or the slow check while web pages are open. The choice is made
  by trying the source at start, not from the driver's name, and is written to the log once.
- Resources uses the same reader (`SystemMetricsService`), but not the event: it reads live figures while it is open and
  nothing while it is closed. A card without figures is shown as such, never as 0.

Targets (an addition): no web page open, no wake-up for graphics memory; the whole watcher idle under 0.1 % of one core on
the test laptop and under one wake-up in 5 s; pages open and memory healthy, under 0.3 %. If it misses them, it doesn't ship.

**Trigger:** all graphics memory in use on the device, whoever uses it, against the device's own limit. Per-process figures
are read only above the first limit.

**Which memory:** the shared part (GTT) against its own limit. On a machine with its own graphics card, card memory (VRAM)
overflows into GTT, so a full VRAM alone closes nothing; the overflow then shows up in GTT. On a laptop whose graphics
share the main memory, the small fixed VRAM part fills first in normal use and says nothing either.

| Limit (assumption, to be replaced by measurement) | Action |
|---|---|
| 60 % | Discard hidden tabs, longest hidden first, through the existing path |
| 75 % | The same for hidden tabs the idle policy would still keep (the three most recent ones) |
| 85 % | Each process closes its remaining hidden web pages at once. Still above at a later look: visible pages without the focus. Still above after one more look: the page with the focus |

The Browser and the desktop shell (which hosts web apps) do not talk to each other about this. The staggered waiting alone
puts the page with the focus last. The waits come from the measured fill speed; if they are too slow for a page built to
fill memory, the figures go here and the order is decided again.

The final numbers follow from two measurements: how fast a page can fill memory with the engine's fix in place, and how
much compositor and shell need at their peak. The last limit must leave that peak free plus what the fastest page fills
during one look and one closing.

**What may be closed:** web pages in the Browser and in installed web apps. Never: the desktop's own surfaces (launcher,
panels, overlays, lock screen; they are hidden most of the time), first-party apps, or other people's programs. This is an
allow-list by host and page kind. A page the code can't classify is not closed.

**Reasons to stay**, which move a hidden page to the end, right before the visible one:

| Reason | How we know |
|---|---|
| Sound, camera, microphone, screen recording | WebKit reports it; used today by `discard_block_reason` |
| Unsaved form input | Our page script records it; used today by `DISCARD_PROBE_SCRIPT`. If the page doesn't answer, it counts as unsaved |
| Call, also data-only | Our page script records it (`RTC_GUARD_SCRIPT`) |
| Download | The Browser knows downloads it runs. To check: that they survive the end of their page, since they run in the network process. A file that the page itself assembles is **not visible to us** |
| Upload | **WebKit does not tell us.** A guard like the one for calls, for requests with a large body, is added only if it stays small. Otherwise this stays a known gap |

**When closing would not help:** above the first limit, the figures of all page processes we may close are added up. If
their sum is too small to get below the limit, nothing is closed and one log line says who uses the memory. The person gets
one plain notice that names the program, at most once per program and session (an addition). WebKitGTK has no
public call that names a page's process, so the gain of a *single* page is only known after closing it. If that proves too
coarse, the process number needs a small engine patch.

**What the person sees:** the existing page with Reload, with its own text for this case, in all five languages:
"This page was closed to keep your computer running smoothly." The other tabs stay.

**No loop:** Reload needs a click. A tab closed for memory twice within five minutes does not load by itself when selected;
it shows the page again with Reload.

**Cost:** to be measured before and after: one reading of the totals, processor time and wake-ups of the whole watcher idle,
with pages open and tight, and the idle row of `just desktop-latency`.

**Limits:** the device totals exist for AMD. On Intel, graphics memory is ordinary memory, so the existing
`MemoryPressureService` covers it in principle (to be checked). NVIDIA is not covered.

### 3.3 End on purpose (small change in our own Wayfire plugin)

- No Wayfire patch: `wayfire-remote` is already loaded and listens to the renderer's "lost" signal
  (`src/common/renderer-lost.hpp`).
- On "lost": one error line in the session log with the reason, then the compositor exits at once, inside the signal.
  Wayfire's normal shutdown comes too late: the crash happens in the same frame (tried, 2026-12-17).
- What it gains is modest, since the session is over either way: the log names the reason, and no crash dump is written.
  **It does not save the session. Only layers 1 and 2 do.**
- It ends unsaved work in every app. So it acts only on the real signal, never on a limit or a guess.
- The listener is removed when the plugin unloads: wlroots checks that nobody listens when the renderer goes.
- To check on a machine: that the sign-in screen comes up by itself, and that it can draw while memory is being released.
- Keeping the session by rebuilding the renderer and all textures is not part of 0.3.

## 4. Proof before it ships

| Check | Must show |
|---|---|
| Forced fault in a test compositor (`just test-renderer-lost`): the graphics library's reset query is overridden from outside, so wlroots' own path runs and no test code ships | log line, exit on purpose |
| The same test with the plugin before the change | fails: segmentation fault, no reason named |
| The same on a machine | the sign-in screen comes up by itself |
| A page built to fill graphics memory, visible and hidden, pointer moving | no pause over 0.5 s, the page is closed, compositor, shell and streaming keep running |
| Another program fills the memory | no page is closed, one log line, one notice naming the program, no second notice |
| Normal work on the 3.6 GB machine: Studio with a film loaded, Files, Settings and the Assistant open | the measured base, clearly below the first limit |
| A machine with its own graphics card, VRAM full, GTT not | nothing is closed |
| A hidden tab with typed text, one with sound and one with neither | closed in the reverse order |
| Studio, launcher and lock screen hidden, memory tight | none of them closed |
| Reload, twice | no loop |
| Processor time and wake-ups of the watcher, idle, with pages open and tight | figures entered here, within the targets |
| Machines with 4 and 8 GB in normal use, before the service starts at login | no tab is closed while memory is healthy |
| A tab closed for memory, selected again | it comes back where it was |

## 5. Open questions

1. Does the engine's fix alone keep normal sites so far below the limit that the 85 % step only ever meets hostile pages?
