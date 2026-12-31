---
title: AppMage Account Sign-in and Joining Without a Key
description: The AppMage Account model (one plan with people and machines), how AppMageOS adds a person's AppMage logins with OAuth 2.1 + PKCE against OSPortal, and how a computer joins exactly one account with no joining key.
guide: architecture
version: 0.2.0
last_updated: 2026-12-17
maturity: preview
---

# AppMage Account sign-in and joining without a key

The person adds their AppMage Account in **Settings › Online Accounts**
(and, later, in the installer). They sign in or sign up on the portal, Google
included, and see one consent screen. If they leave **Join this computer**
ticked and their plan has a free computer seat, the computer joins the account
in the same step. No joining key is needed. Joining keys still work for
computers that are set up without a person, such as a fleet or cloud-init.

The portal side's wire contract is in OSPortal's `docs/account-sign-in.md`.
This page is the one place for the account model itself; the portal page
links here instead of repeating it.

## The account model

An **AppMage Account** is one plan with people and machines.

| Plan | People | Machines |
|---|---|---|
| Free | 1 | 5 |
| Pro | 5 | 25 |

**People.** The person who creates the account is its admin
(`subscription-admin`). The admin adds people in two ways:

- **Invite by email.** The person gets an accept link (`/invite/<token>`; it
  works once, for 7 days, and is stored hashed). They open it and either set
  their own password or continue with Google. When the portal can't send email,
  the admin gets the link to pass on.
- **Set a password directly.** The login works at once; the admin hands the
  password over.

Seats are checked when inviting (people plus open invites) and again when the
invite is accepted. One login belongs to one account: an email that already has
an AppMage login can't be invited to another account.

Each member signs in to the portal with their own login. That is the web today;
the future mobile app will use the same OAuth. A member sees their own
machines, sign-ins, usage and synced data. The admin manages the plan, the
people and every machine.

**Google.** Google sign-in finds an existing login only by an email that Google
says is verified; an unverified Google email never opens someone's login. A
login can link a Google account (even one with another email) from the
portal's **Sign-in methods** page (`/account/sign-in`). Settings › Online
Accounts opens that page from the AppMage Account card. A Google account can be
linked to one login only. The link is bound to the browser that started it, so
it can't be finished in someone else's browser.

**Machines.** Any member may join their own computer to the account, if the
plan has a free machine seat. The machine records its owner: the member who
joined it. A member controls the machines they own fully, and machines the
admin assigned to them for everyday console and VM work. They don't control
other members' machines. The admin controls every machine. Being the local
admin of the computer itself is a separate thing and doesn't change.

**One account per machine.** A computer joined to account A refuses to join
account B:

- the computer never asks to join while it is joined, and it tells the portal
  its machine id when someone signs in;
- the portal refuses a join for a machine id that belongs to another account,
  at the consent and again at the token exchange;
- the computer never applies a join returned while it is joined;
- every person's session reads the computer's machine-wide enrolment (Root1's
  `/var/lib/appmage/machine-enrollment.json`: machine, account name, no
  token), so a second person's sign-in also sends the machine id;
- Root1 refuses to write an enrolment for another subscription over the current
  one. A local administrator leaves the account first (polkit-gated), then joins.

**One computer, one account; any person may sign in.** A
personal sign-in may come from any AppMage Account. On a computer joined to
account A, a sign-in from account B is allowed as **personal only**: personal
sync, and the person's own store and AI. It never changes which account the
computer belongs to, and it gives no computer access (remote desktop, mesh,
management stay with members of account A). Only a local administrator's
explicit join changes the computer's account, and Root1 refuses to move a
joined computer to another account until a local administrator leaves the first
(`org.appmage.Root1.Error.OtherAccount`). A trial computer is nobody's account
and takes any sign-in as before. The account admin, or the machine's owner, can **release** the
machine, from the portal or from Settings (**Leave the account**). The portal
frees the seat and forgets the machine, and the computer leaves. Then another
account may claim it.

**Remote login comes with the join.** When a
machine is added it's joined, and remote login from that person to it is
allowed with no further step.

- The sign-in that asks to join also says which OS user signed in
  (`local_user`, the user whose session runs Settings). It is sent only with a
  join request.
- The consent page says what joining allows: "You and the account admin will be
  able to open a remote session on this computer as *user*."
- When the join goes through, the machine record keeps two entries in
  `remoteLogins`: **joined** (that member, as that OS user) and **account admin**
  (the admin, as that OS user). Each says why it exists and is on or off.
- The portal's remote-session check (`UserSyncService.authorizeRemoteTarget`)
  allows those OS users to those people, with no assignment. Other members
  still need the admin to assign them an OS user, as before.
