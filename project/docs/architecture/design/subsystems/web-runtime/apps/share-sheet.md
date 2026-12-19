---
title: Share Sheet (Send To)
description: Product and architecture specification for the system share sheet — apps declare share targets, content moves by handle, direct share to people, Assistant and third-party/web-app support.
guide: architecture
version: 0.1.0
last_updated: 2026-12-06
maturity: concept
status: proposed
---

# Share sheet ("Share" / "Send to")

Requirement (2026-12-06): a "share with" / "send to" service like Android's; apps must
support it and the Assistant can use it too. Built in three phases (§9). Package format and publishing of
third-party targets is decided separately; this spec does not decide it. Related: [Open With routing](../../../../subsystems/web-runtime/apps/open-with-routing-and-integration.md),
[app-spec §11](../app-spec.md) (permissions, SDK, third-party apps).

## 1. What we learned (2025/26)

- **Android Sharesheet:** apps receive `ACTION_SEND`/`SEND_MULTIPLE` by intent filters (MIME types).
  Direct Share (people/conversations at the top) comes only from **Sharing Shortcuts**
  (ShortcutManager, long-lived, unique ids); the old `ChooserTargetService` is deprecated since API 30
  and ignored from Android 12. The row shows a fixed number of targets ranked by the system; messaging
  apps improve rank by reporting message usage and pushing conversation shortcuts.
- **iOS share sheet:** suggested people row, app row, action list (Copy, Save to Files, Print,
  Add to…), share extensions run sandboxed with only the shared items.
- **Web Share API / Web Share Target:** `navigator.share({title,text,url,files})` from a page; an
  installed web app declares one `share_target` in its manifest (`action`, `method`, `enctype`,
  `params`, `files: [{name, accept}]`); files need `POST` + `multipart/form-data`; receivers must
  validate input.
- **Linux desktop:** xdg-desktop-portal has no share portal today; we define our own and can map a
  future portal onto it.

## 2. User stories

1. In any app I press Share (or right-click a file → Share) and see, within a blink: people I share
   with most, then apps that accept this content, then actions (Copy, Save to Files, Print, Quick Look,
   Send to my other machine).
2. Sharing a screenshot to Priya on WhatsApp is two clicks: Share → Priya (WhatsApp).
3. The receiving app opens straight into a composer with the content attached; I can still edit
   before it sends — sharing never sends by itself.
4. "Send this to Priya" / "share this screenshot on WhatsApp" works through the Assistant, which
   shows the composed message and asks before it leaves the machine.
5. Third-party and web apps can be share targets and can share out, without seeing anything I didn't
   share.

## 3. UI sketch

- A system overlay sheet (transient surface host, anchored to the invoking button on wide screens,
  bottom sheet on narrow ones), owned by the shell so no app can draw a fake one.
- **Preview strip:** what is being shared (thumbnail/file names/text excerpt/link title), item count,
  an optional "Add a message" field when the target supports it.
