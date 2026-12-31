---
title: "A person's shell, SSH keys and the container interface"
description: "What a Terminal tab is given, the one SSH agent of a session, the per-person Docker-compatible interface and tmux."
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
---

# A person's shell, SSH keys and the container interface

Development and other command-line work is possible in AppMageOS without preparing the shell first: a Terminal tab
behaves like a login shell of an ordinary Linux computer, an SSH key's passphrase is asked for once per session, and
programs that expect Docker find it.

## 1. A tab gets a person's environment

- Nothing about our own server reaches a tab: no `NODE_ENV`, no `APPMAGE_*` value of the server. `NODE_ENV` reaches no
  program we start; with it, `npm install` leaves out the development packages.
- `personEnvironment(extra)` (`runtime-kit/ChildEnvironment.js`) builds it. It is `childEnvironment` without our own
  names, and is for the programs a person types in: the Terminal, the terminals inside other apps and the Assistant's
  shell. Our helpers keep `childEnvironment`.
- The Terminal adds `APPMAGE_TERMINAL_PROFILE` and `APPMAGE_TERMINAL_NOTIFICATIONS`, which its shell integration reads.
- Files a person makes there can be read by others as usual (umask 022). The server's own files stay private (077).

`scripts/check-child-environment.mjs` fails when a file that starts a person's shell uses anything else, and
`tests/child-environment.test.js` names every value of the server's unit that a tab may see.

## 2. One SSH agent

- The agent is OpenSSH's own: `ssh-agent.socket`, a unit of the person's session that starts the agent at the first use.
  It holds keys in memory only and is gone after log out. It supports security keys (FIDO).
- `SSH_AUTH_SOCK` is `$XDG_RUNTIME_DIR/ssh-agent.socket` everywhere: in the desktop's programs (`environment.d`), in
  tabs (the session server's unit) and in a login over SSH or on a text console (`/etc/profile.d/appmage-session.sh`).
  An agent that came with the login (`ssh -A`) stays.
- `AddKeysToAgent yes`: `ssh` hands a key to the agent when it is first unlocked. In a login with a forwarded agent
  (`ssh -A` into this computer) that is the agent of the computer the person came from, as OpenSSH does everywhere.
- GnuPG's package starts an SSH agent of its own for every session. It is not started here, so there is one. A person
  who keeps SSH keys in GnuPG, for example on a smart card, turns it on:
  `systemctl --user enable --now gpg-agent-ssh.socket`, and sets `SSH_AUTH_SOCK` in their shell.
- The keyring is a Secret Service. It keeps passwords and is not an SSH agent.
- Every program that runs as the person can ask the agent to sign, as on other systems. No program can read a key out.
  `ssh-add -c` asks before each use. Installed apps and the Assistant's sandbox don't reach the agent.

## 3. The container interface

- `podman.socket` is on for each person at `$XDG_RUNTIME_DIR/podman/podman.sock`, and login shells have `DOCKER_HOST`
  pointing there. Listening costs nothing: Podman starts at the first request and ends by itself when idle.
- **What it allows:** whoever opens the socket can run containers with that person's own rights, so with access to that
  person's files. It gives no root on the computer and nothing of other people's. The folder it is in opens for the
  person only.
- A person switches it off with `systemctl --user mask --now podman.socket`; the unit is part of the system, so
  `disable` has no effect.
- Root's interface stays off, and none is ever offered on a network port.
- Installed apps and the Assistant's sandbox don't reach it.
- Machines asks Podman nothing until it has a container there, so its watch doesn't keep the engine running.

## 4. tmux

`tmux` is part of the system (1.5 MB): several shells in one tab, and work that goes on when the tab closes. A tmux
session ends at log out, like every tab.

## 5. No commands of our own

These are standard tools (`ssh-add`, `podman`, `docker`, `tmux`) and there is no `os-cfg` command or setting for them. The
Assistant uses them through its shell with the usual questions.
