---
title: Terminal usage and safety
description: Exact tab targets, structured discovery and explicit shell/clipboard authorization.
guide: user
version: 0.3.0
last_updated: 2026-12-24
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/terminal/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Launch `org.appmage.Terminal` through the normal registry, then resolve one exact
window/controller/generation. Relaunch can reuse the window; explicit startup
commands open fresh tabs. Discover schemas and live tab IDs rather than relying
on translated labels or DOM positions. State readers intentionally omit stream
tokens, terminal selection and shell input/output.

Prefer typed PTY RPC when appropriate, semantic tab/find/settings commands for
app work, then raw UI as fallback. Shell input is arbitrary execution as the user:
confirm the intended command first. Accepted input is not command completion.
Bounded owned output snapshots have their own privacy and session checks.

Clipboard commands request approval, never return clipboard text. A rendered
prompt is pending-human, not completed copying/pasting; read its request outcome.
Closing a tab verifies the tab/session disappeared and separately reports the
spawned shell's observed state. It does not prove all descendant jobs terminated.

## Expected behaviour

These rules are the contract the Terminal code and its tests implement.

### What a tab starts with

- A tab is a login shell with your own environment. Nothing about the system's own services is in it, `NODE_ENV` for
  example, and new files have the usual rights.
- The rows fill the window down to its last line, whichever way the text is drawn.
- SSH keys, programs that expect Docker and `tmux` work without preparation:
  see Terminal Basics in the user guide (`docs show guide:user/containers-and-cli/terminal-basics`).

- A tab that can't be opened, for example because its Box doesn't start, is told in the window.
- `terminal.state` lists the Boxes a tab can be opened in, and says `exited` for a tab whose program has ended: such a
  tab takes no input. A Box tab stays open like that, so that its last lines can be read.

### Command history

- Every command is kept as soon as it is typed, from all tabs, and stays after a crash or a restart. The Up key and
  `Ctrl+R` go through the commands of the own tab first, then through those kept before the tab was opened.
- 50,000 commands are remembered. A command with a space in front of it is not kept, nor is one typed twice in a row.
  Settings of your own in `~/.bashrc` win. This is for bash; other shells use their own settings.

### Closing a tab or window

- Closing a tab in which a program runs asks first and names the program. Only
  **Close Anyway** ends it; Cancel, Escape and a dialog that went away keep the
  tab. A shell at its prompt closes without a question.
- Closing the window asks the same way, but only about programs that end with it:
  tabs set to close with the window or to restart fresh, and Box tabs. Tabs kept
  until log out keep running, so nothing is asked. The terminal inside Files and
  Text Editor always ends with its window, so there it asks. With unsaved work in
  the same window it is one question.
- Log out, restart and shut down end every terminal, also tabs kept until log out.
  Their one question names the programs together with unsaved work. **When these
  finish** waits for the programs.
- A program is what is in the foreground, or stopped with Ctrl+Z. A job put in
  the background with `&` is not asked about. When the system can't see what a
  tab runs, it asks.
- The Assistant's `terminal.tab.close` fails with `PROGRAM_RUNNING` while a program
  runs. `endProgram: true` ends it, and is only for when the person asked for that.

### A program that needs too much memory

- Each tab has an area of its own. When the memory for it is full, the system ends the program that uses the
  most in that tab, not the tab, the other tabs or the desktop. If the shell itself was the largest, the tab ends.
- The tab says it in the person's language: "A program in this terminal needed more memory than there is and was
  ended." A tab that was in the background shows it when it is opened.
- The programs of one tab together can use three quarters of the computer's memory and a quarter of its swap, so
  that the desktop stays usable. A program that should have more can be started outside the tab's area:
  `systemd-run --user --scope <program>`.
- Terminal reads (`TerminalRpc.listSessions` and `readOutputSnapshot`) then have `endedForMemory`, the number of
  programs ended this way in that tab. An exit code of 137 without it has another cause.
- A program in a Box or container belongs to that container and its limits, so the tab doesn't report it.
  The same goes for a command that the Assistant runs in its sandbox.

### Keys

- **Ctrl+Shift+T** opens a tab with the default profile at once. The button beside the tabs
  opens a menu with the Boxes too.
