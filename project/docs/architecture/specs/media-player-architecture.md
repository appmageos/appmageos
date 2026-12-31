---
title: AppMageOS Media Architecture & Playback Specification
description: Comprehensive architecture, non-blocking SQLite storage, music and video playback, internet radio directory, and deep OS integration specification for AppMageOS Media (org.appmage.Media).
guide: architecture
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# AppMageOS Media

## Current package/control implementation (2026-10-14)

Media owns its implementation in `apps/media/`; root command/state fields use
the shared `@appmage/app-sdk` executor, including human menu/shortcut paths.
No private Feature/CommandRegistry or AI guidance JSON remains. Internal views are not URL subroutes. Native
audio uses the existing AudioEngine daemon; video remains WebKit media. Earlier
product targets below are not a claim that all planned features have shipped.

`just test-media-live <instance> <uid> [synthetic]` owns a fresh window, refuses
existing Media/user playback, locks controller/generation, exercises human
events and semantic commands, and independently reads audio decoder/system
controls. It restores scoped browser storage and system volume/mute and observes
controller disconnection before reporting pass. Storage is captured before
launch through an exact-generation same-origin desktop witness, with a private
recovery file. One native close authority observes UI and window disappearance;
it does not race a second scheduled close. Earlier October 4 runs are historical,
not proof of the current package. These checks do not qualify every Media job:
video/native picker/radio/inventory and failure-lifecycle coverage remain distinct.

A fix corrects Ctrl/Meta+O file-open versus Ctrl/Meta+U URL-open and prevents
modified transport shortcuts from hijacking OS combinations. `workspace.file.open`
uses the same picker as the human menu; its dispatch has no playback-success
verifier. Headless agents prefer `playback.open` with an explicit path.
The sidebar refreshes after successful playlist mutations and explicit
`workspace.refresh`; stored names/IDs are DOM data rather than interpolated HTML.
Sidebar request generations suppress stale responses and teardown updates.
Host regressions and the installed synthetic rerun passed for modified shortcut
rejection and explicit sidebar refresh after RPC create/delete. Human playlist
dialog coverage and interactive chooser completion are separate pending gates.

## Final Architecture, Playback, Music, Video, Internet Radio and Deep OS Integration Specification

**Application ID:** `org.appmage.Media`
**Product class:** Built-in multimedia player
**Runtime:** AppMageOS WebKitGTK application runtime
**Playback:** HTML `<audio>` / `<video>` → WebKitGTK → GStreamer → PipeWire
**Initial release goal:** Fully usable everyday media player
**Network configuration:** None required
**Radio account/API key:** None required
**Playback daemon while idle:** None
**Primary principle:** AppMageOS owns the experience; WebKit/GStreamer owns media decoding.

---

# 1. Product Goal

AppMageOS Media must replace the ordinary need for applications such as:

* VLC for normal playback
* a basic music player
* an internet-radio application
* a playlist player

for routine use.

It should be:

> simple enough that anybody can use it immediately, but complete enough that a technical user does not immediately need another media player.

It must handle:

```text
local audio
local video

network audio
network video

internet radio

playlists
queues

music library
video history
```

inside one application.

---

# 2. Product Philosophy

Do NOT build:

> Winamp + VLC + Spotify + Plex + Kodi combined.

Build:

> an extremely polished system media player.

The core experience should remain simple:

```text
Play something
Pause it
Seek it
Change track/station
Change volume/output
Choose subtitles/audio
Resume later
```

Advanced capabilities remain accessible without making the default UI complicated.

---

# 3. Primary Architecture

```text
                    AppMageOS
                        │
              org.appmage.Media
                        │
                OsMediaApp
                        │
             MediaWorkspaceController
                        │
         ┌──────────────┼───────────────┐
         │              │               │
         ▼              ▼               ▼
      Library          Radio        Now Playing
         │              │               │
         └──────────────┼───────────────┘
                        ▼
              MediaPlaybackController
                        │
              ┌─────────┴─────────┐
              ▼                   ▼
      AudioMediaBackend     VideoMediaBackend
              │                   │
           <audio>             <video>
              │                   │
              └─────────┬─────────┘
                        ▼
                     WebKit
                        │
                    GStreamer
                        │
                     PipeWire
                        │
                speakers/headsets
```

---

# 4. No Native GStreamer Player Initially

Do NOT build a custom GStreamer playback daemon for the first implementation.

WebKitGTK already uses GStreamer for HTML multimedia.

Therefore:

```text
<audio>
<video>
```

are the correct initial playback surfaces.

AppMageOS still retains complete control over:

* playback
* UI
* queue
* volume
* seeking
* rate
* source selection
* state
* history
* radio
* system integration

through `MediaPlaybackController`.

---

# 5. Critical Abstraction

No normal UI component may directly manipulate:

```javascript
document.querySelector("video").play()
```

or:

```javascript
audio.currentTime = ...
```

The only classes allowed to own HTML media elements are:

```text
AudioMediaBackend
VideoMediaBackend
```

Everything else uses:

```text
MediaPlaybackController
```

---

# 6. Future Escape Hatch

The contract intentionally allows:

```text
HtmlMediaBackend
```

to someday be replaced with:

```text
NativeGStreamerBackend
```

without changing:

* Media UI
* queue
* radio
* playlists
* library
* OS integrations
* agent commands

Do not couple the application architecture to HTML media APIs.

---

# 7. Zero Idle Runtime

When Media is not being used:

```text
no Media window
no Media WebView
no player process
no polling
no radio service
```

Media should therefore consume effectively no Media-specific CPU and RAM while unused.

---

# 8. Launch on Demand

The Media application is instantiated by:

```text
Launcher → Media

Files → double-click song/video

Browser → Open in Media

Media keyboard action where appropriate

radio shortcut

future agent command
```

If Media already exists, reuse the active instance.

---

# 9. Background Audio Lifetime

Audio and radio may continue when the visible Media window is closed.

Flow:

```text
Media window open
      │
 playing audio/radio
      │
 user closes window
      ▼
window hidden/destroyed visually
but Media playback WebView/session remains alive
      │
 panel/media keys continue working
```

When playback finishes and nothing remains queued:

