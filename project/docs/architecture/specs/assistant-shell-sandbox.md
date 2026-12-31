---
schemaVersion: 1
id: architecture/specs/assistant-shell-sandbox
title: Assistant shell sandbox
description: How the Assistant's shell is confined -- user-manager service, bwrap namespaces, Landlock, seccomp, the network proxy and the os-cfg broker -- and what each layer does and does not cover.
guide: architecture
version: 0.1.0
created: 2026-12-03T05:56:44.524Z
updated: 2026-12-24T00:00:00.000Z
tags: [assistant, sandbox, security, permissions]
links: []
last_updated: 2026-12-24
maturity: preview
---
# Assistant shell sandbox

The design is in
[Assistant context retrieval, permission profiles and run modes](../design/subsystems/ai-abstraction/assistant-context-retrieval-permission-profiles-and-run-modes.md)
§14 and §16–17. This spec records what is built. The code is
`system-ui-server/src/server/ai/sandbox/`, and the tests are
`tests/agent-sandbox.test.js`.

## Why

Before the sandbox, `run_shell_command` ran bash as the user with full access, so the
permission checks were advice. The shell could reach
`/run/appmage/sessions/<uid>/transport.sock`, and `os-cfg rpc call …` from a script
bypassed every Assistant permission check. Permissions decide **whether** a command
runs; the sandbox decides **what a running command can reach**.

## Process chain

Each terminal session the agent uses (one per thread and plan, up to four for
background jobs) is:

```
PTY helper ─ launch (sh) ─ systemd-run --user --pty   transient service "appmage-agent-<id>"
                             └─ bwrap                 namespaces, constructed filesystem, scrubbed env
                                 └─ start.sh           proxy bridge, then
                                     └─ setpriv        Landlock + seccomp
                                         └─ bash       the session the agent and the person see
```

- **A user-manager service, not a scope.** `user-session-server@.service` runs with
  `ProtectKernelLogs=yes`, which over-mounts parts of `/proc`. The kernel then
  refuses a fresh `/proc` mount in a user namespace created from that service
  ("Can't mount proc on /proc: Operation not permitted", found live on a test laptop).
  `systemd-run --user` starts the sandbox from the user's own manager instead.
  `--pty` relays the PTY; the pipe shell uses `--pipe --wait`.
- **Limits** (`SCOPE_LIMITS`): `MemoryMax=60%`, `TasksMax=2048`, `CPUWeight=40`,
  `IOWeight=40`, `RuntimeMaxSec=1d`.
- **Killing the tree.** Killing a job's session, closing the thread, or changing its
  profile stops the unit (`systemctl --user stop`), which ends every process in it.
- **Failing closed.** `AgentSandbox.capabilities()` probes the chain once. If bwrap or
  the user service can't start, `run_shell_command` returns `SANDBOX_UNAVAILABLE` and
  runs nothing. A session that exits before its first prompt returns
  `SANDBOX_START_FAILED`. `PtySessionService` gets `exactShell`, so the launcher is
  never replaced by the user's login shell. The only unsandboxed path is a registry
  whose `sandbox` is explicitly `false`, which only unit tests set.

## bwrap

Namespaces and privileges:
- user, pid, ipc, uts, cgroup and **net** namespaces;
- `--disable-userns` (no nested user namespaces), `--die-with-parent`;
- `--cap-drop ALL`; no_new_privs, so `sudo` and every setuid binary are inert.

Filesystem:

| Path | Inside |
| --- | --- |
| `/usr`, `/etc`, `/opt`, top-level symlinks | read-only |
| `/proc` | fresh, sandbox pids only |
| `/dev` | minimal |
| `/tmp`, `/var/tmp`, `/run` | private tmpfs |
| `/var` | absent (no journal, no `/var/lib/appmage`) |
| home | read-only |
| `~/Assistant` (the workspace, the default cwd) | read-write |
| each `fileWrite` allow rule's fixed prefix | read-write (`~/Projects/**/*.md` → `~/Projects`) |
| rc files, `.config/systemd`, `.config/autostart`, `.gitconfig`; `.git/hooks` and `.git/config` of repos up to 3 levels into a writable root | read-only |
| the always-hidden set (`ALWAYS_HIDDEN`): ssh, gnupg, keyrings, password stores, cloud CLIs (`.aws`, `.kube`, `.docker`, `gh`, `rclone`), `.netrc`, `.npmrc`, `.git-credentials`, browser and messenger profiles, homed identity files, and every registered `secret`, `assistant-control` and `private` store (`helpers/user-data-paths.js`) | masked (tmpfs or `/dev/null`) |
| `/run/appmage-agent` | this sandbox's sockets and scripts, read-only |

- Roots outside home are allowed only under `/mnt`, `/media`, `/srv` and `/run/media`.
- Links are resolved. A root whose link or target is hidden is refused, and the
  refusal is listed in `plan.notes`.
- An exact-path `fileRead`/`fileWrite` allow rule with `scope: "unsandboxed"`
  re-binds that one path inside a hidden folder. For example, `~/.ssh/config` makes
  the profile "elevated".
- The mount is the outer limit. The finer glob is enforced where the agent's file
  tools check paths.

Environment: `--clearenv`, then only `HOME`, `USER`, `PATH` (system and home
entries), `TERM`, `LANG`, `TMPDIR`, `HISTFILE=/tmp/…`, `APPMAGE_AGENT_SANDBOX=1`
and the proxy variables. No tokens, no bus addresses, no `XDG_RUNTIME_DIR`.

