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
- **Omnibox & Search**: Unified address and search bar for the search engine chosen in Settings (Google at first; DuckDuckGo, Bing or your own), with autocomplete.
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

## Links for other apps

A mail or phone link on a page opens Mail's composer or Phone's dial pad,
filled in. Nothing is sent or called until you do it there. Any other link
that needs an app (a meeting, a game) asks first, every time. The page stays
where it is, and a page can never open an app without your click.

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
- **B-ADDR-4** Anything else is a search with the engine chosen in Settings, in the address bar and in the search box of the new-tab page alike. The address bar names the engine it uses; an engine of your own is named by its site. A private window searches with the same engine as the profile it belongs to.
- **B-ADDR-5** A mail or phone address (`mailto:ada@example.com`, `tel:+44…`, `sip:…`) opens Mail's composer or Phone's dial pad filled in, like a link on a page. Nothing is sent or dialled, and the tab stays where it is.
- **B-ADDR-6** What you type in the address bar is yours. A page that redirects, finishes loading or changes its address while you type never replaces it, and it is still there after you click into the page or come back from another window. `Escape` closes the suggestions, a second `Escape` brings the page's address back. A new tab takes your typing at once. Selecting another tab shows its address, and so does a page that opens another address while you are not in the address bar.
- **B-ADDR-7** `Enter` in the address bar opens the address and does nothing else. A button, link or form field of the page before that still had the keyboard isn't pressed, and no form is sent.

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

### Spelling (B-SPELL)

- **B-SPELL-1** In a text field, words that the dictionary doesn't know are underlined. Right-click one: up to five suggestions stand at the top of the menu, and one replaces the word. *Undo* brings yours back.
- **B-SPELL-2** *Add “…” to the dictionary* keeps a name or a word of your own for good. A private window doesn't offer it.
- **B-SPELL-3** There are dictionaries for English (American and British) and Spanish. When the system speaks another language, spelling is not checked. The switch is in *Browser Settings*; it starts on.
- **B-SPELL-4** Ask the Assistant to switch spell check on or off; it is the same switch.

### Bookmark files (B-MARK)

- **B-MARK-1** *Import…* in the Bookmark Manager reads the bookmark file (HTML) that every browser can export. Folders stay, a folder inside a folder becomes `Outer / Inner`, and an address you have already is not added again. Entries that are no web page, such as scripts, are left out. The answer says how many were added.
- **B-MARK-2** *Export…* saves all bookmarks of this profile with their folders as such a file. The Browser keeps up to 5,000 bookmarks.
- **B-MARK-3** An import brings all new bookmarks or none. It says so when the file is larger than 20 MB, has more than fit, or would leave no space for saved tabs.
- **B-MARK-4** Sync takes up to 5,000 bookmarks. With more, for example from several computers, the Bookmark Manager says that they are not syncing.
- **B-MARK-5** A bookmark that can't be stored, because the storage is full, is not shown as added or changed: the star and the list stay as they were, and you are told.
- **B-MARK-6** Sync deletes a bookmark or a page of the history on your other computers only when you delete it. One that is just missing here, for example because the storage was full, comes back. When bookmarks from your other computers can't be stored here, the Bookmark Manager says so. Windows of the same profile show each other's bookmarks.

### Saving to a place you choose (B-SAVE)

- **B-SAVE-1** *Save Link As*, *Save Image As* and *Save Page As* ask for the folder and the name, starting in the folder you chose last. An existing file is replaced only after you say so, and only when the new one is complete: a download that breaks off leaves the old file as it was. *Cancel* saves nothing.
- **B-SAVE-2** *Save Page As* keeps the page as you see it, with its pictures and styles, in one `.mhtml` file that the Browser opens without internet. *Web page, text only* keeps its HTML. A PDF or a picture is saved as that file. When a page can't be saved, a message says so.
- **B-SAVE-3** Ask the Assistant to save a page and name the folder. It is asked about first when a file with content would be replaced. Pages in private windows are not saved this way.

### Settings and zoom (B-SET)

- **B-SET-1** *Save* keeps the settings and closes the page. When the homepage, the search address or the downloads folder can't work, the page stays open with everything you entered and says what is wrong. Nothing is kept before *Save*.
- **B-SET-2** The zoom belongs to a website, from 50 % to 200 %: every open tab of that website shows it, and it is remembered. Websites without a zoom of their own follow *Default zoom level*, also in tabs that are open.

### Clearing a site's data (B-CLEAR)

