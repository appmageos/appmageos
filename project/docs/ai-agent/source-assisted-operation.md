---
title: Source-Assisted AppMageOS Operation
description: How agents use shipped source as bounded implementation evidence when commands and focused guides are insufficient.
guide: developer
version: 0.2.0
last_updated: 2026-09-13
maturity: preview
topic_id: agent.source
token_budget: 1100
---

# Source-assisted AppMageOS operation

AppMageOS ships inspectable web-runtime application source under
`/usr/share/appmage/web-runtime/apps/`. Use it when command help and the focused
runtime guide do not establish behavior.

Start with `os-cfg projects source locate <topic-id> --json` to obtain the
owning root, relative path, important symbols, and live availability without
searching the whole source tree. Use `os-cfg projects source list --json` to
see every source root declared by the immutable guide manifest.

## Efficient investigation order

1. Run `os-cfg <category> -h` and inspect current state.
2. Search this guide manifest for the narrow topic.
3. Locate the owning app/service/RPC/component below.
4. Search for the exact method, component, event, or configuration key.
5. Read only the surrounding implementation and its validation schema.
6. Check nearby tests when they are available in a source checkout.

Useful installed roots:

- `/usr/share/appmage/web-runtime/apps/system-ui-server/src/bin/os-cfg.js` —
  current CLI definitions;
- `/usr/share/appmage/web-runtime/apps/system-ui-server/src/server/rpc/` —
  decorated session RPCs;
- `/usr/share/appmage/web-runtime/apps/system-ui-server/src/server/services/` —
  domain services;
- `/usr/share/appmage/web-runtime/apps/system-ui-server/src/client/` — built-in
  application components;
- `/usr/share/appmage/ui-controller/batches/` — installed UI batch fixtures.

Other app source roots may appear under `/usr/share/appmage/web-runtime/apps/`.
List before assuming a path exists.

## Bounded source commands

```text
os-cfg projects source locate agent.automation --json
os-cfg projects source read system-ui src/server/automation/AutomationCatalogService.js --start-line 1 --line-count 120 --json
os-cfg projects source search runBatch --root system-ui --path src --limit 20 --json
```

Reads return at most 200 lines. Literal searches inspect at most 2,000 eligible
text-source files and return at most 100 matching lines. Paths are relative to
manifest-declared roots; absolute paths, traversal, and escaping symlinks fail
closed. These commands inspect source but never mutate it.

## Evidence rules

- Installed code proves implementation detail for that build, not product
  policy or future compatibility.
- Architecture docs state intended contracts but may describe planned work.
- Runtime capability/help plus successful state verification proves current
  availability.
- When docs and code differ, use the safest current behavior and report the
  discrepancy rather than silently choosing the convenient interpretation.
- Never modify `/usr` in place. Make source changes in an authorized project
  checkout, validate them, and deliver them through the normal build/update
  path.
- Never search or print secret stores, credentials, tokens, private messages,
  or unrelated user files while investigating an implementation.

`os-cfg projects source ...` is the supported bounded inspection surface.
Confirm it exists in `os-cfg projects commands --json` because documentation
for a newer build is not proof that an older installed build provides it.
