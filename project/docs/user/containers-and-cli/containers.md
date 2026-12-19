---
title: OCI Containers (Podman)
description: Running Podman containers, Quadlets, and background services.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# OCI Containers (Podman)

Running Podman containers, Quadlets, and background services.



## Running OCI Containers

AppMageOS uses rootless **Podman** as its container engine:

```bash
podman run -d --name nginx-test -p 8080:80 docker.io/library/nginx:alpine
```

Container services registered via AppCenter are managed automatically as per-user `systemd` Quadlet units under `~/.config/containers/systemd/`.

