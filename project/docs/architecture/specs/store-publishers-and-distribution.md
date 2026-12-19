---
title: Store publishers, app information and distribution
description: Who may publish to the AppMageOS Store (publisher approval, type and contact), what every app must tell people, and who receives it (testers, link only, public). Spec for 0.3.
guide: architecture
version: 0.1.0
last_updated: 2026-12-18
maturity: planned
---

# Store publishers, app information and distribution

## 0. The requirement

- Store accounts are approved before they may submit; submitting and publishing happen only from
  an approved account.
- A submission collects everything needed to publish an app, following the practice of other app
  stores. Work this needs inside the image is finished before the release build.
- An app can be published to a limited group (beta testers) instead of everyone, under the
  publisher's control.
- A publisher has a type (company, individual, …) and contact information. Checks are moderate in
  0.3.
- The agent knows whether the account is approved to publish, or guides the user to apply for
  publisher status in the Store.

Organization-only distribution (apps for one company's people) is **after 0.3**, since checks are
moderate in 0.3. Everything below marked *(addition)* goes beyond these requirements.

## 1. Today (checked 2026-12-18)

- Any signed-in OSPortal account becomes a publisher on its first store call
  (`StoreService` creates `{status: 'active'}`); an operator can only suspend afterwards.
- Every submission runs automatic checks and then waits for an operator (`autoReview: false`), so
  nothing is public without a person approving it. The gap is *who* may submit, not *what* gets out.
- A submission carries a description, category, icon and up to 5 screenshots. No privacy policy,
  support contact, data-use statement, age rating or release notes.
- Everything published is public (`catalog.json`). No testers, no unlisted apps.
- The agent has `app store status` (signed in, publisher, upload key) and `create publish`; neither
  knows about approval.

## 2. What other stores do, and what we take

| Practice | Google Play | Apple | AppMageOS 0.3 |
|---|---|---|---|
| Account type | Personal / Organization, fixed once chosen | Individual / Organization | Individual / Organization, changed only by an operator |
| Contact | Verified email; organizations also phone + website | Legal entity, contact | Verified email for all; organizations also phone + website |
| Organization proof | D-U-N-S number, website ownership | D-U-N-S | Website + work email checked by the operator *(moderate: no D-U-N-S)* |
| Account approval | Verification before publishing | Enrollment review | Operator approves each publisher once |
| Privacy policy URL | Required | Required | Required |
| Support contact | Required email | Support URL required | Support email or URL required |
| Data use | Data safety form | Privacy "nutrition label" | Short data-use statement (§4) |
| Age rating | Questionnaire | Questionnaire | Four questions (§4) |
| Release notes | Per release | Per version | Per version |
| Testing | Internal (100 testers, no review), closed, open | TestFlight internal (no review) / external (beta review) | Testers (≤100, automatic checks only) |
| Unlisted | Not on Play (closed tracks instead) | Unlisted apps by request | Link only, fully reviewed |

Sources: [Play account types](https://support.google.com/googleplay/android-developer/answer/13628312),
[Play contact requirements](https://support.google.com/googleplay/android-developer/answer/10840893),
[Play testing tracks](https://support.google.com/googleplay/android-developer/answer/9845334),
[App Store app information](https://developer.apple.com/help/app-store-connect/reference/app-information/app-information),
[App Store privacy](https://developer.apple.com/help/app-store-connect/reference/app-privacy),
[TestFlight test information](https://developer.apple.com/help/app-store-connect/test-a-beta-version/provide-test-information/).

## 3. Publisher accounts

### 3.1 Application (once per account)

A signed-in account applies once ("Become a publisher" in App Center, or the agent, §6). Fields:

| Field | Individual | Organization | Shown publicly |
|---|---|---|---|
| Type | individual | organization: company, non-profit, government, education | yes |
| Publisher name | their name or brand | the organization's legal or trading name | yes |
| Country | required | required | yes |
| Contact email | the account's verified email by default | a work email on the organization's domain, not a free mail domain *(addition)* | no (support contact per app is public, §4) |
| Phone | optional | required | no |
| Website | optional | required | yes |
| Address | – | city and country *(moderate: no street address)* | no |
| What they will publish | one or two sentences | one or two sentences | no |
| Publisher terms | accepted, with the terms version | same | no |

Private fields are seen only by the publisher and operators, never in a public feed or log.

### 3.2 States

`applied` → `approved` | `rejected` (with a reason; they may apply again after fixing it) ·
`approved` → `suspended` (reason; existing apps stay installable unless also taken down) → `approved`.

- **Only `approved` publishers can register upload keys, submit, manage testers or change listings.**
  Every StoreRpc write checks it (`PUBLISHER_NOT_APPROVED`, with the state and the next step).
- Before approval a person can still create, check and install their creation **on their own
  computer** (unsigned/local packages as today).
- Changing type, name or website after approval goes back to the operator *(addition: the name is
  what people trust)*.

### 3.3 Operator

The portal operator console (`/operator/store`) gets a **Publishers** list: applications waiting,
with every field, the account's age and sign-in history *(addition)*; Approve / Reject (reason) /
Suspend / Restore. Each decision is audited and emailed to the applicant. AppMage's own publishing
account (type organization, name "AppMage") is approved first.

### 3.4 Existing publishers *(addition)*

Publishers with a live app on 2026-12-18 become `approved` with the fields they lack marked
missing; App Center and `app store status` ask them to complete the profile. Accounts that never
published become `none` (must apply).

## 4. App information

Required on the first submission of an app (and kept for later versions unless changed):

| Field | Rule |
|---|---|
| Name, icon, category, description, 1–5 screenshots | as today |
| Privacy policy | an https URL; App Center offers a generated simple policy page for apps that send nothing off the computer *(addition)* |
| Support contact | email or https URL; public |
| Data use | "Sends nothing off this computer" **or** what is sent (from a fixed list: account info, contacts, messages, files, location, usage, crash reports, other) and where to (the publisher / third parties) — checked against the package's declared network permissions *(addition)* |
| Age rating | four yes/no questions: violence, sexual content, gambling, user-to-user chat → Everyone / 12+ / 16+ / 18+ |
| Permission reasons | one line for each sensitive permission the package declares (the review already lists them) |

Per version: **What's new** (release notes, required from the second version on).

Shown in App Center details and the portal listing: publisher name, type, website, support contact,
privacy policy, data use, age rating, what's new.

Apps already live: missing fields show "Not provided by the publisher" and become required on their
next version.

## 5. Who gets the app (distribution)

Each version is released to one audience; the publisher chooses on submit and can change it later.

| Audience | Who can see and install | Review | Limits |
|---|---|---|---|
| **Testers** | People the publisher invites by their AppMage account email | Automatic checks (format, signature, permissions, AI review when on); **no human review** | 100 testers per app; a version stays testers-only until promoted |
| **Link only** | Anyone with the app's link; not in search or the catalog | Full review, as public | – |
| **Public** | Everyone | Full review | – |

- **Testers** accept an invitation (App Center notification / email) before the app appears in their
  App Center under "Testing". They can leave a test. They can send feedback to the publisher
  (text, goes to the support contact) *(addition)*.
- **Promote:** a tested version can be submitted for public (or link-only) review without a new
  upload; the package is the same, so its checks stand and the operator reviews it.
- **Publisher controls:** invite/remove testers, promote, pause a version (no new installs), take an
  app down. Taking down uses the existing kill-list path only when the operator does it for safety.
- **Safety:** a testers-only app is still store-signed and covered by the kill list; testers see a
  "Test version" label and the publisher's name before installing.
- **Feeds:** testers-only and link-only apps are never in the public `catalog.json` or search.
  Installing them goes through an authenticated `StoreRpc.getDownload` that checks the audience and
  returns the package and repository location for that person only *(addition: the current public
  repository URLs must not reveal them)*.

**After 0.3:** organization-only apps (an organization's members), staged rollout by percentage,
paid apps, regional availability, team members on a publisher account.

## 6. The agent

One definition for os-cfg and the Assistant's `os` tool:

- `app store status` also returns `publisher: {state, type, name, missing[], reason?, nextStep}`.
  `nextStep` is a plain sentence: "Apply to become a publisher in App Center › Publish" /
  "Waiting for AppMage to approve your publisher account" / "Your application was rejected: <reason>".
- `create publish` checks the state first. When not approved it does **not** submit: it returns
  `PUBLISHER_NOT_APPROVED` with `nextStep`, and the Assistant tells the person and offers to open
  App Center at the application (or to fill it in with them, §3.1, asking before sending — outward).
- New commands: `app store publisher apply|show|update` (outward, asks), `create testers
  list|invite|remove`, `create promote <app> --to public|link`, `create pause|resume <app>`.
- `create publish` gains `--audience testers|link|public` (default testers for a first version
  *(addition: safest default)*) and fills the §4 fields from the creation's metadata, asking the
  person for what is missing.
- The common agent guide topic for the Store states the rule: check `app store status` before
  publishing; never try to publish for an account that is not approved.

## 7. Where the work is

| Part | Image (must land before the release build) | Portal (OSPortal, deploy with approval) |
|---|---|---|
| Publisher application + state | App Center "Become a publisher" form, status card; agent commands | Publisher model, StoreRpc apply/get/update, approval checks on every write, operator Publishers page, emails |
| App information | Publish form fields, details page sections; `create publish` fields | Submission/listing fields, validation, catalog fields |
| Audiences | Publish audience choice, tester management, "Testing" list, test label, authenticated install path | Audience on versions, testers + invitations, promote/pause, catalog/search filtering, authenticated download |
| Agent | status/nextStep, refusals, new commands, guide topic, catalogue regenerated | – |

## 8. Done when

1. A new account cannot submit (`PUBLISHER_NOT_APPROVED`); after it applies and the operator
   approves it, it can. Proven on a test VM against a local portal, then on the production server after approval.
2. An organization application without phone or website is refused with the field named.
3. A first submission without privacy policy, support contact, data use or age rating is refused
   with each missing field named; App Center shows them on the details page.
4. A testers version installs for an invited tester, is invisible to everyone else (catalog,
   search, direct download), and can be promoted to public through review.
5. `app store status` and `create publish` give the right `nextStep` in each state; the Assistant
   tells a not-approved person how to apply instead of failing.
6. Existing live apps keep installing and updating.
7. Tests for each RPC rule, the os-cfg/tool parity test and the catalogue check pass.