```text
idle grace period
      ↓
Media session terminates
```

Recommended grace:

```text
30–60 seconds
```

---

# 10. Video Close Behaviour

Do not continue decoding hidden video indefinitely.

Default:

```text
close window while video playing
      ↓
stop/pause video session
```

Audio/radio:

```text
continue in background
```

This prevents unnecessary GPU/CPU usage.

A later setting may allow:

```text
Continue video audio in background
```

but it is not required initially.

---

# 11. Hard Componentization Rule

Follow the architecture used by recent AppMageOS applications such as Mail, Chat and AdvancedAIWorkspace.

Do NOT build:

```text
OsMediaApp.js
4000+ lines
```

`OsMediaApp` is only the composition root.

Every logical surface gets its own class/component.

---

# 12. Required package structure

Media follows the shared [application specification](../design/subsystems/web-runtime/app-spec.md).
Only implemented source belongs in its package; do not scaffold every planned
product surface or introduce private agent registries.

```text
apps/media/
  app.json
  package.json
  src/client/
    media-layout.js
    components/
      OsMediaApp.js
      shell/                         actual header/sidebar/content/playback views
      home/ music/ video/ radio/ queue/ playlists/ dialogs/
    MediaWorkspaceController.js
    MediaWorkspaceState.js
    MediaPlaybackController.js
    MediaPlaybackState.js
    MediaQueueController.js
    MediaSourceResolver.js
    MediaSearch.js
    MediaSessionCoordinator.js
    MediaShortcutManager.js
    MediaTrackManager.js
    AudioMediaBackend.js
    VideoMediaBackend.js
  src/server/
    rpc/MediaRpc.js
    services/MediaService.js
    services/media/                   library/database/resource/history/providers
  docs/                              linked canonical Markdown
  tests/                             actual component/backend/search/fixture checks
```

The root declares command/state fields and uses the shared SDK executor. Views
and shortcuts call the same capabilities or real model operations. Passive
state exists before capability subscriptions; media backends start during
operational initialization, not discovery. AudioEngine and asynchronous SQLite
infrastructure remain shared, not copied into Media.
---

# 13. Native AppMageOS UX Rules

Media must behave like a native AppMageOS app.

Never use:

```javascript
alert()
confirm()
prompt()
```

Never use raw browser `<input type=file>` as the application file chooser.

Use:

* existing AppMageOS file chooser
* existing native/shared dialogs
* existing context-menu system
* existing notifications
* existing logger

---

# 14. Logging

No new:

```javascript
console.log()
console.error()
console.warn()
```

in AppMage application code.

Use existing AppMageOS structured logger.

Suggested fields:

```text
component
sessionId
mediaId
operation
sourceType
duration
errorCode
```

Never log:

* authentication data
* arbitrary stream query tokens
* private media titles unnecessarily
* full URLs containing credentials/tokens

---

# 15. Main Application Layout

Desktop layout:

```text
┌───────────────────────────────────────────────────────┐
│ Media                                     Search   ⋮  │
├─────────────┬─────────────────────────────────────────┤
│             │                                         │
│ Home        │                                         │
│ Music       │                CONTENT                  │
│ Videos      │                                         │
│ Radio       │                                         │
│ Playlists   │                                         │
│ Recent      │                                         │
│             │                                         │
├─────────────┴─────────────────────────────────────────┤
│                                                     ▲ │
│ [art] Track / Station      ━━━━━━━●━━━━━━  3:42     │
│       Artist                ♡   ◀  ▶  ▶   🔊   Queue │
└───────────────────────────────────────────────────────┘
```

---

# 16. Persistent Playback Bar

Whenever media is loaded, the bottom playback bar remains visible while browsing other Media sections.

It contains:

```text
artwork/thumbnail

title
subtitle/artist/station

favorite

previous
play/pause
next

progress/time where applicable

volume

queue

expand Now Playing
```

Radio does not show meaningless duration.

---

# 17. Playback Bar Click

Clicking artwork/title expands:

```text
Music → MusicNowPlayingView

Radio → RadioNowPlayingView

Video → VideoPlayerView
```

---

# 18. Media Home

Home should surface useful content immediately.

Suggested:

```text
Continue Watching

Recently Played

Recently Added Music

Favorite Radio Stations

Popular Radio
```

Do not build algorithmic recommendation infrastructure initially.

---

# 19. Music UX

Music has:

```text
Songs

Albums

Artists

Genres

Folders
```

Default Music page should emphasize:

```text
Recently Played
Albums
```

rather than thousands of raw filenames.

---

# 20. Music Now Playing

Large view:

```text
               ┌─────────────────┐
               │                 │
               │  Album artwork  │
               │                 │
               └─────────────────┘

                      Time
                  Pink Floyd
             The Dark Side of...

              ━━━━━●━━━━━━━━

          ◀       ▶/❚❚       ▶

        Shuffle             Repeat

            ♡    Queue    Lyrics
```

On wide screens:

```text
artwork + metadata     queue
```

side-by-side.

---

# 21. Music Metadata

Index where available:

```text
title
artist
album
album artist
genre
track number
disc number
year
duration
artwork
```

Use a lightweight metadata parser service.

Missing metadata falls back to filename.

---

# 22. Video UX

When playing video:

```text
┌──────────────────────────────────────────┐
│                                          │
│                                          │
│                 VIDEO                    │
│                                          │
│                                          │
│   ━━━━━━━━━━━━━●━━━━━━━━━━━━━━━━━━       │
│   ◀◀   ▶/❚❚   ▶▶  35:12 / 1:42:00      │
│                  🔊  Audio CC ⚙  ⛶      │
└──────────────────────────────────────────┘
```

No permanent sidebar while actively watching unless explicitly opened.

---

# 23. Video Controls

Required:

```text
play/pause

seek

skip backward
skip forward

volume

mute

fullscreen

playback rate

audio track

subtitle track

external subtitles

chapters where exposed

fit mode

aspect ratio where practical

screenshot

queue
```

---

# 24. Video Overlay

Controls fade after approximately:

```text
2–3 seconds
```

while playback continues.

Show again when:

```text
mouse moves
keyboard input
touch/input interaction
```

Never hide while focus is inside a menu.

---

# 25. Fullscreen

