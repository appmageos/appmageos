import { escapeHtml } from "@appmage/app-sdk";
import { Logger } from "@appmage/app-sdk";

/**
 * NewChatModal
 * Modal dialog for starting a new direct chat with Contacts integration
 * or creating a new group.
 */
export class NewChatModal {
  static get log() { return this._log || (this._log = new Logger(this.name)); }
  static async show(store, onCreated = null, { signal } = {}) {
    if (signal?.aborted) return;
    const existing = document.querySelector(".new-chat-modal-backdrop");
    existing?.querySelector("#btn-cancel-new-chat")?.click();
    if (existing) existing.remove();

    const sources = store.state.sources || [];
    const defaultSourceId = sources.find(s => s.providerType === "whatsapp" || s.id?.includes("whatsapp") || s.id?.startsWith("wa_"))?.id || sources[0]?.id || "source_local_default";

    const backdrop = document.createElement("div");
    backdrop.className = "new-chat-modal-backdrop";
    backdrop.innerHTML = `
      <div class="new-chat-modal">
        <div class="new-chat-modal-header">
          <div class="modal-title" data-i18n="New Conversation">New Conversation</div>
          <button class="modal-close-btn" id="btn-close-new-chat">✕</button>
        </div>

        <!-- Mode Tabs -->
        <div class="new-chat-tabs">
          <button class="new-chat-tab active" id="tab-direct" data-i18n="Direct Message">Direct Message</button>
          <button class="new-chat-tab" id="tab-group" data-i18n="New Group">New Group</button>
        </div>

        <!-- Direct Message Form -->
        <div class="new-chat-body" id="body-direct">
          <div class="form-group">
            <label data-i18n="Search Contacts or Enter Phone Number">Search Contacts or Enter Phone Number</label>
            <input type="text" id="input-recipient" class="form-control" placeholder="Type a name or phone number (+91...)" data-i18n-placeholder="Type a name or phone number (+91...)" autocomplete="off" />
          </div>

          <div class="form-group">
            <label data-i18n="Channel / Route">Channel / Route</label>
            <select id="select-channel" class="form-control">
              ${sources.length > 0 ? sources.map(s => `
                <option value="${escapeHtml(s.id)}" ${s.id === defaultSourceId ? 'selected' : ''}>${escapeHtml(s.displayName || s.providerType)}</option>
              `).join('') : `
                <option value="source_local_default" data-i18n="Local Messages">Local Messages</option>
              `}
            </select>
          </div>

          <!-- Synced Contacts List -->
          <div class="modal-contacts-section">
            <div class="modal-contacts-header" data-i18n="CONTACTS">CONTACTS</div>
            <div class="modal-contacts-scroll" id="modal-contacts-scroll">
              <div class="contacts-loading" data-i18n="Loading contacts…">Loading contacts…</div>
            </div>
          </div>
        </div>

        <!-- Group Form -->
        <div class="new-chat-body" id="body-group" style="display:none;">
          <div class="form-group">
            <label data-i18n="Group Name">Group Name</label>
            <input type="text" id="input-group-title" class="form-control" placeholder="Enter group title" data-i18n-placeholder="Enter group title" />
          </div>
          <div class="form-group">
            <label data-i18n="Topic / Description (Optional)">Topic / Description (Optional)</label>
            <input type="text" id="input-group-topic" class="form-control" placeholder="What is this group about?" data-i18n-placeholder="What is this group about?" />
          </div>
        </div>

        <div class="new-chat-footer">
          <button class="btn btn-secondary" id="btn-cancel-new-chat" data-i18n="Cancel">Cancel</button>
          <button class="btn btn-primary" id="btn-create-new-chat" data-i18n="Start Chat">Start Chat</button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    let activeTab = "direct";
    const tabDirect = backdrop.querySelector("#tab-direct");
    const tabGroup = backdrop.querySelector("#tab-group");
    const bodyDirect = backdrop.querySelector("#body-direct");
    const bodyGroup = backdrop.querySelector("#body-group");
    const recipientInput = backdrop.querySelector("#input-recipient");
    const contactsContainer = backdrop.querySelector("#modal-contacts-scroll");
    let selectedContact = null;
    let loadedContacts = [];

    let debounceTimer = null, closed = false;
    const close = () => {
      if (closed) return;
      closed = true; clearTimeout(debounceTimer);
      signal?.removeEventListener("abort", close); backdrop.remove();
    };
    signal?.addEventListener("abort", close, { once: true });
    backdrop.querySelector("#btn-close-new-chat").onclick = close;
    backdrop.querySelector("#btn-cancel-new-chat").onclick = close;

    const startConversation = async () => {
      if (closed) return;
      try {
        if (activeTab === "direct") {
          const rawRecipient = recipientInput.value.trim();
          if (!rawRecipient && !selectedContact) return;

          const channel = backdrop.querySelector("#select-channel").value;
          const phone = selectedContact?.phone || (rawRecipient.replace(/[^\d+]/g, '') || null);
          const email = selectedContact?.email || (rawRecipient.includes("@") ? rawRecipient : null);
          const title = selectedContact?.name || selectedContact?.displayName || rawRecipient;

          const conv = await store.rpc("ChatRpc.createDirectConversation", {
            contactId: selectedContact?.id || null,
            phone,
            email,
            title,
            sourceId: channel
          });

          close();
          await store.refreshConversations();
          if (conv) store.selectConversation(conv.id);
          if (onCreated) onCreated(conv);
        } else {
          const title = backdrop.querySelector("#input-group-title").value.trim();
          const topic = backdrop.querySelector("#input-group-topic").value.trim();
          if (!title) return;

          const channel = backdrop.querySelector("#select-channel")?.value || defaultSourceId;
          const conv = await store.rpc("ChatRpc.createGroupConversation", {
            title,
            topic,
            sourceId: channel
          });

          close();
          await store.refreshConversations();
          if (conv) store.selectConversation(conv.id);
          if (onCreated) onCreated(conv);
        }
      } catch (err) {
        this.log.error("Failed to create chat:", err);
      }
    };

    backdrop.querySelector("#btn-create-new-chat").onclick = startConversation;

    tabDirect.onclick = () => {
      activeTab = "direct";
      tabDirect.classList.add("active");
      tabGroup.classList.remove("active");
      bodyDirect.style.display = "block";
      bodyGroup.style.display = "none";
    };

    tabGroup.onclick = () => {
      activeTab = "group";
      tabGroup.classList.add("active");
      tabDirect.classList.remove("active");
      bodyGroup.style.display = "block";
      bodyDirect.style.display = "none";
    };

    const renderContacts = (contacts) => {
      if (!contacts || contacts.length === 0) {
        contactsContainer.innerHTML = `<div class="contacts-empty" data-i18n="No contacts found">No contacts found</div>`;
        return;
      }
      contactsContainer.innerHTML = contacts.map(c => {
        const phone = c.phones?.[0]?.number || c.phone || "";
        const email = c.emails?.[0]?.email || c.email || "";
        const sub = phone || email || "No details";
        const displayName = c.displayName || c.name || "Contact";
        const initials = displayName.slice(0, 2).toUpperCase();
        return `
          <div class="modal-contact-row" data-id="${escapeHtml(c.id)}" data-name="${escapeHtml(displayName)}" data-phone="${escapeHtml(phone)}" data-email="${escapeHtml(email)}">
            <div class="contact-row-avatar">${escapeHtml(initials)}</div>
            <div class="contact-row-info">
              <div class="contact-row-name">${escapeHtml(displayName)}</div>
              <div class="contact-row-sub">${escapeHtml(sub)}</div>
            </div>
            <button class="btn btn-sm btn-outline-primary contact-row-action" data-i18n="Chat">Chat</button>
          </div>
        `;
      }).join("");

      contactsContainer.querySelectorAll(".modal-contact-row").forEach(row => {
        row.onclick = async () => {
          const id = row.getAttribute("data-id");
          const name = row.getAttribute("data-name");
          const phone = row.getAttribute("data-phone");
          const email = row.getAttribute("data-email");
          selectedContact = { id, name, phone, email };
          recipientInput.value = name || phone || email;

          // Start conversation immediately on contact click
          await startConversation();
        };
      });
    };

    // Load initial contacts
    try {
      const res = await store.rpc("ContactsRpc.listContacts", { limit: 50 });
      if (closed) return;
      loadedContacts = (res && res.contacts) ? res.contacts : (Array.isArray(res) ? res : []);
      renderContacts(loadedContacts);
    } catch (err) {
      if (closed) return;
      this.log.warn("Could not fetch contacts:", err.message);
      contactsContainer.innerHTML = `<div class="contacts-empty" data-i18n="Enter a phone number or name above to start">Enter a phone number or name above to start</div>`;
    }

    // Filter contacts on input
    if (closed) return;
    recipientInput.oninput = () => {
      const query = recipientInput.value.trim().toLowerCase();
      selectedContact = null;
      clearTimeout(debounceTimer);

      if (!query) {
        renderContacts(loadedContacts);
        return;
      }

      debounceTimer = setTimeout(async () => {
        if (closed) return;
        try {
          const searchRes = await store.rpc("ContactsRpc.searchContacts", { query, limit: 20 });
          if (closed) return;
          const matches = (searchRes && searchRes.contacts) ? searchRes.contacts : (Array.isArray(searchRes) ? searchRes : []);
          if (matches.length > 0) {
            renderContacts(matches);
          } else {
            const filtered = loadedContacts.filter(c =>
              (c.displayName || c.name || "").toLowerCase().includes(query) ||
              (c.phones || []).some(p => (p.number || "").includes(query))
            );
            renderContacts(filtered);
          }
        } catch {
          const filtered = loadedContacts.filter(c =>
            (c.displayName || c.name || "").toLowerCase().includes(query)
          );
          renderContacts(filtered);
        }
      }, 150);
    };
  }
}
