---
title: Using Contacts
description: Search, favorites, editing, what reaches the account, lists, merge and synchronization.
guide: user
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/contacts/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Contacts

- Open the launcher and choose Contacts.
- New Contact in the title bar, File → New Contact or `Ctrl+N` opens the
  contact editor (`contacts.editor.open`; nothing is created until you save).
- `Ctrl+F` opens the title bar's search (an icon on a narrow window). Filter by
  source, list, favorites, phone or email.
- Star a person in the detail pane to mark a favorite.
- Select several people for merge (up to 50), list membership or deletion. The selection stays while
  you search for the next person.
- In a merge you choose whose name stays. That contact's own name, picture, organization and other
  details come first from then on, also after a sync, a restart or **Separate**, until you type
  something else. What you type first stays first, also once it is in the account. A contact merged
  before 0.4 keeps its name, its picture and the first of its other details.
- A wrong merge can be undone: under Linked Accounts each entry of a joined contact has
  **Separate** (`contacts.contact.split`). It becomes a contact of its own again, nothing is
  deleted, and a sync doesn't join them again.
- The list holds everybody. With the focus in it, the arrow keys, Home and End move through
  the people; while selecting, Space selects.
- A contact can have postal addresses, websites, a birthday (the year may be left out) and a
  picture. **Choose Picture** takes the middle of a picture file; it stays on this computer.
- **File, Find Duplicates** shows people who may be in the list twice
  (`contacts.duplicates.open`); you decide about each.
- **File, Import Contacts** (`contacts.file.open`) reads a `.vcf` file from a phone or another
  address book, and **File, Export Contacts** (`contacts.file.export`) writes one: the selected
  contacts, or all.
- For a new contact, first and last name write the full name until you change that yourself.
- Create/delete lists in the sidebar. Deleting a list never deletes its people.
- A contact's page shows the lists it is in; the x beside a list takes it out of that list.
- The title bar's Sync button or `F5` requests source synchronization and reloads the list.
- Escape dismisses the current modal.

Contacts of a Google account, of a CardDAV account and of Nextcloud are changed
in the account too. Contacts of other accounts (Microsoft, WhatsApp) can be
read; what you change in them stays on this computer. Names and contact details are escaped as text, even if a name
contains markup.

Delete and merge are destructive, and a deletion reaches the account: identify exact records and obtain appropriate
user authorization. Do not use broad searches as deletion targets. Agents should
read back stable IDs and relevant fields after a mutation; failures are not success.

Sync reports individual source success/error, coalescing or throttling. It proves
local aggregate readback, **not remote freshness**. A failing list request appears
as a refresh error, not a silently empty address book.

**Call**, **WhatsApp** and **Send Email** open the other app with the number or
address filled in (`contacts.contact.reach`); a website opens in the Browser
(`contacts.website.open`), and **Copy Info** or a copy button copies a contact or
one value (`contacts.contact.copy`). Each takes only what the contact has.
Opening the other app calls and sends nothing: to send or call for the person,
use the Mail, Chat or Phone command and verify its result. Accounts are managed
in Settings.

Copy buttons show success only after the browser accepts the write. A pending
write is not success; denied/unavailable access shows a warning and explanatory
label. Copy Info preserves literal text, including characters such as `&` and
`<`, rather than copying HTML entities. Permission requirements are unchanged.

## Expected behaviour

This section is the specification the app and its tests implement.

### Reading the address book

- A contact is opened and read by its exact id. A read that fails (service or
  storage unavailable) is an error. It is never treated as "this contact
  doesn't exist", and a delete is never confirmed from such a failure.
- When the list can't be loaded, the list keeps what it last showed and a
  visible notice says that loading failed. A failed load never looks like
  an empty address book or an empty search result. The notice clears on the
  next successful load.
- When sources or lists can't be loaded, the sidebar keeps what it last
  showed instead of emptying.

### Errors from actions and dialogs

