---
title: Network & Connection Issues
description: Diagnosing Ethernet, Wi-Fi, and DNS problems.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# Network & Connection Issues

Diagnosing Ethernet, Wi-Fi, and DNS problems.



## Network Diagnostics

```bash
# The network adapters, their state and addresses
networkctl status --all
# The DNS servers in use
resolvectl status
```

