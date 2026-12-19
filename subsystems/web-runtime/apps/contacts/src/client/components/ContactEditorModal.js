import { esc, safeImageSrc } from "../escape.js";
/**
 * ContactEditorModal
 * Create / Edit contact modal for AppMageOS Contacts.
 * Supports avatar upload/picker, multi-row dynamic phone and email fields,
 * organization details, addresses, and connected source selection.
 */

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

export class ContactEditorModal {
  constructor(store, appClient) {
    this.store = store;
    this.appClient = appClient;
    this.container = document.createElement("div");
    this.container.className = "contact-editor-modal-host";
    this.unsubscribe = this.store.subscribe(state => this.render(state));
    this.render(this.store.getState());
  }

  render(state) {
    const { activeModal, modalData } = state;
    if (activeModal !== "editor") {
      this.container.innerHTML = "";
      this.container.style.display = "none";
      return;
    }

    this.container.style.display = "block";
    const isEdit = Boolean(modalData?.id);
    const c = modalData || {
      displayName: "",
      prefix: "",
      givenName: "",
      middleName: "",
      familyName: "",
      suffix: "",
      nickname: "",
      starred: false,
      phones: [{ value: "", label: "mobile" }],
      emails: [{ value: "", label: "work" }],
      addresses: [],
      organizations: [{ name: "", title: "", department: "" }],
      websites: [],
      notes: "",
      sourceId: "source_local"
    };

    const phones = c.phones?.length ? c.phones : [{ value: "", label: "mobile" }];
    const emails = c.emails?.length ? c.emails : [{ value: "", label: "work" }];
    const organizations = c.organizations?.length ? c.organizations : [{ name: "", title: "", department: "" }];
    const initials = (c.displayName || "?").split(" ").map(n => n[0]).join("").toUpperCase().slice(0, 2);

    this.container.innerHTML = `
      <div class="osa-modal-backdrop" style="position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;">
        <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:620px; max-height:85vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
          
          <!-- Modal Header -->
          <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
            <div style="display:flex; align-items:center; gap:10px;">
              <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
                <i class="bi bi-${isEdit ? 'pencil-square' : 'person-plus-fill'}" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
              </div>
              <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-on-color);">${tr(isEdit ? 'Edit Contact' : 'New Contact')}</h3>
            </div>
            <button id="btn-close-editor-modal" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px;" title="Close" data-i18n-title="Close">
              <i class="bi bi-x-lg"></i>
            </button>
          </div>

          <!-- Modal Form Body -->
          <form id="contact-editor-form" style="flex:1; overflow-y:auto; padding:20px; display:flex; flex-direction:column; gap:16px;">
            <!-- Avatar & Primary Name Row -->
            <div style="display:flex; gap:16px; align-items:center;">
              <div style="width:64px; height:64px; border-radius:50%; background:var(--os-accent, #6366f1); color:var(--os-on-color); display:flex; align-items:center; justify-content:center; font-weight:700; font-size:calc(var(--os-text-base) * 1.429); flex-shrink:0;">
                ${esc(initials)}
              </div>
              <div style="flex:1;">
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px; text-transform:uppercase;" data-i18n="Full Display Name *">Full Display Name *</label>
                <input type="text" id="input-display-name" required value="${esc(c.displayName || '')}" placeholder="e.g. Sarah Connor" data-i18n-placeholder="e.g. Sarah Connor" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-base); font-weight:600;">
              </div>
            </div>

            <!-- Structured Name Fields (Given / Family / Nickname) -->
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="First Name">First Name</label>
                <input type="text" id="input-given-name" value="${esc(c.givenName || '')}" placeholder="First name" data-i18n-placeholder="First name" style="width:100%; height:32px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
              </div>
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Last Name">Last Name</label>
                <input type="text" id="input-family-name" value="${esc(c.familyName || '')}" placeholder="Last name" data-i18n-placeholder="Last name" style="width:100%; height:32px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
              </div>
            </div>

            <!-- Organization Row -->
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Company / Organization">Company / Organization</label>
                <input type="text" id="input-org-name" value="${esc(organizations[0]?.name || '')}" placeholder="e.g. Cyberdyne Systems" data-i18n-placeholder="e.g. Cyberdyne Systems" style="width:100%; height:32px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
              </div>
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Job Title">Job Title</label>
                <input type="text" id="input-org-title" value="${esc(organizations[0]?.title || '')}" placeholder="e.g. Project Lead" data-i18n-placeholder="e.g. Project Lead" style="width:100%; height:32px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
              </div>
            </div>

            <!-- Phone Numbers List -->
            <div>
              <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
                <label style="font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); text-transform:uppercase;" data-i18n="Phone Numbers">Phone Numbers</label>
                <button type="button" id="btn-add-phone-row" style="background:none; border:none; color:var(--os-accent, #6366f1); cursor:pointer; font-size:var(--os-text-xs); font-weight:600;" data-i18n="+ Add Phone">+ Add Phone</button>
              </div>
              <div id="editor-phones-list" style="display:flex; flex-direction:column; gap:8px;">
                ${phones.map((p, idx) => `
                  <div class="dynamic-row-phone" style="display:flex; gap:8px; align-items:center;">
                    <select class="phone-label-select" style="height:32px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); padding:0 8px;">
                      <option value="mobile" ${p.label === 'mobile' ? 'selected' : ''} data-i18n="Mobile">Mobile</option>
                      <option value="work" ${p.label === 'work' ? 'selected' : ''} data-i18n="Work">Work</option>
                      <option value="home" ${p.label === 'home' ? 'selected' : ''} data-i18n="Home">Home</option>
                      <option value="main" ${p.label === 'main' ? 'selected' : ''} data-i18n="Main">Main</option>
                      <option value="other" ${p.label === 'other' ? 'selected' : ''} data-i18n="Other">Other</option>
                    </select>
                    <input type="tel" class="phone-val-input" value="${esc(p.value || '')}" placeholder="+1 (555) 000-0000" data-i18n-placeholder="+1 (555) 000-0000" style="flex:1; height:32px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
                    <button type="button" class="btn-remove-row" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:4px;" title="Remove" data-i18n-title="Remove"><i class="bi bi-x-circle"></i></button>
                  </div>
                `).join("")}
              </div>
            </div>

            <!-- Email Addresses List -->
            <div>
              <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
                <label style="font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); text-transform:uppercase;" data-i18n="Email Addresses">Email Addresses</label>
                <button type="button" id="btn-add-email-row" style="background:none; border:none; color:var(--os-accent, #6366f1); cursor:pointer; font-size:var(--os-text-xs); font-weight:600;" data-i18n="+ Add Email">+ Add Email</button>
              </div>
              <div id="editor-emails-list" style="display:flex; flex-direction:column; gap:8px;">
                ${emails.map((e, idx) => `
                  <div class="dynamic-row-email" style="display:flex; gap:8px; align-items:center;">
                    <select class="email-label-select" style="height:32px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); padding:0 8px;">
                      <option value="work" ${e.label === 'work' ? 'selected' : ''} data-i18n="Work">Work</option>
                      <option value="personal" ${e.label === 'personal' ? 'selected' : ''} data-i18n="Personal">Personal</option>
                      <option value="other" ${e.label === 'other' ? 'selected' : ''} data-i18n="Other">Other</option>
                    </select>
                    <input type="email" class="email-val-input" value="${esc(e.value || '')}" placeholder="user@example.com" style="flex:1; height:32px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
                    <button type="button" class="btn-remove-row" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:4px;" title="Remove" data-i18n-title="Remove"><i class="bi bi-x-circle"></i></button>
                  </div>
                `).join("")}
              </div>
            </div>

            <!-- The current create/update RPCs write local contact data only. -->
            ${!isEdit ? `
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Save Contact To">Save Contact To</label>
                <select id="select-target-source" style="width:100%; height:32px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); padding:0 8px;">
                  <option value="source_local" data-i18n="Local Address Book (This Device)">Local Address Book (This Device)</option>
                </select>
                <small style="display:block; margin-top:4px; color:var(--os-text-secondary, #94a3b8);" data-i18n="Connected address books can be viewed here; this editor saves local contacts only.">Connected address books can be viewed here; this editor saves local contacts only.</small>
              </div>
            ` : ''}

            <!-- Notes Field -->
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Notes">Notes</label>
              <textarea id="input-notes" rows="3" placeholder="Additional details, meeting context, addresses..." data-i18n-placeholder="Additional details, meeting context, addresses..." style="width:100%; padding:8px 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); resize:vertical;"></textarea>
            </div>
          </form>

          <!-- Modal Footer -->
          <div style="padding:14px 20px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:flex-end; gap:10px; background:var(--os-surface-1, rgba(0,0,0,0.15));">
            <span id="contact-save-error" role="alert" style="display:none; flex:1; color:var(--bs-danger, #f87171); font-size:var(--os-text-xs);"></span>
            <button type="button" id="btn-cancel-editor" style="padding:8px 16px; border-radius:var(--os-radius-sm); background:none; border:1px solid var(--os-border-color, rgba(255,255,255,0.15)); color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer;" data-i18n="Cancel">Cancel</button>
            <button type="submit" form="contact-editor-form" id="btn-submit-contact" style="padding:8px 20px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); border:none; color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer; box-shadow:0 4px 12px color-mix(in srgb, var(--os-accent) 35%, transparent);">
              ${isEdit ? 'Save Changes' : 'Create Contact'}
            </button>
          </div>
        </div>
      </div>
    `;

    const existingNotes = Array.isArray(c.notes)
      ? c.notes.map(note => typeof note === "string" ? note : note?.text || "").filter(Boolean).join("\n")
      : String(c.notes ?? "");
    this.container.querySelector("#input-notes").value = existingNotes;

    this._bindEvents(modalData);
  }