Fullscreen should be immersive:

```text
video fills content

controls overlay

mouse cursor hides after idle

Esc exits
```

Do not use a separate playback engine.

The same `<video>` element/session continues.

---

# 26. Fullscreen Keyboard Controls

Suggested:

```text
Space         Play/Pause

Left          -5 seconds
Right         +5 seconds

Shift+Left    -30 seconds
Shift+Right   +30 seconds

Up            Volume +
Down          Volume -

M             Mute

F             Fullscreen

S             Subtitle menu

A             Audio menu

[ / ]         Playback speed
```

Do not interfere with global OS shortcuts.

---

# 27. Network Stream UX

Provide:

```text
File
  Open Network Stream...
```

or equivalent command.

Native AppMage dialog:

```text
Open Network Stream

URL:
[ https://................................ ]

[Cancel] [Open]
```

No settings/configuration page is required.

---

# 28. Direct Video/Audio Links Must Work Out of Box

Users should be able to paste:

```text
https://example.com/movie.mp4

https://example.com/audio.mp3

https://example.com/live/index.m3u8
```

and press Open.

No:

```text
install codec
configure backend
choose GStreamer
install extension
```

steps.

---

# 29. What “Network URL” Means

0.2 guarantees **direct media/stream URLs**.

It does NOT promise extraction from arbitrary webpage URLs such as:

```text
youtube.com/watch...
streaming-service webpage
social-media post
```

Those are webpages and belong in Browser unless a legitimate provider API/handler is later added.

Do not bundle brittle `yt-dlp`-style website extraction into core Media.

---

# 30. Network Source Resolver

Create:

```text
MediaSourceResolver
```

Input:

```text
local resource

direct URL

radio station

playlist entry
```

Output:

```text
PlayableMediaSource
```

Example:

```json
{
  "kind": "video",
  "sourceType": "network",
  "uri": "...",
  "mimeType": "video/mp4",
  "adaptiveType": null
}
```

---

# 31. Source Resolution Order

For URLs:

```text
1. URL extension/signature hint

2. known Radio Browser metadata if applicable

3. HTTP content-type probe where safe

4. media element capability detection

5. adaptive-stream strategy
```

Do not require a successful HEAD request because many stream servers reject HEAD.

---

# 32. Adaptive Streaming

Target:

```text
HLS .m3u8

DASH .mpd
```

WebKitGTK's multimedia stack supports MediaSource processing through GStreamer.

For AppMage Media, first attempt current WebKit/GStreamer-native playback.

If HLS native playback requires the WebKit GStreamer HLS switch in the current 2.52 build, configure it **for the Media application automatically**, not via user configuration.

If direct DASH/HLS behaviour is insufficient:

bundle a small MSE adapter such as:

```text
HLS adapter
DASH adapter
```

behind `MediaSourceResolver`.

Users must never need to know which mechanism is selected.

---

# 33. Adaptive Stream Acceptance Gate

Before declaring Media complete, test actual current AppMageOS WebKit 2.52.6 with:

```text
HLS VOD

HLS live

HLS multiple bitrates

HLS multiple audio tracks

DASH VOD

DASH live where practical
```

Fallback adapters are only added where native playback actually fails.

---

# 34. Playlist URL Support

Target network/local playlist formats:

```text
M3U
M3U8

PLS

XSPF

ASX where simple/safe
```

Playlist parsing belongs in:

```text
MediaPlaylistService
```

not inside the player view.

---

# 35. Local File Playback

Do not expose arbitrary filesystem paths directly to WebKit.

Files integration gives Media an approved resource handle.

Backend exposes that resource through a controlled local media endpoint.

Example:

```text
http://localhost:7070/media/resource/<opaque-token>
```

or existing AppMage equivalent.

---

# 36. Local Media Endpoint Requirements

Must support:

```text
HTTP Range requests

Content-Length

Content-Type

ETag/revision

206 Partial Content
```

Range support is essential for:

```text
seeking

large video files

resume

efficient playback
```

Do not load whole movies into RAM.

---

# 37. Codec/Container Support

AppMageOS must ship the playback plugins required for ordinary use.

Baseline target includes:

### Audio

```text
MP3
AAC / M4A
FLAC
WAV
Ogg Vorbis
Opus
WebM audio
```

### Video

```text
MP4 / H.264

WebM / VP8 / VP9

AV1 where hardware/software supports

MKV

MOV

common MPEG containers

common AVI files
```

Additional codec/container support depends on installed GStreamer/libav capability.

---

# 38. AppMageOS Codec Image

The OS build—not the user—owns codec setup.

Verify inclusion of the appropriate:

```text
gstreamer

gst-plugins-base
gst-plugins-good
gst-plugins-bad

gst-libav

gst-plugin-pipewire

gst-plugin-va
```

and, if AppMageOS distribution policy permits:

```text
gst-plugins-ugly
```

The final inclusion decision for potentially patent-sensitive codecs/plugins should follow distribution policy, but no supported format should require post-install configuration.

---

# 39. Hardware Acceleration

Do not implement a Media-specific hardware decoder.

WebKit/GStreamer handles video decode/compositing.

AppMageOS should ensure appropriate:

```text
VA-API / platform acceleration
```

plugins/drivers are available where the hardware supports them.

Playback must fall back gracefully to software decode.

---

# 40. Internet Radio

Radio is a first-class section, not merely an “Open URL” box.

Use:

> Radio Browser

as the initial discovery provider.

It requires no API key.

---

# 41. Radio Architecture

```text
Radio UI
   │
   ▼
RadioDirectoryService
   │
   ▼
RadioBrowserProvider
   │
   ▼
Radio Browser API
   │
 station
   │
   ▼
MediaPlaybackController
   │
 <audio>
```

Radio Browser does not own playback.

---

# 42. Radio Provider Boundary

Use:

```text
RadioDirectoryProvider
```

interface.

This keeps future providers possible.

Example methods:

```text
search()

getPopular()

getTrending()

getByCountry()

getByLanguage()

getByTag()

resolveStation()

recordPlay()
```

---

# 43. Radio Browser Mirror Discovery

Do NOT hardcode one Radio Browser server.

Provider should:

