---
title: RPC Events and UI Automation
description: Debug per-user RPCs, event streams, production transpilation, and semantic UI automation.
guide: developer
version: 0.1.0
last_updated: 2026-12-03
maturity: preview
---

# RPC Events and UI Automation

The `os-cfg` debugger connects directly to `/run/appmage/sessions/<uid>/transport.sock`. This isolates transport and RPC failures from browser-gateway issues.

```bash
os-cfg rpc call WallpaperRpc.getWallpapers --uid 1000
os-cfg rpc shell --uid 1000
os-cfg rpc events --uid 1000 --subscribe desktop.config
```

Production loads decorator-bearing RPC modules from `.transpiled.mjs` output. After a server RPC edit, run inside the guest:

```bash
os-cfg rpc transpile --all --reload
```

## Event ordering contract

The server must persist and increment a strictly increasing sequence for every emitted event, including socket-specific facades. The native client drops packets whose sequence is not greater than the last processed value.

## Concurrent requests on one connection

A connection's frames are read in order. Inbound events (terminal input and the like),
subscribe and unsubscribe are handled strictly in that order. RPC requests only *start* in
order and then run concurrently, at most `maxConcurrentRpc` (default 32) per connection,
after which the reader waits for one to finish (`SessionServer#dispatchRpc`). Until
2026-12-03 every RPC was awaited before the next frame was read, so one long call (an
Assistant turn) held Stop, steering, Interrupt and status on that window until it ended.
Do not rely on two RPCs from one window finishing in the order they were sent; await the
first if the second depends on it.

## UI controller

Prefer semantic controller actions to pointer coordinates:

```bash
os-cfg ui surfaces --uid 1000
os-cfg ui wait-ready desktop --uid 1000
os-cfg ui batch desktop-ready --surface desktop --uid 1000
```

The greeter uses UID 966. Desktop and installer development surfaces normally use UID 1000. When several windows expose the same logical surface, pass the reported instance ID.