- The machine's owner or the admin sees the entries and turns each off or on again: on
  the portal machine page (**Configured User Access**) and in Settings › Online
  Accounts › AppMage Account › **Remote access**
  (`AppMageAccountRpc.remoteLogins` / `setRemoteLogin`, which call
  `MachineRpc.remoteLogins` / `setRemoteLogin` with the computer's own login).
- A machine joined with a joining key has no owner. The account admin may remote-login to it by default. When making
  the key, the admin also chooses which members may, and as which OS user. With
  no OS user chosen, the person signed in on the machine is used, once the
  machine reports who that is. The admin changes this later on the machine page
  (give a member access, pick an OS user, turn off, remove).
- Machines joined before these entries existed get them once when the portal
  starts, waiting for the machine to report its signed-in user (or for the admin
  or the machine's owner to pick one).

The portal side (calls, records, the backfill and why it runs at startup, and
the checks on every machine, VM, OS user and session a caller names) is in
OSPortal `docs/account-sign-in.md`, "Machines: who controls which" and "Remote
targets a caller names".

The entries choose who may reach which OS user; they don't skip the computer's
own sign-in. A private session still starts at the computer's login screen (its
password unlocks a `systemd-homed` home), and a shadow session shows the desktop
that is already signed in. Before this change the computer itself asked for
nothing more: Root1 accepts any session the machine agent asks for (polkit lets
only `appmage-agent` and `wheel` do that), there is no local consent prompt,
and the mesh (Supernet) isn't on the remote-desktop path. The only gate was the
portal's assignment check, which an owner's own machine failed until the admin
assigned them. The session path itself is in
[Remote desktop architecture](../design/subsystems/core/supernet/remote-desktop-architecture.md);
the portal side is OSPortal `docs/account-sign-in.md` and
`src/server/services/account/remote-login.js`.

**Joining is the default.** The Settings card's **Join this computer to my
account** box is ticked whenever the computer isn't joined, and the consent
page's join box is ticked whenever a join is allowed. A computer that is
already joined never asks again.

**One AppMage account per local login.** A local login
links at most one AppMage identity. Signing in again with the same one
replaces its sign-in; a different one is refused (`ACCOUNT_ONE_PER_LOGIN`,
the sign-in is ended at the portal) until the login signs out of the first.
Settings offers no second login. Different local logins on the same computer
each link their own identity. On a joined computer:

- a login from the computer's own account is **this computer's account**;
- a login from any other AppMage Account is **personal only**: its own store,
  sync and AI, billed to that account. It never joins, enrols, releases or
  changes the computer, and gets no computer access.

The Settings card shows this on each login. Store, sync and AI use the login
the person picked (**Use for store, sync and AI**). By default that is their
login in the computer's account, otherwise the latest one.

### Example: Asha and Mina

1. Asha creates an AppMage Account on the Pro plan. She is its admin. She
   signs in on her PC with **Join this computer** ticked, so her PC joins the
   account and she owns it.
2. She invites Mina by email from the portal's **People** page.
3. Mina installs AppMageOS on her own PC; she is the local admin there. She
   opens the invite link and sets her password (or continues with Google).
4. On her PC she adds her AppMage login in Settings › Online Accounts and leaves
   **Join this computer** ticked. Her PC joins Asha's account as hers.
5. In the portal Mina is a "user". She sees and controls her PC, not
   Asha's. Asha sees and controls both.
6. If Mina's friend Arun, who has his own AppMage Account, signs in on his
   own local login on Mina's PC, that login is personal only. His settings
   sync from his account and his AI use is billed to it, but he can't join,
   release, reach or change her PC.
7. If Mina later releases her PC (she owns it), its seat is free and Arun's
   account could claim it.

8. Mina's PC was joined from her session as OS user `mina`, so she and
   Asha (the admin) can open a remote session on it as `mina` from the
   portal, with no assignment. Ravi, another member, can't unless Asha
   assigns him. Mina can turn either entry off in Settings or the portal.

The portal tests run this example end to end (`tests/account-members.test.js`);
the OS tests cover the card states and the refusals
(`tests/appmage-account.test.js`, `settings/tests/appmage-account-card.test.js`).

## The choice: authorization code + PKCE with a loopback redirect

Sources: RFC 8252 (OAuth 2.0 for Native Apps), RFC 9700 (OAuth 2.0 Security
BCP, January 2025), the OAuth 2.1 draft (draft-ietf-oauth-v2-1-16), RFC 8628
(Device Authorization Grant) and RFC 10027 (cross-device flows).

| Need | What we do | Why |
|---|---|---|
| Native app, real browser | The sign-in opens in the AppMage Browser, as a normal window with an address bar. | RFC 8252 §8.12: an external user agent. The person sees the portal's address. It also reuses their portal and Google sign-in, so the password never touches Settings. |
| Redirect back | `http://127.0.0.1:<random port>/oauth/callback`, served by the session server for that one sign-in only (10 minutes). | RFC 8252 §7.3: the port varies, and the portal matches everything except the port exactly. It uses the IP literal, not `localhost` (§8.3). |
| Code interception | PKCE with S256 only, plus a single-use `state` checked in constant time. | RFC 9700 §2.1.1 and OAuth 2.1 make PKCE mandatory. `plain` is refused. |
| Public client | `appmage-os` has no secret. | A shipped binary cannot keep a secret (RFC 8252 §8.5). |
| Long sign-in | 1-hour access token and 60-day refresh token. The refresh token rotates on every use, and replaying an old one ends the whole sign-in. | RFC 9700 §4.14.2: a public client's refresh tokens must be sender-constrained or rotated. |
| Code replay | The code is single use and lasts 60 seconds. Replaying one revokes the sign-in it produced. | RFC 6749 §4.1.2 and OAuth 2.1. |

The device authorization grant (RFC 8628) is the right tool when there is no
usable browser or input on the device. Settings has both, so it uses the code
flow. The installer is discussed below.

## Flow

1. Settings, or the Assistant's `account sign-in`, calls
   `AppMageAccountRpc.signIn({join})`. The session server makes a PKCE pair and
   a state, listens on the loopback address, and opens
   `<portal>/public/oauth/authorize?...&machine_name=<hostname>`. The portal
   address comes from `OSSupernet.getPortalUrl()`.
2. The portal checks the client, redirect, PKCE, scope and state before showing
   any page. A bad client or redirect is never redirected to.
3. It then sends the browser to `/connect/<request>`. A person who is not
   signed in goes to login or sign-up and comes back to the same page afterwards.
   This uses the framework's opt-in `returnAfterLogin` and works through the
   Google round trip.
4. The consent page shows "AppMageOS on *hostname* wants to: …". It shows **Join
   this computer** with the seat count ("uses 1 of N"), or why the computer
   can't join (plan full, already joined, or joined to another account; then it
   also says the sign-in is personal only). Operators and sessions that came
   from an OAuth grant cannot approve.
