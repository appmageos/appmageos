import { contactPlaces, whereSaved } from "@appmage/app-sdk/contact-places";
import { esc, safeImageSrc } from "../escape.js";
import { birthdayParts, birthdayText, monthNames } from "../birthday.js";
/**
 * ContactEditorModal
 * Create / Edit contact modal for AppMageOS Contacts.
 * Multi-row phone and email fields, organization details, and where a new contact is saved.
 */

/** The rows a contact can have several of: the labels offered (the first is the usual one) and the field. */
const ROWS = {
  phone: { heading: "Phone Numbers", add: "+ Add Phone", labels: ["mobile", "work", "home", "main", "other"], field: 'type="tel" placeholder="+1 (555) 000-0000" data-i18n-placeholder="+1 (555) 000-0000"' },
  email: { heading: "Email Addresses", add: "+ Add Email", labels: ["work", "personal", "other"], field: 'type="email" placeholder="user@example.com"' },
  address: { heading: "Addresses", add: "+ Add Address", labels: ["home", "work", "other"], field: 'rows="2" maxlength="500" placeholder="Street, city, country" data-i18n-placeholder="Street, city, country"', lines: true },
  website: { heading: "Websites", add: "+ Add Website", labels: ["home", "work", "other"], field: 'type="text" inputmode="url" maxlength="500" placeholder="example.org" data-i18n-placeholder="example.org"' }
};
const LABELS = { mobile: "Mobile", work: "Work", home: "Home", main: "Main", other: "Other", personal: "Personal" };
const FIELD = "background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm);";
const HEADING = "font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8);";

/** A label from an account that isn't offered (Google: homeFax, custom ones) stays what it is. */
function rowHtml(kind, { value = "", label } = {}) {
  const { labels, field, lines, heading } = ROWS[kind], chosen = label || labels[0];
  const own = labels.includes(chosen) ? "" : `<option value="${esc(chosen)}" selected>${esc(chosen)}</option>`;
  const attributes = `class="${kind}-val-input" ${field} aria-label="${esc(tr(heading))}"`;
  return `
    <div class="dynamic-row-${kind}" data-row style="display:flex; gap:8px; align-items:${lines ? "flex-start" : "center"};">
      <select class="${kind}-label-select" aria-label="${esc(tr("Label"))}" style="height:32px; ${FIELD} font-size:var(--os-text-xs); padding:0 8px;">
        ${labels.map(name => `<option value="${name}" ${name === chosen ? "selected" : ""} data-i18n="${LABELS[name]}">${LABELS[name]}</option>`).join("")}${own}
      </select>
      ${lines ? `<textarea ${attributes} style="flex:1; min-width:0; padding:6px 10px; ${FIELD} resize:vertical;">${esc(value)}</textarea>`
        : `<input ${attributes} value="${esc(value)}" style="flex:1; min-width:0; height:32px; padding:0 10px; ${FIELD}">`}
      <button type="button" class="btn-remove-row" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:4px;" title="Remove" data-i18n-title="Remove"><i class="bi bi-x-circle"></i></button>
    </div>`;
}

const rowsHtml = (kind, entries) => `
            <div>
              <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
                <label style="${HEADING} text-transform:uppercase;" data-i18n="${ROWS[kind].heading}">${ROWS[kind].heading}</label>
                <button type="button" id="btn-add-${kind}-row" data-add-row="${kind}" style="background:none; border:none; color:var(--os-accent, #6366f1); cursor:pointer; font-size:var(--os-text-xs); font-weight:600;" data-i18n="${ROWS[kind].add}">${ROWS[kind].add}</button>
              </div>
              <div id="editor-${kind}-list" style="display:flex; flex-direction:column; gap:8px;">${entries.map(entry => rowHtml(kind, entry)).join("")}</div>
            </div>`;

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

