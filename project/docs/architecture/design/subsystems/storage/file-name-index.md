---
schemaVersion: 1
id: architecture/design/subsystems/storage/file-name-index
title: File name index
description: The per-user, always-current index of file and folder names behind launcher search, the Assistant's find and files named.
guide: architecture
version: 0.1.0
created: 2026-12-05T07:18:02.340Z
updated: 2026-12-05T07:18:02.340Z
tags: [search, files, inotify]
links: []
last_updated: 2026-12-05
maturity: planned
---
# File name index

One native helper per user, `appmage-file-index`
(`subsystems/web-runtime/file-index/`, Rust), keeps every file and folder
**name** in the home folder in memory and answers name searches over a local
socket. It never reads file contents. Consumers: the launcher
(`FileIndexSearchProvider`, OmniSearch id `file-index`), the Assistant's
`find` (the provider is `ownThings`) and `files named` (`search_files` with
`names: true`, which falls back to ripgrep when the index cannot answer).

## Processes and files

| Piece | Where |
|---|---|
| Helper binary | `/usr/bin/appmage-file-index` (built by `scripts/build-os.sh`, live-synced by `scripts/sync-all.sh`) |
| User unit | `appmage-file-index.service` (`apps/user-session-server/systemd/`), wanted by `graphical-session.target`, `Nice=10`, `IOSchedulingClass=idle`, read-only home |
| Socket | `$XDG_RUNTIME_DIR/appmage-file-index.sock`, mode 0600 |
| Configuration | `$XDG_RUNTIME_DIR/appmage-file-index.json`, written atomically by `FileIndexService` |
| Session side | `FileIndexService` (config, status, folders), `FileIndexClient` (socket), `FileIndexRpc`, os-config helper `FileIndex.js` |
| Settings | group `file-index` (`enabled`, `showHidden`, `includedFolders`, `excludedFolders`); Settings > File Search |

The socket and configuration sit directly in the runtime folder, not in
`$XDG_RUNTIME_DIR/appmage/`: `appmage-session-agent.service` owns that folder
as its `RuntimeDirectory=`, and systemd deletes it whenever the agent
restarts (for example on `just sync`).

Start-up: the helper with no configuration file waits (status
`configured: false`). The session server writes the configuration at start
and whenever Settings or a provider's places change, then sends
`reload-config`; if the helper does not answer, the service runs
`systemctl --user start --no-block appmage-file-index.service` once. An
unchanged configuration is not rewritten and a reload with the same
configuration is a no-op. A changed one rebuilds from scratch.

## Protocol

Newline-delimited JSON, one reply line per request:

- `{"op":"search","q":"tax report","limit":20,"under":"/home/u/Documents","kind":"file"}` ->
  `{ok, enabled, building, covered, count, results:[{path, name, kind, match, depth}], tookUs}`.
  Every word must appear in the name (case-insensitive, any order); a query with
  `*` or `?` is a whole-name pattern. `match` is `exact` (name or name without
  extension equals the query), `prefix` or `contains`; results are ranked by
  that, then shallower, then shorter name. `count` counts every match, not just
  the returned ones. `covered: false` means `under` is not a folder the index
  holds (outside its roots, excluded, hidden or missing): look elsewhere. A
  non-UTF-8 path also carries `pathHex` (exact bytes).
- `{"op":"status"}` -> entries, dirs, watches, unwatched, buildMs, building,
  degraded (+reason), lastUpdate (ms), overflows, compactions, rssKb, roots.
- `{"op":"reload-config"}`, `{"op":"rebuild"}`.
- `appmage-file-index --client '<json>'` sends one request by hand.

## Data layout and search

A folder table stores each folder's absolute path once. Entries are appended
in order; each has its folder, child folder (for folders), offsets into two
buffers and flags. One contiguous buffer holds every lowercase name followed by
`/` (which no name contains, so a query word never spans two names); a second
holds the original bytes for exact paths. A search runs `memchr::memmem` over
the lowercase buffer for the longest query word, maps each hit to its entry by a
galloping search from the previous hit, checks the other words in that one name,
and keeps a bounded top-N heap. A `(folder, name)` hash map serves events.

Removals are tombstones; a compaction rewrites the tables (keeping order) when
tombstones exceed 100k, half the live entries (above 4096) or 50k folders.

## Always current

- Every indexed folder has an inotify watch (`IN_CREATE`, `IN_DELETE`,
  `IN_MOVED_FROM/TO`, `IN_DELETE_SELF`, `IN_MOVE_SELF`, `IN_ONLYDIR`,
  `IN_DONT_FOLLOW`, `IN_EXCL_UNLINK`). A folder gets its watch **before** it is
  listed, so nothing created in between is missed; creation is idempotent, so a
  name seen by both the listing and an event is added once.
