---
title: Developer Secrets
description: Where locally held credentials live in a checkout, and what each one is for.
guide: developer
version: 0.1.0
last_updated: 2026-12-19
maturity: preview
---

# Developer Secrets

Credentials a developer's own machine needs (OAuth client secrets, signing key
references) live under `.secrets/` at the repo root. The folder is ignored by
Git and is never committed. Each purpose has one flat `KEY=value` `.env` file.
Nothing here is read by the built OS image at run time, except the Online
Accounts credentials that a build copies into the image; these are inputs to
the build scripts running on your own workstation.

Each script that needs one of these files names the file it looks for and reads
it when present. Where it makes sense it falls back to variables already in the
environment, so CI can export the same variables instead of using a file.

A fresh clone needs none of them to build a development image.

## Files

| File | Used by | Contents |
|---|---|---|
| `.secrets/online-accounts.env` | `scripts/build-os.sh`, `scripts/sync-all.sh` | OAuth application credentials for the Online Accounts subsystem, used by dev and release builds. A profile-specific `.secrets/online-accounts.<profile>.env` overrides it when present. |
| `.secrets/build.env` | `scripts/lib/release-signing.sh`, `scripts/build-os.sh` | Local build settings and release signing key references (see below). Never the keys themselves. |

## `.secrets/online-accounts.env`

```
APPMAGE_GOOGLE_CLIENT_ID=<client ID>
APPMAGE_GOOGLE_CLIENT_SECRET=<client secret>
```

Each key must appear exactly once. Without this file a development image still
builds, but signing in to Google accounts is unavailable until you add an OAuth
client of your own. A release build refuses to start without it.

## Release signing keys

OS updates and the downloadable image are signed with ECDSA P-384 keys held in
a PKCS#11 hardware key (see
[Release Engineering §7](../../architecture/specs/release-engineering.md#7-signing)).
`.secrets/build.env` names them, quoted because the URIs contain `;`:

```bash
APPMAGE_PKCS11_MODULE='/usr/lib/opensc-pkcs11.so'
APPMAGE_UPDATE_SIGNING_KEY='pkcs11:token=...;id=%08;type=private'
APPMAGE_DOWNLOAD_SIGNING_KEY='pkcs11:token=...;id=%09;type=private'
```

A test release may point either variable at a private key file instead; its
public half must then be in the matching trusted-key directory, or signing is
refused. Development images do not need these keys: the build makes a local dev
signing key (`mkosi.key` / `mkosi.crt`) on first use.
