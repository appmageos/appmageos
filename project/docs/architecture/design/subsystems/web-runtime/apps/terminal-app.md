---
title: Terminal App
description: Built-in terminal app using framework process and terminal services.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: concept
---

# Terminal App

## Purpose

Provide the full built-in PTY terminal for AppMageOS and the reusable terminal capability embedded by other apps.

The built-in app is a reference host for the same reusable terminal component and capability API available to third-party apps. A terminal embedded in File Manager or the future super app must have identical rendering, input, resize, clipboard, search, accessibility, and PTY behavior to the standalone app. Built-in code receives no private rendering fast path.

## Framework Starting Point

- Component: `OsTerminalApp extends OsAppShellBase`
- Components: reusable `TerminalSurface`, `TerminalTabs`, and `TerminalPanel`
- Client emulator: pinned stable `@xterm/xterm`
- Service: local per-user `PtySessionService`
- Native PTY adapter: `shell --pty-helper`, implemented with Rust `portable-pty`
- RPC: capability-scoped `TerminalRpc`

The framework's existing `TerminalManager` is designed for remote VPC PTY servers and is not the local desktop terminal backend. Protocol concepts may be reused, but the OS service must spawn and own local PTYs under the authenticated Unix user without Redis, VPCServer, or container dependencies.

`PtySessionService` is the authenticated session/lifecycle authority, but it does not emulate a PTY in JavaScript and does not load Node native addons into Bun. It starts the existing Rust shell binary in `--pty-helper` mode. The helper drops to the authenticated uid/gid before allocating the PTY, launches the user's login shell through `portable-pty`, and exchanges bounded JSON-line frames for UTF-8 output, input, resize, exit, and termination. This keeps Bun ABI changes out of the terminal's correctness path while avoiding a second daemon or a separate privileged binary.

### One area for each terminal

A program that runs out of memory in a terminal ends alone. The helper of each terminal, and so everything started
in the tab, runs in a scope of its own below the person's systemd (`app-org.appmage.Terminal-<id>.scope`,
`helpers/person-program.js`), not in the session server's unit.

- `MemoryMax=75%` and `MemorySwapMax=25%`: the limit is reached before the computer runs short, so the kernel looks
  for a program to end in this scope only. `MemoryHigh=` is not used: it slows a program down without end instead
  of ending it.
- `OOMPolicy=continue`: the default, `stop`, ends the whole scope with the program. The session server's unit has it
  too, for the other programs it starts.
- The memory score is raised to 200, as for any program of the person. A child of the session server would keep the
  server's -900 and be ended last.
- `TimeoutStopSec=5s` and `SendSIGHUP=yes`: log out ends the terminals within the time that it had before.
- `systemd-run --scope` becomes the helper, with the same process id. The helper's first frame is `started`. When
  systemd refuses or doesn't answer within 5 seconds, the terminal starts in the server's area instead, with a warning
  in the log: it may be needed to repair the computer.
- The helper follows `memory.events` of its scope and reports each ended program (`out-of-memory`). The server
  writes the message into the terminal's output, so it is in the backlog for a tab that is opened later.

A restart of the session server still ends every terminal: the helper stops when its connection closes.

## Client Terminal Library

Use the production-tagged stable release of `@xterm/xterm`, not a beta build. Its core has no runtime dependencies and provides mature VT/curses compatibility, Unicode/IME handling, mouse input, theming, screen-reader mode, and configurable minimum contrast. It is used as a renderer/emulator only; `PtySessionService` remains the shell/process authority.

Initial addons are intentionally limited:

- `@xterm/addon-fit` for container and split-panel resizing;
- `@xterm/addon-search` for terminal search;
- `@xterm/addon-unicode11` after compatibility tests;
- `@xterm/addon-webgl` as a conditional renderer for the visible terminal only.

Do not initially load image, ligature, attach, serialize, or automatic web-link addons. Our authenticated transport replaces the generic attach addon. Links require an AppMageOS handler, safe protocols, and deliberate modifier-key activation. Serialization is not a substitute for PTY process restoration.

### Performance And Resource Budget

- Only the active visible tab owns an attached DOM/WebGL renderer. Hidden tabs retain bounded backend/session state and attach on activation.
- Attempt WebGL2 only after a runtime capability check and a WebKitGTK smoke benchmark. Dispose it on context loss and fall back to the core renderer without changing terminal behavior.
- Debounce `fit()` and PTY resize messages through `ResizeObserver`; do not resize on every animation frame.
- Batch output writes, apply transport backpressure, and use bounded ring buffers for detached-session output.
- Default client scrollback is bounded and configurable; large persistent logs belong in an explicit logging feature, not the terminal buffer.
- Pause painting for fully hidden/minimized surfaces while keeping PTY flow controlled by the backend.
- Load the terminal component and addons lazily so apps that never open an embedded terminal pay no client startup cost.
- Benchmark sustained output, curses redraw, resize storms, Unicode, memory per tab, background tabs, software rendering, and WebGL rendering inside the target WebKitGTK VM before enabling WebGL by default.

