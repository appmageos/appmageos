---
schemaVersion: 1
id: user/apps/browser
title: Web Browser
description: Fast, private, native web browsing with AI assistant integration in AppMageOS.
guide: user
version: 0.2.0
last_updated: 2026-12-22
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/browser/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Web Browser

The AppMageOS **Web Browser** (`org.appmage.Browser`) is a high-performance web browser pairing a responsive web-native chrome shell with an isolated native WebKitGTK rendering engine.

## Overview & Key Features

- **Multi-Tab Architecture**: Open, pin, reorder, and close tabs with instant native widget switching.
- **Omnibox & Search**: Unified address and search bar supporting DuckDuckGo and custom search engines with autocomplete.
- **Bookmarks & History**: Dedicated bookmarks bar, hierarchical folder manager, and history viewer.
- **Downloads Drawer**: In-chrome download monitoring with automatic destination collision guards.
- **Incognito Browsing**: Dedicated private browsing window with isolated memory contexts and purple chrome accents.
- **Password Manager**: Keyring-backed password saving and autofill integrated with FreeDesktop Secrets.

## Profiles

Open the Browser menu and choose **Profiles → New Profile**. Give it a
unique name. Browser opens a new window and leaves your current tabs in
place. To open another window for a saved profile, choose its name under
**Profiles**. The check mark identifies the current profile.

If Browser cannot open a profile, you can close the window or choose
**Open Default profile**. This opens a fresh window. The requested page
stays closed so it cannot open under a different profile by accident.

Your existing history, bookmarks, settings and website sign-ins stay in
**Default**. Each additional profile has separate website data, history,
bookmarks, permissions, saved logins and download history. Files you
download remain accessible to your OS account. Profiles share that
account and its unlocked keyring. Use separate OS accounts for different
people.

Additional profiles stay local while profile-aware sync is pending.
Private windows inherit the selected profile's site permissions and keep
changes in memory. Create or switch profiles from a normal window.

## Assistant password permissions

The Assistant permission profile controls website password use. The
default is to ask each time. Text and voice use the same permission.
When Browser is in front, the Assistant can see saved usernames for
the current site and profile. If several match, tell it which one to use.
It can mention a count in another profile. Switch profiles yourself to
use those logins. **Use saved passwords** allows generation
and filling in Auto mode on the exact site in the active Browser profile.
Logins the Assistant made with a username appear under **Created by the Assistant** in the matching profile.
See **Used by the Assistant** on a saved login for its last 20 uses.
Open the linked conversation to review the action.

## Saved logins

On a sign-in page, choose an account from the prompt beneath the address
bar. The most recently used account appears first. Nothing fills until
you choose. Saving a new username adds a separate login. If you see **Unlock Wallet**, unlock it first and then choose
an account. Check the site and submit the form yourself. If the form
appears after the page loads, Browser checks it for matching accounts.

Check the site and account in the toolbar prompt. Choose **Save** for a
new login or **Update** for a changed password. An unchanged password
needs no action. Leaving the sign-in result closes the prompt. Choose **Never**
to stop save offers for that site in this profile. Private windows do
not offer to save passwords.

In a normal window, open **Password manager** from the Browser menu.
Select a login and confirm removal, or choose **Allow saving for** a site
to undo a previous exclusion. Use Wallet to view a password.

## Addresses and cards (coming)

A later update lets Browser fill your saved addresses and payment cards
into forms. When you click into a form field, a list of saved entries
appears below the address bar. Nothing is filled until you pick one. Before
filling a card, Browser asks for your login password. It never saves the
card's security code, so you always type it yourself. The Assistant
needs your permission to use these entries. It never sees the details
it fills.

## Sending a form again