```text
resolve available API mirrors

randomize them

use first healthy mirror

retry another mirror on failure

cache healthy mirror selection
```

Use stable `stationuuid`.

Do not use obsolete server-specific IDs.

---

# 44. Radio API Behaviour

Send an appropriate User-Agent such as:

```text
AppMageOS-Media/<version>
```

When a station starts playing, invoke Radio Browser's station-click endpoint as requested by its API.

This helps their popularity database remain useful.

---

# 45. Radio Station URL

Prefer:

```text
url_resolved
```

from Radio Browser.

This field already resolves many:

```text
redirects
M3U
PLS
ASX
```

indirections.

That dramatically improves out-of-box browser playback.

---

# 46. Station Filtering

Default searches should prefer:

```text
lastcheckok = true

hidebroken = true
```

and prioritize a mixture of:

```text
click trend
votes
quality
```

Do not present hundreds of known-broken stations.

---

# 47. Radio First Launch

No onboarding/configuration.

Opening Radio immediately shows:

```text
Popular

Trending

Your Region

Languages

Genres
```

“Your Region” uses the system's configured locale/country, not mandatory geolocation permission.

---

# 48. Radio Home

Example:

```text
Radio

Popular   Favorites   Local   Countries   Genres

Popular Now
────────────────────────────────────────
[station] [station] [station] [station]

Your Region
────────────────────────────────────────
[station] [station] [station]

Browse Genres
News · Talk · Rock · Classical · Jazz...
```

---

# 49. Radio Station Card

Card:

```text
station image/logo

station name

country

genre/tags

codec / bitrate optionally

play button

favorite
```

Do not overcrowd cards with technical fields.

---

# 50. Radio Now Playing

```text
              [station artwork]

               Radio Paradise

                    Live

            station / track title
             when discoverable

          ◀ Station   ❚❚   Station ▶

             ★ Favorite

          [Station Website] [...]
```

---

# 51. Radio Channel Switching

This is a signature interaction.

When the user enters:

```text
Tamil stations
```

the resulting station list becomes the active:

```text
RadioChannelContext
```

Then:

```text
Previous Station
Next Station
```

moves through **that same station set**.

Likewise:

```text
Favorites
Rock
News
India
BBC search results
```

become channel contexts.

---

# 52. Channel Switching Failure Handling

If Next Station fails to start:

```text
try station
    ↓
short connection timeout
    ↓
failure
    ↓
mark locally unhealthy
    ↓
optionally skip to next
```

Do not leave the player spinning forever.

Recommended connection failure threshold:

```text
~8–12 seconds
```

with clear state.

---

# 53. Radio Favorites

Favorite stores:

```text
station UUID

last-known station name

last-known resolved URL

favicon

country/language/tags
```

If Radio Browser API is unavailable temporarily, favorites should still appear.

Try last-known URL if appropriate.

---

# 54. Manual Radio Station

Allow:

```text
Radio
  Add Station
```

Native dialog:

```text
Station name
Stream URL
```

No configuration file editing.

Manual stations live alongside favorites.

---

# 55. Radio Metadata

Where Icecast/Shoutcast metadata is available, eventually expose:

```text
station name

genre

current StreamTitle
```

Implement this through an isolated:

```text
RadioMetadataService
```

Never make playback depend on metadata extraction.

Playback is more important than displaying song title.

---

# 56. Radio Recording

Do NOT implement radio-stream recording initially.

This avoids unnecessary:

* storage complexity
* rights issues
* scheduling complexity

Media is initially a player/tuner.

---

# 57. Music Library Locations

Without configuration, automatically consider standard user locations:

```text
XDG Music directory
```

Videos:

```text
XDG Videos directory
```

Do not crawl the entire home directory.

---

# 58. Additional Media Folders

Settings/action:

```text
Add Music Folder
Add Video Folder
```

uses the existing AppMageOS file/folder chooser.

Users do not type paths.

---

# 59. Media Library Service

Backend:

```text
MediaLibraryService
```

owns:

```text
indexing

metadata

library folders

filesystem changes

search

recently added
```

The UI never crawls directories itself.

---

# 60. Library Indexing

Initial indexing happens asynchronously.

Media remains usable while scanning.

Normal scan should not appear in Global Task Runner unless significant.

Large scan may appear as:

```text
Indexing media
4,280 / 11,325 items
```

---

# 61. File Watching

Where practical, use filesystem watching for indexed local directories.

Do not constantly rescan the entire Music library every few minutes.

Remote/mounted resources can use scheduled/on-open reconciliation instead.

---

# 62. Video Library

Keep it intentionally simple.

Views:

```text
Recent

Continue Watching

Folders
```

Optionally later:

```text
Movies
Shows
```

only if metadata detection becomes reliable.

Do NOT turn 0.2 Media into a Plex clone.

---

# 63. Resume Playback

For local/network VOD:

store:

```text
last position
duration
last played
```

When reopening significant partially watched media:

```text
Resume from 38:21?

Resume
Start Over
```

Use native/shared AppMage dialog or an unobtrusive inline choice.

---

# 64. Resume Rules

Do not create resume points for:

```text
very short audio

radio

live streams
```

For video/audio with duration:

clear resume when near completion.

Example threshold:

```text
> 95%
```

or final few minutes.

---

# 65. Queue

One canonical queue handles:

```text
songs

videos

network media

radio stations
```

but semantics can adapt by type.

---

# 66. Queue Behaviour

Required:

```text
Play Now

Play Next

Add to Queue

Remove

Reorder

Clear
```

Drag reorder should work.

---

# 67. Queue Persistence

Queue state survives:

```text
window hide

WebView reload where possible

OS reboot
```

unless user explicitly clears it.

Persist resource references, not entire media files.

---

# 68. Playlists

User playlists are local AppMageOS state.

Required:

```text
create

rename

delete

add items

remove

reorder
```

Support eventual import/export of:

```text
M3U
M3U8
PLS
XSPF
```

where useful.

---

# 69. Shuffle

Shuffle should create a deterministic session order.

Do NOT select a completely random item every time Next is pressed because that produces duplicates.

Generate/shuffle an ordered play sequence.

---

# 70. Repeat

Modes:

```text
Off

Repeat Queue

Repeat One
```

