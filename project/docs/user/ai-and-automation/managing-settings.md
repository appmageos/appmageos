---
title: Managing Settings via CLI
description: Querying and updating OS configuration settings programmatically.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# Managing Settings via CLI

Querying and updating OS configuration settings programmatically.



## Querying & Updating Settings

```bash
# Query current keyboard settings
os-cfg rpc call OSConfigurationRpc.getSettings '{"name":"keyboard"}' --uid 1000

# Update dock position to Left
os-cfg rpc call OSConfigurationRpc.updateSettings '{"name":"dock","values":{"position":"left"}}' --uid 1000
```