- **B-CLEAR-1** Site Permissions → *Clear data* removes that site's cookies, caches, local storage, session storage and IndexedDB. WebKit keeps this data per site (the registrable domain, for example `example.com` for `www.example.com:8443`), so the whole site is cleared, including its subdomains.
- **B-CLEAR-2** The result is reported honestly: when nothing was stored for that site it says so; it never reports success without having removed something or confirmed there was nothing to remove.
- **B-CLEAR-3** *Delete browsing data* removes only what falls in the chosen time range, also from History and the closed tabs. An address visited both before and in the range is removed completely.
- **B-CLEAR-4** When something could not be deleted, *Delete browsing data* stays open and says so, with the same choices for another try. If the dialog was closed meanwhile, a message says it. With nothing ticked, *Delete data* can't be pressed.

### Messages from a page (B-DIALOG)

- **B-DIALOG-1** A message or question from a page takes the keyboard: `Enter` presses *OK*, `Tab` moves between the buttons, `Escape` is *Cancel*. Where leaving would lose what you typed, `Enter` stays on the page. The question about sending a form again takes the keyboard too: `Enter` and `Escape` are *Cancel*. A page never gets the key that answered, neither the press nor the release, however long you hold it; the same holds for `Enter` in the address bar and `Escape` in Find.

### The menu of a right-click on a page (B-MENU)

- **B-MENU-1** Marked text can be looked up with *Search … for*, with the engine chosen in Settings, in a new tab of the same window. In a text field the menu also has *Undo* and *Redo*. What is marked in a password field is never read.
- **B-MENU-2** *Copy image* puts the picture itself on the clipboard, ready to paste into a document or a chat, also when the site needs a sign-in. When it can't be copied, a message says so. *Copy Image Address* copies its address.

### Tabs, history and session (B-TAB)

- **B-TAB-1** `Ctrl+Shift+T` reopens the most recently closed tab of a normal window (up to 25 are remembered). Private windows remember nothing after they close.
- **B-TAB-2** A visit is recorded once per navigation, newest first, with repeat visits moved to the top rather than duplicated. Private windows record no history.
- **B-TAB-3** A page that could not load is not a visit: it is not in History, Most Visited or synced history, and an earlier visit to the same address keeps its title and count. It is recorded when the page really loads (Try again, back online, or Proceed on a certificate warning).
- **B-TAB-4** When the Browser restores your last session, only the tab you were looking at loads. The other tabs keep their title, address and icon but load nothing (no page, no network request) until you select one; a tab marked *Keep active* loads at once.
- **B-TAB-5** Site icons in the tab strip, History and New Tab's Most Visited come only from icons this profile already saw; the sites New Tab offers before you visited anything have an icon that comes with the Browser. No icon service on the internet is asked (it would learn every site you visit, and shows nothing offline); a site with no saved icon shows the globe, and in New Tab its first letter.
- **B-TAB-6** Closing a tab or the window asks first when a page holds what you typed or the Assistant filled in for you (a text, or a form with more than one field filled in) or asks to be left itself. Only *Close Tab* closes it. Searches and sign-ins are not asked about. A page that no longer answers closes at once when nobody typed in it; when somebody did, you are asked, because the page can't say whether the text is saved, and *Close Tab* always closes it, and a page you keep stays when it works again. Closing the window asks once for all such pages. The Assistant can't close them: it is told why, and you are asked. Logging out, restarting and shutting down ask the same way; keeping a tab cancels them.
- **B-TAB-7** Closing a tab in the background leaves the tab you are reading in front.
- **B-TAB-8** The session is saved within two seconds of a page change, so after a crash or power cut each tab reopens at the page it showed.
- **B-TAB-9** Every window keeps its own tabs; two open windows never overwrite each other. When the Browser starts, the windows of the last session come back, each with its own tabs: all that were open at a crash or power cut, or those that closed together at a log out, restart or shut down. If you closed windows one after another, the last one comes back and *Reopen Closed Window* has the others. When the Browser starts with a link instead, the tabs a crash left in that window wait in *Reopen Closed Window*. A window that is already open is never opened a second time, also when you start the Browser twice at the same moment.
- **B-TAB-10** With *Restore tabs on startup* switched off, no window comes back by itself; the windows of a crash wait in *Reopen Closed Window*.
- **B-TAB-11** The History panel lists every visit the Browser keeps (the last 5,000 addresses), newest first under the day it was made, 200 at a time with *Show more*. Its search looks through all of them. *Clear all* asks first.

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
  - `browser.tab.duplicate`: Open the page of a tab a second time, in a new tab beside it.
  - `browser.tab.close`: Close any open tab by `tabId`.
  - `browser.tab.select`: Switch the active tab to a specified `tabId`.
- **Navigation**:
  - `browser.navigate`: Open an address in the active or specified tab, or search the web for words that are no address, as the address bar does. The page's own address is read back. A page that could not load is a failure; a site that sends the tab on to another address is named.
  - `browser.reload`: Refresh the current tab content.
  - `browser.back` & `browser.forward`: Traverse browser history.