Any action that fails (save, delete, merge, add to list, create or delete a
list, favourite, sync) shows a notice in the window, also over an open dialog. It
says in plain words what to do; the technical reason is in the log and in the
command's answer. A failed sync names the account. Dialogs keep their input when
their own action fails, and a question stays open so that it can be answered
again. Failures are logged through the structured logger, never the raw console.

A sync or a change by somebody else never empties an open dialog, and no command
takes its place while the person types in it: the command is refused with
`DIALOG_OPEN`, and a contacts file opened meanwhile says to finish the dialog first.

### Synchronization honesty

**Sync** asks every enabled source to synchronize, however short ago the last
sync was, sends what still waits for the account, then re-reads the local
book. Only WhatsApp, whose contacts arrive by themselves, is asked at most every
five minutes. It reports success only when every source succeeded. When one fails,
the sync is reported as failed and names the source and its reason, and the
other sources are still synchronized and re-read. A malformed or missing
service answer is a failed sync. A sync that was throttled or joined to one
already running is reported as such, not as a fresh sync. Local readback
never proves remote freshness.

### Changes reach the account

A contact added, changed or deleted here is added, changed or deleted in the
person's Google, CardDAV or Nextcloud account.

- **Where a new contact goes** is said before you save, in Contacts, Phone and
  Mail: the Google account when there is exactly one, else this computer. You
  can choose another account, or **Only on this computer**. The Assistant and
  `os-cfg contacts create` take the place too, and their answer says where the
  contact went.
- **Only the change is sent.** The editor saves what was changed in it and leaves everything else as it is. It is put into the contact as the account has it
  at that moment, so a number added on the phone meanwhile stays, and so do
  details that Contacts doesn't show.
- **A new name keeps the rest of it.** When you change one part of a name, the title, the middle
  name and the other parts stay parts in the account, and so does the pronunciation. When it isn't
  clear which part was changed, Google takes the new name apart itself.
- **Without a connection** the change is kept on the disk and sent when there is
  one, also after a restart. The contact shows that it isn't in the account yet.
- **A refusal is said**, at the contact and in a notification, with the choice
  to try again or to keep the contact as it is on this computer only. A contact
  whose deletion was refused is shown again. A change that can't be sent at all
  is said the same way, and holds up no other change; so is one that failed eight
  times for a reason nobody knows.
- **Nothing is doubled.** When the answer to a new contact is lost, Contacts
  looks for that contact in the account before it sends it again.
- **Two people stay two.** Entries of one account with different names are not
  joined because they share a number or address, as in a family. You can merge
  them yourself; the question before deleting then names each entry. A new name
  goes only to entries that had the name shown.
- Not sent: a contact's picture, favorites and lists. They stay here.
- Google's "other contacts" (people you once wrote to) can only be read.
- Changes made with an earlier version stay on this computer until the contact is
  edited again.

### CardDAV and Nextcloud

- The account is the one added in Settings with a server address, a name and a
  password. Contacts finds the address books at that server itself, also those
  shared with you.
- An address book that you may only read is shown like Google's "other
  contacts": what you change in its contacts stays on this computer.
- Addresses, websites and the birthday are read from the card and written to it. An address you
  type or change is written as one text, not divided into street and city. Every program shows
  it; one with separate fields shows it in the first.
  A change of only its commas, spaces or capital letters counts as the same address and isn't sent.
- What Contacts doesn't show (details of another program) stays on the card when
  you change it here.
- A card that comes incomplete or can't be read stays here as it was, and is asked for again
  with the next sync. The other contacts go on.
- An address book whose list of changes never ends is left as it is here; the others go on.
- A picture that a card only names by a web address is shown when it is at the account's own
  server.
- A server in your own network may be reached without encryption (`http://`). Then everybody in that
  network could read a plain password, so it is sent only after the server asks for it that way.
  A server that offers a safer way gets that one. One that refuses, or shows less, instead of
  asking is asked with a made-up name first, so that a stranger's shorter list is never taken for
  yours. A server that asks for nothing this computer knows gets no password.