Reloading a page or returning to it in history can ask you to send a
form again. Check the destination shown under the address bar. Choose
**Cancel** if you already placed the order or completed the action.
Choose **Resubmit** only if you want the site to receive the form again.

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+T` | Open new tab |
| `Ctrl+W` | Close active tab |
| `Ctrl+Shift+T` | Reopen last closed tab |
| `Ctrl+N` | Open new window |
| `Ctrl+Shift+N` | Open new incognito window |
| `Ctrl+R` / `F5` | Reload page |
| `Ctrl+Shift+R` | Reload bypassing cache |
| `Alt+Left` | Navigate back |
| `Alt+Right` | Navigate forward |
| `Ctrl+D` | Bookmark current tab |
| `Ctrl+Shift+B` | Toggle bookmarks bar visibility |
| `Ctrl+Shift+O` | Open Bookmarks Manager |
| `Ctrl+J` | Open Downloads drawer |
| `Ctrl+H` | Open History panel |
| `Ctrl+F` | Find in page |
| `Ctrl+P` | Print the page |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab |
| `Ctrl+1`…`Ctrl+8`, `Ctrl+9` | Go to that tab / the last tab |
| `Ctrl++`, `Ctrl+-`, `Ctrl+0` | Zoom in, zoom out, reset zoom (kept per site) |

Every shortcut in this table works the same whether the address bar or the page itself has keyboard focus (B-KEYS).

## Expected behaviour and security rules

These rules are the specification the Browser's code and tests implement. Tests cite the rule IDs.

### Addresses you type (B-ADDR)

- **B-ADDR-1** An address with a scheme (`http://`, `https://`, `about:`, `file://`) opens as typed.
- **B-ADDR-2** A local address opens over plain `http://`: `localhost`, any `*.localhost` name (for example `upright-index.localhost`), a loopback or other IPv4 address, and `[::1]`, each with an optional `:port` and path. Local development servers rarely have certificates, so `https://` would fail.
- **B-ADDR-3** Any other name with a dot (`example.com`, `example.com:8443/x`) opens over `https://`.
- **B-ADDR-4** Anything else is a search: in the address bar with the search engine chosen in Settings. The new-tab page's search box follows the same address rules (it does not yet know the engine chosen in Settings).

### Pages never reach the OS (B-SEC)

- **B-SEC-1** Page scripts, frames and popups get no OS bridge: no `window.webkit.messageHandlers`, no AppMage globals, no session token. The Browser's own helpers (TLS interstitial, password detection) run in a separate script world that pages cannot see.
- **B-SEC-2** A page cannot open a tab or window on a `data:`, `javascript:` or `file:` address (a `file:` page may still open other `file:` pages). You can still type such an address yourself. WebKit already refuses these when a page navigates its own tab; the Browser applies the same rule when a page asks for a new tab (link with `target=_blank`, Ctrl/middle-click, Shift-click).
- **B-SEC-3** Text that comes from a page or a site (titles, addresses, origins, bookmark and folder names) is always shown as text, never as HTML, in tabs, history, bookmarks, menus, prompts and panels.
- **B-SEC-4** Saved passwords are filled only into the site they were saved for: the fill is checked against the page's own origin at the moment of filling, so a page that changed origin meanwhile gets nothing.
- **B-SEC-5** A page opened from a file loads nothing from the web by itself, whoever wrote it. When it wants to, the Browser names the file and the web hosts and asks; Allow holds for that file in this window, and is asked again next time. A link you click in such a page opens as usual.
- **B-SEC-6** The Assistant fills in ordinary fields on a site you named or had open when you asked. On any other site it needs your approval first, as for sending something. Passwords, payment details, one-time codes and the choice of a file to upload stay yours: it never types those itself.

### Site permissions (B-PERM)

- **B-PERM-1** Camera, microphone, screen sharing, location, notifications, clipboard and pointer lock are asked for by the site's origin (`scheme://host:port`), and the prompt names that origin.
- **B-PERM-2** "Allow" or "Block" is remembered per origin and per permission. "Block" means the page receives a denial; it is never silently allowed later.
- **B-PERM-3** Every remembered decision is listed in Site Permissions, where it can be changed to Allow, Ask or Block, or removed.
- **B-PERM-4** In a private (incognito) window, decisions last only while that window is open and are never written to disk. Decisions made in normal windows still apply in a private window.
- **B-PERM-5** A request from a tab you are not looking at is denied without a prompt.
- **B-PERM-6** A site you allowed or blocked for notifications knows your answer as soon as its page opens, so it does not ask again. With several profiles open, only an answer they share is given this way. Private windows give none.

### Downloads (B-DL)

- **B-DL-1** A download is saved into the Downloads folder (the folder chosen in Settings, else the system Downloads folder, else `~/Downloads`; never straight into the home folder).
- **B-DL-2** The file name is the site's suggested name with any folder part removed (`../x` and `/tmp/x` cannot leave the Downloads folder). An empty name becomes `download`.
- **B-DL-3** An existing file is never overwritten: the new file gets ` (1)`, ` (2)`, … before its extension.
- **B-DL-4** Nothing is opened automatically. A finished download opens only when you choose Open, and the Downloads list shows the real saved path.
- **B-DL-5** Before anything is saved, the free space at the destination is checked. A file that does not fit is not started, and the list says how much it needs and how much is free.
- **B-DL-6** A download is never silent. The Downloads list opens when one starts and when one fails, and shows the saved and total size. The toolbar button keeps showing progress after the list is closed. With no data for 15 seconds it says it is waiting.
- **B-DL-7** A download ends as completed, cancelled by you, or failed with the cause in plain words and Try again. A download cut off because the Browser closed or its network process stopped is shown as stopped, never as still running, and its unfinished file is removed. Closing the window does not stop a download: the next window of the same profile shows it and can cancel it.
- **B-DL-8** A running download can be cancelled from the list. Clearing the list keeps running downloads.
- **B-DL-9** A link to a file the Browser cannot show (an archive, a disk image) downloads it, whether or not the site marks it as an attachment.
- **B-DL-10** A connection that goes silent or breaks never leaves a download waiting without end. While the computer is offline the download is paused and says so. When the connection is back it continues where it stopped, if the server supports that and the file has not changed. Online, it connects again after 30 seconds without data, and after 2 minutes without data it ends with the cause and Try again. A pause ends the same way after 24 hours.
- **B-DL-11** A file keeps the name in its address: `big.iso` stays `big.iso`, whatever type the server gives it. A name the site itself suggests comes first.