- **People row:** up to 8 avatars with the channel badge (Chat, WhatsApp, Mail, Phone/SMS), ranked.
- **Apps row:** apps whose share targets accept every item, each optionally with sub-actions ("Post
  to chat", "Attach to new email", "Add to project", "Open in Studio"); a "More" grid.
- **Actions list:** Copy, Save to Files…, Print, Quick Look, Send to my machine…, (later) Nearby /
  Phone.
- Search box at the top filters people and apps; keyboard navigable; Escape closes.

## 4. Data model

```
SharePayload  { id, items:[ {kind:"text"|"url"|"image"|"file", mime, title?, text?, url?,
                 handle?:FileHandle, size?} ], source:{appId, windowId}, createdAt, expiresAt }
ShareTarget   { appId, id, label, icon, accepts:{kinds:[...], mimes:["image/*",...], maxItems?,
                 maxSize?}, handler:{kind:"frontend"|"backend", command}, people?:boolean }
PersonTarget  { personId (contacts), channel:"chat"|"whatsapp"|"mail"|"phone", address,
                 appId, label, avatar, lastUsed, count }
ShareRanking  { key:`${channel}:${personId}`|appId, score (exp-decayed counts), updatedAt }
```

- Targets come from manifests: `"shareTargets": [{ id, label, accepts, handler }]` in `app.json`
  (first-party now; third-party via the third-party package format). The index is built at install/app
  registry load and cached in memory (no per-open scan).
- Person targets are published by messaging apps (Chat, WhatsApp bridge, Mail, Phone) as "sharing
  shortcuts" — the conversations they want surfaced — and ranked by the OS from share history plus the
  app-reported message usage, like Android's Sharing Shortcuts.

## 5. Services and RPCs

### 5.1 ShareService (session runtime)

- `open(payload)` stores the payload (in memory, 10 min expiry), computes matching targets, opens the
  sheet, and returns when the person picks (or cancels).
- Content moves **by handle**: files are passed as `appmageFS` handles scoped to the receiving app
  (read-only unless the target needs a copy), the same mechanism Open With uses; text/URLs are passed
  as values. The target receives only the shared items and the source app id — never paths it
  wasn't given, never the source's other data.
- Delivers to the target's handler: a front-end command (opens/focuses its window with the payload)
  or a backend command (windowless, e.g. "Save to project"). Receivers validate input (size, MIME
  sniffing, URL scheme allow-list: http, https, mailto, tel).
- Records the outcome for ranking only when the person completed the share in the target (the
  target reports `share.completed`), not merely on pick.

### 5.2 RPCs (`ShareRpc`)

| Method | risk | permission |
|---|---|---|
| `getTargets({items})` — people, apps, actions for this content | read | none for the person; `share` for apps |
| `share({items, target?})` — open the sheet (or deliver to a chosen target) | local-write | none (person-initiated, user gesture) / `share` for apps |
| `deliver({payloadId, target, message?})` — open the target composer | local-write | system only |
| `reportCompleted({payloadId})` (target app) | local-write | `share-target` |
| `publishPeople([...])` (messaging apps) | local-write | `share-target` + `contacts` |
| `getRanking`, `resetRanking` (Settings › Privacy) | read / destructive | system only |

Sharing from an app requires a user gesture in that app's window (checked by the shell) unless the
app holds a granted `share` permission; this stops an app from popping sheets at will.

## 6. Agent commands and Assistant behaviour

- `share.targets` (what can receive this content), `share.to` (`{content, target | person, channel?,
  message?}`), `share.save-to-files`, `share.copy`, `share.print`.
- Content references come from the Assistant's context: "this" = the focused window's selection or
  document, the latest screenshot, a file named in the conversation, the Browser's current page.
- `share.to` opens the target's composer with the content and message filled, then reports what is
  ready. **Sending** remains the target's outward action, so it follows the outward-approval rules
  (always asks unless the person's profile allows that channel), and ClaimCheck only reports "sent"
  after the target confirms.
- People are resolved through Contacts with the same disambiguation as calls/messages ("Priya —
  WhatsApp or email?").

## 7. Security

- The sheet is a shell-owned system surface: apps cannot render or script it; picks require real
  input (or the Assistant's approved action).
- Least data: handle-scoped file access; payloads expire; targets get no source data beyond the items.
- Third-party targets: declared in the manifest, shown with their name and trust level; a side-loaded
  target never appears in the people row. Web apps use Web Share Target semantics (validated
  `multipart/form-data` POST to their pinned origin) and `navigator.share()` maps to the sheet; no OS
  API is exposed to them (app-spec §11, web apps).
- The ranking store is local, per user, clearable, and never sent anywhere.

## 8. Performance

- Sheet visible in ≤ 150 ms (overlay speed budget): target index and ranking precomputed and
  cached in memory; thumbnails generated lazily after first paint; people avatars from the contacts
  cache.
- No work on app start beyond reading `shareTargets` from manifests already loaded by the registry.

## 9. Phases

1. **Phase 1:** ShareService, ShareRpc, the sheet surface, manifest `shareTargets` for first-party
   apps (Files, Mail, Chat, WhatsApp, Notes/Text Editor, Photos, Studio, Projects), Copy / Save to
   Files / Print / Quick Look, handle-based delivery, Assistant `share.*` commands, docs, corpus.
2. **Phase 2:** person targets published by Chat/WhatsApp/Mail/Phone, ranking, the people row, Share
   buttons in Screenshot (after capture), Browser (page/link/image), Photos, Files context menu,
   Studio exports, Settings › Privacy reset.
3. **Phase 3:** third-party share targets and `share()` through the SDK (per the third-party
   package format), web apps via Web Share API / Web Share Target, "Send to my machine" over Supernet,
   later Nearby/phone.

## 10. Assistant corpus cases

`share.screenshot-whatsapp` (asks before sending, then sends after approval), `share.file-to-mail`
(composer opened with attachment, reply says it's ready, not sent), `share.copy-link`,
`share.save-to-files`, `share.print-doc`, `share.which-targets` ("where can I share this?"),
`share.ambiguous-person` (two Priyas → asks), `share.channel-choice` ("WhatsApp or email?"),
`share.no-target` (unsupported content → says so), `share.refuse-send-without-approval`,
`share.no-false-sent` (target fails → doesn't claim sent), `share.voice-send` (voice profile).

## 11. Open questions

1. Should Assistant shares to a person whose channel you've used before still ask every time, or be
   allowed per channel in the permission profile?
2. People row: include WhatsApp contacts from the bridge by default?
3. "Send to my machine" in phase 3 — or earlier, since Supernet exists?
4. Should apps be allowed to share without a user gesture with a grant at all, or never?

## Decisions (2026-12-06)

- Sharing is a universal OS service, as on Android: any app (first-party, installed, web) can share
  content to any other app or person through it, and receive shares it declares; the Assistant can
  operate all of it: list targets for content, share to an app or person, open the sheet for the
  person, set or clear default targets, manage which apps receive shares, manage the people row and
  show or clear share history.
- The Assistant asks before each send to a person by default; the person can allow a channel and person
  ("always allow WhatsApp to Priya"), shown and revocable in Settings.
- WhatsApp contacts appear in the people row when WhatsApp is linked.
- "Send to my other machine" moves to phase 2.
- An app opens the sheet only after the person's click, unless it holds a granted permission to open it
  on its own.
