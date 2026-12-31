import { contactText, esc, safeImageSrc, telHref, openLink, reachUrl } from "../escape.js";
import { birthdayWords } from "../birthday.js";
import { deleteContacts, deleteQuestion } from "../contactDeletion.js";
/**
 * ContactsDetailPane
 * Full contact profile inspection and action pane for AppMageOS Contacts.
 * Renders categorized communication channels (Phone, WhatsApp, Email),
 * linked aggregation sources, addresses, and associated lists.
 */

const LABELS = { home: "Home", work: "Work", other: "Other" };
const CHOICES = { retry: "Try again", keep: "Keep on This Computer Only", restore: "Put Back into {account}", delete: "Delete Here Too" };

export class ContactsDetailPane {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }
  t(key, params) {
    return this.store.appClient?.t?.(key, params) ?? this.store.appClient?.translationManager?.translate?.(key, params)
      ?? key.replace(/\{(\w+)\}/gu, (whole, name) => params?.[name] ?? whole);
  }

  constructor(store) {
    this.store = store;
    this.container = document.createElement("div");
    this.container.className = "contacts-detail-pane";
    this._disposed = false;
    this._copyFeedback = null;
    this.unsubscribe = this.store.subscribe(state => this.render(state));
    this.render(this.store.getState());
  }

  render(state) {
    if (this._disposed) return;
    this._clearCopyFeedback();
    const { selectedContact, lists, sources } = state;

    if (!selectedContact) {
      this.container.innerHTML = `
        <div style="flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; color:var(--os-text-secondary, #adb5bd); padding:40px;">
          <i class="bi bi-person-bounding-box" style="font-size:calc(var(--os-text-base) * 3.429); margin-bottom:12px; opacity:0.4;"></i>
          <p style="font-size:var(--os-text-base); margin:0;" data-i18n="Select a contact to view details">Select a contact to view details</p>
        </div>
      `;
      return;
    }

    const c = selectedContact;
    const initials = (c.displayName || "?").split(" ").map(n => n[0]).join("").toUpperCase().slice(0, 2);
    const phones = c.phones || [];
    const emails = c.emails || [];
    const addresses = c.addresses || [];
    const websites = c.websites || [];
    // Synced notes arrive as [{ text }] entries; older records hold one string.
    const notesText = Array.isArray(c.notes) ? c.notes.map(n => (typeof n === "string" ? n : n?.text || "")).filter(Boolean).join("\n\n") : String(c.notes || "");
    const organizations = c.organizations || [];
    const rawSources = c.sources || c.rawContacts || [];
    const avatarSrc = safeImageSrc(c.avatarUrl || c.photoUrl || c.photoBlobId);
    const primaryPhone = phones.find(p => p.isPrimary)?.value || phones[0]?.value || "";
    const primaryEmail = emails.find(e => e.isPrimary)?.value || emails[0]?.value || "";

    this.container.innerHTML = `
      <!-- Header Banner -->
      <div style="padding:28px 24px 20px; background:linear-gradient(180deg, color-mix(in srgb, var(--os-accent, #6366f1) 14%, transparent) 0%, transparent 100%); border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.06)); position:relative;">
        <!-- On a narrow detail pane the actions wrap under the name instead of past the edge. -->
        <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap;">
          <div style="display:flex; align-items:center; gap:20px; min-width:0;">
            ${avatarSrc ? `
              <img src="${esc(avatarSrc)}" style="width:76px; height:76px; border-radius:50%; object-fit:cover; box-shadow:0 6px 20px color-mix(in srgb, var(--os-shadow-color) 30%, transparent); border:2px solid var(--os-border-color, rgba(255,255,255,0.1));" data-img-fallback="next">
              <div style="display:none; width:76px; height:76px; border-radius:50%; background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); color:var(--os-on-color); align-items:center; justify-content:center; font-weight:700; font-size:calc(var(--os-text-base) * 1.714); box-shadow:0 6px 20px color-mix(in srgb, var(--os-accent) 35%, transparent);">${esc(initials)}</div>
            ` : `
              <div style="width:76px; height:76px; border-radius:50%; background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); color:var(--os-on-color); display:flex; align-items:center; justify-content:center; font-weight:700; font-size:calc(var(--os-text-base) * 1.714); box-shadow:0 6px 20px color-mix(in srgb, var(--os-accent) 35%, transparent);">${esc(initials)}</div>
            `}
            <div>
              <div style="display:flex; align-items:center; gap:10px;">
                <h2 style="margin:0; font-size:calc(var(--os-text-base) * 1.571); font-weight:700; letter-spacing:-0.3px; color:var(--os-on-color);" ${c.displayName ? "data-i18n-skip" : ""}>${esc(c.displayName || "Unnamed")}</h2>
                <button id="btn-detail-star" style="background:none; border:none; color:${c.starred ? '#ffc107' : 'rgba(255,255,255,0.3)'}; cursor:pointer; font-size:var(--os-text-lg); padding:2px;" title="${esc(this.t(c.starred ? "Remove from favorites" : "Add to favorites"))}">
                  <i class="bi bi-${c.starred ? 'star-fill' : 'star'}"></i>
                </button>
              </div>
              ${organizations[0]?.name ? `
                <div style="font-size:var(--os-text-sm); color:var(--os-text-secondary, #94a3b8); margin-top:3px; font-weight:500;">
                  ${esc([organizations[0].title, organizations[0].name].filter(Boolean).join(" · "))}
                </div>
              ` : ''}
              ${c.nickname ? `
                <div style="font-size:var(--os-text-xs); color:var(--os-text-secondary, #94a3b8); margin-top:2px; font-style:italic;">
                  "<span data-i18n-skip>${esc(c.nickname)}</span>"
                </div>
              ` : ''}
            </div>
          </div>

          <!-- Top Actions -->
          <div style="display:flex; align-items:center; gap:8px;">
            <button id="btn-detail-edit" class="btn-sm-action" style="display:inline-flex; align-items:center; gap:6px; padding:6px 14px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.08)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); color:var(--os-on-color); font-size:var(--os-text-xs); font-weight:600; cursor:pointer;" title="Edit Contact" data-i18n-title="Edit Contact">
              <i class="bi bi-pencil-square"></i> <span data-i18n="Edit">Edit</span>
            </button>
            <button id="btn-detail-delete" class="btn-sm-action" style="display:inline-flex; align-items:center; gap:6px; padding:6px 10px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-danger) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-danger) 25%, transparent); color:var(--os-danger); font-size:var(--os-text-xs); font-weight:600; cursor:pointer;" title="Delete Contact" data-i18n-title="Delete Contact">
              <i class="bi bi-trash"></i>
            </button>
          </div>
        </div>

        ${c.change ? `
          <div id="contact-account-change" role="status" style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-top:16px; padding:10px 14px; border-radius:var(--os-radius-sm); border:1px solid color-mix(in srgb, var(${c.change.status === "waiting" ? "--os-accent" : "--os-warning"}) 40%, transparent); background:color-mix(in srgb, var(${c.change.status === "waiting" ? "--os-accent" : "--os-warning"}) 12%, transparent); font-size:var(--os-text-sm);">
            <i class="bi bi-${c.change.status === "waiting" ? "cloud-arrow-up" : "exclamation-triangle"}"></i>
            <span style="flex:1 1 220px;">${esc(this.t(c.change.text, { account: c.change.account }))}</span>
            ${c.change.choices.map(choice => `<button class="btn-sm-action btn-change-choice" data-choice="${esc(choice)}" style="padding:6px 12px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.08)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); color:var(--os-text-primary); font-size:var(--os-text-xs); font-weight:600; cursor:pointer;">${esc(this.t(CHOICES[choice], { account: c.change.account }))}</button>`).join("")}
          </div>
        ` : ''}

        <!-- Quick Channel Action Chips -->
        <div style="display:flex; align-items:center; gap:8px; margin-top:20px; flex-wrap:wrap;">
          ${primaryPhone ? `
            <a href="${esc(telHref(primaryPhone))}" class="action-chip-btn contact-tel-link" style="display:inline-flex; align-items:center; gap:6px; padding:6px 14px; border-radius:var(--os-radius-md); background:color-mix(in srgb, var(--os-accent) 15%, transparent); border:1px solid color-mix(in srgb, var(--os-accent) 30%, transparent); color:var(--os-accent); font-size:var(--os-text-xs); font-weight:600; text-decoration:none;">
              <i class="bi bi-telephone-fill"></i> ${esc(this.t("Call"))}
            </a>
            <button id="btn-channel-whatsapp" data-phone="${esc(primaryPhone)}" class="action-chip-btn" style="display:inline-flex; align-items:center; gap:6px; padding:6px 14px; border-radius:var(--os-radius-md); background:color-mix(in srgb, var(--os-success) 15%, transparent); border:1px solid color-mix(in srgb, var(--os-success) 30%, transparent); color:var(--os-success); font-size:var(--os-text-xs); font-weight:600; cursor:pointer;">
              <i class="bi bi-whatsapp"></i> WhatsApp
            </button>
          ` : ''}
          ${primaryEmail ? `
            <button id="btn-channel-email" data-email="${esc(primaryEmail)}" class="action-chip-btn" style="display:inline-flex; align-items:center; gap:6px; padding:6px 14px; border-radius:var(--os-radius-md); background:color-mix(in srgb, var(--os-warning) 15%, transparent); border:1px solid color-mix(in srgb, var(--os-warning) 30%, transparent); color:var(--os-warning); font-size:var(--os-text-xs); font-weight:600; cursor:pointer;">
              <i class="bi bi-envelope-fill"></i> ${esc(this.t("Send Email"))}
            </button>
          ` : ''}
          <button id="btn-channel-copy-card" class="action-chip-btn" style="display:inline-flex; align-items:center; gap:6px; padding:6px 14px; border-radius:var(--os-radius-md); background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); color:var(--os-text-primary, #fff); font-size:var(--os-text-xs); font-weight:600; cursor:pointer;">
            <i class="bi bi-share"></i> ${esc(this.t("Copy Info"))}
          </button>
        </div>
      </div>

      <!-- Main Body Container -->
      <div style="padding:24px; display:flex; flex-direction:column; gap:16px;">
        <!-- Phone Numbers Card -->
        ${phones.length > 0 ? `
          <div class="section-card" style="background:var(--os-surface-1, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-md); padding:16px 20px;">
            <div style="font-size:var(--os-text-2xs); font-weight:700; letter-spacing:0.05em; color:var(--os-text-secondary, #94a3b8); text-transform:uppercase; margin-bottom:12px;" data-i18n="Phone Numbers">Phone Numbers</div>
            <div style="display:flex; flex-direction:column; gap:12px;">
              ${phones.map(p => `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
                  <div style="display:flex; align-items:center; gap:12px;">
                    <i class="bi bi-telephone text-primary" style="font-size:var(--os-text-md);"></i>
                    <div>
                      <div style="font-size:var(--os-text-base); font-weight:600; color:var(--os-on-color);">${esc(p.value)}</div>
                      <div style="font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd); text-transform:capitalize;">${esc(p.label || 'Mobile')}</div>
                    </div>
                  </div>
                  <div style="display:flex; align-items:center; gap:6px;">
                    <a href="${esc(telHref(p.value))}" class="contact-tel-link" style="color:var(--os-accent, #6366f1); padding:4px 8px; font-size:var(--os-text-sm);" title="Call" data-i18n-title="Call"><i class="bi bi-telephone-fill"></i></a>
                    <button class="btn-copy-val" data-val="${esc(p.value)}" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:4px 8px; font-size:var(--os-text-sm);" title="Copy" data-i18n-title="Copy"><i class="bi bi-clipboard"></i></button>
                  </div>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ''}

        <!-- Email Addresses Card -->
        ${emails.length > 0 ? `
          <div class="section-card" style="background:var(--os-surface-1, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-md); padding:16px 20px;">
            <div style="font-size:var(--os-text-2xs); font-weight:700; letter-spacing:0.05em; color:var(--os-text-secondary, #94a3b8); text-transform:uppercase; margin-bottom:12px;" data-i18n="Email Addresses">Email Addresses</div>
            <div style="display:flex; flex-direction:column; gap:12px;">
              ${emails.map(e => `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
                  <div style="display:flex; align-items:center; gap:12px;">
                    <i class="bi bi-envelope text-warning" style="font-size:var(--os-text-md);"></i>
                    <div>
                      <div style="font-size:var(--os-text-base); font-weight:600; color:var(--os-on-color);">${esc(e.value)}</div>
                      <div style="font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd); text-transform:capitalize;">${esc(e.label || 'Work')}</div>
                    </div>
                  </div>
                  <div style="display:flex; align-items:center; gap:6px;">
                    <button class="btn-send-email-to" data-email="${esc(e.value)}" style="background:none; border:none; color:var(--os-warning); cursor:pointer; padding:4px 8px; font-size:var(--os-text-sm);" title="Send Email" data-i18n-title="Send Email"><i class="bi bi-envelope-fill"></i></button>
                    <button class="btn-copy-val" data-val="${esc(e.value)}" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:4px 8px; font-size:var(--os-text-sm);" title="Copy" data-i18n-title="Copy"><i class="bi bi-clipboard"></i></button>
                  </div>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ''}

        <!-- Physical Addresses Card -->
        ${addresses.length > 0 ? `
          <div class="section-card" style="background:var(--os-surface-1, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-md); padding:16px 20px;">
            <div style="font-size:var(--os-text-2xs); font-weight:700; letter-spacing:0.05em; color:var(--os-text-secondary, #94a3b8); text-transform:uppercase; margin-bottom:12px;" data-i18n="Addresses">Addresses</div>
            <div style="display:flex; flex-direction:column; gap:12px;">
              ${addresses.map(a => `
                <div style="display:flex; align-items:flex-start; gap:12px;">
                  <i class="bi bi-geo-alt text-danger" style="font-size:var(--os-text-md); margin-top:2px;"></i>
                  <div style="flex:1; min-width:0;">
                    <div style="font-size:var(--os-text-sm); color:var(--os-text-primary); white-space:pre-line; overflow-wrap:anywhere;">${esc(a.address)}</div>
                    <div style="font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd); text-transform:capitalize;">${esc(this.t(LABELS[a.label] || a.label))}</div>
                  </div>
                  <button class="btn-copy-val" data-val="${esc(a.address)}" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:4px 8px; font-size:var(--os-text-sm);" title="Copy" data-i18n-title="Copy"><i class="bi bi-clipboard"></i></button>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ''}

        <!-- Websites and Birthday Card -->
        ${websites.length || c.birthday ? `
          <div class="section-card" style="background:var(--os-surface-1, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-md); padding:16px 20px; display:flex; flex-direction:column; gap:12px;">
            ${websites.map(w => `
              <div style="display:flex; align-items:center; gap:12px;">
                <i class="bi bi-globe2" style="font-size:var(--os-text-md);"></i>
                <button class="btn-open-website" data-url="${esc(w.value)}" style="background:none; border:none; padding:0; text-align:start; color:var(--os-accent, #6366f1); cursor:pointer; font-size:var(--os-text-sm); overflow-wrap:anywhere;" title="${esc(this.t("Open website"))}">${esc(w.value)}</button>
              </div>`).join("")}
            ${c.birthday ? `
              <div style="display:flex; align-items:center; gap:12px;">
                <i class="bi bi-cake2" style="font-size:var(--os-text-md);"></i>
                <div>
                  <div id="contact-birthday" style="font-size:var(--os-text-sm); color:var(--os-text-primary);">${esc(birthdayWords(c.birthday, this.store.appClient?.tx?.currentLanguage))}</div>
                  <div style="font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd);">${esc(this.t("Birthday"))}</div>
                </div>
              </div>` : ''}
          </div>
        ` : ''}

        <!-- Notes Card -->
        ${notesText ? `
          <div class="section-card" style="background:var(--os-surface-1, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-md); padding:16px 20px;">
            <div style="font-size:var(--os-text-2xs); font-weight:700; letter-spacing:0.05em; color:var(--os-text-secondary, #94a3b8); text-transform:uppercase; margin-bottom:8px;" data-i18n="Notes">Notes</div>
            <div class="os-own-text" style="font-size:var(--os-text-sm); line-height:1.5; color:var(--os-text-primary, #fff); white-space:pre-wrap;">${esc(notesText)}</div>
          </div>
        ` : ''}

        ${c.lists?.length ? `
          <div class="section-card" style="background:var(--os-surface-1, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-md); padding:16px 20px;">
            <div style="font-size:var(--os-text-2xs); font-weight:700; letter-spacing:0.05em; color:var(--os-text-secondary, #94a3b8); text-transform:uppercase; margin-bottom:12px;" data-i18n="Lists">Lists</div>
            <div style="display:flex; flex-wrap:wrap; gap:8px;">
              ${c.lists.map(list => `
                <span style="display:inline-flex; align-items:center; gap:6px; padding-inline:12px 4px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border-radius:var(--os-radius-md); font-size:var(--os-text-sm); overflow-wrap:anywhere;">
                  <span data-i18n-skip>${esc(list.name)}</span>
                  <button type="button" class="btn-leave-list" data-list-id="${esc(list.id)}" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:6px 8px;" title="${esc(this.t("Remove from list"))}" aria-label="${esc(`${this.t("Remove from list")}: ${list.name}`)}"><i class="bi bi-x-lg" aria-hidden="true"></i></button>
                </span>`).join("")}
            </div>
          </div>
        ` : ''}

        <!-- Linked Aggregation Sources Card -->
        <div class="section-card" style="background:var(--os-surface-1, #1e1e26); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-md); padding:16px 20px;">
          <div style="font-size:var(--os-text-2xs); font-weight:700; letter-spacing:0.05em; color:var(--os-text-secondary, #94a3b8); text-transform:uppercase; margin-bottom:12px;" data-i18n="Linked Accounts & Aggregation">Linked Accounts & Aggregation</div>
          <div style="display:flex; flex-direction:column; gap:8px;">
            ${rawSources.length === 0 ? `
              <div style="font-size:var(--os-text-xs); color:var(--os-text-secondary, #adb5bd); display:flex; align-items:center; gap:8px;">
                <i class="bi bi-hdd-fill"></i> ${esc(this.t("This computer"))}
              </div>
            ` : rawSources.map(s => `
              <div style="display:flex; align-items:center; justify-content:space-between; padding:6px 10px; background:var(--os-surface-2, rgba(255,255,255,0.04)); border-radius:var(--os-radius-sm); font-size:var(--os-text-xs);">
                <div style="display:flex; align-items:center; gap:8px;">
                  <i class="bi bi-${s.providerType === 'whatsapp' ? 'whatsapp text-success' : s.providerType === 'google' ? 'google text-danger' : 'person-badge'}"></i>
                  <span>${esc([s.providerType === "local" ? this.t("This computer") : s.sourceName, s.name].filter(Boolean).join(" · "))}</span>
                </div>
                ${rawSources.length > 1 && s.rawContactId ? `<button class="btn-sm-action btn-split-entry" data-raw-id="${esc(s.rawContactId)}" style="padding:4px 10px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.08)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); color:var(--os-text-primary); font-size:var(--os-text-xs); font-weight:600; cursor:pointer;">${esc(this.t("Separate"))}</button>` : ""}
              </div>
            `).join("")}
          </div>
        </div>
      </div>
    `;

    this._bindEvents(c);
  }

  _bindEvents(contact) {
    // Star toggle
    this.container.querySelector("#btn-detail-star")?.addEventListener("click", () => {
      this.store.run("contacts.favorite.set", { contactId: contact.id, starred: !(contact.starred === true || contact.starred === 1) });
    });

    // What to do about a change the account doesn't have
    this.container.querySelectorAll(".btn-change-choice").forEach(btn => {
      btn.addEventListener("click", () => { btn.disabled = true; this.store.run("contacts.change.decide", { contactId: contact.id, choice: btn.dataset.choice }).then(() => { if (btn.isConnected) btn.disabled = false; }); });
    });

    // An entry that belongs to someone else
    this.container.querySelectorAll(".btn-leave-list").forEach(btn => {
      btn.addEventListener("click", () => { btn.disabled = true; this.store.run("contacts.list.membership.set", { listId: btn.dataset.listId, contactIds: [contact.id], isMember: false }).then(() => { if (btn.isConnected) btn.disabled = false; }); });
    });

    this.container.querySelectorAll(".btn-split-entry").forEach(btn => {
      btn.addEventListener("click", () => this.store.openConfirmModal({
        title: this.t("Separate this entry?"),
        message: this.t("It becomes a contact of its own again. Nothing is deleted."),
        confirmText: this.t("Separate"),
        onConfirm: async () => { await this.store.execute("contacts.contact.split", { contactId: contact.id, rawContactId: btn.dataset.rawId }); }
      }));
    });

    // Edit button
    this.container.querySelector("#btn-detail-edit")?.addEventListener("click", () => {
      this.store.openEditorModal(contact);
    });

    // Delete button
    this.container.querySelector("#btn-detail-delete")?.addEventListener("click", () => {
      this.store.openConfirmModal({
        ...deleteQuestion([contact], (key, params) => this.t(key, params)),
        confirmColor: "#ef4444",
        onConfirm: async () => {
          await deleteContacts(this.store, [contact.id]);
        }
      });
    });

    // Call links open through the OS's open-with routing, never by navigating this page.
    this.container.querySelectorAll("a.contact-tel-link").forEach(link => {
      link.addEventListener("click", (e) => {
        e.preventDefault();
        this._openLink(link.getAttribute("href"));
      });
    });

    // WhatsApp Action
    this.container.querySelector("#btn-channel-whatsapp")?.addEventListener("click", (e) => {
      const phone = e.currentTarget.dataset.phone;
      if (phone) {
        this._openLink(reachUrl("whatsapp", phone));
      }
    });

    // Send Email Action (Routes to Mail app or mailto:)
    const handleEmail = (email) => {
      if (!email) return;
      this._openLink(reachUrl("email", email));
    };

    this.container.querySelector("#btn-channel-email")?.addEventListener("click", (e) => {
      handleEmail(e.currentTarget.dataset.email);
    });

    this.container.querySelectorAll(".btn-open-website").forEach(btn => {
      btn.addEventListener("click", () => this._openLink(reachUrl("website", btn.dataset.url)));
    });

    this.container.querySelectorAll(".btn-send-email-to").forEach(btn => {
      btn.addEventListener("click", (e) => {
        handleEmail(e.currentTarget.dataset.email);
      });
    });

    // Copy values
    this.container.querySelectorAll(".btn-copy-val").forEach(btn => {
      btn.addEventListener("click", (e) => {
        const val = e.currentTarget.dataset.val;
        if (val) {
          return this._copyText(val, btn, '<i class="bi bi-check-lg text-success"></i>');
        }
      });
    });

    // Copy Info Card
    this.container.querySelector("#btn-channel-copy-card")?.addEventListener("click", () => {
      const btn = this.container.querySelector("#btn-channel-copy-card");
      return this._copyText(contactText(contact), btn, `<i class="bi bi-check-lg text-success"></i> ${esc(this.t("Copied!"))}`);
    });
  }

  _clearCopyFeedback() {
    for (const feedback of this._copyFeedback?.values() || []) clearTimeout(feedback.timer);
    this._copyFeedback?.clear();
  }

  _openLink(url) {
    openLink((method, params) => this.store.rpc(method, params), url)
      .then(opened => { if (!opened) this.log.warn("Refused to open a link that is not http(s), mailto or tel"); })
      .catch(error => {
        this.log.error("Could not open link:", error);
        this.store.showFailure(this.t("The link could not be opened. Try again."));
      });
  }

  async _copyText(text, button, successHtml) {
    if (this._disposed || !button?.isConnected || button.disabled) return { copied: false, code: "CONTROL_NOT_ACTIONABLE" };
    const feedbacks = this._copyFeedback || (this._copyFeedback = new Map());
    const previous = feedbacks.get(button);
    if (previous) clearTimeout(previous.timer);
    const feedback = { html: previous?.html ?? button.innerHTML, title: previous?.title ?? button.title,
      label: previous ? previous.label : button.getAttribute("aria-label"), timer: null };
    feedbacks.set(button, feedback);
    const current = () => !this._disposed && button.isConnected && feedbacks.get(button) === feedback;
    const reset = () => {
      button.innerHTML = feedback.html; /* html-ok: the button's own markup, put back */ button.title = feedback.title;
      if (feedback.label === null) button.removeAttribute("aria-label"); else button.setAttribute("aria-label", feedback.label);
    };
    reset(); button.disabled = true; button.dataset.copyState = "pending";
    try {
      if (typeof navigator.clipboard?.writeText !== "function") throw Object.assign(new Error("Clipboard unavailable"), { name: "NotAllowedError" });
      // No await/RPC/queue precedes this call: retain the real click's activation.
      await navigator.clipboard.writeText(text);
      if (current()) {
        button.disabled = false; button.innerHTML = successHtml; button.dataset.copyState = "copied";
        button.setAttribute("aria-label", this.t("Copied"));
        feedback.timer = setTimeout(() => { if (current()) { reset(); button.dataset.copyState = "idle"; feedbacks.delete(button); } }, 1500);
      }
      return { copied: true };
    } catch (error) {
      const code = ["NotAllowedError", "SecurityError", "NotFoundError"].includes(error?.name) ? error.name : "CLIPBOARD_WRITE_FAILED";
      if (current()) {
        button.disabled = false; button.dataset.copyState = "failed";
        button.innerHTML = '<i class="bi bi-exclamation-triangle text-warning"></i>';
        button.title = this.t("Could not copy to clipboard"); button.setAttribute("aria-label", button.title);
      }
      this.log.warn("Contacts clipboard write failed", { code });
      return { copied: false, code };
    }
  }

  destroy() {
    this._disposed = true;
    this._clearCopyFeedback();
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }
}
