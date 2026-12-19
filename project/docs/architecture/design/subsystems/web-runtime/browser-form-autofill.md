---
title: Browser Form Autofill (Addresses and Cards)
description: Planned specification for Browser autofill of address profiles and payment cards at Chrome parity, its security rules, Assistant permission, commands, tests and slices (Browser phase 5c).
guide: architecture
version: 0.2.0
last_updated: 2026-12-13
maturity: planned
status: draft
---

# Browser Form Autofill (Browser phase 5c)

Status: **specification only, no code yet.** This builds on the saved-logins
design (Browser phase 5b, see the Browser developer guide) and reuses its rules:
keyring-backed storage bound to the Browser profile, a trusted human choice or
a permission-checked Assistant request before delivering any value. Rule IDs
(`B-AF-*`) are what the tests cite.

## 1. Chrome behaviour we match, and where we differ

Researched 2026-12-13 against Chromium's public docs:

- **Classification**: Chrome reads the HTML `autocomplete` tokens first
  ([WHATWG autofill field names](https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#autofill)),
  then local regex heuristics on label, `name`, `id` and placeholder, then
  crowd-sourced server predictions. A form without explicit tokens needs at
  least three recognised address fields before Chrome offers address fill.
  Chrome largely ignores `autocomplete="off"` for address and card fill.
- **Whole-section fill**: picking one suggestion fills every classified field
  of the same section (`section-*`, `shipping`/`billing`, or the form). Fields
  the person already typed are not overwritten.
- **Cards**: card fill is offered on secure pages only. Chrome can ask for
  device authentication ("Verify it's you to autofill payment methods") before
  a card fills. Chrome may store the CVC when the person allows it.
- **Frames** ([Autofill across iframes](https://chromium.googlesource.com/chromium/src.git/+/lkgr/docs/security/autofill-across-iframes.md)):
  a field in another frame is filled only if it has the same origin as the
  focused field, or the same origin as the top-level page. Credentials never
  fill across frames, and sensitive card data is not filled across origins.
  A `shared-autofill` permission-policy opt-in is proposed but not shipped.

**Deliberate differences**:

| Chrome | AppMageOS | Reason |
| --- | --- | --- |
| May store the CVC | Never stores the CVC (B-AF-DATA-3) | A stored CVC turns a leaked keyring into a usable card. The person types it each time. |
| Card re-auth is an optional setting | Re-auth for manual card fills (B-AF-UX-8) | Assistant use follows the saved-password gate in §6. |
| Server field predictions | Local heuristics only | No form contents leave the machine. |
| Data shared across Chrome profiles via account | Bound to one Browser profile (B-AF-DATA-4) | Same isolation contract as saved logins. |

## 2. Data

### 2.1 Address profile fields

`fullName` (with derived `givenName`, `additionalName`, `familyName` for split
forms), `organization`, `addressLines` (1-3 lines; also served joined as
`street-address`), `dependentLocality`, `city` (`address-level2`), `region`
(`address-level1`, stored as typed and matched to option values or names in
selects), `postalCode`, `country` (ISO 3166-1 alpha-2), `phone` (stored as
typed plus an E.164 form when the country allows parsing), `email`.

### 2.2 Card fields

`cardholderName`, `number` (digits only, Luhn-valid), `expiryMonth`,
`expiryYear` (four digits). Derived, never stored separately: `network`
(Visa, Mastercard, Amex, RuPay, Discover, ... from the IIN range) and
`lastFour`.

### 2.3 Storage rules

- **B-AF-DATA-1** Entries live in the OS default keyring (the Wallet), in the
  same database the saved logins use, with kinds `browser-address` and
  `browser-card`. Only the Browser backend selects that database, as for
  logins. No caller-supplied database path.
- **B-AF-DATA-2** The whole entry (all fields) is the encrypted secret value,
  stored as JSON. Item attributes hold only `kind`, `browserProfileId`
  (omitted for Default, as for logins), `nickname`, and for cards `network`
  and `lastFour`. A keyring listing (`KeyringRpc.getSecrets`, which returns
  attributes only) therefore shows no address line, phone, email or full
  number.
- **B-AF-DATA-3** The CVC is never stored, cached, logged or kept in memory
  after the field it was typed into is submitted. A save offer never reads
  the CVC field.
- **B-AF-DATA-4** Each address, phone and card belongs to exactly one Browser
  profile. Missing profile IDs mean Default. A standalone phone uses
  `browser-address` with only its phone populated. It is offered only for
  telephone fields and appears in the phone filter.
  Browser owns editing. Wallet shows the same records with profile names.
- **B-AF-DATA-5** Each entry has a short label. Default to neutral labels
  like “Address 1” or “Phone 1”. For cards the default label combines the
  network and last four digits (for example “Visa 1234”) so the Assistant
  can match a request by label. Never derive labels from
  names, streets, phones or full card numbers. Reject labels containing
  stored field values or card numbers. Only a safe label and the last four
  card digits may identify a card to the Assistant.
- **B-AF-DATA-6** Last-used time is profile-local chrome data
  (`appmage.browser.profiles.<id>.autofillUsage`, keyed by keyring item ID),
  as login recency is. It is recorded only after a fill is acknowledged, and
  never from a private window. Suggestions sort by last-used, never-used last.
- **B-AF-DATA-7** Assistant uses (last 20 per entry: time, origin, outcome,
  thread link) are stored as protected keyring metadata, exactly as the
  saved-login rule in the account sync specification.
- **B-AF-DATA-8** Deleting a Browser profile deletes its autofill entries with
  its logins, using the existing profile-removal path.
- Sync: out of scope. Entries stay local, like saved passwords, until the
  encrypted keyring collection in the account sync plan exists.

## 3. Field classification

Runs in the Browser's private script world (B-SEC-1), never in the page world.

### 3.1 Order

1. **`autocomplete` tokens** (confidence `explicit`). Recognised: `name`,
   `given-name`, `additional-name`, `family-name`, `honorific-*` (ignored),
   `organization`, `street-address`, `address-line1..3`, `address-level1..4`,
   `postal-code`, `country`, `country-name`, `tel` and its parts
   (`tel-country-code`, `tel-national`, `tel-area-code`, `tel-local`),
   `email`, `cc-name`, `cc-given-name`, `cc-family-name`, `cc-number`,
   `cc-exp`, `cc-exp-month`, `cc-exp-year`, `cc-csc`, `cc-type`. `section-*`,
   `shipping` and `billing` prefixes set the section. `off`, `on` and unknown
   tokens fall through to step 2. Effective `off` on the field or inherited
   from its form suppresses automatic offers. Only an explicit request
   can open suggestions there. `new-password`/`current-password`/`one-time-code`
   mark the field as never-autofill.
2. **Heuristics** (confidence `heuristic`): per-locale patterns matched in
   this order against the `<label>` text (explicit `for`, wrapping label,
   `aria-label`, `aria-labelledby`), then `name`/`id`, then `placeholder`,
   then the nearest preceding text node in the same row. Input `type`
   (`email`, `tel`) and `inputmode` are strong hints. A `<select>` whose
   options are country names or codes is `country`; one with 12 month
   options is `cc-exp-month`.
3. Otherwise the field is `unknown` and is never filled.

### 3.2 Locales

- **B-AF-CLS-1** Pattern tables exist for every UI locale the Browser ships
  (en, es, ar, ta, hi), and every table is always active, whatever the UI
  language: a Tamil-language person fills English forms and the reverse.
  Patterns include native script and common transliterations (for example
  hi "पिन कोड", "pin code"; ta "அஞ்சல் குறியீடு"; ar "الرمز البريدي"; es
  "código postal"). Store the tables in the Browser app's own folder
  with one test fixture per pattern.
- **B-AF-CLS-2** Address layout per country (which fields exist, order,
  whether postal code or region is required, region names) comes from a
  bundled snapshot of the Apache-2.0 libaddressinput metadata, checked into
  the app. Record the snapshot version and licence in the Browser app's
  NOTICE entry. No network lookup.
- **B-AF-CLS-3** Right-to-left pages classify the same as left-to-right; the
  "preceding text" rule uses DOM order, not visual position.

### 3.3 Sections and confidence

- **B-AF-CLS-4** A section is the fields sharing a `section-*`/shipping/billing
  token, else the fields of one `<form>`, else (formless pages) the fields
  between the focused field and the nearest submit button, at most 30 fields.
- **B-AF-CLS-5** An address section is offerable when it has one `explicit`
  address field, or at least three distinct `heuristic` address types. A card
  section is offerable when it has a `cc-number` field (explicit or
  heuristic) on a secure origin.
- **B-AF-CLS-6** Each classified field carries `{type, confidence, section}`.
  The preview shows heuristic fields with a "guessed" marker. A field is
  never filled with two types; on a tie it becomes `unknown`.
- **B-AF-CLS-7** Unknown fields, password fields, `cc-csc`, one-time-code
  fields and fields already holding person-typed text are left untouched and
  listed in the preview as "not filled".

## 4. User experience

- **B-AF-UX-1** Keep login, address, phone and card suggestions anchored
  under the toolbar at the omnibox key. The same keyboard shortcut and
  explicit key affordance open this panel.
- **B-AF-UX-1a** Follow the compact dropdown reference design under either
  anchor. Use a dark theme and a width near 300 px, constrained by available
  space. Each two-line address row has a leading person icon, a larger
  primary label and a smaller, ellipsized safe identifier. Separate the
  icon and **Manage addresses…** footer from the rows with a divider.
  No row starts selected. Keep personal examples out of fixtures and docs.
- **Field anchoring — deferred.** In a later follow-up,
  anchor suggestions just below the focused field in a native transient
  outside the page DOM, aligning the left edges with a small caret pointing
  to the field. Flip above
  near the bottom and clamp to the visible work area. Translate the field's
  current viewport rectangle through its frame chain and WebView offset
  into window coordinates, accounting for zoom and scale once. Recompute
  or dismiss on scroll, resize, zoom or layout change. Reject stale or
  unverifiable geometry. The omnibox key is a second entry point.
- **B-AF-UX-2** User focus on an eligible field can offer suggestions unless
  autocomplete is off. Alt+ArrowDown or the toolbar key explicitly requests
  suggestions for all four kinds. Filter by the typed prefix. Escape, outside
  click, leaving the form, navigation or tab switch dismisses without taking
  focus back. Tabbing within the dismissed form never reopens it. A new form
  or explicit request can reopen it. Keyboard focus is on demand.
- **B-AF-UX-3** No preselected row or automatic manual fill. Show the nickname
  and first address line or the card network, ending digits and expiry.
  Require a fresh choice by click or arrows and Enter each time.
- **B-AF-UX-4** Before writing form data, show a checkbox for each destination
  alongside its label and proposed value. Only eligible fields explicitly
  marked with recognised autocomplete tokens start checked. Heuristics start
  unchecked. Allow unticking. Mask card numbers except the last four digits.
  Preview stays in the panel. List skipped fields with their reasons.
- **B-AF-UX-5** Require a trusted Fill action and at least one checked field.
  Bind choices to the specific elements and previewed formats. Revalidate
  before each write. Skip replacements and unchecked fields. Fire `input`
  and `change` only on written fields. Never submit.
- **B-AF-UX-5a** Respect maxlength, minlength, pattern, type, inputmode,
  step, min, max, readonly, disabled and enabled select options. Validate
  without writing to the live field. Format phone, postcode and expiry
  only if unambiguous. Never truncate or guess. Leave rejected fields
  untouched and list them as **not filled: format**.
- **B-AF-UX-6** After a submitted form (same submission tracking as logins)
  with at least a valid address section (name plus street plus city or postal
  code as the country requires), a standalone phone or a Luhn-valid,
  unexpired card on HTTPS, the toolbar
  offers **Save** for a new entry, or **Update "nickname"** plus **Save as
  new** when it differs from one entry in some fields. An identical entry
  gives no prompt. Card save shows network and ending digits only.
- **B-AF-UX-7** The save prompt has **Never for this site**, stored per
  profile and per origin, separately for addresses and cards. The manager
  lists exclusions with **Allow saving**.
- **B-AF-UX-8** For manual card fills, the person confirms their own
  login password through the Wallet re-auth (`KeyringRpc.confirmOwnPassword`,
  the lock-screen check). The grant follows Wallet: 2 minutes from the
  check, not extended by use, bound to this Browser window's connection and
  window ID, ended by keyring lock, session lock, window close or
  disconnect. The grant is scoped to `browser-card-fill`: a Wallet reveal
  grant does not fill cards and a card-fill grant does not reveal in Wallet.
  Within the grace a second card fill in the same window needs no new
  password. The CVC field is focused after the fill, for the person to type.
- **B-AF-UX-9** Locked keyring: the panel shows **Unlock Wallet** first, as
  for logins.
- **B-AF-UX-10** Management: Browser menu → **Addresses and cards** (normal
  windows only) lists entries by kind with nickname and last used, and
  supports add, edit, delete (confirmed) and exclusions. Editing a card shows
  the ending digits only; changing the number means typing a new one.
  Wallet lists the same items; showing a full card number uses Wallet's
  Show gate.
- All labels are translated in the five locales; action identifiers are
  semantic, as in the login panels.

## 5. Security rules

- **B-AF-SEC-1** No value reaches the page, its frames or the page world before
  the pick. Suggestion rows and the preview are built in the backend and
  sent only to the requesting chrome connection; the page receives values
  only through the fill, delivered to the private world with a nonce, as
  `BrowserLoginStore.fill` does.
- **B-AF-SEC-2** At decision and at fill time the backend rechecks: active
  tab, window, profile, not discarded, origin unchanged, document generation
  unchanged and the classified target still present. Any mismatch drops the
  fill.
- **B-AF-SEC-3** Only visible fields fill: rendered, non-zero size, inside the
  viewport's scrollable document, not `display:none`, `visibility:hidden`,
  `opacity` below 0.1, `hidden`, `aria-hidden="true"` ancestors, or clipped to
  under 2x2 px; not `disabled` or `readonly`. A hidden field in a classified
  section stays empty (defeats the hidden-field exfiltration trick).
- **B-AF-SEC-4** Frames. Allowed:
  - fields in the frame of the focused field;
  - fields in a frame whose origin equals the top-level origin;
  - for cards only, `cc-number`, `cc-exp*` and `cc-name` in a cross-origin
    iframe **only when the focused field is inside that iframe** (the
    payment-provider iframe pattern), and the top-level name fields stay in
    the top frame.
  Refused: any card number, expiry or address value into a cross-origin frame
  the person did not focus; any field in a frame nested under a cross-origin
  frame that is not itself the focused frame; sandboxed frames without
  `allow-same-origin`, insecure child frames. `shared-autofill` is not honoured
  until it ships in Chrome.
- **B-AF-SEC-5** Cards require valid HTTPS at the top level and in every
  recipient frame. Refuse HTTP even on loopback, certificate exceptions and
  insecure submission destinations. Address and phone fills are allowed over
  HTTP. Show **Not secure** in Browser and the Assistant decision or activity
  before delivery. Mark the transport in the safe result.
- **B-AF-SEC-6** No value appears in logs, diagnostics, journal, traces, panel
  results, URLs, the generated catalogue, agent state or UI automation
  results. The suggestion panel and manager forms are marked human-only, so
  `os-cfg ui` and the Assistant's page reading refuse them. Structured logs
  name only kind, origin, outcome and item ID.
- **B-AF-SEC-7** Private windows: suggestions and fill work (as Chrome),
  but nothing is saved, updated, excluded or timestamped.
- **B-AF-SEC-8** `browser.page.type`, `browser.page.fill` and
  `browser.page.submit` keep refusing card fields. The only Assistant path to
  card data is the autofill command (section 6).
- **B-AF-SEC-9** A page cannot trigger the panel without a real focus event
  from user input or a focus caused by the person's click; script-initiated
  `focus()` alone opens nothing.

## 6. The Assistant

- **B-AF-AI-1** Use the existing `useSavedPasswords` permission-profile flag
  for addresses, phones and cards. Keep it off by default. Explain all
  covered kinds in the editor. Only a person can change the setting.
- **B-AF-AI-2** Follow the saved-login decision for all three kinds. Automatic
  use requires the flag, Auto mode, no fallback and no applicable ask or
  deny rule. A deny, locked run or unavailable required consent refuses.
  Otherwise ask separately for each use. Never accept persistent, timed or
  plan approval as a substitute. The card names the site, recipient origin,
  safe label and, for cards, last four digits. Filling never submits,
  confirms payment or authorizes a purchase. Never target a section that
  contains a password field. Login forms use `secret_fill`. Refuse a card
  fill if the submission target has a different origin from the top-level
  page, unless it matches the origin of the focused payment iframe.
- **B-AF-AI-2a** An explicit Assistant request counts as the person’s choice.
  In Auto with the flag enabled and all policy checks satisfied, fill only
  fields needed for this task without a second prompt. Limit this to explicit
  tokens unless the task clearly calls for a heuristic field. Enforce UX-5a,
  never submit and list filled field types without values in the timeline.
- **B-AF-AI-3** The Assistant uses the same verified Browser window and
  one-use delivery channel as logins. Recheck the connection, live native
  marker, focused section, frame, origin, document, profile and policy
  immediately before delivery. A locked Wallet still requires human unlock.
  The manual card reveal grant is neither needed nor issued by Assistant use.
  Never collect, store, fill or return a CVC. Never expose full values to
  the model, even as tool arguments or error text.
- **B-AF-AI-4** The Assistant never receives values: not in results, traces,
  history or the model context. The fill result reports field types filled
  and not filled, never contents. Page reads after the fill redact
  autofilled values (fields filled by autofill are reported as
  `autofilled: "address"`/`"card"` without value).
- **B-AF-AI-5** Choosing an entry: with one entry of the kind and no conflicting selector, use it (still
  subject to policy). With several, use the unique match for the label or last four digits named in the task,
  otherwise ask the person, listing safe labels and the last four card digits. Never pick by recency or order.
- **B-AF-AI-6** Each use, including denied and failed ones, is recorded once
  in the thread timeline and in the entry's **Used by the Assistant** list
  (B-AF-DATA-7), shown in the Browser manager and Wallet.
- **B-AF-AI-7** Target resolution follows the saved-login rule: focused,
  active, normal (not private) Browser tab, its live profile, exact origin,
  a unique offerable section.

## 7. Commands

One definition, a new `autofill` CliGroup in
`system-ui-server/src/server/ai/commands/cli/autofill.js`, generated into the
catalogue by `just agent-catalogue`, with the parity test unchanged.

| Command | Risk | Effect |
| --- | --- | --- |
| `autofill list [--kind address\|phone\|card]` | `read` | Entries in the active Browser profile: safe labels and last four digits for cards. No other field values. |
| `autofill fill <nickname> [--kind] [--tab-id]` | `local-write` | Fills the focused offerable section of the active tab through the same backend fill path; returns filled/not-filled field types. |

- Like `secrets`, the group is `surface: "assistant-only"`, with the reason
  in its spec: a person fills through the Browser's own panel, whose choice
  and manual re-auth gates stay theirs. Declare this in the CliGroup itself.
- Gate: `_autofillDecision` in `AgentToolLoop`, modelled on
  `_secretFillDecision`, implementing B-AF-AI-2/3.
- `browser.page.read` gains per-field `autofill` hints (type and section, no
  values) so the Assistant knows a form is offerable. This is an existing app
  command; its catalogue entry is regenerated.
- Human-only Browser RPCs (`OsBrowserRpc.autofillSuggestions`,
  `autofillFill`, `autofillSave`, `autofillRemove`, manager CRUD) are
  `agent: false` and refuse an Assistant or automation actor.
- A common agent-guide topic (`agent.web-accounts`) gains a short autofill
  paragraph that links the Browser usage guide; no command list in guides.

## 8. Test plan

### 8.1 Unit tests (host, `just test-app org.appmage.Browser`)

- Classifier: every `autocomplete` token; section prefixes; `off`/unknown
  fallthrough with focus suppression for off and explicit reopening; one fixture per locale pattern (en, es, ar, ta, hi); select
  matching for country, region and month; tie → unknown; three-field rule.
- Check each UX-5a constraint, ambiguous formats, unchecked fields, DOM
  replacement between preview and fill and zero writes before confirmation.
  Test anchoring at both edges with zoom, nested frames and scrolling.
- Store: kinds and attributes per B-AF-DATA-2 (assert listings contain no
  address line, phone, email or number); profile scoping and Default legacy;
  ID collision refusal; no CVC anywhere in saved JSON; Luhn and expiry
  validation; network detection.
- Save comparison: new, identical, update, save-as-new; exclusions; private
  window writes nothing (store spy sees zero writes).
- Fill delivery: stale tab/origin/document/profile each refused; actor set →
  refused; values only on the requesting socket; nonce required.
- Manual re-auth: card fill without grant refused; grant from another window or
  connection refused; expiry at 2 minutes; lock ends it; Wallet-scope grant
  does not fill.
- Assistant gate matrix: profile flag × run mode × fallback × ask rule ×
  kind. Include phone-only records, ambiguous last four digits, denied use,
  stale connection, automatic card fill on HTTPS and refusal on all HTTP.
- Redaction: logs, trace, tool result, page read after fill contain no
  fixture value (fixture values are unique marker strings searched for).
- Regression rule: each security test is shown to fail once against a
  deliberately weakened implementation before acceptance.

### 8.2 Synthetic loopback fixture

`tests/fixtures/autofill/` served on loopback, synthetic data only:

1. Address form with full `autocomplete` tokens, shipping and billing sections.
2. Same form label-only (no tokens), one page per locale (en, es, ar RTL, ta, hi).
3. Formless address fields with a submit button.
4. Hidden-field trap: visible name and email plus `display:none`,
   off-screen, 1x1, `opacity:0` and `aria-hidden` address and phone inputs;
   the page records what it receives.
5. Valid HTTPS card form, top-level fields with tokens; and a label-only card form.
6. HTTPS payment iframe: top-level cardholder name plus a cross-origin loopback
   iframe (second port) with number and expiry; a second cross-origin iframe
   not focused, which must stay empty.
7. Page that calls `focus()` on load (must open nothing) and one that
   mutates the origin/document between pick and fill.
8. HTTP on loopback and a non-loopback name. Verify card refusal,
   address and phone delivery and the **Not secure** mark.

Live run under an instance reservation with a synthetic keyring database,
removing only its own fixtures, mirroring `just test-wallet-live`.

### 8.3 Manual checklist (about 8 minutes, on `default` VM)

1. Focus Name. Verify placement under the toolbar. After the deferred change, verify
   field anchoring and edge flipping. Check explicit opening on a field with autocomplete off.
2. Pick an entry. Verify token fields checked and guesses unchecked.
   Untick a field, choose Fill and confirm only checked, valid fields
   changed. An incompatible format stays empty. Nothing submits.
3. Hidden-field page: pick; confirm the page's "received" box shows only the
   visible fields. (1 min)
4. Submit a new address; Save prompt; save; change one field and resubmit;
   Update / Save as new offered. (1.5 min)
5. Card form: pick a card; own-password prompt; enter it; card fills, CVC
   focused and empty. Fill again within 2 minutes: no prompt. (1.5 min)
6. Payment iframe page: focus number inside the iframe; pick; number and
   expiry fill in the iframe, name at top; the unfocused iframe stays empty. (1 min)
7. Private window: fill works; submit offers no save. (0.5 min)
8. Ask the Assistant "fill my home address" (flag off): approval card; then
   enable the flag in Auto and ask to fill a test card on HTTPS without
   submitting. Verify no extra approval. With the flag still on in Auto,
   request the same card on HTTP and verify refusal with the **Not secure**
   reason and empty fields. Check the thread timeline
   and the entry's **Used by the Assistant**. (0.5 min)

## 9. Slices

| Slice | Scope | Agent hours |
| --- | --- | --- |
| **5c-1 Addresses** | Address and standalone phone entries, classifier with five locale tables and libaddressinput snapshot, top-frame scanner in the private world, suggestion panel with preview, whole-section fill, save/update/never, manager panel, private-window rules, unit tests and fixtures 1-4, 7. | 12-16 |
| **5c-2 Cards** | Card kind, Luhn/network, `browser-card-fill` re-auth grant on `KeyringRpc`, secure-origin rule, cross-frame fill via the shell's per-frame private-world messaging (WebKitGTK script-message-with-reply to the focused frame), fixtures 5, 6, 8, Wallet listing. | 12-16 |
| **5c-3 The Assistant** | existing saved-password flag and editor explanation, `autofill` CliGroup, `_autofillDecision`, page-read hints and redaction, usage history in keyring and both UIs, catalogue regeneration, parity test, Assistant corpus cases. | 6-9 |

Order: 5c-1, then 5c-2 (needs the frame work, the riskiest part), then 5c-3.
Each slice ends with its tests, the manual checklist items that apply, and the
usage guide updated from "coming" to current.
