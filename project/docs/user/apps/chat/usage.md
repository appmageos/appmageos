---
title: Chat workflows and safety
description: Precise destinations, readback and messaging privacy.
guide: user
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/chat/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Workflows

List configured sources and conversations with the owning RPC, select an exact
returned record and read its history/status before acting. The app route remains
`/chat`; filter, conversation, thread and responsive panel state are internal.
The same list-filter callback serves the human dropdown and semantic command.
This verifies the chosen view, not remote synchronization or changes to flags.

The title bar holds the search (`chat.search.set`, Ctrl+F), Sync
(`chat.sync.now`) and New Message (`chat.compose.open`, which opens the dialog
and sends nothing). On a narrow window the search becomes an icon that opens
over the bar; the list's filters and Reset stay above the list.

## Send a message

Confirm provider/source, exact recipient/conversation and content with the user.
Send through the typed owning RPC, then inspect that message's persisted and
provider delivery states. `success: true` means the chat service took it, not
that the person has it; `queued: true` means it still waits here. Never claim
recipient receipt from either. `ChatRpc.getUnsentMessages` lists what has not
gone, with the reason; `retryMessage` sends one again and `deleteMessage` takes
it back. One that may have arrived is sent again only after the person said so. Editing, reactions, deletion and attachments likewise require
authorization and exact dynamic identity, followed by owning-state readback.

New Conversation may read contacts. Do not open it merely to discover the app,
create real conversations as tests or dump message contents into diagnostics.
The deliberately small UI state summary omits message content and contact names.

## Change a chat only for the person

Muting, marking as unread, clearing or deleting a chat and deleting a message
with `onlyForMe` change what the person sees, here and on their phone; the other
people don't notice. Take the exact id from the list or the messages first.
Clearing and deleting can't be undone and ask each time. "Delete that message"
doesn't say for whom: when it is the person's own, ask whether it should go for
everyone. `UNSENT` means that a message in the chat still waits: name it and let
the person decide, don't delete it to get on.

# Behaviour

These rules are the expected behaviour that Chat and its providers implement.
Tests cite them by heading.

## Sending

- **S1. Stored first.** Pressing Send stores the message and its files on this
  computer before anything is handed to the chat service. When that fails (a
  full disk, a file that can't be read) nothing is sent and the person is told.
- **S2. Sent once.** One press of Send is one message, also after a retry, a
  reconnect, a restart, a second press or in two windows. Messages of one
  conversation go in the order they were written; one that waits holds those
  after it, one that failed does not.
- **S3. The mark is true.** Waiting, being sent, not sent, may have arrived,
  sent (the chat service has it), delivered, read. A mark never goes back from
  delivered to sent. A conversation that exists only on this computer says so.
- **S4. Waiting goes by itself.** Without a connection a message waits and goes
  as soon as the chat service is connected again. "Try now" does not wait.
- **S5. What failed needs the person.** The message shows the reason in plain
  words with Send again and Delete; its text can be edited first. Deleting it
  means nobody gets it. One that fails in the background also shows a
  notification.
- **S6. In doubt.** When the connection breaks while a message is being sent,
  or the session ends in that moment, it may have arrived. Chat says so and does
  not send it again by itself. The person chooses "Send again" or "It was sent";
  the chat service's own echo or receipt settles it too.
- **S7. Several files.** WhatsApp takes one file in a message, so several files
  go as several messages, in order. The text is the caption of the first. It
  goes first as a message of its own when the first file is a sound, or when the
  message answers another one: only a text can carry the quote, which the
  composer says. Each file has its own mark.

- **S11. A change that did not arrive.** Deleting for everyone, editing and
  reacting wait without a connection. When the chat service keeps refusing one,
  the person is told in a notification, and a message that is still there for
  the others is shown again.

## What can't be shown

- **L1.** When the chats, the messages or a search can't be loaded, Chat says so
  with Try again. That is never shown as "No conversations", as "No accounts" or
  as loading without an end.
- **L3. Only what works is offered.** Chat names the services it can connect:
  WhatsApp. Telegram, Signal and
  Teams are planned for later versions.
- **L4. No call button.** WhatsApp doesn't let other programs make calls, so
  Chat has none. It never opens a meeting the other person doesn't know of.
- **L2.** What the person asked for and didn't happen (pin, mute, archive,
  block, react) is said in a dialog.