5. On Allow, the browser goes to the loopback address with a code. The session
   server answers at once with a 303 to `/oauth/done` (`Referrer-Policy:
   no-referrer`, `Cache-Control: no-store`), so the spent code doesn't stay in
   the address bar, the history or a Referer (RFC 9700 §4.2.4). That page says
   plainly what happened ("You're signed in. This computer joined your
   account. You can close this tab."), and the listener closes a minute later.
   The page (`helpers/account-sign-in-page.js`) is branded,
   follows the system's light or dark preference and is in the session's
   language. It names where the sign-in started, taken from the RPC caller:
   the installer, Settings, the Assistant, or the first login's "Sign back in"
   offer ("Go back to the installer to carry on."). On success that window
   (installer or Settings) is brought back to the front before the page shows,
   at most 1.5 s. The denied, refused, failed and ended variants each say that
   nothing was changed and how to try again from that same place. The page
   never repeats anything from the address (`code`, `state`,
   `error_description`); the portal's reason stays in `lastResult` for the
   installer or Settings to show. It runs under a `default-src 'none'` CSP and
   loads only its logo from the same loopback listener.
   The session server exchanges the code. If the join was granted and a seat is still free, the
   token response carries the **same enrolment body a joining key returns**
   (`machine-enrollment.js` on the portal). `OSSupernet.attachWithEnrollment()`
   applies it through the one path both kinds of join use. If there is no seat,
   the account is still added, with `machine.reason` (`seat-limit`,
   `other-account`, `already-joined`, `not-member`, `enroll-failed`).
6. The refresh token goes into the person's keyring (item type
   `appmage-account`). The access token stays in memory. No RPC, log line or
   Assistant result ever carries a token.

## Pieces

**Portal (AppBuilder/MageLink)**

