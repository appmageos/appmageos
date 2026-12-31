---
title: Media usage and safety
description: Loaded search results, queue revisions, playback evidence and privacy.
guide: user
version: 0.2.0
last_updated: 2026-12-25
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

## A large library

- **L1.** Songs, albums, artists and videos show everything the library holds,
  whatever its size. The list is drawn 200 at a time: the next part appears when
  its end comes near, or with **Show more**. The line below it says how many are
  shown and how many there are.
- **L2.** Play All, a row in a list, and playing an album, an artist or a genre
  queue the whole list, not only the part on screen.
  An agent uses `playback.collection.play` (`kind`, `name`, `shuffle`:
  false plays in order also after an earlier shuffle).
- **L3.** `MediaRpc.getSongs`, `getAlbums`, `getArtists` and `getVideos` answer in
  pages (`limit` up to 1000, `offset`). Ask again with a higher `offset` until a
  page comes back shorter than `limit`; the order is stable between pages.
- **L4.** When part of the list cannot be loaded, a line in the list says how many
  are there, with **Try again**, which goes on where it stopped. A list that could
  not be loaded at all says so and never claims to be empty. An agent sees `error`
  in the view's content and tries again with the refresh command.

## Your library

- **L5.** An album, an artist and a genre play in the order of the records: disc,
  track, then titles without a number. Two albums with the same name are two
  albums; the album artist tells them apart.
- **L6.** The library shows the Music and Videos folders and every folder added in
  **Media › Library Folders**, also on a second disk. Taking a folder out leaves
  its files where they are, and it stays out until it is added again. An agent uses
  `MediaRpc.getLibraryFolders`, `addLibraryFolder`, `removeLibraryFolder` and then
  `scanLibrary`.
- **L7.** New, changed and deleted files are found by themselves when Media opens
  and when its window is used again, at most once a minute. A folder on a cloud or
  network drive is read by itself only the first time, then with Rescan Library.
  A file that turned out not to be media, or a video no picture can be made of, is
  not tried again until it changes.
- **L8.** A file opened from Files shows its own title, artist, album and length.
  On a slow disk it plays first, with the file's name, and the rest follows.
- **L9.** The cover is a picture file beside the song (`cover.jpg`, `folder.jpg` and
  the like), else the picture inside the song.
- **L10.** The library, the Open dialog and the opening of a file know the same
  types (`src/client/MediaFileTypes.js`). A video file with sound only is a song.
- **L11.** Songs, Albums, Artists and Genres are one click apart in Music. A click on
  an album or an artist opens its songs, and Back returns to the list, also from a
  playlist.

## Playlists

- **P1.** Deleting a playlist asks first. Its songs stay in the library.
- **P2.** An open playlist can be renamed, and each song moved up or down or taken
  out. Playing follows the order shown. An agent uses `MediaRpc.updatePlaylist` and
  `movePlaylistItem`.
- **P3.** Add to Playlist says that the song is in, or that it could not be added,
  and stays open. A change that failed is said and never looks done.
- **P4.** A list of playlists or stations that could not be loaded says so, with
  **Try again**.

- **P5.** A playlist file (`.m3u`, `.m3u8`, `.pls`) may name addresses, full paths and
  places beside itself. One from the network names addresses only, never files of
  this computer.
- **P6.** Export M3U saves the list in its order. It says when it failed, and a line
  break in a name adds no entry.
- **P7.** A playlist file that is named inside another one isn't opened as a list; Media
  says so and goes on. When it is the address of a station, its stream plays. An
  empty playlist is named as empty. A list of more than 1 MB isn't read.

## What plays next

- **N1.** What is added to the queue while something else plays comes after it, the
  first item too.
- **N2.** When the title that plays is taken out of the queue, it plays to its end and
  the next one follows. No other is left out, also when titles are moved meanwhile.
- **N3.** With Repeat One a title that ended plays again. **Next** goes on to the next
  one.
- **N4.** In shuffle a title chosen by hand comes in between. Every other one still has
  its turn once, also after titles were added, moved or taken out. **Play Next** puts
  a title right after the one that plays, in shuffle too; an agent uses
  `queue.play-next`.