- Move away / delete: the subtree and its watches go. Move in: the new subtree
  is listed. No cookie pairing is needed.
- If an inotify watch is returned that already belongs to another folder
  record, that record is a stale location of the same folder (its move-away
  event is still queued); it is dropped first.
- `IN_Q_OVERFLOW` (or `IN_UNMOUNT`): the whole index is read again. Nothing is
  guessed.
- `ENOSPC` on a watch: `degraded: true` in status and one log line; the folder
  is still listed, just not live.
- Read-your-writes: before answering a search the helper applies every queued
  event and lists every queued folder, so a file saved a moment ago is found.
- Idle is zero CPU: no timers; the loop sleeps in `poll()` without a timeout
  unless folders are still queued.
- First read: folders are listed in 8 ms slices between requests; searches
  during it answer with what is known so far and `building: true` (`files
  named` then uses ripgrep). No snapshot on disk: the measured walk does not
  need one.

## What is never indexed

1. **Things a higher-level search already shows.** Each OmniSearch provider may
   implement `ownedPaths()` (absolute paths and `*.suffix` names): Studio
   returns its library root and `*.amstudio`, Experiences the editable
   projects root, Projects its store root. A project's linked folders are the
   person's files and stay indexed.
2. **Private places**, whatever "show hidden" says: the Assistant's
   `ALWAYS_HIDDEN` list (`ai/sandbox/AgentSandbox.js`) joined to the home
   folder. Hidden (dot) names are skipped unless `showHidden`.
3. **Clutter**, by name: `.git`, `.hg`, `.svn`, `.cache`, `.Trash`,
   `node_modules`, `__pycache__`, `.venv`, `venv`, `.tox`, `.mypy_cache`,
   `.pytest_cache`, `.gradle`, `.next`, `.nuxt`, `.parcel-cache`, `target`; and
   by marker: a folder holding `CACHEDIR.TAG` (Cargo, many caches) or
   `pyvenv.cfg` (virtual environments).
4. **`.noindex`**: a folder holding this file is hidden with everything in it.
   Its watch stays, so adding or removing the file takes effect at once.
5. **Cloud and network mounts**: a folder on another device whose file system
   is FUSE (rclone, sshfs), NFS, SMB/CIFS, 9p or autofs keeps its name but its
   contents are not read (no change events).

Excluded folders from Settings are added to the exclusions; included folders
replace the default root (the home folder). Nested roots are indexed once.

## Measurements (2026-12-05)

Generated tree, 305,400 names in 5,401 folders (bench host, 8 cores):

| | |
|---|---|
| First read | 0.47-0.56 s warm cache, 2.7 s cold (a plain `find` of the same tree: 2.6 s cold) |
| Memory | +40 MiB resident (tables 37 MiB) |
| Search p50 / p99 | "report" (24,700 matches) 2.6 / 3.2 ms; "tax final" 2.4 / 3.5 ms; "holiday beach 123" 2.6 / 3.7 ms; no match 0.55 / 0.75 ms; `*budget*.xlsx` 3.2 / 4.4 ms; "re" (70,838 matches) 4.1 / 5.4 ms; "e" (240k matches) 7.1 / 11.3 ms |
| Created -> searchable | 0.68 ms p50, 0.99 ms p99 (in process, including the file write) |

The launcher asks only for queries of two or more characters. Reproduce with
`cargo run --release --example bench -- <dir> 300000` in the builder container.

Test laptop, real home (1,909 names, 157 folders): first read 5 ms, 3 MiB resident,
searches 14-62 µs inside the helper, 0 CPU ticks over 10 s idle; a file created,
renamed, hidden by `.noindex`, revealed and deleted was reflected in the very
next search each time.

## Tests

- `cargo test --release` in `subsystems/web-runtime/file-index` (builder
  container): every rule on a first read; 40 rounds x 150 random creates,
  renames, folder moves, deletes, `.noindex` / `CACHEDIR.TAG` toggles, hidden
  <-> visible renames, create-then-delete; a folder filling while it is listed;
  moving a folder out of the index and back; a forced overflow; compaction.
  After each, the index must equal an independent walk and a fresh index
  exactly. Listing before watching makes the burst test fail.
- `tests/file-index.test.js` (system-ui-server): client, configuration, the
  provider, `files named`, the settings contract, and the real binary when built.
