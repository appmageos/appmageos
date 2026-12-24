import { esc, safeUrl, safeColor, descriptionHtml, openLink } from "../escape.js";
/**
 * EventDetailModal
 * Event detail card and viewer dialog for AppMageOS Calendar.
 */
export class EventDetailModal {
  static get log() { return this._log || (this._log = new window.Logger("EventDetailModal")); }
  static show(occurrence, store, callbacks = {}) {
    const existing = document.querySelector(".event-detail-modal-backdrop");
    if (existing) existing.remove();
    const backdrop = document.createElement("div");
    backdrop.className = "osa-modal-backdrop event-detail-modal-backdrop";
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";
    const cal = store.state.calendars.find(c => c.id === occurrence.calendarId);
    const color = safeColor(cal?.color);
    const use24h = store.state.use24h;
    const timeStr = occurrence.allDay
      ? `${new Date(occurrence.startDate).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })} (All Day)`
      : `${new Date(occurrence.startAtUtc).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })} · ${new Date(occurrence.startAtUtc).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !use24h })} – ${new Date(occurrence.endAtUtc).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: !use24h })}`;
    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-top:4px solid ${esc(color)}; border-radius:var(--os-radius-md); width:100%; max-width:500px; max-height:85vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        <!-- Header Actions -->
        <div style="padding:14px 18px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:8px; background:${esc(color)}18; color:${esc(color)}; padding:4px 10px; border-radius:var(--os-radius-lg); font-size:var(--os-text-xs); font-weight:700;">
            <span style="width:8px; height:8px; border-radius:50%; background:${esc(color)};"></span>
            <span>${esc(cal?.name || "Calendar")}</span>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <button id="btn-detail-edit" style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 6%, transparent); border:1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent); color:var(--os-on-color); cursor:pointer; display:flex; align-items:center; justify-content:center;" title="Edit Event" data-i18n-title="Edit Event">
              <i class="bi bi-pencil" style="font-size:var(--os-text-base);"></i>
            </button>
            <button id="btn-detail-delete" style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-danger) 10%, transparent); border:1px solid color-mix(in srgb, var(--os-danger) 25%, transparent); color:var(--os-danger); cursor:pointer; display:flex; align-items:center; justify-content:center;" title="Delete Event" data-i18n-title="Delete Event">
              <i class="bi bi-trash" style="font-size:var(--os-text-base);"></i>
            </button>
            <button id="btn-close-detail" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px; margin-inline-start:4px;" title="Close" data-i18n-title="Close">
              <i class="bi bi-x-lg"></i>
            </button>
          </div>
        </div>
        <!-- Body -->
        <div style="flex:1; overflow-y:auto; padding:20px; display:flex; flex-direction:column; gap:16px;">
          <h2 style="margin:0; font-size:var(--os-text-lg); font-weight:700; color:var(--os-on-color); line-height:1.3;">${esc(occurrence.title || "(Untitled Event)")}</h2>
          <div style="display:flex; align-items:flex-start; gap:10px; font-size:var(--os-text-sm); color:var(--os-text-secondary, #cbd5e1);">
            <i class="bi bi-clock" style="color:var(--os-accent, #3b82f6); font-size:calc(var(--os-text-base) * 1.071); margin-top:1px;"></i>
            <span>${timeStr}</span>
          </div>
          ${occurrence.location ? `
            <div style="display:flex; align-items:flex-start; gap:10px; font-size:var(--os-text-sm); color:var(--os-text-secondary, #cbd5e1);">
              <i class="bi bi-geo-alt" style="color:var(--os-danger); font-size:calc(var(--os-text-base) * 1.071); margin-top:1px;"></i>
              <span>${esc(occurrence.location)}</span>
            </div>
          ` : ''}
          ${occurrence.conference?.joinUrl ? `
            <div style="background:color-mix(in srgb, var(--os-accent) 8%, transparent); border:1px solid color-mix(in srgb, var(--os-accent) 20%, transparent); border-radius:var(--os-radius-sm); padding:12px; display:flex; flex-direction:column; gap:8px;">
              <button type="button" id="btn-join-meet" style="display:inline-flex; align-items:center; justify-content:center; gap:8px; height:36px; padding:0 16px; background:var(--os-accent, #3b82f6); color:var(--os-on-color); border:none; border-radius:var(--os-radius-sm); font-size:var(--os-text-sm); font-weight:700; cursor:pointer;">
                <i class="bi bi-camera-video"></i>
                <span data-i18n="Join Google Meet">Join Google Meet</span>
              </button>
              <span style="font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(safeUrl(occurrence.conference.joinUrl))}</span>
            </div>
          ` : ''}
          ${occurrence.description ? `
            <div style="display:flex; flex-direction:column; gap:6px;">
              <span style="font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8);" data-i18n="Description">Description</span>
              <div style="font-size:var(--os-text-sm); color:#e2e8f0; line-height:1.5; background:color-mix(in srgb, var(--os-text-primary) 3%, transparent); padding:10px; border-radius:var(--os-radius-sm); border:1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);">${descriptionHtml(occurrence.description)}</div>
            </div>
          ` : ''}
          ${occurrence.attendees && occurrence.attendees.length > 0 ? `
            <div style="display:flex; flex-direction:column; gap:8px;">
              <div style="display:flex; align-items:center; justify-content:space-between;">
                <span style="font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8);">Guests (${occurrence.attendees.length})</span>
                <button type="button" id="btn-email-all-guests" style="background:color-mix(in srgb, var(--os-accent) 12%, transparent); border:1px solid color-mix(in srgb, var(--os-accent) 25%, transparent); color:var(--os-accent); border-radius:var(--os-radius-sm); font-size:var(--os-text-2xs); font-weight:600; padding:3px 8px; cursor:pointer; display:flex; align-items:center; gap:4px;">
                  <i class="bi bi-envelope"></i>
                  <span data-i18n="Email All">Email All</span>
                </button>
              </div>
              <div style="display:flex; flex-direction:column; gap:6px;">
                ${occurrence.attendees.map(a => `
                  <div style="display:flex; align-items:center; justify-content:space-between; padding:6px 10px; background:color-mix(in srgb, var(--os-text-primary) 4%, transparent); border-radius:var(--os-radius-sm); border:1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);">
                    <div style="display:flex; align-items:center; gap:8px;">
                      <span style="font-size:var(--os-text-xs); font-weight:600; color:var(--os-on-color);">${esc(a.displayName || a.email)}</span>
                      <button type="button" class="btn-email-guest" data-email="${esc(a.email)}" style="background:none; border:none; color:var(--os-text-muted, #94a3b8); cursor:pointer; padding:2px;" title="Send email to ${esc(a.email)}">
                        <i class="bi bi-envelope"></i>
                      </button>
                    </div>
                    <span style="font-size:calc(var(--os-text-base) * 0.714); font-weight:700; text-transform:uppercase; padding:2px 6px; border-radius:var(--os-radius-xs); background:${a.responseStatus === 'accepted' ? 'rgba(16,185,129,0.2)' : 'rgba(255,255,255,0.08)'}; color:${a.responseStatus === 'accepted' ? '#10b981' : '#94a3b8'};">${esc(a.responseStatus || 'needs_action')}</span>
                  </div>
                `).join("")}
              </div>
            </div>
          ` : ''}
        </div>
        <!-- RSVP Bar -->
        <div style="padding:12px 20px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); background:var(--os-surface-2, rgba(0,0,0,0.15)); display:flex; align-items:center; justify-content:space-between;">
          <span style="font-size:var(--os-text-sm); font-weight:600; color:var(--os-on-color);" data-i18n="Going?">Going?</span>
          <div style="display:flex; gap:6px;">
            <button id="btn-rsvp-yes" style="height:32px; padding:0 12px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); font-weight:700; cursor:pointer; background:${occurrence.userResponse === 'accepted' ? 'var(--os-accent, #3b82f6)' : 'rgba(255,255,255,0.08)'}; color:var(--os-on-color); border:1px solid ${occurrence.userResponse === 'accepted' ? 'transparent' : 'rgba(255,255,255,0.1)'};" data-i18n="Yes">Yes</button>
            <button id="btn-rsvp-maybe" style="height:32px; padding:0 12px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); font-weight:700; cursor:pointer; background:${occurrence.userResponse === 'tentative' ? 'var(--os-accent, #3b82f6)' : 'rgba(255,255,255,0.08)'}; color:var(--os-on-color); border:1px solid ${occurrence.userResponse === 'tentative' ? 'transparent' : 'rgba(255,255,255,0.1)'};" data-i18n="Maybe">Maybe</button>
            <button id="btn-rsvp-no" style="height:32px; padding:0 12px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs); font-weight:700; cursor:pointer; background:${occurrence.userResponse === 'declined' ? 'var(--os-accent, #3b82f6)' : 'rgba(255,255,255,0.08)'}; color:var(--os-on-color); border:1px solid ${occurrence.userResponse === 'declined' ? 'transparent' : 'rgba(255,255,255,0.1)'};" data-i18n="No">No</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-detail").onclick = closeModal;
    const openRpc = (method, params) => store.rpc(method, params);
    // Description links open through the OS's open-with routing, never by navigating this page.
    backdrop.querySelectorAll("a.calendar-desc-link").forEach(link => {
      link.onclick = (event) => {
        event.preventDefault();
        openLink(openRpc, link.getAttribute("data-url")).catch(err => this.log.error("Failed to open link:", err));
      };
    });
    const joinMeetBtn = backdrop.querySelector("#btn-join-meet");
    if (joinMeetBtn && occurrence.conference?.joinUrl) {
      joinMeetBtn.onclick = () => {
        openLink(openRpc, occurrence.conference.joinUrl).catch(err => this.log.error("Failed to open meeting URL:", err));
      };
    }
    // Email all guests
    const emailAllBtn = backdrop.querySelector("#btn-email-all-guests");
    if (emailAllBtn && occurrence.attendees?.length > 0) {
      emailAllBtn.onclick = () => {
        const emails = occurrence.attendees.map(a => a.email).filter(Boolean);
        store.rpc("DesktopAppRegistryRpc.launchApp", {
          id: "org.appmage.Mail",
          to: emails.join(","),
          subject: occurrence.title || "Meeting"
        }).catch(() => {});
      };
    }
    // Email single guest
    backdrop.querySelectorAll(".btn-email-guest").forEach(btn => {
      btn.onclick = () => {
        const email = btn.getAttribute("data-email");
        store.rpc("DesktopAppRegistryRpc.launchApp", {
          id: "org.appmage.Mail",
          to: email,
          subject: occurrence.title || "Meeting"
        }).catch(() => {});
      };
    });
    backdrop.querySelector("#btn-detail-edit").onclick = () => {
      closeModal();
      if (callbacks.onEditEvent) callbacks.onEditEvent(occurrence);
    };
    backdrop.querySelector("#btn-detail-delete").onclick = () => {
      closeModal();
      if (occurrence.isRecurringMaster || occurrence.isOccurrence) {
        if (callbacks.onDeleteRecurring) callbacks.onDeleteRecurring(occurrence);
      } else {
        // The window confirms first and reports the outcome (docs/usage.md, Delete).
        if (callbacks.onDelete) callbacks.onDelete(occurrence);
      }
    };
    const handleRsvp = async (response) => {
      await store.respondToEvent(occurrence.id, response);
      closeModal();
    };
    backdrop.querySelector("#btn-rsvp-yes").onclick = () => handleRsvp("accepted");
    backdrop.querySelector("#btn-rsvp-maybe").onclick = () => handleRsvp("tentative");
    backdrop.querySelector("#btn-rsvp-no").onclick = () => handleRsvp("declined");
  }
}
