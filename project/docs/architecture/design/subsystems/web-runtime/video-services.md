---
title: Video and Music Services
description: What YouTube, Netflix, Spotify and similar services allow on AppMageOS, and one design for playing video and music from them in Media, through the Assistant and with Online Accounts.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: planned
status: active
---

# Video and Music Services

Media plays local files and internet radio. It has no source for video beyond a person's own files, and
the Assistant can't play music from the services people subscribe to. This document records what each
service allows, and proposes one design for both. **Nothing described under "Design" is built.**

Requirements:

- A person can reach the video and music services they already use from Media.
- "Play some jazz" works by voice or text with the service the person chose, where that service allows it.
- There is one interface for all services, video and music. Playback control stays on MPRIS
  (`MediaPlaybackService`); no second layer is added beside it.
- Sign-in, tokens, removal and permission per app go only through Online Accounts.
- No copy protection, advertisement, subscription or bot check is got around.

Facts were read on 24 December 2026 from the linked pages, unless a line says otherwise. Service terms
change: read them again before building. The readings of terms here are ours, not legal advice.

## Short answer

1. **Protected video can't play in our own engine.** Netflix, Prime Video, Disney+, Spotify's web player and
   most paid services need Google Widevine. WebKitGTK as we ship it has no protected playback, and
   Widevine can only be shipped under a licence agreement with Google.
2. **It can play in Firefox or Chrome**, which bring Widevine themselves. The person installs one of them
   from Flathub; we open the service in it.
3. **YouTube and other unprotected sites can open in a window of our own engine.** YouTube played in most
   test runs, not in all; that has to be solved first.
4. **No service offers a public application for a PC operating system** to get its own app. Partner
   programmes are for televisions, set-top boxes, speakers and phones.
5. **Playing by voice from a catalogue is mostly closed.** Spotify's policy forbids it, Amazon Music's
   interface is a closed beta, JioSaavn's is private, YouTube Music has none. Radio, podcasts, own files,
   own media servers and free collections are open to us.

## Copy protection: Widevine