- A list of contacts kept on the server is not shown as a contact.
- A server that has contacts but no calendars, or the other way round, can be
  added; Settings says which of the two wasn't found.

### Deleted in the account

- A contact deleted in the account disappears here with the next sync.
- A contact that is only missing from what the account sent is not deleted: the
  account is asked for that contact, and it has to say that it doesn't have it.
- When it was changed here too, it stays and Contacts asks: put it back into
  the account, or delete it here too. Nothing is put back without an answer.
- A contact that is also in another account, or was made here and joined with
  it, keeps that part.

### Changed in the account, deleted here

Before a contact is deleted in the account, the account's version is read. When it was changed there
since this computer last saw it, in something Contacts shows, it is not deleted: it is shown again as it is now,
and Contacts asks to keep it or to delete it anyway. A CardDAV server also refuses the deletion when somebody
changes the contact in that very moment; then it is read again.

### Contacts in a file

- A `.vcf` file opened from Files or chosen under **Import Contacts** is only looked into
  first: the window says how many of its contacts are new, how many are in Contacts already
  and how many can't be read, and asks where to save the new ones: only on this computer, or
  in an account. Nothing is added before **Import** is pressed.
- A contact counts as known when one with the same name has everything the card says. So the
  same file can be imported again and adds nobody. A card that says something new about a known
  person is added, and joined with that person by the same rules as contacts of accounts.
- Names, numbers, addresses, websites, birthday, company, notes and an embedded picture come
  in. A picture that a card only names by its address isn't fetched. Lists of contacts in a file
  are not taken over; they are counted with what can't be read.
- vCard 2.1, 3.0 and 4.0 are read, up to 20,000 contacts or 64 MB. A file is written as vCard 3.0
  with the pictures that are kept on this computer, and only to a file whose name ends in `.vcf` or
  `.vcard`. A link with such a name to another kind of file is refused too.
- The Assistant and `os-cfg` do the same with `contacts read-file`, `contacts import` and
  `contacts export`; they don't replace a file that is there unless told to.

### Find duplicates

- Suggested are contacts with the same name, also with its words in another order, and contacts
  that share a phone number or email address when one name is part of the other ("Ada", "Ada
  Byron"). People with different names who share a number, as in a family, are not suggested.
- Nothing is joined by itself. **Merge...** opens the merge dialog; a merge can be undone with
  **Separate**. In the account they stay two entries.
- **Different People** is remembered: these contacts are not suggested or joined again.

### Many contacts at once

A sync never empties an address book by mistake.

- An empty answer, one that is cut off or read only in part, and a sync that has
  to start over delete nothing here.
- When more than 10 contacts and more than a fifth of an account's contacts are
  gone in the account, or all of them are missing from its list, nothing is deleted here. Contacts asks once, above the list
  and in a notification: keep them on this computer, or delete them here too.
- When as many are deleted here, within a day, also one by one or by the
  Assistant, they are gone here but not yet in the account. Contacts asks once:
  bring them back, leave them in the account, or delete them there too.
- When the sign-in belongs to another account than before, nothing is read from
  it, written to it or deleted. Contacts says so.
- While an account is being removed in Settings, its contacts take no change and
  no new contact goes into it, and Contacts says why.

### Accounts that take no changes

- A contact deleted here stays in such an account and is only hidden here; the
  question before deleting says which. Later syncs do not bring it back.
  Removing the account and adding it again does.
- Changes are kept on this computer. A corrected number, address, company or
  note replaces the old one here, and the contact stays one contact. What
  changes later in the account still arrives.

### Contact data trust rules (vCard and synced records)

Names, numbers, addresses, notes and photos from connected accounts (vCard
or provider records) are untrusted text. They are written to the window as
text, never as markup. Only `http(s)`, `mailto` and dialable `tel` links
open, through the system's open-with route: Email opens Mail's composer with
the address filled in and Call opens the Phone's dial pad with the number.
Nothing is sent or called until you press Send or Call there. Photo addresses are
allow-listed.

[Overview](../contacts.md) · [Development](development.md)
