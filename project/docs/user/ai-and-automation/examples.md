---
title: Automation Examples & Recipes
description: Sample bash scripts and AI agent integration recipes.
guide: user
version: 0.1.0
last_updated: 2026-08-11
maturity: preview
---

# Automation Examples & Recipes

Sample bash scripts and AI agent integration recipes.



## Sample AI Agent Automation Script

```bash
#!/bin/bash
# AI Agent Recipe: Set Dark Theme and Launch Terminal
os-cfg rpc call OSConfigurationRpc.updateSettings '{"name":"appearance","values":{"theme":"dark"}}' --uid 1000
os-cfg rpc call DesktopAppRegistryRpc.launchApp '{"appId":"org.appmage.terminal"}' --uid 1000
```