- **L5. Refused, not half done.** Editing somebody else's message, pinning a
  message in another chat, reacting to one that is not sent yet or changing a
  chat that is not here any more changes nothing and answers with the reason.

## The list and the open chat

- **B1. Pinned first.** Pinned chats are at the top in every order. Another order
  or filter is one of all chats, not only of those already shown.
- **B2. It stays where it is.** The list doesn't get shorter when it is refreshed
  after the person scrolled down.
- **B3. The open chat has a name.** Its title, details and buttons are there also
  when the list doesn't show it: archived, left out by the filter, opened from a
  search or a notification.
- **B4. Sync tells the truth.** It is finished when the chats were loaded again,
  and says which account could not be refreshed. Pressed twice it is one.

`chat.conversation.open` opens one conversation, for example the chat with Anna,
and shows its details when asked;
`chat.list.arrange` chooses the order and the account, and resets the list.

## Pictures, copying and forwarding

- **C1. Paste and drop.** A picture or copied files pasted in the message box,
  and files dropped from Files or the desktop, are attached to the conversation
  that was on screen.
- **C2. One reaction.** A person has one reaction on a message. Choosing another
  one replaces it; pressing the same one again takes it back.
- **C3. Forward.** Forward asks for a chat in the list and puts the text and
  files into its message box, after what is already written there. Nothing is
  sent before Send is pressed.

## Voice messages

- **V1. Record, listen, decide.** The microphone button records. Stop puts the
  recording into the message box, where it can be played, thrown away or sent
  with Send. Send while recording stops it and sends it. At most 30 minutes.
- **V2. A draft like any other.** The recording belongs to the chat it was begun
  in. Opening another chat or closing the window stops it and keeps it there; it
  is still there after a restart. What was thrown away is deleted.
- **V3. No microphone.** Without one, or when Chat may not use it, Chat says so
  and nothing is recorded. When it is unplugged, what was recorded is kept.
- **V4. Not lost.** A recording that can't be saved stays with Try again, and the
  window does not close over it.
- **V5. Cut off.** While recording, what was recorded is put on the disk every
  5 seconds. When the window, the session or the computer ends in the middle, it
  is offered again in the message box of its chat, marked as cut off, to play,
  throw away or send. After a new start a notification says so. Nothing is sent
  by itself, and what was thrown away does not come back. If the recording
  still went on, or could be saved after all, the whole one takes the place of
  the cut off one: it is there once.

## Keyboard, touch and language

- **K1.** What can be done with a message (react, reply, pin, edit, delete) is
  reached with the mouse over it, with Tab, or by touching the message. Chats,
  results, pictures and files open with Enter.
- **K2.** Times and dates follow Settings > Language & Region; every word Chat
  writes itself is in the person's language.

## Search

- **F1. Every script.** A word is found by its beginning, in any language
  (Tamil, Hindi and Arabic like English), in messages, names and file names.

- **F2. To the message.** Choosing a message in the results opens its chat at
  that message, marked for a moment; so does the pinned message. When more than
  3000 messages came after it the chat opens at its end and Chat says so.

## Read

- **R1. Read by the person.** Opening a chat marks it read, and the other people
  see that unless read receipts are off for the account. What arrives while
  another window is in front is read when the person comes back to Chat. A chat
  the Assistant opened, or prepared a forward in, stays unread until the person
  clicks, scrolls or types in it. The Assistant asks before it marks a chat read.
- **R2. Marked as unread.** A chat can be marked as unread to come back to it. It
  closes and stays marked, without a number, until it is opened again or a new
  message brings one. The mark goes to the phone and comes from it. The other
  people don't see it, and a read receipt they already have stays.

## Quiet chats

- **Q1. Muted for a time.** Chat asks for how long to mute a chat: 8 hours, 1
  week or always. Until then its messages arrive without a notification, and its
  details show the time. After it, notifications come again by themselves; who
  wants them earlier can unmute the chat. The same end goes to the phone and
  comes from it.

## New chats

- **N1. Their number.** A WhatsApp chat goes to the person's full phone number:
  the one chosen in New Conversation, or the contact's own. A number without a
  country code is read as one of the country of the account's own number.
- **N2. One chat for one person.** A chat that is already there is opened as it
  is, with its pin, archive and mute; it is never made a second time under
  another spelling of the number.
