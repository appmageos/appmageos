import { escapeHtml } from "@appmage/app-sdk";
import { Logger } from "@appmage/app-sdk";
import { tr } from "../words.js";

const PHONE = /^[+(]?\d[\d\s().-]{4,}$/u;
/** The numbers and addresses of a contact, as Contacts gives them. */
const values = (list, single) => [...new Set([...(list || []).map((e) => e?.value || e?.number || e?.email), single].filter(Boolean))];

/**
 * NewChatModal
 * Modal dialog for starting a chat with one person, or a WhatsApp group with several,
 * chosen from Contacts or by phone number. With `addTo` (a group) it adds people to that group instead.
 */
export class NewChatModal {
  static get log() { return this._log || (this._log = new Logger(this.name)); }
  static async show(store, onCreated = null, { signal, addTo = null } = {}) {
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
          <div class="modal-title" >${escapeHtml(addTo ? tr("Add people to {group}", { group: addTo.title }) : tr("New Conversation"))}</div>
          <button class="modal-close-btn" id="btn-close-new-chat">✕</button>
        </div>

        <!-- Mode Tabs -->
        <div class="new-chat-tabs" ${addTo ? "hidden" : ""}>
          <button class="new-chat-tab active" id="tab-direct" data-i18n="Direct Message">Direct Message</button>
          ${sources.some(s => s.providerType === "whatsapp") ? `<button class="new-chat-tab" id="tab-group" data-i18n="New Group">New Group</button>` : ""}
        </div>

        <!-- What a group has besides its people, who are chosen below -->
        <div class="new-chat-body" id="body-group" style="display:${addTo ? "block" : "none"};">
          <div class="form-group" ${addTo ? "hidden" : ""}>
            <label data-i18n="Group Name">Group Name</label>
            <input type="text" id="input-group-title" class="form-control" maxlength="100" placeholder="Enter group title" data-i18n-placeholder="Enter group title" />
          </div>
          <div id="group-people"></div>
        </div>

        <div class="new-chat-body" id="body-direct">
          <div class="form-group">
            <label data-i18n="Search Contacts or Enter Phone Number">Search Contacts or Enter Phone Number</label>
            <input type="text" id="input-recipient" class="form-control" placeholder="Type a name or phone number (+91...)" data-i18n-placeholder="Type a name or phone number (+91...)" autocomplete="off" />
          </div>

          <div class="form-group" ${addTo ? "hidden" : ""}>
            <label data-i18n="Channel / Route">Channel / Route</label>
            <select id="select-channel" class="form-control">
              ${sources.length > 0 ? sources.map(s => `
                <option value="${escapeHtml(s.id)}" ${s.id === defaultSourceId ? 'selected' : ''} data-i18n-skip>${escapeHtml(s.displayName || s.providerType)}</option>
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

        <div class="new-chat-problem" id="new-chat-problem" role="alert" hidden></div>
        <div class="new-chat-footer">
          <button class="btn btn-secondary" id="btn-cancel-new-chat" data-i18n="Cancel">Cancel</button>
          <button class="btn btn-primary" id="btn-create-new-chat">${escapeHtml(tr(addTo ? "Add" : "Start Chat"))}</button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    let activeTab = addTo ? "group" : "direct";
    const tabDirect = backdrop.querySelector("#tab-direct");
    const tabGroup = backdrop.querySelector("#tab-group");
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

    let starting = false;
    const problem = backdrop.querySelector("#new-chat-problem");
    const say = (text) => { problem.textContent = text; problem.hidden = !text; };

    const startConversation = async () => {
      if (closed || starting) return;
      starting = true;
      say("");
      try {
        if (activeTab === "direct") {
          const rawRecipient = recipientInput.value.trim();
          if (!rawRecipient && !selectedContact) return;

          const channel = backdrop.querySelector("#select-channel").value;
          const isPhone = PHONE.test(rawRecipient), isEmail = rawRecipient.includes("@");
          const onlyNumbers = sources.find(s => s.id === channel)?.providerType === "whatsapp";
          // A name is not turned into a number: the person is chosen from the list, or their number is typed.
          if (!selectedContact && !isPhone && (onlyNumbers || !isEmail)) {
            say(tr("Choose a person from the list, or type a phone number with its country code."));
            return;
          }
          const reason = await store.openDirect({
            contactId: selectedContact?.id || null,
            phone: selectedContact ? selectedContact.phone || null : isPhone ? rawRecipient : null,
            email: selectedContact ? selectedContact.email || null : isEmail ? rawRecipient : null,
            title: selectedContact?.name || rawRecipient,
            sourceId: channel
          });
          if (closed) return;
          if (reason) { say(reason); return; }
          close();
          if (onCreated) onCreated();
        } else {
          const typed = recipientInput.value.trim();
          if (PHONE.test(typed)) togglePerson({ name: typed, phone: typed }, true);
          else if (typed) { say(tr("Choose a person from the list, or type a phone number with its country code.")); return; }
          if (addTo) {
            if (!people.size) { say(tr("Choose at least one person for the group.")); return; }
            const { text, added } = await store.addGroupMembers(addTo.id, [...people.keys()]);
            if (closed) return;
            if (!text) { close(); return; }
            for (const phone of added) people.delete(phone); // who is still here was not added
            showPeople(); say(text);
            return;
          }
          const reason = await store.createGroup({
            title: backdrop.querySelector("#input-group-title").value.trim(),
            participants: [...people.keys()],
            sourceId: sources.find(s => s.id === backdrop.querySelector("#select-channel").value && s.providerType === "whatsapp")?.id || null
          });
          if (closed) return;
          if (reason) { say(reason); return; }
          close();
          if (onCreated) onCreated();
        }
      } catch (err) {
        this.log.error("Failed to create chat", { error: err?.message });
        say(tr("The chat could not be started. Try again."));
      } finally { starting = false; }
    };

    backdrop.querySelector("#btn-create-new-chat").onclick = startConversation;

    // The people of a new group: number -> name. The list and the search are the same as for one person.
    const people = new Map();
    const showPeople = () => {
      const box = backdrop.querySelector("#group-people");
      box.innerHTML = `<div class="chat-attachment-chips">${[...people].map(([phone, name]) => `
        <div class="attachment-chip"><i class="bi bi-person-fill"></i><span class="chip-name" title="${escapeHtml(phone)}" data-i18n-skip>${escapeHtml(name)}</span>
          <button class="chip-remove" data-phone="${escapeHtml(phone)}" aria-label="${escapeHtml(tr("Remove"))}">✕</button></div>`).join("")}</div>`;
      box.querySelectorAll(".chip-remove").forEach(btn => { btn.onclick = () => togglePerson({ phone: btn.getAttribute("data-phone") }); });
    };
    const togglePerson = ({ name, phone }, stay = false) => {
      if (!phone) { say(tr("There is no phone number for {name}, so a WhatsApp chat can't be started.", { name })); return; }
      if (people.has(phone) && !stay) people.delete(phone); else people.set(phone, name);
      say(""); showPeople();
      if (recipientInput.value) { recipientInput.value = ""; clearTimeout(debounceTimer); renderContacts(loadedContacts); }
    };

    const showTab = (tab) => {
      activeTab = tab; say("");
      tabDirect.classList.toggle("active", tab === "direct");
      tabGroup.classList.toggle("active", tab === "group");
      bodyGroup.style.display = tab === "group" ? "block" : "none";
      const button = backdrop.querySelector("#btn-create-new-chat"), words = tab === "group" ? "Create group" : "Start Chat";
      button.setAttribute("data-i18n", words); button.textContent = tr(words);
    };
    if (tabGroup) { tabDirect.onclick = () => showTab("direct"); tabGroup.onclick = () => showTab("group"); }
    // A number typed for a group is added with Enter; for one person it starts the chat.
    recipientInput.onkeydown = (event) => {
      const typed = recipientInput.value.trim();
      if (event.key !== "Enter" || event.isComposing || !typed) return;
      event.preventDefault();
      if (activeTab === "group" && PHONE.test(typed)) togglePerson({ name: typed, phone: typed }, true);
      else if (activeTab === "direct") void startConversation();
    };

    const renderContacts = (contacts) => {
      if (!contacts || contacts.length === 0) {
        contactsContainer.innerHTML = `<div class="contacts-empty" data-i18n="No contacts found">No contacts found</div>`;
        return;
      }
      // One row for each number, so the person sees and chooses which one is written to.
      const rows = contacts.flatMap(c => {
        const phones = values(c.phones, c.phone), email = values(c.emails, c.email)[0] || "";
        return (phones.length ? phones : [""]).map(phone => ({ id: c.id, name: c.displayName || c.name || tr("Contact"), phone, email }));
      });
      contactsContainer.innerHTML = rows.map((r, i) => `
          <div class="modal-contact-row" data-row="${i}">
            <div class="contact-row-avatar" data-i18n-skip>${escapeHtml(r.name.slice(0, 2).toUpperCase())}</div>
            <div class="contact-row-info">
              <div class="contact-row-name" data-i18n-skip>${escapeHtml(r.name)}</div>
              <div class="contact-row-sub">${escapeHtml(r.phone || r.email || tr("No details"))}</div>
            </div>
            <button class="btn btn-sm btn-outline-primary contact-row-action" data-i18n="Chat">Chat</button>
          </div>
        `).join("");

      contactsContainer.querySelectorAll(".modal-contact-row").forEach(row => {
        row.onclick = async () => {
          const chosen = rows[Number(row.getAttribute("data-row"))];
          if (activeTab === "group") { togglePerson(chosen); return; }
          selectedContact = chosen;
          recipientInput.value = selectedContact.name;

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
      say("");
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
              values(c.phones, c.phone).some(p => p.includes(query))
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
