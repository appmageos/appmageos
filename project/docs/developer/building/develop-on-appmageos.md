---
title: Develop AppMageOS on AppMageOS
description: The development container, what works in it, and what still needs the computer itself.
guide: developer
version: 0.1.0
last_updated: 2026-12-25
maturity: preview
---

# Develop AppMageOS on AppMageOS

AppMageOS has a read-only system and no package manager. Its own development happens in one container that has every
tool, and that you start with your own rights. The same container works on any Linux with rootless Podman 5 or newer.

## Start

In a Terminal tab, in your clone:

```bash
./scripts/dev-container.sh create
./scripts/dev-container.sh run ./scripts/bootstrap.sh
./scripts/dev-container.sh enter
```

`create` builds the image once (2.7 GB, from the same pinned Arch snapshot as the builder image) and starts the
container. Running it again changes nothing. `bootstrap.sh` then does what it does on every computer: Bun, mkosi, the
locked dependencies and the pinned builder image. `enter` opens a shell in the folder you are in. Inside, `just` has all
recipes; `just dev-container …` is the same script on a computer that has `just`.

| You want | Command |
| --- | --- |
| Run one command and get its exit code | `./scripts/dev-container.sh run just test-all` |
| Reach a server in it on `http://127.0.0.1:3000` | `create --port 3000` |
| Use a second checkout or a worktree elsewhere | `create --mount ~/Projects/other` |
| See a VM's window on your desktop | `create --display` |
| Push with your SSH keys | `create --ssh-agent` |
| Leave power for other work | `create --cpus 4 --memory 8` |
| Change these later | the same `create` with all options and `--recreate` |
| Stop, or remove | `stop`, `remove`, `remove --with-data` |

## How it is made

- **Rights.** The container is `--privileged` and rootless. That means it may use the devices your account may use, KVM
  and the graphics card among them, and may start containers of its own. It can do nothing your account can't. `sudo`
  inside is root of the container, not of the computer. **It is no protection from what
  runs in it:** that can use your devices, the camera and microphone too if your account may, and can change the
  folders you gave it. Scripts and Git settings changed there run with all your rights when you use them outside.
- **Folders.** The checkout is at its own path, so paths in messages are right on both sides and editors outside see every
  change at once, as do programs that watch files. A worktree's Git data and the targets of `.runtime` and `dist` come along.
- **Data.** Your home folder in it and the build output (`/runtime`) are the volumes `appmage-dev-home` and
  `appmage-dev-runtime`. They survive `--recreate` and `remove`. Packages you add with `sudo pacman -S` don't; add what
  everybody needs to `scripts/dev-container/Containerfile`.
- **Containers in it.** `docker` is Podman with Docker's file owners (`scripts/dev-container/docker`): a build script's
  `--user "$(id -u)"` is you, and root in a container is nobody on the computer. `bootstrap.sh` installs the same
  small program on other computers that have Podman and no Docker, as `~/.local/bin/docker`. There it is used for
  everything you run, not only for this repository: a container starts as its own root, also when its image names another
  user, and without SELinux separation. A `docker` of your own at that place stays, and bootstrap says so.
- **Nothing is given by itself.** The display and the SSH agent are there only when you ask. Ports are open to your own computer only.

## Building an image

The last step of `just build-os` writes files as root of the container. In a home folder of AppMageOS only you can own
files, so an image is built from a second checkout in the container's own data:

```bash
git clone "$PWD" /runtime/os && cd /runtime/os
APPMAGE_RUNTIME_DIR=/runtime ./scripts/bootstrap.sh
just build-os dev
```

The build needs about 60 GB of free disk. `just instance start` needs a graphics card for its window or for `--headless`.

## What was tried

On a rootless Podman 5.7 host without KVM and graphics (24 December 2026), with 4 processors and 6 GB of memory:

- `create`, `create` with other options, `--recreate`, `run` with its exit code, a port, and file changes seen inside.
- `bootstrap.sh` from nothing, including the pinned builder image (about 10 minutes on a busy computer), and a second time (4 seconds).
- Containers inside: files of `--user "$(id -u)"` and after a `chown` belong to you; the network works.
- `just pty-helper test` and `build` in the builder image.
- `just test-all`, not yet in one run without a fault. A first run passed every step up to the scripts' own tests, where
  seven files failed; six passed after repairs, and the seventh (`app-sync-plan`) when run again. Of the 28 app suites 21
  passed at once and six more after repairs or a second run: some tests have a limit of 5 seconds, which a busy
  computer misses. Open: one of Studio's sound tests finds a click in the mix with ffmpeg 9.1.
- Skipped there: what needs a desktop (title bars, words drawn into a video) or the capacity service of AppMageOS.

With KVM (25 December 2026):

- On AppMageOS 0.4.0-alpha.1 itself, in a VM: `bootstrap.sh` outside names the container and stops; `create` from nothing
  (7 minutes), `run`, KVM may be used, new files belong to you, `remove` and `remove --with-data` leave nothing behind.
- A whole development image: `just build-os dev` in `/runtime/os` with 8 processors took 55 minutes on a busy computer. The
  image started in a VM inside the container, without a graphics card, up to the live desktop.

Not tried yet: the graphics card, `--display`, `--ssh-agent` and `just instance` in the container.

## What still needs the computer itself

- **USB.** Writing a USB stick, giving a USB device to a VM and changing udev rules need rights your account doesn't
  have. Files writes a stick's files; for a raw image use another computer.
- **Release signing** with the hardware key, and everything else in the release process.
- **Kernel settings**, such as the number of files that can be watched (`fs.inotify`), are the computer's.
- **Services of the system.** The container has no systemd: checks of running units happen in a VM or on a second computer.
- **The running system.** `just sync` works on a VM or another computer that runs a development image, not on the
  AppMageOS you are sitting at.