- **N3. No chat that goes nowhere.** Without a phone number, with an incomplete
  one or one that WhatsApp says it doesn't know, no chat is made and the person
  is told why. When WhatsApp can't say (no connection, no answer, an empty
  answer) the person goes on. A typed name is not turned into a number.
- **N4. A group is a real one.** New Group asks for a name and at least one
  person, and the group is made on WhatsApp with them in it. It appears here
  only after WhatsApp made it. Without an answer the person is told to look on
  the phone first, so that it isn't made twice. Without a WhatsApp account there
  is no New Group.
- **N5. A check stays a check.** Whether a number is on WhatsApp, and showing the
  other person that something is being written, use the account the chat belongs
  to. They ask only a connection that is already running and never start one;
  without an account, or when it can't be checked, the reason is given.
- **N6. A WhatsApp link.** A link that names a number (`whatsapp://send?phone=…`)
  opens the chat with that number, under the rules above. Its text waits in the
  message box, after what is already written there. A link with a text and no
  number asks for a chat in the list, as Forward does. Nothing is sent before
  Send is pressed. Other WhatsApp links, such as group invitations, are refused
  with a message.

## Groups

- **G1. Who is in it.** The details of a WhatsApp group show its members as
  WhatsApp has them at that moment, with the names from Contacts, and who is an
  admin. Without a connection, or when the person is not in the group any more,
  Chat says so. Looking never starts a connection.
- **G2. Adding.** Add takes people from Contacts or by phone number. When
  WhatsApp refuses someone, the reason is shown for each person: they let only
  their contacts add them, they left a short time ago, only an admin may add.
  Those who were added are never shown as refused, nor the other way round; for
  someone WhatsApp doesn't answer about, Chat says that it is not confirmed.
- **G3. Removing and leaving.** Remove is offered to admins only. Both ask
  first, because everyone in the group sees it. Only the member with the name
  that was agreed to is removed; the question shows the number too, because
  members choose their own WhatsApp name. After leaving, the chat and its
  messages stay on this computer.
- **G4. No guess.** Without an answer Chat says that WhatsApp did not confirm it
  and asks for the members again, instead of saying that it worked.
- **G5. Asked first.** The Assistant needs the person's approval to add, remove
  or leave, as for sending.

## Writing

- **S8. It stays where it was written.** Text, files and the message being
  answered belong to the conversation they were written in. Send sends to the
  conversation shown when it is pressed; a file goes to the conversation in
  which the file button was pressed. When two conversations of one person
  become one, what was half-written goes along.
- **S9. Kept.** What is half-written is saved shortly after each change, shown
  again when the conversation is opened, and saved before the window closes. It
  ends only with the message it became; another message sent to the same
  conversation leaves it. When two windows write in one conversation, both
  texts are kept.
- **S10. Back when it did not go.** When a message can't be stored, its text and
  files return to the box with the reason.

## Photos, videos, voice notes and files

- **M1. Fetched when opened.** One that is not on this computer yet is fetched
  when it is opened or tapped, once at a time.
- **M2. Never without an answer.** When it can't be fetched the place shows why
  (no connection, not available any more, or it failed) and it can be tried
  again. Fetching ends with an answer after a minute and a half at the latest.

## After an update

- **U1. Going back is safe.** The system can start its previous version again.
  That version sends nothing by itself that waits, failed or may have arrived
  here, and shows such a message as still on its way, never as sent.
- **U2. And coming back.** What was written and sent in the previous version is
  there. A message that waited in a conversation in which something was sent
  meanwhile is not sent by itself: the person may have written it again.
- **U3. All or nothing.** The database is changed in one step, after one whole
  copy was put aside for 30 days. Without room for it nothing is changed. Chat
  then says that it is waiting for free space, how much it needs, how much is
  free, and that no message is lost, and opens by itself within seconds once
  there is room. The same is said, with its own reason, when Chat can't write to
  its folder. Until it is open Chat doesn't connect to WhatsApp either: a
  message would arrive where it can't be kept.
- **U4.** Two conversations of one person are joined in one step too.

## When an account goes away

Chats, unsent messages and drafts leave this computer only when a person removes
the account in Settings. While the accounts can't be read, or the list is empty
for another reason, everything stays as it is.

