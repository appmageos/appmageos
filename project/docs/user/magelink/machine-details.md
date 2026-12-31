---
title: Computer page
description: One computer at a glance in AppMage Link, and the remote-desktop screen that links to it.
guide: user
version: 0.3.0
last_updated: 2026-12-25
maturity: preview
---

# Computer page

Each computer in your AppMage Account has its own page in AppMage Link, at
**Remote › Computer details** (the button next to the computer's name) or
`/app/computers/<computer id>`. It shows:

- **Name** and **status**: Online, Offline, Joining or **Reported lost**.
- **Last seen**, the **OS version** the computer reports, the agent version
  and when it joined.
- **Owner**: the member who joined it, or *The account* for a computer joined
  with a key.
- **Linked people**: who linked their AppMage account to a login on it, and
  which login. Admins and the owner see everyone; a member sees only
  themselves.
- **Your sync**: whether you sync your personal data from this computer, and
  when it last synced. You only ever see your own sync.
- **Lost state**: when a computer was reported lost, and that its sign-ins
  and remote access are cut off.
- **Remote access**: the logins you may use there. Admins and the owner can
  turn each remote login off or on and pick the login of the owner's and the
  admin's entries. Admins also see which [access profiles](users-and-access.md)
  reach the computer.

## The remote-desktop screen

**Remote** keeps what you need for a session: live metrics, the console and
private workspaces, virtual machines, and the computer's actions (rename,
restart, release). Everything about what the computer is and who may reach
it is on the computer page.

### Restart, shut down, log out

These take effect at the computer itself, for everybody signed in there. The computer refuses, and nothing happens,
while

- **somebody there has unsaved or unfinished work**: "Somebody at this computer has unsaved work." You aren't told who
  or what. This also stops Log out and Switch user;
- **an update is being installed**, or a program such as the installer must not be interrupted (restart and shut down).

There is no "restart anyway" from far away: ask the person there, or try again later. The computer knows only what apps
report. Work in a Linux or Windows program, or in an app that doesn't report it, isn't noticed, and work that began in
the last second may be missed.

A computer with an **encrypted disk** may wait for its password after a restart. Until somebody types it there, you
can't reach the computer. After a shutdown somebody has to switch it on.
