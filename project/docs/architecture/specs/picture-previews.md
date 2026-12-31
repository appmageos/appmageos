---
schemaVersion: 1
id: architecture/specs/picture-previews
title: Picture Previews
description: How Files and Photos show small previews of pictures and videos, made by one service, confined, bounded and only for what is on screen.
guide: architecture
version: 0.1.0
created: 2026-12-23T00:00:00.000Z
updated: 2026-12-23T00:00:00.000Z
tags: [files, photos, thumbnails, sandbox, cache]
links: []
last_updated: 2026-12-23
maturity: preview
---

# Picture Previews

A folder shows its pictures and videos as small previews, in Files and in Photos. Both use one service.
An app never decodes the full files of a folder to fill a grid, and adds no second preview maker.

## What a person sees

- Each picture and video first has its ordinary icon at once; the preview replaces it when it is there.
  Nothing moves or changes size when it comes.
- A file that is broken, too large, slow to decode or of an unsupported kind keeps its ordinary icon.
  Nothing is said about it: a preview is a help, not a result.
- Scrolling and the desktop come first. Only what is on screen (and a little beyond) is asked for, the
  latest place first, and what was scrolled away before its turn is not asked for at all.
- After a file changes, its preview changes too.
- Previews: PNG, JPEG (turned as the camera was held), WebP, GIF, BMP, TIFF, and videos (a picture one second
  in, or the first one). Not SVG (it is a document, not a picture), HEIC and AVIF (they may be stored in tiles,
  and one tile would be a wrong preview).

## Rules

| Rule | How |
| --- | --- |
| One service | `ThumbnailRpc.get` → `ThumbnailService`; on the page `PictureThumbnails` from `@appmage/app-sdk`. |
| Only for who may read it | The file is opened for the caller through `open-places.js` before the cache is looked at. A cached preview is never an answer for a file that can't be opened. |
| Nothing for private places | A file in, or linked into, a protected place (`ProtectedPlaces.js`) gets no preview. |
| Untrusted files | ffmpeg runs in a world of its own (`secludedTool`): only `/usr` and this one file, read-only, already open; no network; own processes; no writable folder. Only the listed file formats and decoders. When that world can't be made, there is no preview; it never runs without it. |
| Limits | 8 s of processor time, 60 s by the clock (only for a decoder that is stuck: at the lowest priority a good picture can wait long for its turn), 1 GiB of address space, 100 megapixels, 512 KB of result. It runs at the lowest processor and disk priority. A large JPEG is decoded at a half, a quarter or an eighth of its size, never below twice the preview's. |
| How many at once | Half of the processors, at least one, at most four. A page asks for four at a time. |
| Kept | WebP, at most 320 pixels on the longer side, in the account's cache (`appmage/file-previews`, a protected place). The name is made of the file's path, size and times, so a changed file is another preview. |
| Cache size | At most 256 MB: the ones unused for longest go first, and any unused for 60 days. It can be cleared in Settings. A full disk means that previews are not kept, nothing else. |
| Not kept | Files outside the home folder (a USB stick, a shared folder): their previews stay in the window that shows them, so nothing of a stick stays on the computer. |
| Not made | Files on network and FUSE file systems (cloud drives, network folders, opened vaults): making one would download the whole file, or keep something of a vault. |

A file that can't be read is left alone for ten minutes, then tried again when it is on screen: a busy computer can
fail a good file too. When the computer was too busy (also when the page stopped waiting for the answer) or the decoder could not start, that is a minute, and the page
asks again by itself while the file stays on screen, at most three times. A file that changed is tried at once.

The service's log says for each such file why: `No preview was made for a file` with the reason (`unreadable`, `time`,
`busy`, `unavailable`), the file's type, size and inode number, how long it took, how the decoder ended and its own
words. The file's name is not logged; `find ~ -inum <number>` finds it. At most 20 lines per reason and hour are
written, and the next line after that says how many were left out.

## Measured

2,000 JPEG photos of 12 megapixels and 6.5 MB, on four cores of a Ryzen 7 1700 with the real confinement and
two decoders at once: the grid with its icons stands after 0.4 s, all 32 previews of the first screen after
6 s when none was kept and after 0.6 s when they were. One photo costs 0.3 s of processor time. The two
decoders together take up to 72 MB, the session service grows by about 13 MB. Previews made while scrolling
add no measurable time to a frame. The previews of all 2,000 photos take 20 MB on disk.
