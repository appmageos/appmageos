---
title: A Sync Never Deletes by Mistake
description: The one rule for every sync that removes something here because the other side no longer has it, and the shared module and check for it.
guide: architecture
version: 0.1.0
last_updated: 2026-12-25
maturity: preview
---

# A sync never deletes by mistake

"Not known" is not "none". A sync deletes something here only when the other
side really no longer has it. This holds for contacts, calendars, chats, mail
and everything else that is kept in step with an account.

## The rule

1. **Only a complete answer counts.** Every page was read, each page had its
   list, and the end was reached. An answer without a list, one that is cut off
   or can't be read is an error. It deletes nothing, and the old sync mark stays.
2. **Only the same account counts.** When the sign-in belongs to another account
   than before, nothing is read from it, written to it or deleted. An account that
   refuses to say whose it is counts as not known: its sync goes on, and this one
   rule can't protect it; the others still do. Calendars are named by the account's
   own id for each, so they don't need this check yet; two accounts that name a
   calendar alike, such as `primary`, would.
3. **A service that can't be read says nothing.** When the account service or
   another list on this computer isn't readable, no account counts as removed.
   What belongs to an account is deleted when the account is removed, not when
   it isn't found.
4. **Many at once are asked about, once.** When more than 10 and more than a
   fifth of what there was would go, or everything that a whole list should
   have, nothing goes until the person has answered. Trash and Spam are the
   exception (an addition): people and servers empty them all the time, so
   there only rules 1 to 3 hold.
5. **The same the other way round.** Deleting that many here doesn't delete them
   in the account until the person has answered.

6. **Between a person's computers, a deletion is named.** The sync of the account
   deletes a record because somebody deleted it, recorded with the time, not because
   it is missing in a list ([account sync](account-sync.md)). This holds for every kind;
   the check below allows no exception.

Where the other side can be asked for a single item, a missing item is asked for
before it counts as gone (an addition to the rule; Contacts does it).

## When an account is removed

When a person removes an online account, what this computer has of it goes too.
`accounts/AccountData.js` lists every part of the OS that keeps something of an
account, with how it is removed or why it stays. `UserAccountService.removeAccount`
is the only caller.

- **Unsent changes** are counted first (`unsent`). With any, or when an app can't
  say, the removal is refused (`UNSENT_CHANGES`) until the person agreed to that
  number. More than agreed is asked about again. The question names the apps and
  offers **Send first** when the account's server answers just then (`canSend`). It is never a
  dead end: with the yes, an account that can't be signed in to is removed too.
  The Assistant can't give that yes (`HUMAN_ONLY`).
- **Counted means everything:** also a change that waits for its turn, is being told to
  the server or is being written down just then, each mail or event once.
- **No change slips in:** from the last count until the account is gone, or the removal
  is refused, Mail, Calendar and Contacts take no change for that account and say "This
  account is being removed." (`UserAccountService.refuseWhileRemoving`,
  `accounts/accountRemoval.js`). An app that sends changes to accounts asks there
  where the change begins, and counts what it has begun in `unsent`. A change that was
  cut off by the removal is reported as not done, never as waiting.
- **The order:** a note, then the list of accounts without it, then the sign-in and the data. The
  note goes when nothing is left. The next start goes on with noted accounts, and
  only when the list of accounts says that a person removed them.
- **Only here:** nothing is sent to the account, so nothing is deleted there and no
  guest is told.
- **What can't go now** (the keyring is locked, a file can't be written) is named in
  `finishesLater`, the sign-in too, and the note stays for the next start.
- **The same account comes back** from another computer of the person: it waits until
  its removal here has ended, so its new sign-in and calendars stay.
- **Calls still running:** a renewed sign-in that arrives after the removal is not
  stored. An upload that has started is waited for, at most ten seconds, and no
  other starts, so nothing goes out once the removal is done. Only a server that
  answers later than that can still take the one change.
- **What stays:** received mail and the list of calls; the question says so. A change to
  a mail that its server was never told is forgotten, so it isn't made there when the
  account comes back.
- **Left behind by an earlier version:** no note says that it was meant to go, so it
  is offered to the person and never removed by itself (Calendar's sidebar).

A new database with an `account_id` has to be added to the list;
`tests/account-data-removed.test.js` fails until it is.

## The module

`system-ui-server/src/server/helpers/sync-loss-guard.js`:

- `requireList(list, what)` returns the list, or throws `INCOMPLETE_ANSWER`.
- `new SyncLossGuard({ state, ask, log })`: `state(sourceId)` returns an object
  that the service stores durably with the source; `ask(sourceId, kind)` is
  called once when a question comes up.
- `checkOwner(sourceId, signIn, readOwner)` before reading and before sending;
  throws `SYNC_OTHER_ACCOUNT`.
- `decide(sourceId, { known, listed, seen, complete, deleted, confirm, question })` returns
  `{ remove, held, sure }`. Delete exactly `remove`. When `sure` is false, keep
  the old sync mark, so that everything is compared again.
- `held` and `answered` for the person's answer; `holdDeletes`, `deleteSent` and
  `deletesAllowed` for deletions made here.

The service shows the question in its app and answers it with a command that the
Assistant has too. `contacts/ContactLossGuard.js` is the example.

## The check

`node scripts/check-sync-deletes.mjs` (build and `just sync`) fails on code of
the synced services that deletes what is missing in a list, or what belongs to an
account that wasn't found, without this module. An exception is listed in the
script with its reason; an exception that is no longer needed fails too.
