---
title: Developer Secrets
description: Where locally held credentials live in a checkout, and what each one is for.
guide: developer
version: 0.1.0
last_updated: 2026-12-23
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

### Microsoft accounts

Microsoft needs an app registration too, but a desktop app has no secret there,
so its ID is public and belongs in the source:
`REGISTERED_CLIENT_ID` in
`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/MicrosoftProvider.js`.
AppMageOS has one. For a build of your own under another name, register your own
app. While the ID is empty, Settings lists Microsoft as not available yet and
starts no sign-in. To register an app in the
[Microsoft Entra admin center](https://entra.microsoft.com) (App registrations), signed in with a work account of your tenant (an app that was
registered with a personal account [can't be publisher
verified](https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview)):

1. Supported account types: accounts in any organizational directory and
   personal Microsoft accounts.
2. Platform "Mobile and desktop applications", redirect URI
   `http://localhost/auth/callback/oauth`. Microsoft accepts any port of it.
3. API permissions, Microsoft Graph, delegated: `User.Read`, `offline_access`,
   `openid`, `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite`,
   `Contacts.Read`. Create no client secret. The table below says what each is for.
4. Copy the "Application (client) ID" into `REGISTERED_CLIENT_ID`.

Each permission is asked for because a function uses it. One that nothing uses is
taken out, and a new one gets a line here. The files are below
`subsystems/web-runtime/apps/system-ui-server/src/server/`.

| Permission | What uses it |
|---|---|
| `openid` | The standard permission of a sign-in; it opens no mail, calendar or contacts |
| `offline_access` | `refreshToken()` in `accounts/providers/MicrosoftProvider.js`: the account goes on working after an hour |
| `User.Read` | `verifyConnection()` and `contactsOwner()` there: the account's address and whose contacts these are |
| `Mail.ReadWrite` | `change()`, `createFolder()`, `deleteFolder()` and `empty()` in `mail/boxes/GraphMailbox.js`; `sendMessage()` in `MicrosoftProvider.js` makes the draft and adds its files |
| `Mail.Send` | `sendMessage()`, its last step |
| `Calendars.ReadWrite` | `createCalendarEvent()`, `updateCalendarEvent()`, `deleteCalendarEvent()` and `respondCalendarEvent()` in `accounts/calendars/GraphCalendars.js` |
| `Contacts.Read` | `fetchContacts()` and `contactsGone()` in `MicrosoftProvider.js`. Contacts are not changed at Microsoft |

To try another registration, set `APPMAGE_MICROSOFT_CLIENT_ID` in the
environment of the session server. Each account keeps the ID it signed in with, so
after a change of `REGISTERED_CLIENT_ID` only new sign-ins use the new one. Don't
delete the old registration: the accounts that use it would have to sign in again.

Without publisher verification Microsoft shows the app as "unverified", and an
organization's users need their administrator's approval. Verified or not,
[Microsoft's recommended setting](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-app-consent-policies)
leaves mail, calendar and contacts to administrators.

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