- **Bookmarks**:
  - `browser.bookmark.toggle`: Star or unstar the active or explicitly selected tab URL without changing another tab's star.
  - `browser.bookmarks`: List the saved bookmarks with id, title, address and folder.
  - `browser.bookmark.update`: Rename a bookmark, move it to a folder or change its address, as the Bookmark Manager does.
  - `browser.bookmark.remove`: Delete one bookmark by its id.
- **Files**:
  - `browser.page.save`: Save the page of a tab as `.mhtml` (with its pictures) or `.html` and check that the file is on the disk.
- **Settings**:
  - `browser.spell-check.set`: Switch spell check in text fields on or off.
- **Synchronous State Queries**:
  - `browser.state`: Query active tab ID, total tab count, incognito mode flag, active URL, loading state, and which panel of the Browser is open (`openPanel`, for example `site-settings`; `login-decision` holds the passwords).
  - `browser.tabs`: Enumerate all open tabs with IDs, titles, URLs, and active status.
  - `browser.bookmarks`: Enumerate saved user bookmarks.
- **Downloads**:
  - `browser.downloads`: List the downloads with their id, state, the reason of a failure and what has arrived.
  - `browser.download.start`: Download the file, link or picture at a web address into the Downloads folder.
  - `browser.download.cancel` & `browser.download.retry`: Cancel a running download; try a failed one again.
  - `browser.download.open` & `browser.download.show`: Open a finished download, or show it in Files. When the file is gone, the answer says so.
  - `browser.download.remove` & `browser.downloads.clear`: Remove one ended download from the list, or clear the list. The files stay.
- **Settings and zoom**:
  - `browser.settings`: Read the settings of the Browser.
  - `browser.settings.set`: Change the homepage, the search engine, the download folder, the default zoom, reopening tabs when the Browser starts, tracking prevention or the memory saver, with the same checks as the Settings page.
  - `browser.zoom.set`: Zoom in or out, reset the zoom, or make a page bigger to an exact percent. It is kept for the website.
- **History and browsing data**:
  - `browser.history.search`: Find visited pages by title or address, or show the browsing history, newest first. A private window keeps none.
  - `browser.history.remove`: Remove one page from the history, so the Browser forgets that visit.
  - `browser.data.clear`: Clear the browsing history, cookies, the cache or what websites stored, for the last hour, day, week or all time. It asks first and cannot be undone.
- **Windows, tabs and profiles**:
  - `browser.tab.reopen`: Reopen the tab closed last, or with `what: "window"` the closed window with its tabs.
  - `browser.window.new`: Open a new Browser window, a private (incognito) window or a window of another profile.
  - `browser.profiles` & `browser.profile.create`: List the profiles; create a new Browser profile, for example for work.
  - `browser.tab.mute`: Mute a tab or let it be heard again.
  - `browser.tab.keep-active`: Keep a tab active in the background, so the memory saver leaves it alone.
  - `browser.tab.move`: Move a tab to another position in the row, for example to the front.
  - `browser.stop`: Stop loading the page.
  - `browser.home`: Open the homepage.
  - `browser.bookmarks-bar.set`: Show or hide the bookmarks bar.
- **Page tools**:
  - `browser.page.find`: Highlight a word on the page and go to the next or previous place where it stands.
  - `browser.page.images` & `browser.page.copy-image`: List the pictures on the page; copy a picture to the clipboard.
  - `browser.page.edit`: Undo, redo, cut, copy or select all the text on the page.
  - `browser.page.source`: View the page source in a new tab.
  - `browser.print`: Print the page: it opens the print window, where you choose and press Print.
  - `browser.inspect`: Open the developer tools.
  - `browser.fullscreen.set`: Make the Browser full screen, or leave it.
- **Websites and passwords**:
  - `browser.site-permissions`: List what each website was allowed or refused.
  - `browser.site-permission.set`: Block the camera, microphone, screen, location, notifications, clipboard or mouse pointer for a website, or let it ask again. It never allows anything.
  - `browser.site-settings.open`: Open the site permissions page, where you allow or block.
  - `browser.site-data.clear`: Delete the cookies and stored data of one website. It asks first.
  - `browser.passwords.open`: Open the password manager with your saved passwords. The Assistant never sees them.
  - `browser.other-computers`: List the tabs open on your other computers, when browser sync is on.
- **Safety & Privacy Boundaries**:
  - All automated operations respect incognito isolation.
  - Automation scripts operate only on synthetic test tabs and harmless local pages, never inspecting private browsing history or downloading untrusted remote content.