- **Ctrl+Shift+R** renames the tab. **F2** and the other function keys always go to the program.
- **Ctrl++**, **Ctrl+-** and **Ctrl+0** make the text larger, smaller and normal again, also in the
  terminals inside other apps. The Terminal keeps the size for the profile of the tab, so its next tab
  or window starts with it; a window that is already open keeps its own size. The size for all
  terminals is in Settings, and the steps of a profile are on top of it.

### Copy and paste by a person

- **Ctrl+Shift+C** copies the selection, and **Ctrl+Shift+V** pastes the
  clipboard. The menu's Copy and Paste do the same. Each key press acts once:
  the browser's own paste is suppressed for these keys, so text is never
  pasted twice. Plain Ctrl+C and Ctrl+V still go to the program as control keys.
- **Right-click** the terminal, or press the Menu key: Copy, Paste and Select
  all. A program that uses the mouse itself, such as an editor or a file
  manager, gets the right button instead; hold Shift to open the menu there.
- Every paste (keys, menu, right-click or middle-click paste, or an approved
  assistant request) goes through one path:
  - control characters other than tab and newline are removed, including
    ESC, so pasted text can't end a bracketed paste early or send escape
    sequences;
  - newlines are sent as Enter (carriage return), as in other terminals;
  - when the program has turned on bracketed paste (bash, zsh and most
    editors do), the text is wrapped in the paste markers and runs nothing
    by itself;
  - when bracketed paste is off and the text has more than one line, the
    Terminal asks "Paste N lines?" first. Each line could run as a command.
    Cancel sends nothing.
- When the system refuses to give or take the clipboard, the Terminal says so.
- A paste that sends nothing reports that nothing was pasted. Clipboard text
  is never written to logs.

### Program output can't reach the clipboard or the shell by itself

- **OSC 52 copy:** a program such as a full-screen CLI can ask to copy text
  with OSC 52. The Terminal shows the size and the start of the text and asks
  **Copy** or **Deny**. Only a click on Copy writes the clipboard.
  - Only the clipboard targets `c`, `p`, `s` or an empty target are accepted.
  - The payload must be valid base64 of UTF-8 text, at most 100,000
    characters once decoded. Multiline text is fine.
  - Anything else is ignored: bad base64, bad targets, oversized text.
  - One request waits at a time; further requests are dropped until it is
    answered.
  - A request ends when the tab changes or the tab closes.
- **OSC 52 read** (`?`): always refused. Nothing is sent back.
- Requests in earlier output replayed when a tab is reopened or reselected
  (its backlog) never prompt again. The same goes for desktop notifications
  (OSC 9 and 777).
- **Reports:** window and title reports (`CSI t`) are turned off, so output
  can't make the Terminal type text into the shell. The only replies are the
  standard harmless status replies (cursor position, terminal type and mode
  queries).
- **Links:** only `http` and `https` links are clickable: those a program marks
  as links (OSC 8), and plain addresses in the text, also when they run over
  several lines of a narrow window. A full stop, comma or bracket after an
  address isn't part of it.
  Hovering a link shows its real address. A click asks "Open this link?" and
  shows the full address with the name of the site in bold; it may differ from
  the text the program printed. Letters that look like others and invisible
  characters are written out (`xn--…`, `%E2%80%8B`). **Open** opens exactly the
  address shown. A longer address than 8,192 characters isn't opened, and the
  Terminal says so.
- Output never writes files and never starts programs.

### Text and resize

- Output is decoded as one UTF-8 stream per tab, so a character split across
  two reads from the PTY shows correctly, never as a replacement mark.

### Privacy in logs

Logs never contain typed input, pasted or copied text, OSC 52 payloads or
stream tokens.

[Overview](../terminal.md) · [Development](development.md)

## Linux Box tabs

Use New Tab to choose the local terminal or a Box you already created in Machines. A stopped Box starts when you open it. Box tabs close with their guest process and do not automatically restore as local shells. Close a tab to disconnect, or stop the Box in Machines to end its other processes too.

After installing or updating a command-line tool in App Center, open a new tab for its Box. Run the command by name there. The guest's own commands take precedence. Other Boxes and local tabs keep their own search paths.
