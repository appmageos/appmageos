---
schemaVersion: 1
id: architecture/specs/first-run-experience-and-connectivity
title: First-Run Experience and Connectivity
description: The required behaviour for a person's first ten minutes, starting from the live USB session, and the one connectivity and readiness signal every feature must use.
guide: architecture
version: 0.1.0
created: 2026-12-16T09:42:27.187Z
updated: 2026-12-16T09:42:27.187Z
tags: [first-run, live, installer, connectivity, offline, assistant]
links: []
last_updated: 2026-12-23
maturity: preview
---
# First-Run Experience and Connectivity

The first ten minutes decide whether someone keeps
AppMageOS. A new person's first contact is the **live USB session**, so
everything here starts there. This spec is the required behaviour. A change
that touches startup, the live session, the installer, the login screen, the
Assistant or anything that uses the network must meet it. It came from the
2026-12-16 audit (assistant, first ten minutes, browser, apps and services).

## 1. The journey and what each step must do

| Step | Must | Must never |
|---|---|---|
| Live boot | Reach the desktop with no popups the person did not ask for. Offer **Try** or **Install** first. | Start the welcome tour (it is for the installed system's first login), show an account-bound prompt that cannot be kept, show an icon twice. |
| Trying it | Work offline and behind a Wi-Fi sign-in page with clear states. Offer AppMage Account sign-in to try the Assistant. Say when something is not kept after restart (files, recovery key files, settings). Explain any admin password it asks for. | Ask for a password the person was never told. Save something important into RAM without saying so. |
| Installer | Explain every choice in plain words; explain why a drive is unavailable; apply the chosen keyboard at once; show real progress; say "complete" only after the daemon confirms the final step. | Show raw command output, exit codes, paths, GiB jargon or English-only text. Report success on a lost connection to the installer service. |
| After install | Tell the person to remove the USB stick at shutdown. | Unmount or power off the stick the live system is still running from. |
| First login | Show "Signing in, setting up your account" while the home opens and first-time setup runs; show the real reason when something fails, with Retry. Offer one-click sign-back-in to the AppMage Account used in the live session. Start the welcome tour once. | Say "Incorrect password" unless PAM said so. Leave a blank screen without text. Leave one of PAM's messages unanswered: greetd then waits, and neither this attempt nor the next one ends. |
| First use | Assistant, App Center, Browser and the panel tell the truth about being offline, needing network sign-in or needing an account, and recover by themselves when that changes. | Silently fall back to a weaker substitute (the local AI model), start a large download as a side effect, or keep retrying in a tight loop. |

## 2. One connectivity signal

There is exactly one answer to "can this machine reach the internet?". No
feature probes, guesses (`navigator.onLine`, DNS lookups, Wi-Fi association)
or keeps its own online flag.

- **Owner:** Root1 `platform.py`, leaf `network.internet`. The image has no
  NetworkManager, so the probe is our own:
  1. Run on link, route, DNS (iwd, networkd, resolved) changes and on resume;
     while not `available`, re-run with backoff from 30 s up to 5 min.
  2. A plain-HTTP request to a known endpoint that answers 204. A redirect or
     a changed body means `blocked`, with `captivePortalUrl` taken from it.
     networkd's DHCP option 114 portal URL is used when present. The network
     chooses that address, so it is http(s), without credentials, and never
     this computer's own (`localhost`, a loopback address in any spelling);
     otherwise the endpoint of this step is opened instead.
  3. Then HTTPS to OSPortal: success is `available`; slow or partial is
     `degraded`. No route or no DNS is `unavailable`.
  4. The OSPortal address comes from `OSSupernet.getPortalUrl()` only
     ([OSPortal URL Resolution](osportal-url-resolution.md)).
- **As built:** `appmage_dbus_server/connectivity.py`. Step 2 uses
  `http://connectivity-check.ubuntu.com/`, a neutral endpoint run by a Linux
  distribution for exactly this purpose: 204 with an empty body over plain
  HTTP and IPv6, recognised by captive portals, not an advertising service.
  It is deliberately not our portal: a portal outage must read as
  `degraded`/`portal-unreachable`, not as "no internet". Step 3 is
  `GET <portal>/public/machine/health` (JSON `ok: true`); the portal base is
  `system_config.resolve_portal_url()`, which Root1 imports in-process (rule
  2 of the URL spec), so there is no second default. Every request has a
  timeout (5 s HTTP, 6 s HTTPS, 3 s above which HTTPS is `degraded`); the
  probe runs in a worker thread, never on the D-Bus loop. While `available`
  it re-checks after 15 to 19 min; every wait has a random part of up to a
  quarter, so that many computers don't ask at the same moment. The internet can also go away while the cable or
  the Wi-Fi stays connected, which changes nothing locally: while `available`
  the monitor reads the kernel's packet counters every 10 s (no traffic) and
  asks step 2's endpoint at once when programs send again and again without an
  answer. When that one answers, the alarm was false: our portal is not asked,
  the full check stays where it was, and the next alarms wait 1, 2, 4 and then
  5 min each. So a computer that is online asks the portal at most 4 times an
  hour; only in a network that blocks step 2's endpoint does an alarm ask it too. `clockSuspect` is set when TLS rejects the
  portal's certificate as expired or not yet valid, or when the HTTP `Date`
  differs from ours by more than a day. The state is in Root1's platform
  payload as `connectivity` and in the `network.internet` leaf.
- **Server-side subscribers:** `PlatformCapabilityService.onConnectivity(cb)`
  (returns the unsubscribe), or `getEventManager().local.on("connectivity-changed")`.
  Installed apps read `PlatformRpc.getConnectivity` / `waitForConnectivity`
  (permission `network`). Wi-Fi link changes now ride
  `system-controls-changed` with `type: "wifi-link"`; they never say "online".
- **Static check:** `scripts/check-availability-single-source.mjs` (build,
  `just sync`, `just check-agent-docs`). A use that is not an online check
  says so: `// availability-single-source: <reason>`.
- **State:** `{ state: available | degraded | blocked | unavailable | unknown,
  reason, captivePortalUrl, clockSuspect, since, generation }`. `unknown` is
  never treated as offline.
- **Session:** `PlatformCapabilityService.getConnectivity()` plus one event,
  `connectivity-changed`. The Wi-Fi-only `network-connectivity-changed` event
  and DNS-only `SystemRpc.checkConnectivity` are retired onto it.
- **What a person sees:** the panel's network icon gets a mark and says "No
  internet" (or "Sign in to this network") in its tooltip and to a screen
  reader; Quick Settings says it in a line of its own, for a cable as for Wi-Fi.
- **Clients:** one helper on `DesktopComponentBase` and the app SDK's
  `appmage.on("network")`, both fed by that event.

### Wi-Fi link: saved networks come back by themselves (2026-12-16)

The link layer is iwd (link only) plus systemd-networkd (addresses). A saved
network that allows automatic connection reconnects after sleep, a router
restart and leaving and coming back into range, with no action.

- **Config:** `/etc/iwd/main.conf` sets `EnableNetworkConfiguration=false`
  (networkd does DHCP on `wl*`), `[Scan] MaximumPeriodicScanInterval=60`
  (back within about a minute, not five) and `[Blacklist] Multiplier=5`,
  `MaximumTimeout=300` (a failing access point is skipped for at most five
  minutes, not up to a day). `25-wireless.network` sets
  `IgnoreCarrierLoss=3s` so a move between access points keeps the lease.
  iwd reads its config only when it starts.
- **iwd's sticky states:** `Station.Disconnect()` turns iwd's autoconnect off
  until the next `Network.Connect()`, power cycle or iwd restart, and one
  failed WPA-Personal handshake makes iwd refuse that network for autoconnect
  while it stays in range (iwd 3.12: `station.c` `station_dbus_disconnect`,
  `network.c` `network_connect_failed`). Neither shows on D-Bus.
- **As built:** `NetworkService` with `helpers/wifi-reconnect.js`. A disconnect
  the person asked for (iwd reports `disconnecting` first) stays until they
  connect, change the Wi-Fi power or the machine wakes. After a lost link iwd
  tries first; if still disconnected, a scan and then one `Network.Connect()`
  to the best visible saved network that allows automatic connection, at
  45 s, 2 min and 5 min, then nothing until the next link change or wake. On
  wake (login1 `PrepareForSleep(false)`): a scan at once, the same step after
  15 s. "Manual connection" networks are never chosen. When iwd asks for the
  passphrase again, the agent answers with the one this person typed for that
  network name (their keyring), else cancels. `NetworkService` re-reads iwd's
  objects and registers its agent again when iwd restarts or the adapter
  comes and goes.
- **Live session:** `/var` is RAM, so networks joined there are gone after a
  restart (§5) unless the system is installed: the installer copies
  `/var/lib/iwd/*.{psk,open,8021x}` (plain or `=<hex>` names) into the new
  var, files 0600 in a 0700 directory.

### Wi-Fi joining: connecting, wrong password, deadline (2026-12-16)

Every surface that joins a network (Quick Settings, Settings › Wi-Fi, the
installer's network step, the login screen) uses one flow and one wording.

- **Codes, one mapping:** `helpers/wifi-problems.js` turns iwd's answer into a
  code. iwd answers a wrong WPA-Personal passphrase with
  `net.connman.iwd.Failed`, the same name as "the access point refused us"
  (iwd `station_connect_cb`), and then asks the agent next time
  (`network_connect_failed`). So `Failed` for a secured network we gave a
  passphrase to (typed, answered by the agent, or saved) is
  `WIFI_WRONG_PASSWORD`, unless the network left the scan list
  (`WIFI_NOT_FOUND`). `InvalidFormat` and a passphrase that is not 8 to 63
  printable ASCII characters (checked before asking iwd) are
  `WIFI_PASSWORD_FORMAT`; `Aborted` after our agent had nothing to give is
  `WIFI_PASSWORD_NEEDED`; `InProgress`, `NotSupported`/`NotConfigured`,
  `NotFound` are `WIFI_BUSY`, `WIFI_NOT_SUPPORTED`, `WIFI_NOT_FOUND`. The words
  are `WIFI_PROBLEMS` in `client/core/WifiJoin.js` (translation keys, `{ssid}`),
  shared by the server and every client. iwd's own text only reaches the log.
- **Deadline:** a join has 30 s (`WIFI_CONNECT_DEADLINE_MS`). Past it,
  `NetworkService` stops it with `Station.Disconnect()` and answers
  `WIFI_TIMEOUT`; `WifiReconnect.joinAbandoned()` keeps that from counting as
  the person's disconnect, so a saved network can still come back.
- **State:** `SystemRpc.getWifiStatus` adds `connecting`, `connectingSsid`
  (iwd's `connecting`/`roaming` with `ConnectedNetwork`, or the join
  `NetworkService` started, also while iwd asks the agent) and `failure`
  (`{ ssid, code, problem, at }`, cleared by a connection or a new join). The
  `wifi-link` event carries `connecting`, `connectingSsid` and `problem`.
  `wifiLinkState()` turns it into connecting / connected / failed (shown for
  2 min) / off for the panel icon, the Quick Settings tile and line, the
  Settings rows and header and the installer rows. Connecting pulses
  (`.os-wifi-connecting`, `themes.css`); with reduced motion it is a still
  glyph with "…".
- **Password dialog:** `joinWifi()` asks in the trusted password dialog with
  its transactional validator (the administrator prompt's contract): the
  dialog stays open while joining, and a wrong password clears and focuses the
  field and says "Wrong password for <name>." A saved network whose password
  changed is asked for the new one; a timeout or out-of-range is not a
  password question.
- **"Open Wi-Fi settings":** `WIFI_SETTINGS_LAUNCH` (`{ id: Settings, tab:
  "wifi" }`) is the availability resolver's action and the Assistant's
  `network-settings` readiness action. A fresh Settings window opens on the
  Wi-Fi page and an open one switches to it (`app:open-tab`).
  `DesktopAppRegistryService` also maps a `settings://<page>` address to that
  page, because Settings ignored it as `url`. Without a Wi-Fi adapter, the
  page links to the wired page.

### Rules for every feature that uses the network

1. **Ask before starting** user-visible network work. When the state is
   `unavailable` or `blocked`, say so instead of trying and failing.
2. **Pause, don't retry, while offline.** No timers or reconnect loops while
   not `available`. On the change to `available`, wake once and immediately
   (reset any backoff). "Offline" is never final: while a poller is paused, the
   real state is read again about every 45 s, so a stale state or a missed event
   is corrected within about a minute (`OnlineGate`, below).
3. **Every request has a deadline** (connect timeout plus overall timeout) and
   every progress display has an end state. A spinner that can spin forever is
   a bug.
4. **A stale copy beats an empty screen.** Keep and show the last good data
   (catalogs, weather, wallpapers) with a quiet "saved copy" note.
5. **Validate what came back.** A captive portal answers with HTML; never save
   or parse it as an image, JSON or a package.
6. **A network failure is not an account failure.** Never mark an account as
   needing re-sign-in, or drop a sign-in, because a request could not reach
   the server. Only an explicit rejection (`invalid_grant`, 401 from the
   service) does that.

### As built: "offline" is checked again, and a person can ask

- **One rule, in `helpers/online-gate.js`.** Every background poller holds an
  `OnlineGate`. While it says offline it asks
  `PlatformCapabilityService.recheckConnectivity()` about every 45 s (jittered)
  and takes the answer itself, whether or not an event comes. Pollers have no
  timer or online check of their own. Services that only listen to
  `connectivity-changed` are corrected too: the recheck publishes the event.
- **`recheckConnectivity()`** calls Root1's `PlatformRefresh`, which looks at
  link, route and DNS before it sends anything, and waits (at most 12 s) for
  that probe's answer: the platform payload's `connectivityCheckedAt` says when
  the last probe ended. Everyone who asks at the same time shares one check, and
  Root1 probes at most every 10 s.
- **Unknown** after offline is not offline: a poller goes on after a second
  check still says unknown.
- **Delivery.** The event is emitted on `appServer.eventManager` or
  `getEventManager()`; the machine agent has only the second and used to hear
  nothing. Root1 sends a change that a silent refresh saw first, `platform-watch`
  listens before it reads, and a new watcher's first line always counts.
- **Every host has the event bus.** `PlatformCapabilityService` sends through
  `getEventManager()` only, which a session and the machine agent both have, and
  refuses to start in a host without it: otherwise the services there would keep
  their first state for good.
- **Another network** with the same state before and after is told in process as
  `network-changed` (`OnlineGate`'s `onNetworkChange`), from the payload's
  `networkChangedAt`: Root1 compares interface, gateway and address and publishes
  only the time.
- **Control channel.** No attempt is made while offline. Each attempt has a 30 s
  deadline and leaves a next one. "Try again" (Quick Settings, Settings › Mesh,
  `account reconnect`) checks the state first, then connects or says that there
  is no internet. Opening one of those views while disconnected also tries once.
  After losing a link that worked, waits stay near a minute for 15 minutes. See the
  [Agent Connection Protocol](../design/subsystems/core/supernet/agent-connection-protocol.md).

### Captive portals

When the state is `blocked`, the panel shows "Sign in to this network" with an
action that opens the Browser at `captivePortalUrl`; the installer's network
step and the Browser's load-failed and certificate pages offer the same action
instead of "Proceed anyway".

- **As built:** the action is `PlatformRpc.openNetworkSignIn`. It
  takes the address from the signal, never from the caller, and opens it in
  the default browser. While the state is `blocked`, Quick Settings (opened
  from the panel's network icon) shows the action as a banner. The session
  raises one notification on each change to `blocked`, with the same action,
  and none again while the state stays `blocked`. The notification is
  withdrawn when the state changes (`desktop/NetworkSignInNotice.js`).
- **Installer network step** (`NetworkSelector.js`, `InstallerNetwork`): the
  step follows the signal and Wi-Fi link events, so it redraws after a
  connection made from the tray, a cable plugged in or a link lost. Steps
  with typed input only update the Offline badge. The step has Rescan, which
  also asks Root1 to check again, and Join hidden network. After joining, it
  waits up to 30 s for DHCP and the internet check, then shows the result.
- **Browser:** the chrome page pushes the state and the translated texts with
  the `set_network_notice` action (`BrowserNetworkNotice.js`).
  `shell/src/network_notice.rs` decides before the generic pages. When the
  state is `blocked`, a load failure or certificate error shows "This network
  needs you to sign in" with a link to the portal and no Proceed. An expired
  or not-yet-valid certificate while `clockSuspect` shows a clock message.
  Both pages use `load_alternate_html`, as Epiphany does.
- **Browser load errors (as built):** every other load failure gets
  the Browser's own page from `network_notice.rs`: the cause in plain words
  (offline, not found, refused, interrupted, too slow, unreachable, no secure
  connection, other), what to do and Try again, in the person's language
  (texts pushed with `set_network_notice`, English fallbacks in Rust). Offline
  is the signal's `unavailable`, never the error alone and never for a local
  address. When the state changes to `available` (not from `degraded`), each
  tab still on a load-failure page reloads once; no timer runs while offline.
  The certificate warning is translated and keeps its choices. A failed load
  is not a history visit. On session restore only the shown tab loads; the
  others start discarded and make no request until selected (as Epiphany's
  `restore-session-delaying-loads`). Site icons, New Tab's included, come only
  from the profile's own icon store, never an icon service. Downloads pause
  offline and end with a cause, Try again and Cancel. Rules: Browser usage
  B-NET, B-TAB-3 to B-TAB-5, B-DL-7, B-DL-10.

### As built: App Center, Online Accounts and the update check

- **Problem codes.** `helpers/network-problem.js` turns the signal into the
  code a failed request carries: `offline` (`unavailable`), `network-sign-in`
  (`blocked`) or `portal-unreachable` (online or `unknown`, but the service
  did not answer). Each surface words the code itself; "Couldn't reach your
  AppMage Account" is gone.
- **App Center.** `AppCenterService.browse` answers `problem` and `savedCopy`
  (per call, `AsyncLocalStorage`). While offline a catalog read uses the disk
  copy without trying the network; with no copy it throws
  `CATALOG_UNREACHABLE` with the sentence, the address only in the log. The
  Store catalog keeps its last good answer on disk (`catalog-copy.json`) for
  browsing, never for installing. Install and Update are refused by
  `assertAvailable("network.internet")` and greyed in the window with the
  resolver's words; Remove and Open stay. The window
  (`CatalogNetworkNotice.js`) shows one sentence and the next step, refreshes
  once on the change back to reachable, and retries an unreachable service at
  30 s doubling to 5 min.
- **Online Accounts.** `accounts/accountFailure.js` `isExplicitRejection`: an
  OAuth error answer, 401/403, or no refresh token. Only that sets
  `action_required`; a later accepted refresh or test clears it. Providers
  throw a request that got no answer instead of reporting it as
  `action_required`. `testConnection` answers `offline`, `network-sign-in` or
  `portal-unreachable` and leaves the account as it is. The panel shows
  "Waiting for network sign-in" and a note while offline, and redraws on the
  signal.
- **Update check.** Root1 ends every check `IDLE` with `lastCheckError`
  `unreachable`, `verify` or `failed` (raw text to the journal); a `CHECKING`
  older than 10 min is reported ended; curl has a 10 s connect timeout.
  `OSUpdateService.checkNow` does not start while offline, answers
  `checkProblem` instead of throwing, and checks once more on reconnect after
  a network failure. Settings › Updates words each code, never sticks on
  "Checking…", and greys Check with the resolver's words and action offline.

## 3. Assistant readiness

One `AssistantReadiness` state, computed by the AI backend manager from the
connectivity signal, the AppMage Account and the configured backends, pushed
to clients on change:

`{ chat, voice, reason: ready | offline | captive-portal | portal-unreachable | needs-account | local-only, action }`

- The chat window's setup card, the composer, the voice pill, the Assistant
  button, the wake word (checked **before** the chime), background agents and
  Settings all read it.
- **Not signed in and no own AI account:** `needs-account`; show the
  "Sign in to your AppMage Account" card. The local model is used only when
  the person turned it on and it is already downloaded. Downloading a model is
  an explicit step in Settings, never a side effect of a message.
- **Offline or portal unreachable:** one plain sentence, shown and spoken
  ("I can't reach the internet right now"). A momentary failure never binds a
  conversation to a fallback backend.
- Every failure inside a turn, including choosing the backend, becomes a
  saved, translated, spoken message. Server error bodies (HTML, JSON) never
  reach the person.

### As built: three ways to the AI, voice and the allowance (2026-12-16)

- **Three real choices, the account first.** Signed out, the readiness
  sentence is "Choose how the Assistant gets its AI: sign in to your AppMage
  Account, add your own AI account, or use on-device AI." The Assistant
  window's card offers the AppMage Account (primary: easiest, voice and chat,
  free to start with an hourly and weekly limit), "Use your own AI account"
  (Online Accounts › AI providers) and, quieter, on-device AI with its cost
  (chat only, slower, a large download) that only opens Settings › AI Models.
  Settings › Assistant shows the same three side by side. The installer's
  account step lists what the account gives, with Sign in as its large
  primary button and Not now as a quiet text button. The first Not now of a
  first run asks once, in the shared dialog, "Continue without your AppMage
  Account?", listing only what is missed (the Assistant's voice and chat
  without an AI account of one's own, settings and files following to other
  computers, the sign-in carried into the installed system) and that Settings
  can add the account or one's own AI account later; Sign in starts the
  sign-in, only Continue without goes on, and once answered it never asks
  again. Escape or closing the question is no answer: the person stays on the
  step and the next Not now asks again (`askDialog`, the shared dialog's
  `secondaryAnswers` option).
- **Voice.** Readiness carries `voiceMessage` and `voiceAction`, read by the
  wake word (before the chime), the voice pill and the window's voice button:
  signed out "Voice needs your AppMage Account or your own Deepgram
  account."; an own AI account without Deepgram "Voice needs a Deepgram
  account. Add one in Settings, or sign in to your AppMage Account.";
  offline and network sign-in keep their own words.
- **Who gives voice** (`ai/voicePolicy.js`): listening
  and speech come only from the AppMage Account (Deepgram through the
  portal) or the person's own Deepgram account, in that order. On-device
  voice stays available, labelled "Not recommended: still being improved",
  never chosen automatically or by default, only when picked in Settings
  (the note shows once when picked). Other providers' voice code is kept but
  not offered in Settings' voice pickers nor resolved for voice.
- **Said without live speech** (`ai/systemSentences.js`,
  `core/voice/SystemSentencePlayer.js`): the Assistant's own "can't"
  sentences (offline, network sign-in, AppMage Cloud or the account
  unreachable, the allowance used up per window, voice needs an account or
  Deepgram, the microphone, didn't catch that, something went wrong, the
  voice service unavailable) are pre-recorded, keyed by the same message key
  as the text on screen, and played locally (pw-play, so the output's mute
  and volume apply) by the wake word, the voice session and the pill. Times
  can't be recorded: the used-up clips say the time is on the screen. English
  and Spanish have clips (Deepgram Aura-2); Hindi, Tamil and Arabic have no
  Aura-2 voice and stay text-only. `just voice-clips` renders them;
  `scripts/check-voice-clips.mjs` fails the build when one is missing or
  stale (its words changed).
- **Allowance used up while talking** (the portal's Deepgram proxy refuses
  with `{code, window, resetsAt}` on HTTP, or as the WebSocket close reason
  mid-stream): the session ends cleanly, the sentence is shown in the pill
  and saved in the chat, said from its clip (or by live speech when only
  listening was refused and no clip exists), and readiness keeps voice off
  until the window opens, so the wake word shows the note without the chime.
- **The allowance** (`ai/aiAllowance.js`, from the usage AppMageAccountService
  already reads; no extra request): Settings shows the 5-hour, weekly and
  monthly windows with their reset times; one notification at about 80% of
  the window that runs out first, once per window period (View usage, Upgrade);
  a turn refused for a used-up window (429 `USAGE_LIMIT`, 402 `POOL_EMPTY`)
  with no other account says which window and when it's back, shown and
  spoken, never "payment required". The portal's refusals carry `window` and
  `resetsAt` (429 `USAGE_LIMIT`, 402 `POOL_EMPTY` with `resetsAt` possibly
  null: then "It's back soon."), and the usage `pool` has its reset time; a
  refusal missing either is completed from the usage `limits`.

## 4. What the person reads

- **No raw errors:** no stack traces, exit codes, command lines, URLs, file
  paths, HTTP bodies or library messages in any dialog, toast, page or spoken
  reply. Errors carry a code; the code maps to a translated sentence with the
  next step. Details go to the log.
- **Say which problem it is:** offline, network sign-in needed, not signed in,
  service busy or down, out of credit, wrong password. Each has its own words
  and action. "Couldn't reach your AppMage Account" is not an offline message.
- **Never claim success early:** "complete", "saved", "installed" and
  "signed in" are shown only after the step really finished.
- **Every string is translatable** (installer, login screen, browser error and
  certificate pages included) and avoids internal names (erofs, sysext,
  subsystems, slots, GiB).

## 5. Live session

- Nothing account-bound or machine-bound that cannot be kept is offered as if
  it will be kept. Anything saved there is marked as gone after restart,
  except what is written to another drive.
- The recovery key is saved to a removable drive or shown as a QR code, never
  only to the RAM home.
- If an admin prompt can appear, the live password is stated in it.
- Space in RAM is limited (a quarter of memory); large downloads warn first.
- The installer shortcut, the desktop and the panel are the same components as
  on an installed system; live-only behaviour is a flag they read, not a fork.

### Work in the background knows whose session it is

The live session is a full desktop, so what an app does by itself works there
too: Mail checks again after a lost connection, reminders and timed tasks run.
Its account is a system account with a UID below 1000. A service that works
without a request therefore never compares the UID; it asks `sessionOwner()`
(`system-ui-server/src/server/helpers/session-owner.js`), which answers with the
person, the live account, or nobody on the login screen. Three things stay off
in the live session on purpose: access from other devices, the standard folders,
and the power rules, since an install that runs must not be put to sleep.
`scripts/check-session-owner.mjs` fails on a UID range without its reason.

### As built: Try or Install and the AppMage Account (2026-12-16)

- **One app.** Try or Install is the installer's own first screen, not a
  separate surface. On a live boot `OSDesktopInitService` opens the installer
  with `tab=first-run` once per boot: `InstallerService.claimTryOrInstall()`
  answers from `isOffered()` (the resolver's `feature:installer`, media
  `live`) and a marker in the in-memory live home naming the boot id. That is
  the one live-vs-installed call.
- **Order.** Language and keyboard (the keyboard layout is applied at once
  through the `keyboard-layout` setting); the installer's network step
  (`NetworkSelector.js`) only when the connectivity signal is not
  `available`, with "Continue without a network"; the AppMage Account step
  once online (Online Accounts' sign-in, personal only; "Not now" asks once,
  then skips it);
  then **Try AppMageOS** (closes the window to the desktop) or **Install
  AppMageOS** (on to the install choices in the same window). The screen says
  files, settings and sign-ins are gone after a restart. Opened from the
  desktop's Installer icon, the installer skips this screen.
- **Carry-over.** "Keep me signed in on the installed system" and the first
  login's "Sign back in as <account>": [AppMage Account sign-in](appmage-account-sign-in.md),
  "Carried from the live session". The installer's sign-in also asks to join
  the computer AppMageOS gets installed on, so it is
  fully connected and working: the installed system joins the account at its
  first login as a new computer, with the mesh on and remote access as the
  consent page said, waiting for the connectivity signal when offline and
  saying plainly (translated notification) when it could not join; never
  "joined" before Root1 wrote the enrolment. "Join the computer you install"
  in the same spec.

### As built: the three-step installer (2026-12-16)

- **Start.** Opened from the desktop icon the installer starts at step 1. The
  live boot's first screen (above) has no Back on Language and keyboard.
  Language, keyboard, time zone and battery are read fresh each time the
  window opens or is shown again (`OSConfigurationRpc.getSettings` for
  `locale` and `keyboard-layout`, `SystemRpc.getTimezone`, `PowerRpc.getState`).
  A running install always wins: a window opened during one, first-run
  included, shows its progress.
- **Language, region and time** (`renderLanguageForm()`,
  `BeforeYouStart.js`): one page with language, keyboard, time zone and
  formats (the shared pickers), the network state from the connectivity
  signal with Connect, and "Plug in your computer" under 30% battery when not
  charging. It opens the first run and, until confirmed this live session,
  the installer opened from its icon. The install steps' header is the logo
  and the steps only; Review lists the settings with Change (back to Review,
  with a new plan when they changed).
- **Time zone guess** (a location lookup like Ubuntu's installer): a non-UTC live zone, else where the computer roughly is, else the
  country of the language or keyboard, marked Suggested; a zone the person
  picked is never replaced. The live zone is read before the location is asked
  for, so a quick answer can't replace a zone chosen earlier in the live session. `SystemRpc.guessLocation` (`RegionService`,
  `helpers/geoip-location.js`) sends one `GET https://geoip.ubuntu.com/lookup`
  only while the signal is `available`: 5 s for the whole answer, once a boot,
  one more try on the next change to `available` after a failure, then none.
  Offline it answers null at once and sends nothing. The XML is validated (a
  sign-in page's HTML is no answer); only `{ timezone, countryCode }` is kept
  (`$XDG_RUNTIME_DIR`, gone at the next boot) and only a code is logged, never
  the address or position. Privacy, as in Ubuntu's own installer: the request
  tells Ubuntu roughly where the person is; the installer's usage guide says
  so. Settings › Date & Time lists the same answer first under Suggested.
- **Formats** (`FormatsPicker.js` over `@appmage/app-sdk/region-formats`):
  dates, numbers, currency, units and paper follow the time zone's country in
  the chosen language (en + Asia/Kolkata gives `en_IN.UTF-8`, en +
  Europe/London `en_GB`, es + America/Mexico_City `es_MX`) until the person
  picks; a pick is never overwritten and applies to the live session at once
  (`locale.formats`). Only locales the system generated are offered
  (`SystemRpc.listFormatLocales`; the image generates every UTF-8 locale of
  the five UI languages). A country without one in the language falls back to
  the language's own locale, and the screen says so. The daemon writes
  `LANG=<language>` plus `LC_TIME`, `LC_NUMERIC`, `LC_MONETARY`,
  `LC_MEASUREMENT` and `LC_PAPER=<formats>` (`localectl set-locale`, checked
  with `LOCALE_PATTERN`; `appmage-firstboot` on disk installs). The session
  reads `/etc/locale.conf`'s `LC_TIME` as `locale.formats` until the person
  changes it in Settings › Language & Region, and puts a chosen value in the
  user environment; the panel clock and Files format with it.
- **Languages and keyboards** (2026-12-22, TASK-897). The languages are every
  language the OS is translated into (the page's `TranslationManager` list, as
  in Settings), each with its system locale (`languageList`, `BeforeYouStart.js`;
  a language without a generated locale is left out). The keyboards are every
  layout of the system's XKB registry with its variants
  (`helpers/xkb-registry.js` over `rules/evdev.lst`, named through
  xkeyboard-config's own `.mo` translations, English when there is none;
  `OSConfigurationRpc.getKeyboardState { language }`); a second select shows
  the chosen layout's variants. The short built-in list is offered only when
  the registry cannot be read. A pick saves `keyboard-layout`
  `{ layout, variant }` at once and `KeyboardLayout` writes `xkb_layout` and
  `xkb_variant` into the session's `wayfire.ini`, which Wayfire reloads, so the
  next key press (the password fields included) uses it. A layout without a to
  z gets `us` next to it ([Keyboard Layouts](keyboard-layouts.md)). The account
  step starts with the one that types a to z, because the username and computer
  name take only those and the login screen starts the same way; the active
  layout, the switch key and a button are on the page (`AccountKeyboard.js`).
- **Carried to the installed system** (TASK-897). The profile's `keyboard` and
  `keyboardVariant` become the system keyboard with
  `localectl set-x11-keymap <layouts> "" <variants> [options]`, the same list
  with a Latin layout and the switch key (`appmage-firstboot` on disk
  installs, `persist_live_settings` on the USB drive); localed also picks the
  closest console keymap. `set-keymap gb` used to fail (no console keymap
  "gb") and left everything on us. localed keeps the layout in
  `/etc/vconsole.conf` (machine-owned, `etc-preserve-patterns.json`) and
  `/etc/X11/xorg.conf.d/00-keyboard.conf` (not a factory file).
  `appmage_keyboard.py` reads it: `start-login-shell` starts the login screen
  with a copy of `wayfire-login.ini` holding the system layout (the sign-in
  scale is added on top; any failure starts the shipped file), and
  `appmage-compositor-prepare` adds it to a person's `wayfire.ini` when that
  names no layout, before Wayfire starts. A layout the person chose stays. The
  `locale` group's `language`, while the person never chose one, is the
  system's (`LANG` in `/etc/locale.conf`) instead of the shipped `en`, so the
  login screen and a first session without carried settings are in the
  language chosen at install.
- **Step 1, How to install** (`InstallOptions.js`): one card per way, the
  recommended one preselected (keep files on an earlier AppMageOS, then
  alongside another system, then erase an internal drive, then this USB
  drive). Installing alongside shows its size choice under the card. Drives
  that can't be used are listed with their reason (read-only, too
  small for 40 GB, something open on it, no serial number, the stick it runs
  from). An encrypted (LUKS) or LVM drive can be erased, with a warning; the
  daemon closes its opened containers and volumes before writing
  (`release_block_holders`, `DISK_BUSY` when one won't close).
- **Step 2, Your account:** name (prefilled from the AppMage Account),
  username and computer name suggested from it, a password of at least 10
  characters. It only signs
  in; "Keep me signed in" is on Review. Keeping files on an earlier AppMageOS
  asks "Confirm your password" instead.
- **Comes with you, on Review** (it replaced step 3, "What
  comes with you"; `ComesWithYou.js`, `InstallerRpc.getCarryOver`): one row
  with the real values ("Your files (2 GB), Your settings, Wi-Fi (Home-5G),
  English · English (US) · Kolkata, signed in as <account>") and a Change that
  opens only the real choices in place: the files saved while trying (Desktop,
  Documents, Downloads, Pictures, Music, Videos; only when there are some; on
  when they fit, off over 8 GB with the reason), the portable settings (on),
  "Keep me signed in on the installed system" when signed in (on, every path;
  the one copy of that control), the saved Wi-Fi names (read-only, omitted
  when none) and language, keyboard, time zone and formats with their Change
  (the "Not set" time zone rule holds). A switch makes the plan again. Keeping
  files on an earlier AppMageOS says the account on the drive is kept and
  hides the files and settings switches. Apps installed while trying are
  listed to reinstall from App Center. When the in-memory space is 85% full
  the row says large downloads can fail until the install. The daemon reads only the plan maker's own live home,
  checks the size against the target (`CARRY_TOO_LARGE`), and
  `appmage-userctl` puts the files and a settings file into the homed
  skeleton, so they land in the new home owned by the person, bounded by
  the 8 GB rule and the target's real free space. The
  session server applies the settings file once at first login
  (`AccountSyncService.applyCarriedSettings`, portable keys only).
- **Step 3, Review:** one summary (the drive named by model and size, as
  the drive list shows it), the drive's own warning, and, when the computer
  will be encrypted, this computer's recovery key row (what it is for,
  **Show recovery key**, and that administrators can see it again in
  Settings › Security; [Disk Encryption and Home Storage](disk-encryption-and-home-storage.md)
  §7-§8). Without encryption the row is hidden and the plan says why. There
  is no acknowledgement box:
  Install now is enabled once the plan is made and a time zone is set, and
  opens the one confirmation on every path (erase, alongside, reinstall
  keep/reset, this USB drive). It names the drive, says what happens, labels
  its button with the action ("Erase and install" in the danger style when
  something is erased, "Install", "Set up this USB drive") and focuses
  Cancel; Cancel changes nothing. "Your recovery key changed" is said only
  when the person had shown the earlier key in this session. Install now
  never waits for the key to be revealed, because
  administrators can see it again in Settings › Security.
  The key screen has Hide, not "I've stored it". In the live session
  the key screen offers a QR code and Print, never "Save to a file"
  (that would only save it in memory). "Save to a USB drive" lists the
  writable removable drives other than the live stick and the install target
  (`InstallerRpc.listRecoveryKeyDrives`); `appmage-installerd`
  (`SaveRecoveryKey`, polkit `org.appmage.installer.execute`) writes the
  plan's own key with the person's translated lines (account, computer,
  date, how to use it) to a new `appmageos-recovery-key-<computer>.txt`,
  reads it back, and says which drive and file. The key never passes
  through the client, argv or a log.
- **Reinstall, keep my files** keeps the account on the drive.
  Step 2 asks for its existing password (on an encrypted drive, this
  computer's recovery key instead, disk-encryption spec §5.2);
  `CreateReinstallPlan` mounts the kept `/var` read-only, checks the signed
  homed record and its password (the record's hash) and
  answers `ACCOUNT_PASSWORD_WRONG` (and `KEPT_ACCOUNT_NOT_FOUND`,
  `_DAMAGED`, `_UNCHECKED`) before any change. The plan has
  `keepsAccount: true`, no new recovery key and nothing carried into the
  account (Wi-Fi is still added); execution checks again before the first
  write. A kept drive with no account makes a new one as before.
- **During and after.** `appmage-installerd` holds a logind block inhibitor
  (shutdown, sleep, idle, lid and power keys) from ExecutePlan until the run
  ends, portable setup included. `DesktopSessionService.requestAction`
  refuses restart, power off, suspend, hibernate and log out while
  `InstallerService.getExecutionProgress` says an install runs ("AppMageOS is
  being installed. Restart once it finishes.", also as a notification).
  Closing the window mid-install leaves a notification that it goes on
  (`InstallerRpc.windowClosed` from the window's close hook). The Done screen
  lists the open windows that close on restart.
- **Live session safety.** The administrator password dialog
  states the live account's password while trying AppMageOS
  (`OSElevationService` adds `livePassword` from availability.js
  `liveAdminPasswordHint`, only for the live account on live media). Large
  downloads ask one shared check first, availability.js `assertLiveSpace`:
  `LIVE_SPACE_TIGHT` (more than half of the free `/var`, or under 2 GiB free
  when the size is unknown) needs "Download anyway"
  (`DesktopComponentBase.withLiveSpaceConfirm`), `LIVE_SPACE_TOO_LARGE` is
  refused. Used by `LocalModelsRpc.download` and App Center install/update.
- **Not built yet:** the installer's app-style titlebar (native shell); Linux
  Box image pulls (Machines) do not ask the live-space check yet.

## 5a. One availability resolver

Whether a setting or feature applies here is decided in one place, never by
each panel or service. It is built on what already exists:

- **Environment facts:** `subsystems/platform-capabilities` writes
  `/run/appmage/platform-capabilities.json` at boot (environment kind such as
  `vm`/`bare-metal`, hardware capabilities). It gains `environment.media`:
  `live` (running from the install medium), `portable` (persistent USB) or
  `installed`.
- **Live operational state:** Root1 `platform.py` leaves (`network.internet`
  from §2, power, storage, disk space), relayed by
  `PlatformCapabilityService`.
- **Machine policy:** the profile switches in
  `helpers/machine-policy.js` (`features`, `boot`), with their words.

The resolver combines them into `available(id) → { available, reason, words,
action }`. Settings entries (`settings-schema.json`) and features declare what
they need, for example `requires: ["media:installed", "feature:sync",
"network.internet"]`, instead of checking it themselves. Settings shows an
unavailable entry greyed with its words; services enforce the same answer
(`assertMachineFeature` becomes a call into it); the Assistant gets the same
words. The live session's rules (what is off while trying AppMageOS: sync,
backup schedules, account carry-over, publishing, encryption and recovery
settings, anything else that cannot be kept) are one declared list in the
resolver, not checks spread through apps.

**As built.**

- **Resolver:** `system-ui-server/src/server/helpers/availability.js`.
  `available(id, ctx?)` takes a feature (`sync`, `feature:sync`) or one
  condition: `media:live|portable|installed|kept` (`kept` = not live),
  `boot:<switch>`, `setting:<group>.<key>`, or a platform leaf
  (`network.internet`, `workloads.kvm`). The answer is `{ id, available,
  reason, words, action }`; `reason` is `live-session`, `machine-policy`,
  `offline`, `network-sign-in`, `part-missing` (a part of the image that a
  virtual machine's device needs isn't there), `media-<x>` or `<leaf>-<state>`. `words` is
  the English sentence and also the translation key (clients show
  `t(words)`; all five dictionaries carry them). `action` is the next step,
  `{ kind, label, rpc, params }`: install (only where the installer applies),
  Wi-Fi settings, or network sign-in. Order: machine policy, then the live
  rules, then the feature's other `requires`. `unknown` is never a refusal,
  except that offering the installer needs media known to be `live`.
- **Environment:** `environment.media` from
  [Runtime Platform Capability Detection](runtime-platform-capability-detection.md),
  read once per boot and cached. **Operational state:** `AvailabilityService`
  (eager) registers `PlatformCapabilityService` as the source, so
  `network.internet` is the §2 signal and other leaves come from Root1's
  payload.
- **Live rules (`LIVE_RULES`):** `sync` (sync across computers, including the
  sync code that carries the account to another computer), `fileSync`,
  `backupSchedule` (new backup plans; restoring stays available),
  `accountSecurity` (password and this computer's recovery key: the live
  account's password must stay the one the medium states), `users`,
  `storePublish`, `systemUpdates`, `subsystems` (Android and Windows apps:
  too large for RAM), `reopenApps`. Portal connection is not on the list:
  its URL override is a development tool on the live image.
- **Declarations:** a panel's `static requires = ["feature:…"]`
  (`OSConfigurationRpc.getSettingsPanels` attaches the answer), an element's
  `data-requires`, a settings-schema entry's `requires` list (the string form
  still names a sibling setting; list entries with `:` or `.` are
  conditions, e.g. `desktop-behavior.reopenAppsOnLogin` requires
  `feature:reopenApps`).
- **Settings:** `OsSettingsShell` with `panels/helpers/settingAvailability.js`
  is the one renderer: an unavailable panel shows its name, the words and
  the action instead of loading (before any admin lock); `data-requires`
  elements and `data-setting` rows are greyed with the words beside them,
  re-applied when a card redraws itself, and refreshed on
  `availability-changed`.
- **Enforcement:** `assertAvailable(ids)` throws the words with code
  `NOT_AVAILABLE_HERE` (or `MACHINE_POLICY` for a profile switch, which the
  lease indicator keeps opening on). `assertMachineFeature` is a call into it,
  so `AccountSyncService` (`sync`), `SubsystemService` and `AppCenterService`
  (`subsystems`) follow the live rules unchanged. Added: `StorageRpc`
  (`createSyncPolicy`/`createSyncPolicies`/`initializeSyncPolicy`,
  `createBackup`), `SystemRpc` (`changeMyPassword`, `createUser`), `UpdateRpc` (`startUpdate`, `applyNow`), `AppStoreService`
  (`publish`, `registerKey`, `setPublisherName`), and
  `OSConfigurationService.setSetting` for declared settings.
- **Agents:** `AvailabilityRpc.check { id }`, `AvailabilityRpc.list`
  (`{ generation, media, unavailable }`) and `checkMany` (Settings). The same
  call is `os-cfg rpc call AvailabilityRpc.check '{"id":"sync"}'` and the
  Assistant's RPC tool; no separate os-cfg command. The event
  `availability-changed` carries the list when the answer changes (today on
  connectivity changes; a machine-profile change is seen at the next
  question).

### Existing ad hoc checks are replaced, not kept alongside

Every existing check that answers "online?", "live or installed?" or "is this
switched off here?" on its own is moved onto the signal and the resolver in
the same work, not left as a parallel path. Known today: the Wi-Fi-only
`network-connectivity-changed` event, DNS-only `SystemRpc.checkConnectivity`,
`navigator.onLine` in the app SDK, the NetworkManager read in `platform.py`,
the broken subscription in `UserAccountService`, installer-marker reads to
decide live vs installed, and per-service `assertMachineFeature` calls. A
static check (`scripts/check-availability-single-source.mjs`, run by the build
and `just sync`) fails on a new one, the same way the CLI single-definition
check does.

Live or installed, as migrated: `InstallerService.isOffered()`
(launcher, dock, desktop auto-launch) and the welcome tour's "install drive"
check ask the resolver; `AgentSystemFacts` reports `environment.media`
instead of reading three markers (two of which no longer exist). Kept, with
the reason in `MEDIA_SOURCES` of the static check: the marker's writer
(`appmage-mark-installed`), the boot fact's source (`platform-capabilities`),
and consumers that run before any session or are a privileged boundary: the
initrd, greetd's live session, `ensure-default-homed-user`,
`appmage-efi-boot-reconcile`, `etc-sync`, `appmage-installerd` and
`InstallerService`'s guard in front of it (the marker changes mid-boot when a
USB drive is made persistent), Root1's update engine and `system_mode.py`.
systemd `ConditionPathExists=` on the marker in unit files is the same boot
fact applied by systemd and is not scanned.

### Help works offline (TASK-903, 2026-12-22)

- **Requirement:** Help opens the guides installed with the OS, so it works
  offline; the online documentation address comes from
  `OSSupernet.getPortalUrl()`, never a fixed host.
- **As built:** Help is an app of its own since 0.4 ([The Help app](help-app.md)).
  It reads the guides from disk through `HelpRpc` (the Assistant's
  installed-guide reader, `AgentInstalledDiscovery.appDoc`) and renders them
  with the vendored marked and DOMPurify (pictures, which point at the website,
  are left out). **Read the online documentation** asks
  `HelpRpc.getOnlineDocsUrl` (`<portal>/docs`) and opens the Browser; it is
  greyed with a translated note while `unavailable` or `blocked` and follows
  `connectivity-changed`.

## 6. Browser first-run speed

- The Browser runs in its own process by default (`browserProcess: "own"`,
  2026-12-16), so the network library switches (HTTP/2 reuse and
  scheduling) apply to it alone and stay off in the shared desktop shell.
  Preconnect, DNS prefetch and prewarm are on in every mode.
- The profile's network session lives as long as the process; closing the
  last window does not throw away the caches.
- Cache cleanup never deletes WebKit's cache `salt` or index metadata, which
  would invalidate every stored page.

## 7. Review checklist

Before a change that touches startup, the live session, the installer, the
login screen, the Assistant or the network is accepted, its report answers:

1. What does a new person see in the live session, offline, behind a captive
   portal and signed out?
2. Does it use the connectivity signal, readiness state and availability
   resolver, not its own probe or environment check?
3. Does every wait have a deadline and an end state, and does it recover by
   itself when the network returns?
4. Is every message translated, free of raw errors and specific about the
   problem and the next step?
5. Was it checked on a live boot of the dev image, not only an installed one?

## 8. Tasks

0.3: login reason, installer completion, browser warm start, connectivity
signal, Assistant readiness, captive portal, Try or Install, App Center,
Online Accounts health and update check, availability resolver.

0.4 (high priority): pollers pause and wake, downloads wait for the network,
installer keyboard and language, drive reasons and LUKS/LVM erase, error
codes, reinstall account, live session safety, browser offline polish,
offline Help ("Help works offline", TASK-903), remove-media prompt.

The audit notes behind this spec (file and line references) are kept outside
the repo under `.runtime/audits/20261216-offline/`.