| Question | Answer | Source |
| --- | --- | --- |
| Who may use it | Any use needs a licence agreement with Google. Google says it charges no fee | [Overview](https://developers.google.com/widevine/drm/overview), updated 2024-10-09 |
| How to get it | Sign the Master License Agreement, with a company e-mail address. No public form or terms for browsers or operating systems; other uses are asked at widevine@google.com | [Access](https://developers.google.com/widevine/access), updated 2025-09-29 |
| May we pass on the file from Chrome | No. The licence in Chromium forbids use, change, sale and distribution without a separate licence with Google | [LICENSE](https://raw.githubusercontent.com/chromium/chromium/main/third_party/widevine/LICENSE) |
| Chrome on Linux | Bundled in Google-branded builds; off by default in plain Chromium | [widevine.gni](https://raw.githubusercontent.com/chromium/chromium/main/third_party/widevine/cdm/widevine.gni) |
| Firefox on Linux | Firefox downloads the module from Google's servers after the person allows protected content. Mozilla's update server offers it for x86_64 and none for ARM | [Plugin docs](https://firefox-source-docs.mozilla.org/dom/media/gmp/index.html); update server answer, 24 December |
| WebKitGTK | Protected playback is an experimental build option. The path to Widevine needs the Thunder/OpenCDM framework, a developer-mode option, and Google's closed part with its own credentials | [Igalia](https://blogs.igalia.com/xrcalvar/2020/09/02/serious-encrypted-media-extensions-on-gstreamer-based-webkit-ports/), 2020-09-02; WebKit `OptionsGTK.cmake` |
| Embedding Chromium (Electron) | One vendor sells certification of custom builds. Its free signing service covers Windows and macOS; it says the Linux module has no such verification | [castLabs](https://github.com/castlabs/electron-releases/wiki) |
| Small browsers | One developer of an open-source browser reported in 2019 that Google refused after four months | [Report](https://blog.samuelmaddock.com/posts/google-widevine-blocked-my-browser/) |

Linux PCs get software protection (level 3). Services decide the picture quality for that level, so it
differs: see the next table.

## Video services

| Service | What it says about Linux | Way that works for us |
| --- | --- | --- |
| **YouTube** | Newest Chrome, Firefox and Safari are named, Ubuntu among the systems ([requirements](https://support.google.com/youtube/answer/78358)) | Window of our engine, see "YouTube" |
| **Netflix** | "Some computers" with Linux, without a guarantee or support: Chrome 117+, Firefox 129+, Edge 118+, Opera 92+, up to 1080p. WebKitGTK isn't listed ([help](https://help.netflix.com/en/node/30081)) | Firefox or Chrome |
| **Prime Video** | Linux works in the listed browsers, but systems other than Windows and macOS get standard definition only ([help](https://www.primevideo.com/help?nodeId=GUX9FYHU5D8LC9EJ&ref_=atv_dp_supp_browsers)) | Firefox or Chrome, standard definition |
| **Disney+** | Windows, macOS and ChromeOS are listed; Linux isn't mentioned ([help](https://help.disneyplus.com/article/disneyplus-en-ca-computer-browser-requirements)) | Unknown until someone with a subscription tries it |
| **JioHotstar** | States that Linux isn't supported ([help](https://help.hotstar.com/in/en/support/solutions/articles/61000278189)) | None. We don't disguise the browser to get past it |
| **Apple TV** | Web player at tv.apple.com; Linux isn't mentioned in what we could read | Unknown until someone with a subscription tries it |
| **Twitch** | The help page needs scripts, not read | Window of our engine, sign-in to be tried |

**Partner programmes.** Netflix, Prime Video, Disney+, JioHotstar and Apple TV publish no programme a PC
operating system can apply to. Netflix's supported computers are Windows, macOS and Chromebooks
([list](https://help.netflix.com/en/node/14361)); other devices are certified with their makers.
YouTube's [living room programme](https://developers.google.com/youtube/devices/living-room) covers
televisions, consoles and streaming devices with yearly certification, not PCs.

### YouTube

- **The site in a window.** The [terms](https://www.youtube.com/t/terms) allow personal, non-commercial
  viewing. They forbid downloading, interfering with the service and automated access. We found nothing
  that restricts which browser window shows the site. So the window shows the site as it is: advertisements
  stay, nothing is injected, nothing reads or clicks the page.
- **The embedded player in Media: not recommended.** The
  [policies](https://developers.google.com/youtube/terms/developer-policies) (updated 2026-11-06) forbid a
  background player, separating sound from picture, and blocking or changing advertisements. The
  [minimum functionality](https://developers.google.com/youtube/terms/required-minimum-functionality)
  (updated 2026-12-03) forbids anything drawn over the player and asks for at least 200×200 pixels. Media's
  own controls lie over the picture, and Media goes on playing in the background.
- **Search through the interface: not recommended.** The default allowance is
  [100 searches a day for the whole project](https://developers.google.com/youtube/data/determine_quota_cost),
  so for all users together. More needs an
  [audit](https://developers.google.com/youtube/data/guides/quota_and_compliance_audits). Opening the site's
  own search page with the person's words needs neither.
- **Name.** "YouTube" may not be part of an app's name, and the logo has
  [its own rules](https://developers.google.com/youtube/terms/branding-guidelines).

## Music services

"Search and play for us" means an official interface through which our software may search the catalogue
and start a song.

| Service | Search and play for us | Voice and Assistant | Protected playback | Way that works for us |
| --- | --- | --- | --- | --- |
| **Spotify** | Personal use: five people per app. A public product needs business access and review ([quota](https://developer.spotify.com/blog/2026-07-23-web-api-quota-updates), [business](https://developer.spotify.com/business)) | **Forbidden** for apps built on its platform, see below | Yes | Page in Firefox or Chrome, or Spotify's own Linux app |
| **YouTube Music** | No official interface found. The known library is unofficial | None | Not known | Window of our engine |
| **Amazon Music** | [Closed beta](https://developer.amazon.com/docs/music/API_web_overview.html), approved developers only | By agreement | Yes, own Widevine licence ([playback](https://developer.amazon.com/docs/music/playback_overview.html)) | Page in Firefox or Chrome |
| **Apple Music** | [MusicKit](https://developer.apple.com/musickit/) on the web, for subscribers, with a paid Apple developer membership | Not mentioned. The person must start playback | Yes | Page in Firefox or Chrome |
| **JioSaavn** | **Private.** Only affiliates with an agreement ([policy](https://www.jiosaavn.com/corporate/api-policy), updated 2026-08-11) | By agreement | Not known | Its page in a window |
| **Gaana** | None found; its [terms page](https://gaana.com/termsofuse) showed no terms | Not known | Not known | Its page in a window |
| **Tidal** | Developer platform exists. Its [last public statement](https://github.com/orgs/tidal-music/discussions/40) (August 2024) offers previews and no date for full songs. The terms need scripts, not read | Not known | Yes | Page in Firefox or Chrome |
| **Qobuz** | By approval, with Qobuz's app credentials. No income from it, and Qobuz can end it at any time ([terms](https://static.qobuz.com/apps/api/QobuzAPI-TermsofUse.pdf)) | Not mentioned | Not known | Page in a window, to be tried |
| **Radio** | Free, public-domain [directory](https://api.radio-browser.info/); already in Media | Yes | No | Plays in Media |
| **Podcasts** | Open RSS feeds | Yes | No | Plays in Media (to be built) |

**Spotify in detail.** The [developer policy](https://developer.spotify.com/policy) (in force from
7 January 2027) forbids:

- an agent or assistant, or an app that lets a person control Spotify by voice;
- a product that integrates Spotify with another service's content;
- commercial streaming apps.

[Soloist](https://developer.spotify.com/personal/documentation/soloist) is Spotify's own player without a
window for Linux. Each person needs Premium and their own key, we may not pass on the program, and builds
[stop after 90 days](https://developer.spotify.com/personal/documentation/soloist/reference/downloads-and-updates).
It falls under the same policy, so it doesn't open a way for the Assistant. General pause and skip through
MPRIS uses no Spotify interface; whether Spotify objects to it by voice needs its written answer.

**Apple Music in detail.** The
[licence agreement](https://developer.apple.com/support/terms/apple-developer-program-license-agreement)
(section on MusicKit) says that access may not be charged for or indirectly earned from, that the person
starts playback, and that ordinary play, pause and skip controls exist. Apps need a token signed with our
key, which can't be placed in public source code.

**What a subscription gives.** A person's own subscription lets them use the service's own app and page. It
gives other software no right to the songs.

**How smart speakers do it.** Speaker makers don't buy rights song by song. The music service holds the
rights and connects itself to the speaker by contract. For Alexa the service
[builds the skill](https://developer.amazon.com/en-US/docs/alexa/music-skills/understand-the-music-skill-api.html),
uploads its catalogue for voice, needs permission to stream it, and is certified. Spotify lists its own
[requirements for voice speakers](https://developer.spotify.com/partner/documentation/commercial-hardware/implementation/requirements/speaker-voice).
An operating system needs the same contracts for the same result.

## Free video with clear rights

| Source | Rights | Use |
| --- | --- | --- |
| [Internet Archive](https://archive.org/developers/) | Set by whoever uploads. The Archive [gives no guarantee](https://help.archive.org/help/rights/). 462,544 films carry a public-domain mark | A hand-checked list of collections, plus a licence filter |
| [PeerTube](https://docs.joinpeertube.org/api/rest-getting-started) through [Sepia Search](https://sepiasearch.org/) | Set by the uploader; search can filter by licence and adult content | Search with both filters on |
| NASA image and video library | Generally free in the US, with credit and without suggesting approval ([guidelines](https://www.nasa.gov/nasa-brand-center/images-and-media/)) | Search |
| Wikimedia Commons | Licence recorded for each file; 422,821 video files | Search, show licence and author |
| Video podcasts | The publisher offers the feed | Subscribe by address |
| Public broadcasters | We found no general permission to reuse streams | Open their own page |
| Television lists such as [iptv-org](https://github.com/iptv-org/iptv) | Links sent in by users, no assurance of rights | **Not shipped.** A person may open an address of their own |

The Archive, PeerTube, NASA and Commons search interfaces answered without a key on 24 December 2026.

## What other systems do

- ChromeOS ships Chrome, with Widevine, and certified Android apps.
- Ordinary Linux systems leave it to the installed browser. Linux Mint has a tool that opens a site through
  an installed browser as its own window.
- Televisions carry apps the services certify for each maker.

We found no Linux system for PCs with an official Netflix or Prime Video app of its own.

## Existing layers compared

| Layer | What it gives | Decision |
| --- | --- | --- |
| **MPRIS**, with our `MediaPlaybackService` and `MediaPlaybackRpc` | What plays now, in any app; pause, resume, skip, seek, volume. No catalogue search | Keep as the only control layer |
| **[Music Assistant](https://www.music-assistant.io/music-providers/)** (Apache-2.0, Python server) | About the interface we want: search, library, queue, many providers | Take the idea, not the program; see below |
| **[Mopidy](https://mopidy.com/ext/)** (Apache-2.0, Python server) | Similar and smaller. Its add-ons for paid services are mostly unofficial | No |
| **Spotify Connect** | Control of Spotify's own players | Only inside Spotify's own app or page |
| **[Google Cast](https://developers.google.com/cast/docs/terms)** | Sending playback to a television; the kit needs registration and its terms | Later, as an output, not a source |
| **AirPlay, UPnP** | Sending playback to other devices | Not studied; outputs, later |
| **Android apps in the Android Box** | The services' own apps with their own sign-in | Not a base: our default image has no Google Play, an uncertified device [must be registered by the person](https://docs.waydro.id/faq/google-play-certification), and a bridge from Android media sessions to MPRIS doesn't exist |

How Music Assistant signs in, read in its [source](https://github.com/music-assistant/server) and
documentation on 24 December 2026. It marks every provider in this table as unofficial, Spotify included.

| Provider | Sign-in | Official |
| --- | --- | --- |
| Spotify | Spotify's Soloist with the person's own key; the older way uses a reverse-engineered client | Soloist yes, the other no |
| Apple Music | Sign-in window or a copied token; obtains playback keys itself | No |
| YouTube Music | A cookie copied from the browser, plus a separate program that makes proof tokens | No |
| Deezer | A copied cookie; decrypts the files itself | No |
| Tidal | Device code on Tidal's page, with client credentials built into the program | No |
| Qobuz | Name and password, with app credentials built into the program | No |
| SoundCloud | Client number and token taken from the site | No |
| Amazon Music, JioSaavn, Gaana | No provider | – |

For the protected services it relies on exactly what our requirements rule out.

## Design (proposal)

### One provider interface

`MediaProvider` in Media is the only way a source reaches Media, the Assistant and OmniSearch. Radio and
local files become its first two providers, so existing features prove it.

| Part | Meaning |
| --- | --- |
| `describe()` | Name, kinds (music, video, radio, podcast), and what it **can't** do, in words shown to the person |
| `search(words, kind)` | Results with provider, title, rights and picture. Absent when the service doesn't allow it |
| `play(item)` | Plays in Media, or opens the service, according to the kind below |
| `queue`, `library` | Only where the service allows them |
| `account` | None, or a reference to an Online Account; never a secret |

Playback state and control stay in `MediaPlaybackService`. A provider doesn't implement pause or skip.

Every provider is one of three kinds:

| Kind | Services | What Media does |
| --- | --- | --- |
| **Plays in Media** | Files, radio, podcasts, free video; later a person's own server (Jellyfin, Subsonic) | Full search, play, queue |
| **Opens in our window** | YouTube, YouTube Music, Twitch, JioSaavn, Gaana, Qobuz, each only after a live check | Opens the service, or its own search page with the person's words, in a web app window (`web_app.rs`) |
| **Opens in a browser with protected playback** | Netflix, Prime Video, Spotify, Amazon Music, Apple Music, Tidal; Disney+ and Apple TV once tried | Opens the page in the browser the person chose for protected video |

JioHotstar is listed with the sentence that the service doesn't support Linux, and a button for its site in
the Browser. It isn't hidden and it isn't shown as working.

The tiles can't be App Center packages of ours: a web app there needs proof that its publisher controls the
domain. Media opens the window directly.

### The browser for protected video

The first time a person opens such a service, Media says what is needed, how large the download is and who
makes the browser, and asks. Nothing is installed without that answer.

- **Default: Firefox from Flathub.** Mozilla publishes it there itself
  ([verified](https://flathub.org/api/v2/verification/org.mozilla.firefox/status)). Firefox asks before it
  loads Google's module; the person answers that, not we. x86_64 only.
- **Alternative: Chrome from Flathub**, or one that is installed already. The package
  [isn't verified](https://flathub.org/api/v2/verification/com.google.Chrome/status) as Google's own, and the
  person accepts Google's terms. It is packaged for ARM too, and has app windows for one page (`--app`, not tried here).
- `FlatpakSource.js` starts apps without arguments today. It needs an address argument that accepts only
  https addresses of known services.

Our own Widevine licence would allow protected playback in our engine, but it needs an agreement with
Google and work on WebKitGTK. It isn't part of this design.

### Sign-in through Online Accounts

Media stores no password, token or cookie, and has no sign-in page. Two kinds of entry exist in
**Settings › Online Accounts**.

**Connected account.** A real account: OAuth with an app of ours registered at the service, or the address
and credentials of a person's own server. It is a provider in `accounts/providers/`, with its secret in the
keyring, a health state, a default (`setDefault`) and removal, as for mail and storage.

**Signed in on the service's own page.** The person signs in inside the service's window. The entry must
not look like a connected account. It says:

> You sign in on Netflix's own page. AppMageOS doesn't see your password and can't tell whether you are
> signed in.

It offers **Open**, **Use for music** or **Use for video**, whether the Assistant may open it, and
**Remove**. It shows no "connected" mark, no health, no expiry and no user name. This needs a new
`authMode`, `service_page`, without credentials: `resolveCredentials` always refuses it and `testConnection`
answers that it can't be tested.

**Remove** deletes the service's data on this computer and says what stays:

- In our window, the site data of that service is cleared. A shared sign-in, such as the Google one behind
  YouTube, is named first, because clearing it signs out other sites too.
- In Firefox or Chrome, each service gets a profile folder of its own, which is deleted. This is also what
  keeps the services apart from the person's normal browsing.
- The person is told that the service itself may still list this computer, with a link to its page.

| Service | Connected account possible? | At first |
| --- | --- | --- |
| Radio, podcasts, Internet Archive, PeerTube, NASA, Commons | Not needed | No entry |
| Jellyfin, Subsonic | **Yes**, own server with address and credentials | Connected, later |
| YouTube, YouTube Music | OAuth exists for YouTube's interface, under its policies and quota. It doesn't sign the person in on the page | Service page |
| Twitch | OAuth with a [registered app](https://dev.twitch.tv/docs/authentication/) exists; it doesn't sign the person in on the page | Service page |
| Spotify | OAuth with a registered app exists; a public product needs business access, and the policy rules out our use | Service page |
| Apple Music | Not OAuth: a user token through MusicKit, after our membership | Service page |
| Amazon Music | Only inside the closed beta | Service page |
| Tidal | OAuth with a registered app; full songs unclear | Service page |
| Qobuz | Only with credentials from Qobuz | Service page |
| JioSaavn, Gaana | No, without a contract | Service page |
| Netflix, Prime Video, Disney+, JioHotstar, Apple TV | No | Service page |

The Google account a person already has in Online Accounts serves mail, calendar and files. Media must not
present it as a YouTube sign-in.

An installed app doesn't get at these accounts through Media. Apps ask for the existing media permission;
an account stays behind the account permission rules.

### The Assistant

- `media play` stays the one command, in `os-cfg` and the `os` tool alike, from one definition. It gains the
  provider, not a sibling per service.
- It uses the service the person set as default for music or video, by the usual permission rules: the
  account's own Assistant switch, then the risk class of the operation that finally runs.
- For a service that plays in Media, it searches and plays. For the others, it opens the service with the
  words and says that the person has to press play. It never reads or presses anything in the page.
- When a service can't do what was asked, it says so and names what can: "Spotify doesn't let assistants
  play songs. I can open it for you, or play a jazz radio station." It doesn't switch service silently.
- Spotify gets no search words from the Assistant unless Spotify agrees in writing. The Assistant only
  opens it.

### Rules this has to meet

- **Names:** plain service names in text with neutral icons, and no logos unless a service's own rules allow
  that use. Nothing suggests a partnership.
- **Checks:** RPC inputs declare `destinations`; new stores, including the profile folders, are registered in
  `user-data-paths.js`; a new Chromium or Firefox window gets no bridge to the system.
- **Connectivity:** the shared connectivity signal, deadlines and translated messages.
- **Documents:** Media's `index.md` and `usage.md`, the Online Accounts panel guide, the common agent guide
  and the generated catalogue change in the same step as the code.

### Order of work

1. The provider interface with radio and files behind it, no visible change.
2. The service entry in Online Accounts, and tiles that open YouTube and other checked services in our window.
3. The browser for protected video, with its question, profile folders and removal.
4. Podcasts and free video with licence filters.
5. The Assistant's default service and honest answers. Radio already works.
6. Own media servers; casting as an output.

## Live checks

Test machine: a virtual machine with the 0.4 development system, 3 processors, virtual graphics, on a
heavily loaded host. No account was used. Nobody could be signed in to the desktop, so the pages ran in a
separate hidden desktop session with a silent sound device: the same engine package as the Browser, but
**not the Browser's own window code**.

**YouTube in our engine** ("Big Buck Bunny", 1280×800 window):

| Check | Result |
| --- | --- |
| Page opens and plays | **Not reliable yet.** Six of six runs played on an idle host, about 450 frames in 15 seconds, at most one dropped. Four earlier runs did not: see below |
| Picture quality | 854×480 at 30 frames, chosen by YouTube for this window. Higher was not tried |
| Sound | PASS as far as measured: the player ran with sound on, into the silent device. Nobody listened |
| Processor | 32–39 % of one processor core at 480p, for the engine's processes together |
| Full screen | PASS, picture fills 1920×1080. Requested by script on the video, not with YouTube's own button |
| MPRIS | PASS. The player appears on MPRIS and pause works. The desktop's media keys and panel widget: NOT RUN |
| Hardware decoding | Made no difference in this virtual machine |
| Protected playback | FAIL as expected: the engine has no `requestMediaKeySystemAccess` |

The four earlier runs: the page was still without a player after 40 seconds and the connection to the test
machine was lost; YouTube showed "Something went wrong" (no sound device); sound went on while the picture
froze after about 30 seconds and full screen stayed black (busy host); "Something went wrong" again (sound
device present, idle host). The last one has no explanation. It has to be found on real hardware before a
YouTube tile is offered.

**Firefox 162.0.2** (Mozilla's own download in place of the Flathub package, because the test machine had too
little free disk space for it):

| Check | Result |
| --- | --- |
| Starts under our compositor | PASS |
| Widevine | PASS. With protected content allowed, Firefox fetched version 4.10.3112.0 and created keys at both software levels. The hardware level isn't supported |
| A protected service really plays | NOT RUN, needs a subscription |
| YouTube | PASS, 1280×720, 721 frames in 12 seconds, 56 dropped |
| MPRIS pause | PASS |
| App-like window | **Partly.** `--kiosk` fills the whole screen without a frame. Firefox's web app windows [exist on Linux](https://firefox-source-docs.mozilla.org/browser/components/taskbartabs/docs/index.html) but are switched on by default only on Windows. Otherwise the service opens in an ordinary Firefox window |

**Not run:** Firefox and Chrome as Flathub packages; Chrome at all, because it needs Google's terms accepted;
our own web app window; real hardware; every sign-in.

## Not known yet

- Why YouTube failed in some test runs of our engine.
- Whether Google accepts a sign-in inside our web app window.
- Picture quality per service with a real subscription. Only a person with an account can check it.
- Disney+, Apple TV, Gaana, Qobuz and JioSaavn on Linux in practice.
- Tidal's terms, Twitch's browser list and the brand pages that need scripts to be read.
- Whether Spotify objects to general MPRIS pause and skip by voice.

## Related

- [Browser engine review](browser-engine-review-2026-12.md)
- [Application structure and control](app-spec.md)