## Landlock and seccomp

`setpriv` from util-linux 2.40 or later applies both:

- **Landlock:** read, execute and list everywhere; write, create and remove only in
  `/tmp`, `/var/tmp`, `/dev` and the writable roots. It is a second layer, so a
  mistake in the mount set-up doesn't silently widen write access.
- **Seccomp** (`seccomp.js`, raw BPF): a deny list for the machine's own system calls,
  with one table for x86_64 and one for aarch64. Only a call from another processor's
  table ends the program, and the Assistant is told why (`SandboxBlock.js`). On a
  processor architecture without a table the sandbox doesn't start. The listed calls are
  refused with EPERM, as are x32 calls:
  - keyctl, add_key and request_key (the kernel keyring isn't mount-namespaced);
  - ioctl TIOCSTI and TIOCLINUX;
  - unshare and setns;
  - bpf, perf_event_open, userfaultfd and io_uring;
  - kexec and module loading;
  - open_by_handle_at.

Both are probed, and a missing layer is logged in `Agent sandbox capabilities`. The
test laptop's image (util-linux 2.42) has both; `/proc/self/status` shows `Seccomp: 2`
inside.

## Network

The profile's `sandbox.network` decides what a sandboxed command can reach:

- `none` (the Read-only profile): loopback only, and no proxy variables.
- `allowlist` (Default): goes through `AgentNetworkProxy`. The built-in hosts
  (`BUILT_IN_HOSTS`: npm, PyPI, crates, Go, GitHub, GitLab, the Arch mirrors,
  appmage.online) plus `sandbox.hosts` are allowed.
- `all` (Developer): any host, through the proxy, logged.

How the proxy works:
- It listens on `/run/appmage-agent/proxy.sock`. Inside, `socat` (or a bun bridge on
  images without socat) exposes it as `127.0.0.1:3128` (HTTP CONNECT) and `:1080`
  (SOCKS5). `start.sh` waits for the bridge before starting bash.
- TLS is never intercepted.
- Resolved loopback, private and link-local addresses are refused unless the exact
  host is listed, so `all` can't reach the session's own local services.
- A refusal is a 403 (or SOCKS reply 2) whose text names the rule.
- Every connection is logged (`Agent sandbox network`).

Known limits, the same as Claude Code's:
- UDP, QUIC and ICMP don't leave the sandbox.
- Tools that ignore proxy variables fail.
- A domain allow-list doesn't stop data being sent *to* an allowed domain. Outward
  actions are still policy-checked.

## os-cfg inside the sandbox

The agent's guides use `os-cfg` heavily, so it keeps working, but only through the
broker:

- Every `os-cfg` on `PATH` (`/usr/bin`, and `/usr/local/bin` on the dev image) is
  bound over with a shim. It sends the argument vector over
  `/run/appmage-agent/os-cfg.sock` to `AgentOsCfgBroker` in the session server.
- `AgentToolRegistry._authorizeSandboxOsCfg` decides in this order:
  1. A profile deny rule refuses it.
  2. Privileged or sensitive commands are refused, whatever rule matches.
  3. A command-rule allow lets it run.
  4. A read-class command runs. The class comes from the CLI contract; for
     `rpc call`, it is the method's class.
  5. Otherwise it runs only when it is literally part of the top-level command the
     user approved (or the profile allowed), while that command runs.
- Anything else exits 77 with the reason.
- Allowed calls run the real `os-cfg` outside the sandbox with an argument vector
  (never a shell string) and stream the output back.
- Live: `bash -c 'os-cfg rpc call OSConfigurationRpc.saveSettings {}'` passed the
  auto reviewer at the top level, but the broker refused it inside.
- A shell command made only of `os-cfg` calls now carries their highest risk class
  into the permission engine (`shellOperationRisk`). So `os-cfg system facts` runs as
  a read without asking.

## Unsandboxed commands

A command runs outside the sandbox, as the user with the normal environment, in a
separate "unsandboxed" session, in two cases:

- **A rule matches every part.** Each simple command matches an allow rule with
  `scope: "unsandboxed"`. The built-ins have these for `systemctl --user status`,
  `journalctl --user`, `loginctl list-sessions` and similar, which need the bus or
  the journal.
- **The agent asks.** It sets `unsandboxed: true`. `decidePermission` then asks the
  user, or allows only on such a rule. It is never decided by the reviewer, and
  locked mode refuses it.

The timeline marks these runs ("Ran outside the sandbox …"). Privileged commands
(root) are tracked separately.

## Not covered

- **Unix sockets inside the read-only home are still connectable.** `connect()`
  ignores a read-only mount, and Landlock can't restrict it for path sockets. The
  hidden set covers the known credential agents; sockets live in `/run/user`
  normally.
- **Asking the first time an unknown domain is used.** That is the design §16
  default. Today an unlisted host is refused with a message the agent relays; the
  user adds it in Settings → AI Agent → Permissions.
- **Profile-chosen D-Bus services through `xdg-dbus-proxy`.** Use an unsandboxed
  rule for now.
- **The agent's in-process tools.** File tools, `os_rpc_call` and semantic UI run in
  the session server. The permission engine and risk classes govern them, not the
  sandbox.