Radio generally uses channel navigation rather than repeat-one semantics.

---

# 71. Search

Global search within Media:

```text
songs

albums

artists

video filenames

playlists

radio stations
```

Radio results may query online after local results.

Do not block local search on network access.

---

# 72. Mini Player

Compact mode:

```text
┌──────────────────────────────────────┐
│ [art] Time — Pink Floyd             │
│       ◀    ❚❚    ▶    🔊     ↑     │
└──────────────────────────────────────┘
```

The same playback session continues.

Do not instantiate a second media element.

---

# 73. Window Resize Behaviour

Large:

```text
sidebar + content + optional queue
```

Medium:

```text
sidebar + content
```

Small:

```text
compact navigation + content
```

Mini-player:

```text
controls only
```

---

# 74. Picture-in-Picture

Not required for initial completion.

Future AppMageOS-native PiP should use:

```text
same playback session
```

rather than independent duplicated playback.

---

# 75. Media Session API

`MediaSessionCoordinator` should use:

```javascript
navigator.mediaSession
```

when available.

Populate:

```text
title
artist
album
artwork
```

and action handlers:

```text
play

pause

previoustrack

nexttrack

seekbackward

seekforward

seekto

stop
```

---

# 76. MPRIS

WebKitGTK has Linux MediaSession/MPRIS support.

Smoke-test it on the exact AppMageOS WebKit build.

If reliable:

use it for:

```text
hardware media keys

external Linux media controllers

system controls
```

Do not unnecessarily reimplement MPRIS if WebKit is already doing it correctly.

---

# 77. AppMage Internal Media State

MPRIS does NOT become our internal architecture.

AppMage components use:

```text
MediaPlaybackService / MediaRpc
```

for canonical state.

MPRIS is an external system integration surface.

---

# 78. Panel Integration

When media is active, panel can expose:

```text
♪ Time — Pink Floyd

◀  ❚❚  ▶
```

or station/video title.

The panel component must query/subscribe to canonical Media state.

No duplicated playback state.

---

# 79. Dynamic Panel Behaviour

Do not permanently consume panel space when Media is unused.

Applet appears or becomes active when:

```text
media session exists
```

and disappears/collapses when playback fully terminates.

---

# 80. Desktop Now Playing Widget

Optional built-in widget:

```text
[artwork]

Track title
Artist

━━━━●━━━━

◀  ❚❚  ▶
```

or radio equivalent.

Widget stores configuration only.

It never owns playback.

---

# 81. Media Keyboard Keys

Hardware:

```text
Play/Pause

Previous

Next

Stop
```

must control whatever plays: a video in a Browser tab, the Media app, or another player.

A key goes to `MediaPlaybackService`, the one place that also answers the Assistant. It acts on the
player that plays, or on the last one that did. Sound that goes on after the Media app was closed can be
paused, stopped and moved, but not skipped: it has no list. The buttons of the panel and of Quick
Settings show the Media app's player and always act on that one.

Preferred path:

```text
MediaSession → MPRIS
```

with AppMage shell fallback if needed.

---

# 82. Audio Device Selection

Media itself must not invent a second Bluetooth device manager.

Output selector uses existing AppMageOS:

```text
Audio Routing / Quick Settings service
```

Display:

```text
Laptop Speakers

Bluetooth Headset

HDMI
```

Changing device changes system PipeWire routing.

---

# 83. Media Volume

Distinguish:

```text
media volume
```

from:

```text
system output volume
```

Playback controls usually adjust media-element volume.

Quick Settings/system volume remains OS-level.

---

# 84. Bluetooth

Bluetooth output appears automatically through existing PipeWire/WirePlumber routing.

Media should not directly manage pairing.

Pairing remains:

```text
Settings / Quick Settings
```

---

# 85. Screen Inhibition

While visible video is actively playing:

```text
prevent display blanking

prevent automatic suspend
```

through existing AppMageOS inhibition API.

Audio/radio:

```text
do NOT prevent display blanking
```

and should continue when screen turns off.

---

# 86. Video Pause and Inhibition

When video is paused:

release unnecessary display/suspend inhibitor after suitable delay.

Do not keep a laptop awake for hours because a movie was paused.

---

# 87. Audio Focus for Upcoming VoIP

Media must be designed for interruptions.

Expose:

```text
MediaPlaybackController.interrupt(reason)

MediaPlaybackController.resumeAfterInterruption(reason)
```

Reason example:

```text
incoming-call
```

---

# 88. VoIP Interaction

Future Phone/VoIP flow:

```text
Media playing
      ↓
incoming call
      ↓
AudioFocusService
      ↓
Media pauses or ducks
      ↓
call ends
      ↓
Media resumes if it had been playing before interruption
```

Do not implement VoIP logic inside Media.

---

# 89. Calls Must Not Restart User-Paused Media

Track interruption state:

```text
wasPlayingBeforeInterruption
```

If Media was already paused before the call:

do not automatically resume afterward.

---

# 90. Browser Integration

Browser context menu for actual media links can eventually expose:

```text
Open in Media
```

Browser passes URL to Media.

Media decides whether it is playable.

---

# 91. Files Integration

Supported audio/video file double-click:

```text
Files
   ↓
org.appmage.Media
   ↓
Play Now
```

Context menu:

```text
Play

Play Next

Add to Queue
```

---

# 92. File Associations

Register proven audio/video MIME types only after acceptance testing.

Do not claim every possible multimedia type blindly.

Common target associations include:

```text
audio/mpeg

audio/mp4

audio/flac

audio/ogg

audio/wav

video/mp4

video/webm

video/x-matroska

common MPEG formats

playlist MIME types
```

---

# 93. Local Resource Security

Web frontend does not receive arbitrary path read capability.

All local media comes from approved:

```text
Files launch context

file chooser

library resource
```

via opaque resource handles.

---

# 94. Network URL Security

Normal accepted schemes:

```text
https

http
```

Reject by default:

```text
javascript

data

file

shell/custom executable schemes
```

Internal blob/resource URLs are created only by AppMage code.

---

# 95. Manual LAN Streams

Explicitly user-entered HTTP URLs may point to:

```text
NAS

local server

LAN camera/media server
```