| Piece | What it does |
|---|---|
| `OAuthServerService` and `oauth/OAuthServer.js` | The endpoints (`/public/oauth/authorize`, `token`, `revoke`, `introspect`, `metadata`). |
| `OAuthConsentRpc` | The consent page's calls (describe, decide), plus the person's signed-in computers (list and end). |
| `OAuthGuard` RPC middleware | Keeps a computer's token inside its scope: `account` covers the plan and the session check, `store` covers `StoreRpc.*`, and nothing else. It also refuses ended or expired grants. |
| AI gateway | Checks the `ai` scope the same way. |
| Access tokens | Portal session tokens with an `oauth` claim, so the store and the gateway accept them unchanged. |
| Stored records | Refresh tokens, codes and pending requests are stored as SHA-256 hashes. |
| `ab user login-link` | Development servers only. A one-time login link for an existing account, so tooling can sign in on a dev portal without the password. The server refuses it in any other runtime mode, and a test proves that. |

**AppMageOS**

| Piece | What it does |
|---|---|
| `AppMageAccountService` | The flows, one keyring item per login (`appmage-account-logins.js`), refresh and rotation per login, which login is active, status, sign-out and release. Sign-out revokes at the portal and leaves the computer joined unless `removeMachine` is set (this computer's account only). |
| `accountSession().current({loginId}?)` | The one account session other parts use (store, sync, AI): the active login unless one is named. |
| `AppMageAccountRpc` | `status` (read; `logins[]` with `relation`, `active`, `canJoin`, `canRelease`; `remoteAccess` on a joined computer), `signIn`, `signInOnAnotherDevice`, `cancelDeviceSignIn`, `signOut({loginId, removeMachine})`, `releaseMachine`, `useLogin`, `openSignInMethods`, `remoteLogins`, `setRemoteLogin({id, enabled})`. |
| `os-cfg account status`, `sign-in`, `sign-in-elsewhere`, `sign-out`, `release`, `use`, `link-google` | The same, for `os-cfg` and the Assistant. |
| Settings › Online Accounts › AppMage Account card | Add a login (or another one), sign in on another device (QR and code), join the computer, and per login: "This computer's account" or "Personal only", use it for store, sync and AI, leave the account, link Google, sign out; **Remote access** lists who may remote-login, as which user and why, with Turn off / Turn on. It checks back on its own while a sign-in is waiting. |
| `helpers/qr-code.js` | A small QR encoder (byte mode, level M, versions 1–10). Its matrices match node-qrcode module for module (`tests/qr-code.test.js`). |

**What the Assistant may do.** `account sign-in` only opens the page. The person
signs in and presses Allow themselves. The Assistant never fills in the portal
page, a password or the consent.

**The consent page stays clear.** The portal's first-login "Permissions
Required" pop-up is skipped on layout `quietRoutes` (framework
`PermissionsAPI.isQuietRoute`). OSPortal lists `/connect/` and `/device`, so
the pop-up never covers the consent page; it shows on the next ordinary page.

## Sign in on another device (RFC 8628) — built

For when this computer's browser can't be used: Settings' **Sign in on another
device**, the Assistant's `account sign-in-elsewhere`, and later the installer.

1. `AppMageAccountService.startDeviceSignIn({join})` posts `client_id`, scope
   (`account store ai`, plus `machine:join` when not joined) and `machine_name`
   to `<portal>/public/oauth/device_authorization`. It returns the user code
   (`XXXX-XXXX`, 20 consonants, no vowels), the address
   (`<portal>/device`), the full address with the code, the expiry, and a QR
   SVG of the full address. The device code never leaves the service.
2. The person opens the address on a phone or another computer, signs in, and
   types the code (any case; spaces and dashes ignored). `/device` sends them
   on to the **same** `/connect/<request>` consent page, with the computer's
   name and seat line. After Allow or Deny they land on `/device?result=…`,
   which says what happened.
3. The service polls `/token` with
   `urn:ietf:params:oauth:grant-type:device_code` every `interval` seconds
   (5, plus 5 on each `slow_down`). On success it applies the token response
   through the same path as the code flow (`applyGrant`: join with
   `attachWithEnrollment`, keyring item). `access_denied` and `expired_token`
   end it with the reason in `status().last`.

Portal rules: device requests last ten minutes; a device code is redeemed once;
polling faster than the interval gets `slow_down`; a signed-in person gets ten
code attempts per ten minutes; operators and OAuth sessions can't approve; the
`device_authorization` endpoint is limited per address; only clients marked
`deviceGrant` (`appmage-os`) may use it. Codes are stored as SHA-256 hashes.

## The installer hook

The installer UI is not built yet. Its hook is the device flow above, with two
differences:

1. **Who is asking.** The installer runs before the person's account exists on
   the disk. It can't keep a keyring item for a user who isn't there yet, so it
   asks for `account machine:join` only. It writes the enrolment the same way
   (`attachWithEnrollment`) into the new system's machine state. The person
   signs in to their account again from Settings after first login, which is a
   single click when the browser still has their portal session.