### Clearing a site's data (B-CLEAR)

- **B-CLEAR-1** Site Permissions → *Clear data* removes that site's cookies, caches, local storage, session storage and IndexedDB. WebKit keeps this data per site (the registrable domain, for example `example.com` for `www.example.com:8443`), so the whole site is cleared, including its subdomains.
- **B-CLEAR-2** The result is reported honestly: when nothing was stored for that site it says so; it never reports success without having removed something or confirmed there was nothing to remove.
- **B-CLEAR-3** *Delete browsing data* removes only what falls in the chosen time range, also from History and the closed tabs. An address visited both before and in the range is removed completely.

### Tabs, history and session (B-TAB)

- **B-TAB-1** `Ctrl+Shift+T` reopens the most recently closed tab of a normal window (up to 25 are remembered). Private windows remember nothing after they close.
- **B-TAB-2** A visit is recorded once per navigation, newest first, with repeat visits moved to the top rather than duplicated. Private windows record no history.
- **B-TAB-3** A page that could not load is not a visit: it is not in History, Most Visited or synced history, and an earlier visit to the same address keeps its title and count. It is recorded when the page really loads (Try again, back online, or Proceed on a certificate warning).
- **B-TAB-4** When the Browser restores your last session, only the tab you were looking at loads. The other tabs keep their title, address and icon but load nothing (no page, no network request) until you select one; a tab marked *Keep active* loads at once.
- **B-TAB-5** Site icons in the tab strip, History and New Tab's Most Visited come only from icons this profile already saw. No icon service on the internet is asked (it would learn every site you visit, and shows nothing offline); a site with no saved icon shows the globe.

### When a page can't load (B-NET)

- **B-NET-1** The Browser shows its own page, in your language: one sentence for the cause (you're offline, the site can't be found, isn't accepting connections, the connection was interrupted, it took too long, no route to it, no secure connection, or something else), what to do, and **Try again**. The technical error is never shown; it goes to the Browser's log.
- **B-NET-2** "You're offline" comes from the system's one internet check, the same one the panel uses; the Browser does not test the network itself. An address on this computer (`localhost`, `file:`) never says offline.
- **B-NET-3** When the internet comes back, every tab showing a load error reloads its page once, by itself. Nothing retries while offline.
- **B-NET-4** The error page keeps the address you asked for in the address bar, and Back and Forward skip nothing and add nothing: Try again loads that address in place.
- **B-NET-5** On a network that needs you to sign in (hotel, airport, café), the page says so and links to the network's sign-in page, with no "Proceed anyway". A certificate that looks expired while the computer's clock is wrong gets a clock message.
- **B-NET-6** A certificate warning keeps its choices: Back to safety, or Proceed anyway, which trusts that certificate for that site until the Browser closes. It never reloads by itself.

## Agent Control & Semantic Automation

The Web Browser exposes component-owned command/state helpers through the shared application contract:

- **Tab Management**:
  - `browser.tab.new`: Open a new tab with optional destination URL.
  - `browser.tab.close`: Close any open tab by `tabId`.
  - `browser.tab.select`: Switch the active tab to a specified `tabId`.
- **Navigation**:
  - `browser.navigate`: Direct the active or specified tab to a target web address and verify native URL readback. This is not full page-content verification.
  - `browser.reload`: Refresh the current tab content.
  - `browser.back` & `browser.forward`: Traverse browser history.
- **Bookmarks**:
  - `browser.bookmark.toggle`: Star or unstar the active or explicitly selected tab URL without changing another tab's star.
- **Synchronous State Queries**:
  - `browser.state`: Query active tab ID, total tab count, incognito mode flag, active URL, and loading state.
  - `browser.tabs`: Enumerate all open tabs with IDs, titles, URLs, and active status.
  - `browser.bookmarks`: Enumerate saved user bookmarks.
- **Safety & Privacy Boundaries**:
  - All automated operations respect incognito isolation.
  - Automation scripts operate only on synthetic test tabs and harmless local pages, never inspecting private browsing history or downloading untrusted remote content.