These may be allowed because the user explicitly requested them.

---

# 96. Radio Directory SSRF Protection

Radio Browser station records are untrusted third-party data.

Do not let backend metadata resolvers automatically probe:

```text
localhost

loopback

link-local

private administrative services
```

from a malicious station URL.

Public radio station URLs should resolve to public network destinations.

---

# 97. User-Entered URL Distinction

Differentiate:

```text
trusted explicit user URL
```

from:

```text
untrusted directory-provided URL
```

when applying local-network restrictions.

This preserves LAN playback without letting a public station directory become an SSRF vector.

---

# 98. Remote Artwork

Station artwork/favicons are untrusted.

Use:

```text
safe image loading

no referrer where possible

reasonable size limits

fallback icon
```

Do not allow SVG/script content to become trusted UI.

---

# 99. Internet Dependency Failure

Radio Browser outage must not break Media.

If directory unavailable:

```text
Internet Radio is temporarily unavailable.

Favorites and manual stations remain accessible.
```

Local music/video continues normally.

---

# 100. Station Playback vs Directory Availability

Once a station URL is known:

Radio Browser API does not need to remain available for the stream to continue.

Directory and playback are independent.

---

# 101. Media Database

Suggested:

```text
~/.local/share/appmage/media/media.db
```

SQLite WAL.

---

# 102. Library Items

Conceptual:

```text
media_items
-----------

id UUID

resource_id

kind
    audio
    video

title
artist
album
genre

duration

track_number
disc_number
year

artwork_blob_id

added_at
updated_at
last_seen_at
```

---

# 103. Playback History

```text
play_history
------------

media_id / source reference

source_kind

played_at

position

duration

completed
```

Do not continuously write playback position every animation frame.

Checkpoint periodically.

---

# 104. Resume Points

Write approximately:

```text
every 10–30 seconds
```

and on:

```text
pause

source switch

window close

shutdown
```

Avoid excessive disk writes.

---

# 105. Radio Favorites

```text
radio_favorites
---------------

station_uuid

name

url

favicon

country_code

language

tags

codec

bitrate

created_at

last_resolved_at
```

---

# 106. Playlists

```text
playlists
---------

id

name

created_at
updated_at
```

and:

```text
playlist_items
--------------

playlist_id

position

source_type

source_reference
```

---

# 107. Queue State

Queue can be persisted separately:

```text
queue_items

queue_position

shuffle_state

repeat_mode
```

but runtime playback state remains in memory.

---

# 108. Radio Directory Cache

Cache:

```text
countries
languages
tags
recent searches
station summaries
```

with sensible TTL.

Do not mirror the entire Radio Browser database.

---

# 109. Startup Performance

Launching Media with no source should load:

```text
Media shell
local DB
recent items
```

Do not initialize:

```text
video decoding

radio network calls

large library scan
```

synchronously before first paint.

---

# 110. Radio Lazy Loading

Radio Browser requests begin only when:

```text
Radio surface opened
```

or the Home view actually needs radio content.

No idle network polling.

---

# 111. Playback Event Efficiency

Do not propagate HTML `timeupdate` events through the whole application at high frequency.

`MediaPlaybackController` owns them.

UI progress updates should be coalesced to a practical refresh rate.

Example:

```text
4–10 UI updates/sec
```

is plenty for progress bars.

---

# 112. No Full UI Rerenders

Example:

```text
currentTime changes
```

updates:

```text
SeekBar
TimeDisplay
```

only.

It must not rerender:

```text
sidebar
library
queue
radio grid
```

---

# 113. Playback States

Canonical states:

```text
idle

resolving

loading

buffering

playing

paused

ended

error
```

UI derives behaviour from this state.

---

# 114. Buffering UX

Video/audio:

```text
small centered spinner
```

after meaningful buffering delay.

Do not flash spinner during normal sub-second buffering.

Radio:

```text
Connecting…
```

then:

```text
Live
```

---

# 115. Playback Errors

Useful errors:

```text
Stream unavailable

Unsupported media format

Network connection lost

File no longer exists

Media could not be decoded
```

Do not expose raw GStreamer/WebKit errors as primary UI text.

Detailed error goes to AppMage logger.

---

# 116. Radio Retry

Radio may automatically retry:

```text
same station once
```

after a short transient failure.

Then expose:

```text
Retry
Next Station
```

Do not endlessly reconnect.

---

# 117. Video Network Recovery

For resumable HTTP VOD:

network recovery should retain current position where WebKit allows.

For live streams:

reconnect near live edge.

Do not pretend exact seek continuity for live sources.

---

# 118. Accessibility

Required:

```text
keyboard accessible controls

screen-reader labels

visible focus

high-contrast-compatible buttons

non-color-only playback states

accessible sliders
```

All icon-only buttons require accessible names/tooltips.

---

# 119. Themes

Use existing AppMage theme tokens.

Media should adapt to:

```text
light
dark
app-specific theme
```

without defining a parallel theme system.

---

# 120. Artwork Background

Optional tasteful Now Playing effect:

```text
album artwork
    ↓
blurred/dimmed background treatment
```

Do not implement arbitrary skins.

Respect reduced-motion/accessibility settings.

---

# 121. Visualizer

Not required for initial completion.

Future optional:

```text
waveform

spectrum

ambient visualization
```

must never become necessary for ordinary playback.

---

# 122. Notifications

Do not notify on every normal song unless user enables it.

Useful notifications:

```text
stream failed

device disappeared

long background playlist completed
```

Radio/track changes should primarily surface through panel/MediaSession.

---

# 123. Lock Screen

If AppMage lock screen supports media controls:

display:

```text
artwork

title

artist/station

previous

play/pause

next
```

using canonical Media session state.

Respect privacy settings where appropriate.

---

# 124. Agent-Ready Architecture

Even before the dedicated agent-control pass, expose a clean service contract.

Suggested future operations:

```text
media.status

media.play

media.pause

media.stop

media.next

media.previous

media.seek

media.volume

media.playResource

media.playUrl

media.queue

media.radio.search

media.radio.play

media.radio.nextStation

media.radio.favorite
```

---

# 125. `os-cfg` Future Surface

Eventually:

