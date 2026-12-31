---
title: OCI Containers (Podman)
description: Running Podman containers, Quadlets, and background services.
guide: user
version: 0.2.0
last_updated: 2026-12-24
maturity: preview
---

# OCI Containers (Podman)

Running Podman containers, Quadlets, and background services.



## Running OCI Containers

AppMageOS uses rootless **Podman** as its container engine:

```bash
podman run -d --name nginx-test -p 8080:80 docker.io/library/nginx:alpine
```

The `docker` command runs Podman too. Write the full name of an image, `docker.io/library/nginx` rather than `nginx`.

### Programs that expect Docker

Editors, test tools and `docker compose` files that look for Docker find it in a Terminal tab: Podman answers in its place, starts when it is asked and stops when it is idle. There is nothing to turn on.

Containers started this way run as you. They can reach the files you give them, but not other people's files, and they have no administrator rights on the computer. Don't pass the socket on to a container you don't trust: it could then start containers in your name.

To switch this off for your account, run `systemctl --user mask --now podman.socket`; `systemctl --user unmask podman.socket` allows it again from your next sign-in. The `podman` command works either way.

Container services registered via AppCenter are managed automatically as per-user `systemd` Quadlet units under `~/.config/containers/systemd/`.

