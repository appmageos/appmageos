---
title: Media usage and safety
description: Loaded search results, queue revisions, playback evidence and privacy.
guide: user
version: 0.2.0
last_updated: 2026-12-15
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/media/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and safety

Inspect loaded content before selecting a radio station, library item or playlist.
Search works in music/video/radio/playlist views; dispatch is not loaded-result
proof. Playlist IDs are persistent; queue positions are valid only at the observed
revision. Reread after stale-revision refusal; never silently replay a mutation.

The title bar holds the sidebar toggle, the library search (in the centre; it is
disabled in views with nothing to search), an Add menu (Open URL, Add Radio, New
Playlist) and Scan Library. Each is the same workspace command an agent runs.

Use an authorized explicit path/URI for unattended playback. Interactive file
picker/network-dialog dispatch does not prove playback. URLs may contain private
tokens; libraries/history are user data. Do not publish them or replace the user's
active queue as a test fixture.

Volume verification reports app state, not audible quality. Audio analysis and
subtitles depend on the active backend. A visible button does not establish
support. Missing verifiers are unsupported, never a pass.

Picture-in-picture (`playback.pip.toggle`, the PiP buttons) is the OS mini
window: Media shrinks to 480×300, stays on top on every workspace and keeps
playing; a video fills the window, music shows only the playback bar. Expand
puts the window and view back. Its verifier checks the window mode changed.
Stop/seek behavior differs for live sources.

## Watching a video

- **V1.** While a video is shown, its own overlay is the only set of controls:
  title and close at the top; seek bar, play/pause, back/forward 10 s, mute,
  volume, time, mini window and fullscreen at the bottom. The footer playback
  bar is hidden and comes back for music and radio.
- **V2.** While the video plays, the controls and the pointer hide after
  2.5 s without activity. Moving the pointer, touching, a key press or keyboard
  focus on a control shows them. They stay while paused, while the pointer is
  over them and while a control has focus. WebKit's own video controls never
  show.
- **V3.** Fullscreen is real window fullscreen: the player (video and its
  controls) fills the screen. The fullscreen button, a double click on the
  picture, `F` and the View menu toggle it; `Escape` leaves it. A single click
  on the picture plays or pauses.
- **V4.** `workspace.fullscreen.set` is the one fullscreen command, and it
  needs a video. Its check reads the document's real fullscreen state, so a
  refused request fails instead of reporting success. WebKit grants fullscreen
  only right after a click or key press in the window, so a call from an agent
  or script without one fails with `USER_ACTIVATION_REQUIRED`; the window
  command (`DesktopWindowRpc` `fullscreen`) is the agent's way to fill the
  screen with the whole window. Leaving fullscreen in
  any other way (Escape, the compositor) updates the reported `fullscreen`
  state.

## Seek, speed and pause

Music and radio play in the OS audio engine, so they keep playing when Media
closes. The engine acknowledges every seek, speed change, pause and resume from
the decoder itself.

- **P1.** The position, duration and speed that Media and the Assistant report
  are the decoder's own values, not what was requested.
- **P2.** Speed (0.5× to 2×) is applied before the sound reaches the speakers,
  with the pitch kept, so the reported speed is the speed you hear. The
  `playback.rate.set` check reads the rate the playback backend acknowledged.
- **P3.** A seek while playing keeps playing and is reported as playing. A seek
  while paused stays paused. While paused, the position does not move.
- **P4.** At the end of a file the state becomes `ended` at the full duration.
  A missing or broken file reports `error`, never `playing`.

## Untrusted text and pictures

Titles, artists, albums, genres, file paths, playlist names and descriptions,
station names, countries, codecs and tags come from media files, internet radio
directories or other apps. Treat them all as untrusted.

- **S1.** Media shows them as plain text everywhere: library lists and cards,
  home, radio, queue, playlists, the playback bar, the add-to-playlist dialog and
  the media information dialog. Markup in a name is shown literally and never runs.
- **S2.** Cover art and station logos load only from `https:`/`http:`
  addresses, the OS file stream (`/api/files/stream?…`) or inline raster data
  images (PNG, JPEG, WebP, GIF, BMP). Any other address, such as `javascript:`,
  `file:` or an SVG data image, shows the placeholder icon instead. Remote
  pictures are requested without a referrer, so a station or cover host cannot
  learn which Media view asked for it.
- **S3.** A picture address or name cannot break out of its element or
  attribute, and cannot add event handlers.
- **S4.** A file name is never shell text. The library scan reads tags and
  makes video thumbnails by passing the file to the tools as a single
  argument, so a name such as `$(…)` or one with quotes or backticks cannot
  run a command. Tags are read from the container or, for Ogg/Opus, from the
  audio stream.

[Overview](../media.md) · [Development](development.md)