```text
os-cfg media status

os-cfg media play
os-cfg media pause
os-cfg media next

os-cfg media open <resource>

os-cfg media url <url>

os-cfg media radio search "Tamil news"

os-cfg media radio play <station-id>

os-cfg media output <device>
```

Do not implement a separate agent playback engine.

Agents operate the same Media service humans use.

---

# 126. Media RPC

The current app-owned MediaRpc delegates library, resource, playlist, radio and
history operations to MediaService. Playback belongs to shared AudioEngineRpc
(audio), or the exact live Media component contract (WebKit video and queue/UI).
Discover real method schemas through generated RPC contracts and runtime Zod
validation; do not assume the proposed names below exist.

Unimplemented product-design candidates, not the current RPC contract:

```text
MediaRpc.getState

MediaRpc.play
MediaRpc.pause
MediaRpc.stop

MediaRpc.seek

MediaRpc.next
MediaRpc.previous

MediaRpc.setVolume

MediaRpc.openResource
MediaRpc.openUrl

MediaRpc.getQueue
MediaRpc.addToQueue
MediaRpc.removeFromQueue
MediaRpc.moveQueueItem
MediaRpc.clearQueue

MediaRpc.getRecent

MediaRpc.getLibrary

MediaRpc.searchLibrary

MediaRpc.getRadioHome
MediaRpc.searchRadio
MediaRpc.getRadioStations

MediaRpc.favoriteRadio
MediaRpc.unfavoriteRadio

MediaRpc.getAudioOutputs
MediaRpc.setAudioOutput
```

Actual separation should follow AppMage's existing service/RPC patterns.

---

# 127. Backend Services

Recommended:

```text
services/media/

    MediaService.js

    MediaLibraryService.js

    MediaResourceService.js

    MediaPlaylistService.js

    MediaHistoryService.js

    MediaMetadataService.js

    MediaThumbnailService.js

    RadioDirectoryService.js

    RadioMetadataService.js

    providers/
        RadioBrowserProvider.js
```

No giant `MediaRpc`.

---

# 128. MediaRpc Rule

RPC owns:

```text
validation

authorization

delegation

response shaping
```

It does NOT:

```text
parse playlists

index directories

call Radio Browser directly

extract metadata

generate thumbnails
```

Those belong to services.

---

# 129. Native File Chooser

Use AppMageOS's existing file chooser for:

```text
Open Media

Add Music Folder

Add Video Folder

Open Playlist

Load Subtitle

Save Playlist

Choose Artwork
```

Never raw browser picker.

---

# 130. External Subtitle UX

Video menu:

```text
Subtitles

Off

English
Tamil
...

Load Subtitle...
```

`Load Subtitle...` uses AppMage file chooser.

Common external subtitle formats:

```text
WebVTT

SRT through safe conversion to VTT if necessary
```

Potential future:

```text
ASS/SSA
```

if compatible rendering is available.

---

# 131. Subtitle Styling

Basic user controls:

```text
size

background/outline

position where practical
```

Do not expose 30 obscure settings initially.

---

# 132. Audio Tracks

If WebKit exposes embedded audio tracks:

```text
Audio

English
Tamil
Director Commentary
```

Use standard media-track APIs.

This must receive an AppMageOS smoke test using actual MKV/MP4 files containing multiple audio streams.

If WebKit's custom-control access proves inadequate, this specific requirement becomes one of the legitimate triggers for evaluating the native GStreamer backend later.

---

# 133. Track Capability Gate

Before claiming advanced video support, test:

```text
embedded subtitles

external subtitles

multiple audio tracks

multiple video tracks where relevant
```

on the exact AppMageOS WebKit build.

The UI must only expose capabilities actually available.

---

# 134. Open Network Stream From Clipboard

`Open Network Stream` may prefill a valid HTTP/HTTPS media URL currently in the clipboard.

Do not automatically start clipboard URLs.

User explicitly presses Open.

---

# 135. Command-Line Launch

Runner should support:

```text
appmage-media /path/to/file

appmage-media https://example.com/movie.mp4
```

after validating context.

Existing Media instance should receive the request.

---

# 136. Single Playback Session

Only one canonical active playback session per user by default.

Opening another item:

```text
double click
```

means:

```text
Play Now
```

and replaces current source.

Context menu can explicitly:

```text
Add to Queue
```

---

# 137. Multiple Media Windows

Not required.

One Media workspace + one playback session is simpler and better for:

```text
media keys

MPRIS

panel

VoIP interruption

queue
```

A future detachable video/PiP window may still use the same session.

---

# 138. Privacy

Media does not upload:

```text
listening history

local library names

video history

radio favorites
```

to AppMage.

Radio Browser receives ordinary station search/API requests required for its functionality.

---

# 139. Radio Content Legal Boundary

AppMageOS provides a tuner/player for publicly reachable station streams.

AppMage does not:

```text
rebroadcast

mirror

bundle recordings

resell broadcasts
```

Radio Browser is a directory provider, not the broadcaster.

---

# 140. No Bundled IPTV Catalog

Do NOT bundle random IPTV lists.

They create:

```text
copyright concerns
dead-link maintenance
quality problems
```

Users may open legitimate direct video streams/playlists themselves.

Radio Browser is the only initial built-in public stream directory.

---

# 141. Direct URL Support Acceptance Matrix

Required testing:

### Progressive video

```text
HTTP MP4
HTTPS MP4
WebM
large seekable MP4
```

### Audio

```text
MP3 URL
AAC URL
FLAC URL
Ogg/Opus URL
```

### Radio

```text
Icecast MP3
Icecast AAC
Shoutcast
HLS radio
Radio Browser url_resolved
```

### Adaptive

```text
HLS VOD
HLS live
DASH VOD
```

No-user-configuration requirement passes only when these work directly after OS installation.

---

# 142. Local File Acceptance Matrix

Test:

```text
MP3

M4A/AAC

FLAC

WAV

Ogg/Vorbis

Opus

MP4/H.264/AAC

WebM/VP9/Opus

MKV

MOV

AV1 sample

multichannel audio sample

multiple audio-track video

embedded subtitle video
```

---

# 143. Hardware Decode Test

On supported physical hardware verify:

```text
1080p H.264

4K H.264 where hardware permits

VP9

AV1 where hardware permits
```