2. **How it's called.** The installer calls `startDeviceSignIn` (it needs one
   addition: an option that narrows the scope to `account machine:join`), shows `qrSvg`, `userCode` and
   `verificationUri` from its result, and watches `status().device` /
   `status().joined`. It writes the enrolment with `attachWithEnrollment` into
   the new system's machine state instead of keeping a keyring item.

Nothing in the join step changes: the device grant's token response carries
the same `machine` result.

## Carried from the live session into the installed system (0.3, 2026-12-16)

Built. What ships in 0.3 is the person's own sign-in, made in the live
session, kept on the installed system, and the installed
system **joined** to the account with it: see "Join the computer you install"
below. Joining at install with a joining key and configuration profiles stay
for 0.4.

1. **Live session.** The installer's Try or Install first screen offers the
   ordinary sign-in (`AppMageAccountRpc.signIn`, `join: false, joinAtInstall:
   true`: a live session is never joined; the consent page asks to join the
   computer AppMageOS gets installed on instead). Signed in, Review's **Comes with you** row shows **Keep me
   signed in on the installed system** (on by default) on every way to install,
   the USB drive included (one control, `planProfile()` adds
   `keepSignedIn` on every path). Keeping files on an earlier AppMageOS keeps
   that account as it is, so the row gives the reason instead of the switch.
2. **Hand-over.** `InstallerService.withAccount()` (same process as this
   service) calls `handOverForInstall()`: the active login's refresh token and
   account, read from the live session's own keyring, so only the signed-in
   live account can hand it over and the page never sees it. From then on that
   login is never refreshed in the live session (in memory and
   `attributes.handedOverAt`): a refresh would rotate the handed copy out, and
   the portal ends a grant whose rotated-out token comes back (RFC 9700
   replay detection). The access token held keeps working until it expires.
   The token goes with the profile on `appmage-installerctl`'s stdin, then as
   the plan's D-Bus argument. `appmage-installerd` keeps it only in the
   in-memory plan (`_account`, like `_password`), binds it to the caller's
   Unix user (`_accountOwner`, kernel-checked by the bus), and refuses
   `ExecutePlan` from any other user (`ACCOUNT_OWNER_MISMATCH`). It is never
   logged, in a reply, an error, argv, env or the provisioning directory. Its
   one copy on disk is the carried file in the new home: encrypted when the
   drive is; on an unencrypted install (every portable USB, no TPM, or
   encryption turned off) it is plain text, 0600 in a 0700 home, until the
   first login rotates the token and deletes the file. Decision
   (2026-12-17): kept, because the installer promises a fully connected
   system, with two limits. The handed token is a fresh one: the live session
   rotates its sign-in with `carry=1` at hand-over, and the portal gives that
   token a `carryUntil` 24 hours ahead. Unused by then, the portal ends the
   sign-in (`carry-expired`) and the installed system offers "Sign back in
   as …"; its first refresh there restores the normal 60-day life. If the
   portal can't be reached at hand-over, no token is carried (only the
   account's name). The join consent it carries also expires 24 hours after
   it was given (portal and Root1). The first login normally follows the
   install within minutes.
