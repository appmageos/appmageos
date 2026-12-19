---
title: AppCenter Installation Issues
description: Fixing package download and installation errors.
guide: user
version: 0.1.0
last_updated: 2026-12-17
maturity: preview
---

# AppCenter Installation Issues

Fixing package download and installation errors.



## AppCenter Diagnostics

Clear local catalog cache:
```bash
rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/appmage/app-center/"   # /var/cache/appmage/users/<uid>/appmage/app-center
```

