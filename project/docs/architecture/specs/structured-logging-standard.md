---
title: Structured Logging Standard
description: Mandatory structured journald logging, correlation, redaction and test rules for all new AppMageOS code.
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Structured Logging Standard

## Requirement

All new AppMageOS services, workers, RPC methods and privileged modules use the
shared structured logging contract from their first change. Raw `print`,
`console.*` and bespoke `[Component]` prefixes are prohibited outside tiny
early-boot/emergency tools that cannot load the shared adapter. Existing code
is migrated separately.

The transport is journald for system/user services. Language adapters expose
the same schema and severity rules for Python, Bun/JavaScript, Rust and shell.
Required fields are `MESSAGE`, `PRIORITY`, `APPMAGE_COMPONENT`, `APPMAGE_EVENT`,
`APPMAGE_GENERATION` where relevant, and a correlation field (`jobId`,
`requestId`, `policyId` or `sessionId`). UIDs and opaque object IDs are included
only when operationally required.

## Events and redaction

Event names are stable machine-readable identifiers; prose is not parsed.
Start, state transition, bounded progress, completion and failure are logged.
Tight loops, per-file success and repeated identical failures are rate-limited
or summarized. Secrets, tokens, authorization URLs/codes, rclone/Restic
configuration, clipboard/file contents, provider object names, full home paths
and unrestricted command/environment dumps are forbidden.

Tokens and keys are never placed in process arguments or log lines: every account of the computer can
read a command line. A program gets them in its environment or over a pipe. Web content's console and
addresses are not logged; a log never says where a person has been. `check-shell-bridge.mjs` checks the
shell's lines.

Log paths, never full addresses. That goes for a picture, a file preview and a wallpaper that did not load as
well: the line says what failed, not where it was (`address-in-log` in `check-security-denylist.mjs`). A secret goes in a header, the environment or a credential, never in an
address or on a command line: `OSProcessService.launchUserCommand` takes one as `secretEnv`. Every logger
redacts message text and text fields as well as named fields (`redactText` in `runtime-kit/Logger.js`,
`redact_text` in `appmage_logging.py`); both pass the same cases, `tests/logger-canaries.json`. A new shape
of secret is added to both tables and to the cases. A Rust program logs no address that carries a token.
A call of the Assistant is logged by its tool, risk and sizes, never by what it says or returns.

Errors carry safe reason code, operation, retryability and causal class. User
messages are derived from typed state, not journal text. Audit/security events
are distinct from debug logs and record actor identity from kernel-backed
credentials, authorization result and affected opaque object.

## Retention and pressure

Journald remains the owner of persistence, rotation and rate limiting. Services
must function when logging is unavailable or throttled. Debug logging is
temporary and bounded. High-volume telemetry uses metrics/events, not logs.

### Session logs: memory first

The desktop shell, its page processes, Wayfire, the Browser and the login screen write plain output,
not journal entries. They never write it to the disk themselves. Measured on a USB stick (2026-12-17)
with one installed app saving all the time: the shell's main thread waited in `write()` to
`~/shell-desktop.log`, and a key press took up to 4.5 s. With the same log in memory it took at most 42 ms.

| | Where | Limit |
| --- | --- | --- |
| Live file | `$XDG_RUNTIME_DIR/appmage-log/<name>.log`, opened for appending | the folder is a tmpfs of 64 MiB per account (`appmage-log-memory`, from `user-runtime-dir@.service`), mode 0700 |
| Copy | `~/<name>.log`, mode 0600; the login screen's is `/var/log/appmage/login-shell.log` | about 1 s late; later only while the disk is busy |

`appmage-log-keeper.service` (user unit) makes the copy and releases what it copied, so the live file holds
only lines that are not on the disk yet; read the copy. If the disk is more than 8 MiB behind, the oldest
lines are dropped and the copy says how many bytes are missing. The keeper starts before the programs it
serves and stops after them, so the last lines before a crash or a logout arrive. A power cut loses the last
seconds, as before: nothing here is synced.

Nothing waits for the keeper. Without it the 64 MiB fill up and further lines fail, while the session's
sockets in `/run/user/<uid>` keep their space. A program must survive a failed log write: Rust's standard
`println!` does not.