Record:

```text
CPU

dropped frames

decode path
```

Do not block 0.2 on unsupported ancient hardware.

---

# 144. Radio Acceptance

Verify:

```text
Radio page opens without configuration

popular stations populate

country works

language works

genre works

search works

favorite works

next station works

previous station works

broken station fails gracefully

mirror failover works

directory outage does not break favorites
```

---

# 145. Lifecycle Acceptance

Test:

```text
open song

close visible Media window

song keeps playing

panel control works

reopen Media

same session appears
```

Then:

```text
stop

queue empty

wait grace period

Media process terminates
```

---

# 146. Video Lifecycle Acceptance

Test:

```text
play video

fullscreen

seek

subtitle

exit fullscreen

close app
```

Ensure hidden video decoder does not continue wasting resources after normal close policy.

---

# 147. Recovery Acceptance

Persist:

```text
queue

playlists

favorites

recent

video resume position
```

Crash/restart must not corrupt the Media database.

Playback itself does not need to magically continue through an OS crash.

---

# 148. Network Failure Acceptance

Test:

```text
radio while network disappears

HLS live disconnect

network video disconnect

network returns
```

Expected:

```text
clear state
bounded retry
no hung UI
```

---

# 149. Output Device Acceptance

While playing:

```text
Laptop Speakers
   ↓
Bluetooth headset
   ↓
HDMI
```

must switch through existing AppMage/PipeWire infrastructure without restarting playback if the OS stack permits.

---

# 150. Accessibility Acceptance

Verify player is fully operable with:

```text
keyboard only

screen reader/focus labels

large text

reduced motion
```

---

# 151. Performance Goals

Media app opening should feel immediate.

Audio playback start:

```text
no unnecessary heavy UI initialization
```

Video:

```text
no canvas frame copies
```

Radio:

```text
directory calls lazy
```

Library:

```text
indexing background
```

---

# 152. Initial Implementation Sequence

## Phase 1 — Shell

Build:

```text
OsMediaApp

MediaWorkspaceController

Media sidebar

Playback bar

command registry
```

No big playback features yet.

---

## Phase 2 — Playback Core

Build:

```text
MediaPlaybackController

AudioMediaBackend

VideoMediaBackend

queue
```

Prove:

```text
local MP3
local MP4
```

---

## Phase 3 — Codec/URL Compatibility

Ensure OS image codec packages.

Prove direct:

```text
MP3 URL

MP4 URL

WebM

HLS
```

before library work.

---

## Phase 4 — Files Integration

Implement:

```text
resource handles

Range streaming

double-click file

open picker

queue actions
```

---

## Phase 5 — Radio

Implement:

```text
RadioBrowserProvider

mirror discovery

popular

country

language

genre

search

favorites

channel switching
```

Radio should then already be useful without configuration.

---

## Phase 6 — Music

Implement:

```text
library scanning

metadata

album/artist views

music Now Playing

playlists
```

---

## Phase 7 — Video Polish

Implement:

```text
custom controls

fullscreen

subtitle UI

audio track UI

resume

chapters

playback speed
```

---

## Phase 8 — OS Integration

Connect:

```text
MediaSession

MPRIS

media keys

panel

lock screen if available

audio output

display inhibition

notifications
```

---

## Phase 9 — Background Lifecycle

Implement:

```text
audio/radio window close → background

idle shutdown

window restore
```

---

## Phase 10 — Compatibility Pass

Run full:

```text
local format suite

network URL suite

radio suite

hardware decode suite

lifecycle suite
```

---

# 153. Explicit Anti-Patterns

Implementations MUST NOT:

### ❌ Build native GStreamer video rendering first

HTML media is the validated first architecture.

### ❌ Render decoded video into JavaScript canvas

Never.

### ❌ Create one giant `OsMediaApp`

Componentize everything.

### ❌ Use native browser media controls as final UX

Use custom AppMage controls.

### ❌ Use `alert()` / `confirm()` / `prompt()`

Use AppMage dialogs.

### ❌ Use raw `<input type=file>`

Use AppMage file chooser.

### ❌ Use `console.log`

Use AppMage logger.

### ❌ Require users to install codecs

Required playback capability ships with OS.

### ❌ Require an API key for Radio

Radio works immediately.

### ❌ Hard-code one Radio Browser mirror

Implement failover.

### ❌ Assume every Radio Browser URL works

Use health state + bounded connection handling.

### ❌ Bundle questionable IPTV catalogs

Do not.

### ❌ Crawl the entire home directory

Index approved media locations only.

### ❌ Keep hidden video decoding forever

Stop/pause according to lifecycle rules.

### ❌ Build another Bluetooth/audio-device system

Reuse AppMageOS audio routing.

### ❌ Couple Media directly to future VoIP

Use interruption/audio-focus contract.

### ❌ Couple agents to DOM controls

Agents operate Media service/controller.

---

# 154. Definition of Done

Media is ready when a new AppMageOS installation can, **without installing or configuring anything**, do all of the following:

### Audio

```text
double-click common music file

play/pause

seek

volume

next/previous

queue

playlist

background playback
```

### Video

```text
double-click common video

smooth playback

seek

fullscreen

subtitle support

audio tracks where WebKit exposes them

resume position

network direct URL
```

### Radio

```text
open Radio

stations immediately appear

search station

browse country/language/genre

play station

favorite station

switch previous/next stations like channels

manually add stream URL
```

### Network

```text
paste direct audio/video/HLS URL

press Open

play
```

No codec wizard.

No API key.

No backend selection.

No terminal commands.

### OS

```text
media keys work

panel controls playback

audio output follows AppMageOS routing

video inhibits screen sleep

radio/music continue with screen off

background audio survives closing visible window
```

---

# 155. Final Product Principle

The user should never think:

> “Which playback engine does AppMageOS use?”

They should think:

> “I opened the file and it played.”

Radio should feel equally simple:

> “I opened Radio and stations were already there.”

The architecture underneath may be:

```text
HTML Media
   ↓
WebKit
   ↓
GStreamer
   ↓
PipeWire
```

but that remains completely invisible.

**AppMageOS Media owns the experience; the operating system provides the capability.**