- **A1.** When the chats of a removed account can't be removed at that moment, or
  the computer goes off in between, none of them is taken by halves: they stay
  until the next start, which removes them before anything is sent.
- **A2.** Linking the same number again without removing the account first keeps
  everything: its chats, unsent messages and drafts go on under the new link, and
  a chat the new link already brought is joined with the one that was here. If
  that can't be done, the old account stays with them, unused, and it is tried
  again after the next sign-in.
- **A3.** Linking a different number starts empty, and a notification says so.
  Only scanning a new code does this, never a connection or a restart; a scan
  still counts when the computer went off right after it. If the
  old number's chats can't be removed at that moment, nothing is sent or received
  with the new number until the next sign-in has removed them.

- **A4. Not connected.** Settings > Online Accounts and Chat say how the account
  stands, also after a restart. "Not connected": WhatsApp isn't reached now; it
  connects again by itself, and new messages wait. Chat says so after ten
  seconds, as every start begins that way. "Unlinked on the phone": the person
  took this computer off the phone's list; it stays said until WhatsApp is added
  again, which keeps the chats (A2). Neither changes which accounts connect at a
  start.
- **A5. One account doesn't stop another.** A WhatsApp program that doesn't
  answer is ended after a few seconds. The other accounts go on sending. A
  message it had been given may have arrived and is treated so (S6).

## Deletes and edits made elsewhere

- **D4. Many chats at once.** A chat deleted on the phone leaves the list here
  too. When more than 10 and more than a fifth of the chats would go at once,
  none goes: Chat asks once whether to delete them here too or keep them.

- **D5. Clearing or deleting a chat** is only for the person: its messages, their
  files and what search finds of them go from Chat here and on the phone, and
  the others keep theirs. Clearing keeps the chat in the list. Deleting also
  takes its draft and takes it from the list. Chat asks first. A chat with a
  message that isn't sent yet is refused, so that nothing unsent is lost.
  Messages that WhatsApp's history brings later stay away, up to the last one
  Chat knew; one that was written after it is new and is shown. A full resync
  changes nothing of this.
- **D6. It comes back with a new message.** A deleted chat is in the list again
  when something new is written in it, by others or by the person, also one that
  was deleted on the phone.
- **D7. Deleting a message.** One's own message can be deleted for everyone or
  only for oneself; somebody else's, and one already deleted for everyone, only
  for oneself. Only for oneself it goes here and on the phone, with its files,
  and doesn't come back. A photo the phone saved in its own gallery stays there.
  In a group, the phone may still show somebody else's message: Chat says so
  before it deletes it.
- Without a connection the phone follows as soon as there is one. If WhatsApp
  keeps refusing, a notification says that it is still on the phone (S11).

- **Delete for everyone.** When a message is deleted for everyone on another
  device (for example on the phone), Chat shows that same message as "This
  message was deleted" within a few seconds. Its text, caption and file names
  are removed from Chat's store and from message search. If it was the latest
  message, the conversation list preview shows "This message was deleted"
  instead of the old text. Only the message with that exact provider key
  changes; the conversation and other messages stay.
- **Delete for me.** When a message is deleted only for yourself on another
  device, Chat removes it from the conversation, as the provider's own apps do.
  No placeholder is left.
- **Deleted while Chat was off.** A message that arrives already revoked, in
  history or in the same batch as its delete, is shown as deleted, never with
  its old content.
- **Edits.** When a message is edited elsewhere, Chat replaces the text (or
  the caption) of that same message and marks it "edited". An edit never
  appears as a second, new message, and an edit whose new text cannot be read
  never blanks the old text.
- **Order.** A delete or edit that arrives right after its message is applied
  after that message is stored, never dropped because the message was still
  being saved.
- **Editing your own message in Chat** changes only its text or caption. Photos,
  videos and files attached to it stay. A caption is shown and forwarded once.

## Safe rendering

Every name, group subject, message text, preview, search result, reaction and
file name comes from other people and is shown as plain text. Markup in them
(for example `<img onerror=…>`) is displayed literally and never runs.
Formatting (`*bold*`, `_italic_`, `~strike~`, code, links) is applied only
after the text has been escaped, and links open only `http`/`https` addresses.
Showing a message asks no other computer: a location is shown as its name and
coordinates, and the map opens only with "Open in Maps".