A pipe was rejected (it blocks when full and ends the writer when the reader is gone), and so was the
journal (it writes to the same disk, and a release image drops everything below notice).

## Log and write budget

A normal hour of desktop use (person signed in, apps open, Assistant and browser in use, no
app installs) on a **release image** writes **under 20 MB of logs** (systemd-journald's disk
writes), **under 64 MB of OS app state** (every other writer except third-party app scopes and
their launch units), and stores **under 600 journal lines**. A **development image**, which
stores info-level lines, stays under 100 MB of logs and 3000 lines (same 64 MB of app state).
The numbers live in `scripts/perf/write-budget.json`;
`just write-budget --instance <name> [--minutes 10]` measures them read-only on an installed
system (cgroup `io.stat` and per-process `write_bytes` per writer, the `/var` device's sectors,
the journal since a cursor), picks the dev or release budget from the image, and fails over
budget. It also fails when more than the app-state budget is written by nobody it can name
(filesystem metadata, writers the two views miss), so a hidden writer never passes as "within
budget". The command's own `just run` session adds a few sshd/audit lines to the window. Run it
after any change to logging, journald, storage or a periodic writer, and in each fresh-install
retest.

These limits are provisional. The 64 MB rests on one measurement (the session server wrote 2.4 MB
in 180 s of active Assistant use, 48 MB an hour); the other services were not measured.

Measured on VM `manual` (portable USB install, 2026-12-17), before the fixes: journald wrote
4.1 GB in 1 h 27 min for 9.7 k lines (25 MB in a quiet 180 s for 43 lines), because the first
`system.journal` was copy-on-write on compressed Btrfs; every dirtied journal page rewrote a
compressed extent. The session server's 2.8 GB was almost all one `flatpak install` (Audacity
and its runtimes, 1.9 GB on disk): `/proc/<pid>/io` adds a reaped child's I/O to its parent,
and the install runs inside `user-session-server@<uid>.service`. The server's own steady writes
were about 1 KB/s. After the No_COW fix and a reboot (same machine, dev image, info stored,
audit still on): journald wrote 2 MB for 26 lines in 180 s at the greeter and 4.1 MB for 141
lines in 180 s signed in and using the Assistant, 50 to 80 MB an hour. Disk writes follow the
stored line count, which is why the remaining fixes cut lines. The release budget is the
expected result of `Audit=no` plus `MaxLevelStore=notice` (a few hundred lines an hour at about
30 to 75 KB each) and must be confirmed on a release install with `just write-budget`.

Rules that keep the budget:

- **Journal files are No_COW** on Btrfs from the first file (`appmage-portable-write-policy.sh`,
  `prepare-persistent-storage`).
- **The number of stored lines sets the disk writes**, not their size: each stored line dirties
  scattered pages of the mmap'd journal (hash buckets, entry arrays, the shared data objects it
  links to), and every 30 s writeback rewrites them. After the No_COW fix this was still about
  75 KB of disk writes per line at the greeter and 30 KB signed in (VM `manual`).
- **Journald config** (`etc/systemd/journald.conf.d/20-appmage-persistent.conf`):
  `MaxLevelStore=notice` on release images (warnings, errors, crashes, unit failures and
  `appmage-boot-mark` markers are kept; info/debug is not stored); development images
  keep `info` (`mkosi.profiles/dev/.../30-appmage-dev-verbose.conf`) because dev tooling and e2e
  checks read info lines. `Audit=no`: journald's default turned kernel auditing on, and with no
  auditd or rules the records (SERVICE_START/STOP, BPF LOAD/UNLOAD, PAM CRED_*) were 30% of all
  lines, many stored again from the kernel log (kmsg). `SystemMaxUse=512M`, `MaxRetentionSec=1month`,
  journald's default per-unit rate limit. To debug a release machine, add
  `/etc/systemd/journald.conf.d/90-appmage-verbose.conf` with `MaxLevelStore=debug`, restart
  systemd-journald, and remove it afterwards.
- **Login history is kept**: one notice line per sign-in and sign-out with the account, the seat or
  "remote", and the logind session (`journalctl -t appmage-login`). `appmage-login-record` writes it
  from the PAM session stacks of `greetd` and `appmage-remote`. SSH, off on release images, is not
  covered.
