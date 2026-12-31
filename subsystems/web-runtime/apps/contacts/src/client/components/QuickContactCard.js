import { esc, safeImageSrc } from "../escape.js";
export default class QuickContactCard {
  constructor(contact, options = {}) {
    this.contact = contact;
    this.options = options;
  }

  render() {
    const c = this.contact || {};
    const phones = c.phones || [];
    const emails = c.emails || [];
    const primaryPhone = phones.find(p => p.isPrimary)?.value || phones[0]?.value || "";
    const primaryEmail = emails.find(e => e.isPrimary)?.value || emails[0]?.value || "";
    const initials = (c.displayName || "?").split(" ").map(n => n[0]).join("").toUpperCase().slice(0, 2);

    return `
      <div class="quick-contact-card" style="width:300px; background:var(--os-surface-1, #1e1e24); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-md); box-shadow:0 8px 30px color-mix(in srgb, var(--os-shadow-color) 35%, transparent); overflow:hidden; font-family:var(--os-font-family, sans-serif); color:var(--os-text-primary, #fff);">
        <div style="padding:16px; text-align:center; background:linear-gradient(180deg, color-mix(in srgb, var(--os-accent) 12%, transparent) 0%, transparent 100%);">
          <div style="width:56px; height:56px; border-radius:50%; background:var(--os-accent, #0d6efd); color:var(--os-on-color); display:flex; align-items:center; justify-content:center; margin:0 auto 10px; font-weight:700; font-size:var(--os-text-lg); box-shadow:0 4px 12px color-mix(in srgb, var(--os-accent) 30%, transparent);">
            ${esc(initials)}
          </div>
          <h4 style="margin:0 0 2px; font-size:calc(var(--os-text-base) * 1.071); font-weight:700;" ${c.displayName ? "data-i18n-skip" : ""}>${esc(c.displayName || "Unnamed")}</h4>
          ${c.organizations?.[0]?.name ? `
            <p style="margin:0; font-size:var(--os-text-xs); color:var(--os-text-secondary, #adb5bd);" data-i18n-skip>${esc(c.organizations[0].name)}</p>
          ` : ''}
        </div>

        <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:6px; padding:10px 14px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.06)); text-align:center;">
          ${primaryPhone ? `
            <button class="btn-qc-action" data-action="call" data-target="${esc(primaryPhone)}" title="Call" data-i18n-title="Call" style="background:none; border:none; color:var(--os-accent, #0d6efd); cursor:pointer; padding:6px; border-radius:var(--os-radius-sm);">
              <i class="bi bi-telephone-fill" style="font-size:var(--os-text-md); display:block; margin-bottom:2px;"></i>
              <span style="font-size:calc(var(--os-text-base) * 0.714); font-weight:600;" data-i18n="Call">Call</span>
            </button>
            <button class="btn-qc-action" data-action="whatsapp" data-target="${esc(primaryPhone)}" title="WhatsApp" data-i18n-title="WhatsApp" style="background:none; border:none; color:#25D366; cursor:pointer; padding:6px; border-radius:var(--os-radius-sm);">
              <i class="bi bi-whatsapp" style="font-size:var(--os-text-md); display:block; margin-bottom:2px;"></i>
              <span style="font-size:calc(var(--os-text-base) * 0.714); font-weight:600;" data-i18n="WhatsApp">WhatsApp</span>
            </button>
          ` : ''}
          ${primaryEmail ? `
            <button class="btn-qc-action" data-action="email" data-target="${esc(primaryEmail)}" title="Email" data-i18n-title="Email" style="background:none; border:none; color:var(--os-warning); cursor:pointer; padding:6px; border-radius:var(--os-radius-sm);">
              <i class="bi bi-envelope-fill" style="font-size:var(--os-text-md); display:block; margin-bottom:2px;"></i>
              <span style="font-size:calc(var(--os-text-base) * 0.714); font-weight:600;" data-i18n="Email">Email</span>
            </button>
          ` : ''}
          <button class="btn-qc-action" data-action="open-contact" data-id="${esc(c.id)}" title="Open Profile" data-i18n-title="Open Profile" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; padding:6px; border-radius:var(--os-radius-sm);">
            <i class="bi bi-person-badge-fill" style="font-size:var(--os-text-md); display:block; margin-bottom:2px;"></i>
            <span style="font-size:calc(var(--os-text-base) * 0.714); font-weight:600;" data-i18n="Open">Open</span>
          </button>
        </div>

        <div style="padding:12px 14px; font-size:var(--os-text-xs);">
          ${phones.map(p => `
            <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
              <span style="color:var(--os-text-secondary, #adb5bd); text-transform:capitalize;">${esc(p.label)}:</span>
              <span style="font-weight:600;">${esc(p.value)}</span>
            </div>
          `).join("")}
          ${emails.map(e => `
            <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
              <span style="color:var(--os-text-secondary, #adb5bd); text-transform:capitalize;">${esc(e.label)}:</span>
              <span style="font-weight:600;">${esc(e.value)}</span>
            </div>
          `).join("")}
        </div>
      </div>
    `;
  }
}