- **N5.** Opening Media brings back the queue, repeat and shuffle. It never changes the
  computer's volume or mute.
- **N6.** In the play queue **Move up** and **Move down** change the order; what plays
  goes on playing.

## Radio stations

- **R1.** A new account finds six stations among its favorites, once, so that Radio
  isn't empty. After that favorites are what the person marks: a station that was
  taken out never comes back by itself, also when none is left. The heart shows
  them in every list.
- **R2.** Without a connection only the built-in stations that fit are shown. None of
  them stands in for a station, language or country that was asked for.
- **R3.** A station of one's own needs a name and an address that begins with `http://`
  or `https://`. In that dialog Enter adds it and Escape closes.
- **R4.** The address of a station may be a list (`.pls`, `.m3u`) that names the stream.

- **R5.** A genre on Home opens its stations.

## By keyboard

- **K1.** Every list and grid is one stop of the Tab key. The arrow keys, Home and
  End go through it, and Enter does what a click does.
- **K2.** The Menu key or Shift+F10 opens the menu of a song or video. In the menu
  the arrow keys choose, Enter runs and Escape goes back to the list.
- **K3.** When a list is drawn again, the focus stays at its place. When the item is
  gone, it goes to the one now there.
- **K4.** In a list the up and down arrows move the choice, not the volume. In a
  dialog or a menu no key plays, pauses or seeks.

## Playing and private data

Use an authorized explicit path/URI for unattended playback. Interactive file
picker/network-dialog dispatch does not prove playback. URLs may contain private
tokens; libraries/history are user data. Do not publish them or replace the user's
active queue as a test fixture.

Volume verification reports app state, not audible quality. Audio analysis and
the subtitles inside a film depend on the active backend. A visible button does not establish
support. Missing verifiers are unsupported, never a pass.

Picture-in-picture (`playback.pip.toggle`, the PiP buttons) is the OS mini
window: Media shrinks to 480×300, stays on top on every workspace and keeps
playing; a video fills the window, music shows only the playback bar. Expand
puts the window and view back. Its verifier checks the window mode changed.
Stop/seek behavior differs for live sources.

## Subtitles

- **T1.** The player's subtitle button lists the subtitles inside the film and the
  `.srt` and `.vtt` files beside it (`film.srt`, `film.en.srt`), by language. A file
  from another place can be chosen there too. They are off until one is chosen.
  Two in the same language have different names in the list. The text stands above
  the controls while those show.
- **T2.** **C** turns them on and off. The next film of the session shows them in
  the same language when it has them.
- **T3.** A file that cannot be read says so and changes nothing. Files in Unicode
  and in the Western encoding of older Windows are read.
- **T4.** An agent reads `subtitleTracks` in the playback state and runs
  `playback.subtitle.select` with an id, or with an empty id for none.

## Media keys

The keys for play and pause, stop, next and previous on a keyboard or headset
act on what plays now: Media, a video in the Browser, or another player.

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

## When something doesn't play

- **F1.** A line above the playback bar names what did not play and why: it isn't
  there any more, its format isn't supported or the file is damaged, it can't be
  reached, or it couldn't be played. The player's own error text is never shown.
  The line has **Try again** and **Dismiss**, also in the mini window.
- **F2.** When it was the current title of the list, the next one plays and the line
  says so. After three failures in a row the list stops.
- **F3.** Nothing is skipped when Repeat One is on, for a radio station, and for a
  file opened by itself.
- **F4.** The line goes when a person starts something else or when the list goes on
  after a title that ended.
- **F5.** An agent reads the last failure in `playback.state` (`lastFailure`: `title`,
  and `reason`: `missing`, `empty`, `nested`, `unsupported`, `network` or `unknown`). `playback.open`
  fails when what it opened did not play.
- **F6.** The visualizer moves only while something plays and it is on screen.
  It draws the sound itself where that can be measured. Otherwise a light goes along
  a line and only says that something plays.
- **F7.** A video is as loud as the computer's volume says; Media has no second
  volume or mute of its own.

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
