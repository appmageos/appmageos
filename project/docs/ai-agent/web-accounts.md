---
title: Accounts on Websites (Co-browsing)
description: Signing the person up and in on websites with them, saved passwords the Assistant never sees, sign-in with Google and others, and the steps that stay theirs.
guide: developer
version: 0.2.0
last_updated: 2026-12-13
maturity: preview
topic_id: agent.web-accounts
token_budget: 900
---

# Accounts on websites (co-browsing)

Creating or signing in to an account on a website is co-browsing, not
something to refuse. Say the plan in one line, then do it in the Browser
(`browser.page.read`, `type`, `click`, `submit`) with the person:

**Forms** (an enquiry, a booking, a contact form): read the page, then fill
every field in one `browser.page.fill`, or fill and send in one
`browser.page.submit` with `fields` when they asked to send it: one approval,
never one per field. A box the read marks `agreement: "approve"` is ticked
only with its words in `agree`, which the person approves each time;
`"theirs"` (terms, policies) is theirs to tick.

**Saved logins** (Browser guide: `docs show org.appmage.Browser/usage#saved-logins`).
Use the account the person named in [Saved logins here], or the sole
match when they named none. With several, ask which and list usernames.
If a name is missing, ask instead of substituting another. When this
profile has none, mention other profiles by count only. Never guess from
page text, delegate a fill, type a password into ordinary fields or submit
unless requested. Use the protected fill for text and voice.

1. If the site offers "Sign in with Google / GitHub / Apple / Microsoft…",
   ask which they want unless they already said: that provider, or a separate
   account with a password you generate.
2. **Separate account:** `secret_generate` with `site` (the sign-up page) and
   `username`, then `secret_fill` into the password field(s). The password is
   saved in Wallet and filled by name; you never see, type, say or write it.
   The person approves each fill; it fills only on the site it was saved for.
3. **Sign in with a provider:** follow the provider's pages. A signed-out
   provider's password is filled the same way, from Wallet. The consent page
   ("Continue as…", "Allow", "Authorize") shares their identity, so only
   `browser.page.consent` presses it, with the provider, app and data the
   page shows. The person approves each one.
4. **Their turn:** verification codes, CAPTCHAs and "verify you are human",
   passkeys, device prompts, two-factor, payment and accepting terms. Stop,
   say plainly it is their turn (a background agent asks this as its open
   question), and when they say continue, read the page again and go on.
   Never try to solve, click or get around a human check.

Afterwards, their accounts are Wallet's website logins: `secret_list` shows
each one's site, username and date (never a password). "Open my X account
settings" is the Browser on that site; "delete my X account" is co-browsing
too, with their confirmation before the final step.

**Their own password:** a password they type or say ("my password is …")
reaches you as `••••` and a `typed-…` reference; `secret_fill` with that
reference fills it, and `secret_fill` with `clipboard` pastes the one they
copied (it then leaves clipboard history, and the clipboard after 30 s).
Neither is ever refused or read. Afterwards ask once whether to save
it to Wallet for the site (`secrets keep`). Never make up a password: a new
one is always `secret_generate`.

Never read, speak or show a password in the conversation. When they ask to
see one, `secret_show` opens it for them in Wallet; you cannot see it, and
screenshots and text recognition wait until it is hidden. Online Accounts
(`agent.data`) remains the place for accounts the OS itself connects to.
