import { OmniSearchProvider } from "../OmniSearchProvider.js";

/**
 * ContactsSearchProvider: Local in-memory instant search across contacts with Call, Chat, Email, and Calendar actions.
 */
export class ContactsSearchProvider extends OmniSearchProvider {
  static id = "contacts";
  static holds = { none: "names and numbers of contacts, as ContactsRpc.searchContacts answers without a question" };
  static label = "Contacts";
  static icon = "bi bi-person-lines-fill";
  static priority = 30;
  static opensOnly = true;
  static defaultEnabled = true;
  static ownThings = true;
  static actions = { contact: ["rpc:ContactsRpc.getContact"] };

  async getContactsService() {
    return this.appServer.getService("UnifiedContactsService");
  }

  async search(query) {
    const q = query.trim();
    if (!q || q.length < 2) return [];

    const contactsService = await this.getContactsService();
    if (!contactsService) return [];

    // searchContacts performs local in-memory scoring across contacts
    const matches = await contactsService.searchContacts({ query: q, limit: 10 });
    const results = [];

    for (const c of matches) {
      const primaryPhone = c.phoneNumbers?.[0]?.value || "";
      const primaryEmail = c.emails?.[0]?.value || "";
      const org = c.organization || "";

      // A synced photo URL reaches the launcher's <img src>: only http(s), inline raster images and pictures chosen here qualify.
      const photoUrl = /^(https?:\/\/|\/api\/contacts\/photo\/|data:image\/(png|jpe?g|gif|webp);base64,)/iu.test(String(c.photoUrl || "")) ? c.photoUrl : "";
      let subtitle = primaryPhone || primaryEmail;
      if (org) subtitle = subtitle ? `${org} • ${subtitle}` : org;

      const actions = [
        { id: "default", label: "View Contact", icon: "bi bi-person-fill" }
      ];

      if (primaryPhone) {
        actions.push({ id: "call", label: `Call (${primaryPhone})`, icon: "bi bi-telephone-fill" });
      }

      actions.push({ id: "chat", label: "Message in Chat", icon: "bi bi-chat-dots-fill" });

      if (primaryEmail) {
        actions.push({ id: "email", label: `Email (${primaryEmail})`, icon: "bi bi-envelope-fill" });
      }

      actions.push({ id: "event", label: "Schedule Meeting", icon: "bi bi-calendar-plus-fill" });

      results.push(
        this.createResult({
          id: c.id,
          title: c.displayName || `${c.givenName || ""} ${c.familyName || ""}`.trim() || "Unknown",
          subtitle,
          icon: photoUrl || "bi bi-person-circle",
          iconType: photoUrl ? "url" : "bi",
          category: "Contacts",
          badge: c.accountProvider ? c.accountProvider.toUpperCase() : "CONTACT",
          score: Math.min(850, 250 + (c._score || 50)),
          actions,
          ref: { kind: "contact", app: "org.appmage.Contacts", id: c.id },
          preview: {
            type: "contact",
            data: {
              id: c.id,
              name: c.displayName,
              phones: c.phoneNumbers,
              emails: c.emails,
              organization: c.organization,
              provider: c.accountProvider
            }
          },
          payload: {
            contactId: c.id,
            displayName: c.displayName,
            primaryPhone,
            primaryEmail
          }
        })
      );
    }

    return results;
  }

  async execute(item, actionId = "default") {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");

    const payload = item.payload || {};
    const contactId = payload.contactId || item.rawId;

    switch (actionId) {
      case "call":
        if (payload.primaryPhone) {
          return registry.launchApp("org.appmage.Phone", { url: `tel:${encodeURIComponent(payload.primaryPhone)}` });
        }
        break;

      case "chat":
        return registry.launchApp("org.appmage.Chat", { contactId });

      case "email":
        if (payload.primaryEmail) {
          return registry.launchApp("org.appmage.Mail", { to: payload.primaryEmail });
        }
        break;

      case "event":
        return registry.launchApp("org.appmage.Calendar", {
          tab: "quickCreate",
          summary: `Meeting with ${payload.displayName || "Contact"}`,
          attendees: payload.primaryEmail ? [payload.primaryEmail] : []
        });

      case "default":
      default:
        return registry.launchApp("org.appmage.Contacts", { contactId });
    }
  }
}