- **Every line carries its real priority.** The JavaScript `Logger` prefixes `<N>` (syslog level)
  when its stdout/stderr is the journal stream (`JOURNAL_STREAM` matches the fd), so a `warn` is
  stored at priority 4 and survives `MaxLevelStore=notice`. The Python
  `StructuredLogger` sends its level natively, and its `audit:` lines go out at notice.
- **Output with no level is stored as notice**, so a Python traceback, a Rust panic or a script's
  stderr is never lost on a release image (`service.d/10-appmage-journal-level.conf` for system
  and user units).
- **Routine per-request messages are `debug`** (connection open/close, registry scans, icon
  downloads, keyring listings, voice-activity events). `info` is for state transitions and
  completions a person debugging would want by default.
- **A failure that repeats on a timer is logged once per distinct reason** (warn on change,
  `debug` while it repeats), e.g. Bluetooth with no controller, notification settings in a
  session with no owner, an App Center repository that needs an account.
- **Don't wake absent hardware.** A periodic check looks at sysfs first (`/sys/class/bluetooth`)
  instead of D-Bus-activating a service that systemd will skip and log.
- **An error's stack is written once**, in the `stack` field; the message text carries only
  the error message.
- **A launched app's stdout is not journaled; its stderr is, at warning level, at most 200 lines
  per 30 s** (`OSProcessService`, `helpers/app-stderr-limit.js`). Past the limit the last 20 lines
  are still written when the window ends or the app exits, so a crash message after a flood
  survives. systemd's `LogRateLimit*` cannot do this: journald ignores it on user units, and a
  Flatpak app leaves its launch unit. Audacity alone wrote 1467 lines in 10 minutes.
- **State writers** write only on change, debounce bursts, and never rewrite a large file for a
  small change. SQLite stores use WAL (`synchronous=NORMAL`) with the default autocheckpoint, and
  compact (`VACUUM`) only when free pages are a large share of the file, never on every start
  (`SqliteThreadStore.reclaimFreeSpace`).

## Test boundaries

- Contract fixtures validate identical field names, severities and event IDs
  across Python, JavaScript and Rust adapters.
- Static checks reject new raw logging in governed directories except explicit
  allowlisted bootstrap files.
- Redaction tests seed canary secrets, paths and file content and assert they
  do not appear in captured journal, stderr or exception serialization.
- Rate tests generate event storms and assert bounded records without losing
  state-transition/final-failure events.
- Failure tests make journald/socket output unavailable and confirm the service
  continues without blocking or recursion.
- Correlation tests trace an RPC through Root1, systemd worker and completion
  using one request/job identifier.

## Static guard classification and binding rules

`no-raw-console-in-prod.test.js` scans the repository with the helpers in `tests/helpers/logging-guard-scan.js`, which are
regression-tested on synthetic fixtures in `tests/logging-guard-classification.test.js`.

- **Test harness code is not production.** A path is test harness code only when it has an exact `tests` or `test` directory
  segment or is a `*.test.*` / `*.spec.*` file; a substring such as `attests` never matches. Every other path is scanned for raw
  `console.*` exactly as before, and the guard still reports a production violation.
- **A standalone `log.*` call needs a real binding.** The helper parses the source with the already pinned `@babel/parser` and
  resolves `log` by scope: an enclosing function parameter (a renamed destructured property such as `{ log: other }` does not
  bind `log`, and a default value binds only inside its own function), a declaration in an enclosing block, function or module,
  an import, or a catch parameter. A constructor taking `{ log }` therefore covers its own body (as `MediaDecoder` does) and
  nothing else. There is no file-wide text allowance and an unparseable source is never treated as bound.
- **Experience SDK diagnostics** go through `ExperienceContext.recordError` (read back with `runtime.getErrors()`), never the
  browser console. `surface.setMode` records `SURFACE_MODE_TRANSITION_UNSUPPORTED` with a fixed message and bounded details,
  still returns `false` and posts no native operation.
- **Test-only harness repairs** made for this task live in `tests/helpers/experience-harness.js` and change no product file: the
  SDK load list gained `audio.js`, the fake scene gained the material and texture observables, the loader serves entrypoints
  through `fetch` and blob URLs as the runtime now does, and the fake canvas can be removed.