export class ContactEditorModal {
  constructor(store, appClient, { choosePicture = async () => null } = {}) {
    this.choosePicture = choosePicture;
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
      this._shown = null;
      return;
    }
    // Something else changed (a sync, a list): what is being typed stays.
    if (this._shown && this._shown.contact === modalData) return;
    this._shown = { contact: modalData };
    this._picture = undefined;   // a file chosen now; "" takes the picture out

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

    const phones = c.phones?.length ? c.phones : [{}];
    const emails = c.emails?.length ? c.emails : [{}];
    const addresses = (c.addresses || []).map(a => ({ value: a.address, label: a.label }));
    const birthday = birthdayParts(c.birthday);
    const picture = safeImageSrc(c.photoUrl);
    const organizations = c.organizations?.length ? c.organizations : [{ name: "", title: "", department: "" }];
    const places = contactPlaces(state.sources, tr);
    const kept = [...new Set((c.sources || []).filter(source => source.takesChanges).map(source => source.sourceName))];
    const initials = (c.displayName || "?").split(" ").map(n => n[0]).join("").toUpperCase().slice(0, 2);

    this.container.innerHTML = `
      <div class="osa-modal-backdrop" style="position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;">
        <div class="osa-modal-card" role="dialog" aria-modal="true" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:620px; max-height:85vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
          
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
              <div style="display:flex; flex-direction:column; align-items:center; gap:4px; flex-shrink:0; max-width:110px;">
                <div id="editor-picture" style="width:64px; height:64px; border-radius:50%; overflow:hidden; background:var(--os-accent, #6366f1); color:var(--os-on-color); display:flex; align-items:center; justify-content:center; font-weight:700; font-size:calc(var(--os-text-base) * 1.429);">
                  ${picture ? `<img src="${esc(picture)}" alt="" style="width:100%; height:100%; object-fit:cover;">` : esc(initials)}
                </div>
                <button type="button" id="btn-choose-picture" style="background:none; border:none; color:var(--os-accent, #6366f1); cursor:pointer; font-size:var(--os-text-xs); font-weight:600;" data-i18n="Choose Picture">Choose Picture</button>
                <button type="button" id="btn-remove-picture" ${c.photoUrl?.startsWith("/api/contacts/photo/") ? "" : "hidden"} style="background:none; border:none; color:var(--os-text-secondary, #94a3b8); cursor:pointer; font-size:var(--os-text-xs);" data-i18n="Remove Picture">Remove Picture</button>
              </div>
              <div style="flex:1;">
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px; text-transform:uppercase;" data-i18n="Full Display Name *">Full Display Name *</label>
                <input type="text" id="input-display-name" required value="${esc(c.displayName || '')}" placeholder="e.g. Sarah Connor" data-i18n-placeholder="e.g. Sarah Connor" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-base); font-weight:600;">
              </div>
            </div>

            <!-- For a new contact: they write the full name, until the person changes that themselves. -->
            <div style="display:${isEdit ? "none" : "grid"}; grid-template-columns:1fr 1fr; gap:12px;">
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

            ${rowsHtml("phone", phones)}
            ${rowsHtml("email", emails)}
            ${rowsHtml("address", addresses)}
            ${rowsHtml("website", c.websites || [])}

            <div>
              <label style="display:block; ${HEADING} margin-bottom:4px;" data-i18n="Birthday">Birthday</label>
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <input type="text" inputmode="numeric" maxlength="2" id="input-birthday-day" value="${esc(birthday.day)}" placeholder="Day" data-i18n-placeholder="Day" aria-label="${esc(tr("Day"))}" style="width:64px; height:32px; padding:0 10px; ${FIELD}">
                <select id="input-birthday-month" aria-label="${esc(tr("Month"))}" style="flex:1; min-width:110px; height:32px; padding:0 8px; ${FIELD}">
                  <option value="">${esc(tr("Month"))}</option>
                  ${monthNames(this.appClient?.tx?.currentLanguage).map((name, at) => `<option value="${at + 1}" ${birthday.month === at + 1 ? "selected" : ""} data-i18n-skip>${esc(name)}</option>`).join("")}
                </select>
                <input type="text" inputmode="numeric" maxlength="4" id="input-birthday-year" value="${esc(birthday.year)}" placeholder="Year (optional)" data-i18n-placeholder="Year (optional)" aria-label="${esc(tr("Year (optional)"))}" style="flex:1; min-width:110px; height:32px; padding:0 10px; ${FIELD}">
              </div>
            </div>

            ${!isEdit ? `
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Save Contact To">Save Contact To</label>
                <select id="select-target-source" style="width:100%; height:32px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); padding:0 8px;">
                  ${places.map(place => `<option value="${esc(place.id)}" ${place.isDefault ? "selected" : ""} ${place.own ? "" : "data-i18n-skip"}>${esc(place.name)}</option>`).join("")}
                </select>
                <small id="contact-saved-where" aria-live="polite" style="display:block; margin-top:4px; color:var(--os-text-secondary, #94a3b8);">${esc(whereSaved(places.find(place => place.isDefault), tr))}</small>
              </div>
            ` : `<small id="contact-saved-where" style="display:block; color:var(--os-text-secondary, #94a3b8);">${esc(kept.length ? tr("Changes are saved in {accounts} too.", { accounts: kept.join(", ") }) : tr("Changes are kept on this computer."))}</small>`}

            <!-- Notes Field -->
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Notes">Notes</label>
              <textarea id="input-notes" rows="3" placeholder="Additional details, meeting context..." data-i18n-placeholder="Additional details, meeting context..." style="width:100%; padding:8px 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); resize:vertical;"></textarea>
            </div>
          </form>

          <!-- Modal Footer -->
          <div style="padding:14px 20px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:flex-end; gap:10px; background:var(--os-surface-1, rgba(0,0,0,0.15));">
            <span id="contact-save-error" role="alert" style="display:none; flex:1; color:var(--bs-danger, #f87171); font-size:var(--os-text-xs);"></span>
            <button type="button" id="btn-cancel-editor" style="padding:8px 16px; border-radius:var(--os-radius-sm); background:none; border:1px solid var(--os-border-color, rgba(255,255,255,0.15)); color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer;" data-i18n="Cancel">Cancel</button>
            <button type="submit" form="contact-editor-form" id="btn-submit-contact" style="padding:8px 20px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); border:none; color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer; box-shadow:0 4px 12px color-mix(in srgb, var(--os-accent) 35%, transparent);">
              ${esc(tr(isEdit ? "Save Changes" : "Create Contact"))}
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

    this.container.querySelector("#select-target-source")?.addEventListener("change", (event) => {
      const place = contactPlaces(this.store.getState().sources, tr).find(({ id }) => id === event.target.value);
      if (place) this.container.querySelector("#contact-saved-where").textContent = whereSaved(place, tr);
    });

    this.container.querySelectorAll("[data-add-row]").forEach(button => button.addEventListener("click", () => {
      const list = this.container.querySelector(`#editor-${button.dataset.addRow}-list`);
      list.insertAdjacentHTML("beforeend", rowHtml(button.dataset.addRow)); /* html-ok: an empty row, no contact data */
      list.lastElementChild.querySelector("input, textarea").focus();
    }));
    this.container.querySelector("#contact-editor-form")?.addEventListener("click", event => event.target.closest?.(".btn-remove-row")?.closest("[data-row]").remove());

    const removePicture = this.container.querySelector("#btn-remove-picture");
    this.container.querySelector("#btn-choose-picture")?.addEventListener("click", async () => {
      const file = await this.choosePicture();
      if (!file || !this._shown) return;
      this._picture = file;
      const image = document.createElement("img");
      image.alt = "";
      image.style.cssText = "width:100%; height:100%; object-fit:cover;";
      image.src = `/api/files/stream?path=${encodeURIComponent(file)}`;
      this.container.querySelector("#editor-picture").replaceChildren(image);
      removePicture.hidden = false;
    });
    removePicture?.addEventListener("click", () => {
      this._picture = "";
      this.container.querySelector("#editor-picture").textContent = "";
      removePicture.hidden = true;
    });

    const [fullName, first, last] = ["#input-display-name", "#input-given-name", "#input-family-name"].map(selector => this.container.querySelector(selector));
    let composed = "";
    for (const part of [first, last]) part?.addEventListener("input", () => {
      if (fullName.value.trim() !== composed) return;   // the person wrote it differently
      fullName.value = composed = `${first.value.trim()} ${last.value.trim()}`.trim();
    });

    // Only what the person changes is saved: the rest may be longer than the form shows, or change in the account meanwhile.
    const opened = this._readForm().fields;

    // Form Submit
    const form = this.container.querySelector("#contact-editor-form");
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();

      const { fields, targetSource } = this._readForm(), { dialog } = this.store;
      const btnSubmit = this.container.querySelector("#btn-submit-contact");
      if (btnSubmit) {
        btnSubmit.disabled = true;
        btnSubmit.textContent = (globalThis.translationManager?.t("Saving...") ?? "Saving...");
      }
      const saveError = this.container.querySelector("#contact-save-error");
      if (saveError) { saveError.textContent = ""; saveError.style.display = "none"; }
      const failed = text => {
        if (saveError) { saveError.textContent = tr(text); saveError.style.display = "block"; }
        if (btnSubmit) { btnSubmit.disabled = false; btnSubmit.textContent = tr(originalData?.id ? "Save Changes" : "Create Contact"); }
      };
      if (fields.birthday === null) return failed("There is no such day. Check the birthday.");

      try {
        // The same verified command an agent runs: it reads the record back through ContactsRpc before reporting success.
        const changed = originalData?.id ? Object.fromEntries(Object.entries(fields).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(opened[key]))) : fields;
        if (this._picture !== undefined) changed.picture = this._picture;
        // Nothing was changed: there is nothing to save, here or in an account.
        if (!Object.keys(changed).length) return close();
        const saved = originalData?.id
          ? await this.store.execute("contacts.contact.update", { contactId: originalData.id, ...changed })
          : await this.store.execute("contacts.contact.create", { ...changed, sourceId: targetSource });
        this.store.closeModal(dialog);
        await this.store.run("contacts.select", { contactId: saved.result.contactId });
      } catch (err) {
        this.store.log.error("Failed to save contact", { message: err.message });
        failed(err.code === "ACCOUNT_BEING_REMOVED" ? "This account is being removed." : "The contact couldn't be saved. Check what you typed and try again.");
      }
    });
  }

  /** What the form says now, as the fields of contacts.contact.create and contacts.contact.update. */
  _readForm() {
    const displayName = this.container.querySelector("#input-display-name")?.value?.trim() || "";
    const givenName = this.container.querySelector("#input-given-name")?.value?.trim() || "";
    const familyName = this.container.querySelector("#input-family-name")?.value?.trim() || "";
    const orgName = this.container.querySelector("#input-org-name")?.value?.trim() || "";
    const orgTitle = this.container.querySelector("#input-org-title")?.value?.trim() || "";
    const notes = this.container.querySelector("#input-notes")?.value?.trim() || "";
    const targetSource = this.container.querySelector("#select-target-source")?.value || "source_local";

    const rows = kind => [...this.container.querySelectorAll(`.dynamic-row-${kind}`)]
      .map(row => ({ value: row.querySelector(`.${kind}-val-input`).value.trim(), label: row.querySelector(`.${kind}-label-select`).value })).filter(row => row.value);
    const typed = part => this.container.querySelector(`#input-birthday-${part}`)?.value?.trim() || "";
    const birthday = birthdayText({ year: typed("year"), month: typed("month"), day: typed("day") });
    return { targetSource, fields: {
      displayName: displayName || `${givenName} ${familyName}`.trim(), phones: rows("phone"), emails: rows("email"), notes,
      organization: { name: orgName, title: orgTitle }, addresses: rows("address"), websites: rows("website"), birthday
    } };
  }

  destroy() {
    if (this.unsubscribe) {
      this.unsubscribe();
    }
  }
}