  _bindEvents(originalData) {
    const close = () => this.store.closeModal();

    this.container.querySelector("#btn-close-editor-modal")?.addEventListener("click", close);
    this.container.querySelector("#btn-cancel-editor")?.addEventListener("click", close);

    // Dynamic Row Adders
    this.container.querySelector("#btn-add-phone-row")?.addEventListener("click", () => {
      const list = this.container.querySelector("#editor-phones-list");
      if (!list) return;
      const row = document.createElement("div");
      row.className = "dynamic-row-phone";
      row.style.cssText = "display:flex; gap:8px; align-items:center;";
      row.innerHTML = `
        <select class="phone-label-select" style="height:32px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); padding:0 8px;">
          <option value="mobile" data-i18n="Mobile">Mobile</option>
          <option value="work" data-i18n="Work">Work</option>
          <option value="home" data-i18n="Home">Home</option>
          <option value="other" data-i18n="Other">Other</option>
        </select>
        <input type="tel" class="phone-val-input" placeholder="+1 (555) 000-0000" data-i18n-placeholder="+1 (555) 000-0000" style="flex:1; height:32px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
        <button type="button" class="btn-remove-row" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:4px;" title="Remove" data-i18n-title="Remove"><i class="bi bi-x-circle"></i></button>
      `;
      row.querySelector(".btn-remove-row")?.addEventListener("click", () => row.remove());
      list.appendChild(row);
      row.querySelector("input")?.focus();
    });

    this.container.querySelector("#btn-add-email-row")?.addEventListener("click", () => {
      const list = this.container.querySelector("#editor-emails-list");
      if (!list) return;
      const row = document.createElement("div");
      row.className = "dynamic-row-email";
      row.style.cssText = "display:flex; gap:8px; align-items:center;";
      row.innerHTML = `
        <select class="email-label-select" style="height:32px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); padding:0 8px;">
          <option value="work" data-i18n="Work">Work</option>
          <option value="personal" data-i18n="Personal">Personal</option>
          <option value="other" data-i18n="Other">Other</option>
        </select>
        <input type="email" class="email-val-input" placeholder="user@example.com" style="flex:1; height:32px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
        <button type="button" class="btn-remove-row" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:4px;" title="Remove" data-i18n-title="Remove"><i class="bi bi-x-circle"></i></button>
      `;
      row.querySelector(".btn-remove-row")?.addEventListener("click", () => row.remove());
      list.appendChild(row);
      row.querySelector("input")?.focus();
    });

    // Remove row buttons
    this.container.querySelectorAll(".btn-remove-row").forEach(btn => {
      btn.addEventListener("click", () => {
        btn.closest(".dynamic-row-phone, .dynamic-row-email")?.remove();
      });
    });

    // Form Submit
    const form = this.container.querySelector("#contact-editor-form");
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();

      const displayName = this.container.querySelector("#input-display-name")?.value?.trim() || "";
      const givenName = this.container.querySelector("#input-given-name")?.value?.trim() || "";
      const familyName = this.container.querySelector("#input-family-name")?.value?.trim() || "";
      const orgName = this.container.querySelector("#input-org-name")?.value?.trim() || "";
      const orgTitle = this.container.querySelector("#input-org-title")?.value?.trim() || "";
      const notes = this.container.querySelector("#input-notes")?.value?.trim() || "";
      const targetSource = this.container.querySelector("#select-target-source")?.value || "source_local";

      const phones = [];
      this.container.querySelectorAll(".dynamic-row-phone").forEach(r => {
        const val = r.querySelector(".phone-val-input")?.value?.trim();
        const lbl = r.querySelector(".phone-label-select")?.value || "mobile";
        if (val) phones.push({ value: val, label: lbl });
      });

      const emails = [];
      this.container.querySelectorAll(".dynamic-row-email").forEach(r => {
        const val = r.querySelector(".email-val-input")?.value?.trim();
        const lbl = r.querySelector(".email-label-select")?.value || "work";
        if (val) emails.push({ value: val, label: lbl });
      });

      const organizations = [];
      if (orgName || orgTitle) {
        organizations.push({ name: orgName, title: orgTitle });
      }

      const contactPayload = {
        ...(originalData || {}),
        displayName: displayName || `${givenName} ${familyName}`.trim() || "Unnamed Contact",
        givenName,
        familyName,
        phones,
        emails,
        organizations,
        notes,
        sourceId: targetSource
      };

      const btnSubmit = this.container.querySelector("#btn-submit-contact");
      if (btnSubmit) {
        btnSubmit.disabled = true;
        btnSubmit.textContent = (globalThis.translationManager?.t("Saving...") ?? "Saving...");
      }
      const saveError = this.container.querySelector("#contact-save-error");
      if (saveError) { saveError.textContent = ""; saveError.style.display = "none"; }

      try {
        if (targetSource !== "source_local" || (originalData?.sourceId && originalData.sourceId !== "source_local")) {
          throw Object.assign(new Error("This editor can save only to the local address book"), { code: "CONTACT_SOURCE_WRITE_UNSUPPORTED" });
        }
        // The same verified command an agent runs: it reads the record back through ContactsRpc before reporting success.
        const fields = {
          displayName: contactPayload.displayName, phones, emails, notes,
          organization: { name: orgName, title: orgTitle }
        };
        const saved = originalData?.id
          ? await this.store.execute("contacts.contact.update", { contactId: originalData.id, ...fields })
          : await this.store.execute("contacts.contact.create", fields);
        this.store.closeModal();
        await this.store.run("contacts.select", { contactId: saved.result.contactId });
      } catch (err) {
        this.store.log.error("Failed to save contact", { message: err.message });
        if (saveError) { saveError.textContent = err.message; saveError.style.display = "block"; }
        if (btnSubmit) {
          btnSubmit.disabled = false;
          btnSubmit.textContent = originalData?.id ? "Save Changes" : "Create Contact";
        }
      }
    });
  }

  destroy() {
    if (this.unsubscribe) {
      this.unsubscribe();
    }
  }
}