3. **Into the new home.** `create_first_home_on_target` (disk) or
   `apply_portable_profile` (this USB drive, `CreatePortablePlan` keeps it with
   `carried()` too) passes it to `appmage-userctl create` on stdin. In
   installer target mode (the USB drive's first home is made in target mode on the
   drive's var too),
   `UserOperations.create` makes a private copy of `/etc/skel` on tmpfs
   (`/run/appmage/home-skeletons`, root 0700; under `/run/appmage` because
   the installer daemon's sandbox leaves `/run` read-only,
   disk-encryption-and-home-storage.md §5.9) holding `~/.config/appmage/pending/appmage-account.json`
   (0600 in 0700 directories) and gives homed `skeletonDirectory`. homework
   copies the skeleton into the new home while it is open, chowned to the
   person (`copy_skel`: `copy_tree_at(..., h->uid, gid)` then
   `chown_recursive_directory`). The tmpfs copy is removed right after.
   Root1 callers can't pass it (`manage()` drops the field).
4. **Live session after the install.** A successful install
   (`getExecutionProgress` complete and successful) removes the login from the
   live keyring (`finishHandOver({installed: true})`). It is not revoked at the
   portal: the installed system's copy is the same grant. The live home is in
   memory, so nothing reaches the USB stick. A failed install lifts the hold.
5. **First login.** `applyCarriedSignIn()` (session start, in the background)
   checks the keyring can take it, rotates the token at once with the portal
   (a fresh refresh token for this computer, which also makes every copy of
   the handed one unusable), saves it like any sign-in (`applyGrant`) and
   deletes the file. With the join consent the same refresh joins this
   computer (below); without it, it never joins. No network or portal: the file stays and is
   tried again when the connectivity signal says `available` (first-run spec
   §2 rule 6). A rejection, another portal or a failed save turns the file
   into a secret-free hint and offers **Sign back in as <account>**. The
   rotated-out token is not separately revoked: the portal's revoke only
   matches the current token, so it would be a no-op.
6. **Sign back in.** Not carried, or failed: the installer still writes the
   account's name and email (no token), and the first login shows a
   notification and, in Online Accounts, **Sign back in as <account>**
   (`AppMageAccountRpc.signBackIn`: the ordinary browser sign-in with
   `login_hint`, personal only) or **Not now** (`dismissSignBackIn`). Any
   sign-in removes the hint.

Known limits: the portal does not read `login_hint` yet, so the account is
named on the button but not prefilled on the portal page. A sign-in made
without the join consent (unticked on the consent page, or made before
2026-12-17) keeps its `machine_name` and leaves the computer not joined, and
the installed system says so (below).

### Join the computer you install

Found 2026-12-17: after a USB install with "Keep me signed in", Settings said
"signed in, not joined" and the mesh and remote access were off. The installed system
must be fully connected and working, as the installation wizard promises. Root cause: the carried sign-in was personal only by design (its
grant had no `machine:join`, and `applyCarriedSignIn` dropped any join).

**Decision: the installed system joins as a new computer of the account.** It
is not a copy of the live session: the live session runs from memory, is never
joined, has no machine id, and is gone at shutdown; the installed system has
its own machine id, mesh keys, name and first person. So it appears as a new
computer in the person's device list, owned by them, with the remote logins a
join always brings (joined member as the first person, and the account admin;
"Remote login comes with the join" above) and the mesh on (Root1 turns it on
when a computer joins, [AppMage mesh network](appmage-mesh-network.md)). Every
install path that carries the sign-in (erase, alongside another system,
reinstall that does not keep the drive's account, this USB drive) does the
same. Keeping files on an earlier AppMageOS keeps that system's own join.

1. **Consent, in the live session.** The installer's sign-in asks the portal
   for `account store ai sync machine:join` with `join_at_install=1` (only on
   media `live`, never with a `machine_id`, and only when the portal's
   `/public/portal/identity` lists the `join-at-install` feature; otherwise
   the installer says, translated, "Joining the computer you install to your
   account isn't available yet. You'll stay signed in, and can join it later
   in Settings › Online Accounts."). The consent page's join box reads "Join
   the computer you install AppMageOS on to your account when it first
   starts", with the seat line, and says that the person created while
   installing and the account admin may open a remote session on it. Allowed,
   the grant keeps `machine:join`, `joinAtInstall` and `joinAtInstallUntil`
   (24 hours from the consent); nothing is enrolled, and the token response
   says `machine.atInstall: true`. **A live session is never joined:** an
   ordinary join (`join`, `machine:join`) is refused there in both the browser
   and the device sign-in, and a join a portal returns for it anyway is given
   back at once (`releaseUnappliedEnrollment`), never applied.
2. **Hand-over.** The login keeps `joinAtInstall: "1"` only when the portal's
   token response said `machine.atInstall` (never inferred from the scope);
   `status()`, `signedInAccount()` and `handOverForInstall()` report it, and
   Review's row then says "signed in as <account>, and this computer joins
   your account". `appmage-installerd` keeps the flag only with a refresh
   token; `appmage-userctl` writes it into the carried file. After creating
   the first home, every install path writes Root1's one-time approval
   `/var/lib/appmage/install-join-approval.json` on the target: root, 0600,
   `{uid, createdAt, subscriptionId, portalUrl}`, no secret. The
   administrator the install creates approved joining on Review.
3. **First login.** `applyCarriedSignIn()` refreshes with `join=1`, this
   computer's `machine_name` (its hostname) and `local_user` (the person),
   and saves the rotated sign-in first. The portal (`OAuthServer.joinAtFirstStart`)
   claims the consent once, refuses it after `joinAtInstallUntil`
   (`join-expired`) or when the person is no longer in the grant's account
   (`not-member`), checks seats again, enrols a new machine owned by that
   member with that OS user's remote login, binds the grant to it, removes
   `machine:join`, and returns `machine.enrollment`. The refresh always
   returns the rotated token, also when the join step fails. The OS applies
   the enrolment through `OSSupernet.attachWithEnrollment(..., {viaInstall:
   true})` → session agent `remote-agent-enroll-install` → Root1
   `RemoteAgentEnrollInstall` (`machine_agent.enroll_install`). That is the
   only verb that takes the approval, and the session agent forwards it
   without the administrator window only because Root1 gates it: the caller
   must be the session agent (polkit `org.appmage.account.manage-machine`
   with the session-agent detail), the approval is read with `O_NOFOLLOW`
   and `fstat` on the same descriptor (regular, root, 0600, ≤ 4 KiB) and
   **removed before anything else is checked**, and it must name the caller's
   uid, the enrolment's `subscriptionId` and `portalUrl`, be under 24 hours
   old, and the computer must be in no account. The enrolment's
   `agentManagerUrl` must be the portal's own host or a sibling under the
   portal's domain, never over a weaker scheme. The ordinary
   `remote-agent-enroll` never accepts it and still needs the window; any
   administrator join and leaving the account remove it. Joining turns the
   mesh on.
4. **Offline, refused, unfinished; no ghost computer.** No internet: the
   whole refresh waits for the connectivity signal (step 5 above), so nothing
   is claimed. The session agent not started yet (the request never reached
   Root1): tried again after 2, 5, 15, 30 and 60 s. Root1 refusing is never
   retried (its approval is spent). Whenever the portal enrolled the computer
   but it is not applied here, the OS gives the enrolment back at once as the
   machine itself (`POST /public/machine/leave` with the enrolment's own
   agent token; the seat, the machine record, its mesh peer and grant binding
   go), keeps nothing of it in the state dir, and, if the portal can't be
   reached, adds it to its own pending list (`portal-release-pending.json`,
   0600, never mixed with a pending leave of the computer's own enrolment)
   and retries it like any leave. The portal hands the enrolment back even if
   recording it on the grant fails afterwards, so the computer can always
   apply or release it; a passing plan or database failure before the
   enrolment keeps the consent. Refused
   (no free seat: the consent is kept until it expires; not a member; expired;
   another account), a portal that does not join, or Root1 not taking it: the
   person stays signed in, `accountState().carriedJoin` is `{state:
   "not-joined", reason}`, and a persistent translated notification says
   "This computer isn't joined to your AppMage Account" with the reason and
   **Open Online Accounts** (Settings, where an administrator joins it). While
   it runs, `carriedJoin.state` is `joining`; it says `joined` only after Root1
   wrote the enrolment.

Portal side: OSPortal `OAuthServer` (`createRequest` `join_at_install`,
`describe`/`decide` `atInstall`, `issue` skips the enrolment, `refresh` →
`joinAtFirstStart`), consent page `OspAccountConsent.js`; tests in OSPortal
`tests/account-sign-in.test.js` ("join at install"). OS side tests:
`system-ui-server/tests/account-join-at-install.test.js`,
`system-ui-server/tests/account-join-release.test.js`,
`tests/root1/test_install_join_approval.py`, `tests/test_account_carry_over.py`,
and the session agent's `the_install_join_verb_runs_without_the_window_and_the_admin_join_never_does`.
The carry e2e (`it_assert_carry_over`) checks, with the synthetic sign-in,
that no consent and no approval travel when no portal offered the join
(`IT_CARRY_JOIN_OFFERED=1` checks the plumbing when it is offered). With a
real sign-in (`IT_CARRY_REAL_ACCOUNT=1`, optionally `IT_CARRY_PORTAL_OVERRIDE`
for a development portal on a portable run (an install onto a disk does not keep
the override and uses the built-in portal) and `IT_CARRY_REAL_WAIT_S` while the live sign-in is
finished) the live system gets a full `just sync` at boot, the harness proves
the installed system carries the new Root1 and session agent, logs the person
in, and checks the system is joined, the mesh is up and remote access is on
(`IT_CARRY_MESH=0` records the mesh without judging it, only for a portal with
no mesh coordinator; such a run does not prove the mesh).
`IT_CARRY_FORCE_REFUSAL=1` removes Root1's approval before the first login and
checks the release path: signed in, not joined (`attach-failed`), nothing of
the enrolment left on the computer (the portal side is checked from the host).

## Administrator approval for machine-level changes (2026-12-07)

Joining this computer (with the sign-in or a joining key), releasing it,
leaving the account on sign-out and changing its remote logins need an
administrator of this computer: an elevation token with the `account.machine`
scope and Root1's `org.appmage.account.manage-machine`
([Privilege elevation](privilege-elevation-and-root-execution.md)). Personal
sign-in does not. Asked to join without that approval, `signIn` is refused;
with `join` left out it signs in for personal use only and returns
`joinSkipped: "needs-administrator"`.

In Settings these controls (Join, Leave the account, Remote access on/off and
its user, and the AppMage Account joining key and detach) sit behind the Settings
lock like every other administrator setting: disabled with the lock until
Settings is unlocked, which is one administrator prompt whose scopes include
`account.machine`. Unlocked, they work with no further prompt; locked again,
they lock again. `status().machineAdmin` words the lock: an administrator sees
"Unlock Settings to change this." with Unlock, anyone else "An administrator
must unlock Settings to change this." Personal sign-in is never locked.

## Leaving while signed out (ACCOUNT-leave, 2026-12-08)

Bug found on a test laptop: a person signed out, then tried to leave. Nothing happened and
nothing said why. Leave lived only on a signed-in login's row, `releaseMachine`
refused without a login (`ACCOUNT_SIGN_IN_REQUIRED`, returned as `{ ok: false }`
by the RPC guard with no log line), the AppMage Account panel's "Log out" only
detached locally, and Portal Connection said "Log out in AppMage Account". The
computer stayed joined, the portal address stayed locked, and Quick Settings
kept saying connected.

Joining is the computer's, signing in the person's:

- **Leave needs an administrator, never a sign-in.** `releaseMachine` keeps
  `requireMachineAdmin` (elevation token + Root1/polkit). The portal is told by
  the computer itself: `POST /public/machine/leave` with its agent token (the
  JWT from enrolment, `role: agent`), which releases only the machine the token
  names (`MachineRegistryService.releaseSelf`, idempotent, no de-enrol command
  to the agent that is asking). If that fails and a login from this computer's
  account is signed in, `MachineRpc.release` with it is the fallback.
- **Unreachable portal (or an older one without the route):** the computer
  leaves here anyway and keeps `{portalUrl, machineId, subscriptionId,
  agentToken}` in `portal-leave-pending.json` (0600). `OSSupernet` retries at
  start and every ten minutes and forgets it once the portal has heard (or
  refused the key). The result says `portalNotified: false, portalPending: true`
  and Settings words it.
- **Nothing silent:** each step is logged; `OSSupernet.detach()` returns the
  steps that failed (`problems`, e.g. the Root1 machine-agent clear) instead of
  swallowing them; the RPC guard logs every refusal; a machine action pressed
  while Settings is locked comes back as an error, not a silent cancel.
- **One wording of the state** (`helpers/account-state.js`): `state` is
  `joined-signed-in`, `joined-signed-in-other`, `joined-signed-out`,
  `signed-in-not-joined` or `not-joined`, with the account's name kept at join
  (`machine-account.json`). `AppMageAccountRpc.status`, `.devices` and the new
  `.accountState` (no portal call; `os-cfg account state`) carry it; Online
  Accounts, the AppMage Account page and the Quick Settings tile show it.
- The locked server address says "Leave the account first"; the AppMage Account
  page's "Log out" is now **Leave the account** (it frees the seat too).

## The server address is part of the AppMage Account page (0.4)

There is one page for the account. The separate page Portal Connection is gone.

- The address of the server is the last row of Settings › AppMage Account,
  **Advanced: server address**, closed by default (`ServerAddressCard.js`). It
  shows the address, Default or Custom, Save and Reset to default.
- Only an administrator changes it: locked with Settings, the same RPC
  (`SupernetRpc.setPortalUrl`) and the same checks in the server and Root1. A
  person who isn't an administrator sees the address and why it is locked.
- While the computer is joined to an account the address is locked and points to
  **Leave the account** in the row Account. That button and the account's state
  are shown once, there.
- The page id `portal-connection` still opens the AppMage Account page with this
  row open: links, search, `settings.panel.open`, saved tasks
  (`settings/src/client/components/movedPanels.js`).
- Quick Settings' account detail has one button, **AppMage Account**, that opens
  the page.
- An address changed elsewhere is shown when the page is shown again; what the
  person is typing stays.

## Known limits

- The portal's session token format (`TokenSessionEngine`, AES-CTR without
  authentication and with no expiry of its own) is the framework's. OAuth access
  tokens add their own `exp`, which OAuthGuard and the gateway check. Moving the
  engine to an AEAD cipher with built-in expiry is framework work for later.
- `signOut({removeMachine})` leaves the account on the computer only; the
  portal's record stays until it is released there. **Leave the account**
  (`releaseMachine`) does both.
- An agent token expires after 30 days; a computer whose token expired can't
  leave on its own and needs a signed-in login of its account (or removal on
  the portal's Machines page).
- A computer that doesn't send its machine id (older builds) can't be refused
  by the portal; the computer's own refusal still holds.
- Invite emails go out only when the portal's verification email is SMTP;
  otherwise the admin passes the link on.
