---
title: Terminal usage and safety
description: Exact tab targets, structured discovery and explicit shell/clipboard authorization.
guide: user
version: 0.3.0
last_updated: 2026-12-16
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

### Copy and paste by a person

- **Ctrl+Shift+C** copies the selection, and **Ctrl+Shift+V** pastes the
  clipboard. The menu's Copy and Paste do the same. Each key press acts once:
  the browser's own paste is suppressed for these keys, so text is never
  pasted twice. Plain Ctrl+C and Ctrl+V still go to the program as control keys.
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
- **Links (OSC 8):** only `http` and `https` links are clickable. Plain
  addresses in the text are not turned into links.
  Hovering a link shows its real address. A click asks "Open this link?" and
  shows the full address, which may differ from the text the program printed.
  The link opens only after **Open**.
- Output never writes files and never starts programs.

### Text and resize

- Output is decoded as one UTF-8 stream per tab, so a character split across
  two reads from the PTY shows correctly, never as a replacement mark.

### Privacy in logs

Logs never contain typed input, pasted or copied text, OSC 52 payloads or
stream tokens.

[Overview](../terminal.md) · [Development](development.md)

## Linux Box tabs in the 0.3 preview

Use New Tab to choose the local terminal or a Box you already created in Machines. A stopped Box starts when you open it. Box tabs close with their guest process and do not automatically restore as local shells. Close a tab to disconnect, or stop the Box in Machines to end its other processes too.

After installing or updating a command-line tool in App Center, open a new tab for its Box. Run the command by name there. The guest's own commands take precedence. Other Boxes and local tabs keep their own search paths.