xterm.js officially targets current evergreen browsers and does not explicitly guarantee WebKitGTK, so VM verification is a release gate. The renderer must remain usable with WebGL disabled.

### Security Boundary

xterm.js documentation correctly notes that JavaScript sharing a page with a terminal can observe keystrokes and shell output. `TerminalSurface` therefore exists only in trusted framework/AppMageOS component code, uses no arbitrary app-provided addons or parser hooks, sanitizes configuration, and exposes a narrow command/event contract. Third-party use requires the explicit `terminal.pty` capability; granting it is equivalent to granting interactive shell control and must be clearly presented to the user.

## Shell Composition

`terminal-layout.js` mounts only `OsTerminalApp`. The orchestrator composes:

- `TerminalSurface`: one PTY renderer with no app-shell ownership.
- `TerminalTabs`: reusable tab/session host used by standalone and embedded terminals.
- `TerminalPanel`: embeddable composition of tabs, surface, search, and compact controls.
- `TerminalSearchBar`: contextual search row.
- `TerminalSessionPanel`: optional sessions/processes panel.
- `TerminalProfilePicker`: registered rich-menu component.

Each tab represents one PTY session and persists only safe launch metadata: terminal profile, working-directory resource reference, title policy, appearance overrides, and reconnect policy. Scrollback, command history, environment secrets, elevation tokens, and live PTY capabilities are not stored in generic session state. Restored tabs start a new PTY unless an explicitly supported live session remains safely reconnectable.

`PtySessionService` owns PTYs independently of any window. Closing or reloading a view detaches it; behavior then follows the user's setting:

- `terminate-on-close`: stop the PTY when its last view closes;
- `keep-until-logout`: retain and reconnect to the live PTY during the login session;
- `restore-fresh`: persist tab/profile/cwd metadata and start a new shell after restore.

Live reconnection restores the actual running process and bounded in-memory scrollback. Reboot/logout cannot recreate process state; restoration starts a fresh shell with safe metadata and clearly marks the previous process as ended. Optional persisted scrollback is a separate privacy setting and is off by default. Secrets, environment contents, and capability tokens are never serialized.

Third-party hosts request the same `terminal.pty` capability and instantiate the same components. Authorization is enforced by `TerminalRpc`/`PtySessionService`, not by checking whether the caller is the built-in Terminal app.

The single `OsAppMenu` dynamically exposes New Tab, New Window, terminal profiles, split/panel commands when supported, copy/paste, search, clear/reset, current working directory actions, safe process status, profile, startup behavior, and settings.

## Shell Integration And Commands

The framework `HotkeyManager` owns terminal app commands. Defaults follow common
desktop-terminal conventions: `Ctrl+Shift+T/N/W` create a tab/window or close a tab,
`Ctrl+PageUp/PageDown` and `Ctrl+Shift+Tab/Ctrl+Tab` cycle tabs, `Alt+1..9` selects a
tab, `F2` renames it, `Shift+F2` restores its automatic title, and
`Ctrl+Shift+C/V/F/A/K` handle copy, paste, terminal search, tab search, and clear.
Bindings remain framework-configurable and the xterm key filter prevents app commands
from also reaching the PTY.

Bash sessions inherit a narrow `PROMPT_COMMAND` integration that emits the standard
OSC title sequence after each command. Directory changes therefore update unlocked tab
and native window titles. Programs that emit OSC 0/2 continue to set the title through
xterm's public `onTitleChange` API. A user-renamed tab stays locked until Reset Automatic
Title is invoked.

Desktop notification support has two paths. Normal Linux commands use the session D-Bus
address (`notify-send` is supplied by `libnotify`) and the OS notification daemon. Terminal
programs may also emit the established OSC 9 or OSC 777 notification forms; the trusted
`TerminalSurface` parser validates, bounds, rate-limits, and forwards these through
`NotificationRpc`. Parser hooks must never execute terminal-provided HTML or commands.

## MVP

- Framework-hosted terminal window using the shared shell.
- One capability-scoped PTY per tab.
- Multiple windows and tabs using selectable terminal profiles.
- Browser-style session metadata restoration with safe PTY restart semantics.
- Copy/paste, search, clear, and working-directory launch support.
- Detach/reconnect behavior controlled by terminal restoration settings.

## Later

- Split terminal panels.
- Command palette.
- Safe privilege escalation prompts.
