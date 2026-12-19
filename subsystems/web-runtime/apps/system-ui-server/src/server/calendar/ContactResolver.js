export class ContactResolver {
  constructor(storage, appServer = null) {
    this.storage = storage;
    this.appServer = appServer;
  }

  async resolveAttendee(attendee) {
    if (!attendee || !attendee.email) return attendee;
    const emailNorm = attendee.email.trim().toLowerCase();

    try {
      const contactsService = await this.appServer?.getService?.("UnifiedContactsService");
      if (contactsService?.searchContacts) {
        const matches = await contactsService.searchContacts(emailNorm);
        if (matches && matches.length > 0) {
          const contact = matches.find(c =>
            (c.emails || []).some(e => (typeof e === "string" ? e : e.value)?.toLowerCase() === emailNorm)
          ) || matches[0];

          return {
            ...attendee,
            contactId: contact.id,
            displayName: attendee.displayName || contact.name || attendee.email
          };
        }
      }
    } catch (err) {
      // Ignore contacts service resolution errors
    }

    return attendee;
  }

  async resolveAllAttendeesForEvent(eventId) {
    const attendees = await this.storage.getAttendees(eventId);
    if (!attendees || attendees.length === 0) return;

    const resolved = [];
    for (const a of attendees) {
      const r = await this.resolveAttendee(a);
      resolved.push(r);
    }
    await this.storage.setAttendees(eventId, resolved);
  }

  async handleContactMerged(targetContactId, sourceContactIds = []) {
    for (const srcId of sourceContactIds) {
      await this.storage.db.prepare("UPDATE event_attendees SET contact_id = ? WHERE contact_id = ?").run([targetContactId, srcId]);
    }
  }
}
