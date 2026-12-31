import { formatLength } from "../format-length.js";

// Media mode: the person's own videos, pictures and sounds in this video. Add files (the platform's file picker) or a
// drop runs studio.media.add; a card's button puts its file on the timeline with studio.timeline.edit (op insert).
const KINDS = { video: { icon: "film", label: "Video" }, image: { icon: "image", label: "Image" }, audio: { icon: "music-note-beamed", label: "Sound" } };

/** A size for a person: 4.2 MB. */
export function formatBytes(bytes, locale) {
  if (!Number.isFinite(bytes)) return "";
  const units = ["byte", "kilobyte", "megabyte", "gigabyte"];
  const at = Math.min(units.length - 1, bytes > 0 ? Math.floor(Math.log10(bytes) / 3) : 0);
  return new Intl.NumberFormat(locale, { style: "unit", unit: units[at], unitDisplay: "short", maximumFractionDigits: at > 1 ? 1 : 0 }).format(bytes / 1000 ** at);
}

export class MediaMode {
  constructor({ session, root }) {
    this.session = session;
    this.root = root;
    const t = (text) => session.t(text);
    root.innerHTML = `
      <div class="studio-head"><h2>${t("Media")}</h2>
        <button type="button" class="studio-btn primary" data-add-files><i class="bi bi-plus-lg" aria-hidden="true"></i><span>${t("Add files")}</span></button></div>
      <p class="studio-hint">${t("Your videos, pictures and music for this video. Add files, or drop them here from Files. They are copied into the video and marked as your own, so add only what you may use.")}</p>
      <div class="studio-media" data-media-list></div>`;
    root.querySelector("[data-add-files]").addEventListener("click", () => session.pickMedia());
    this.list = root.querySelector("[data-media-list]");
  }

  render() {
    const { session, list } = this;
    const assets = (session.document?.assets?.assets ?? []).filter(a => KINDS[a.kind]);
    const focused = list.contains?.(document.activeElement) ? document.activeElement.dataset.focusKey : null;
    session.app.releaseCommandBindings(list);
    if (!assets.length) {
      const empty = session.el("div", "studio-empty os-empty");
      empty.innerHTML = `<i class="bi bi-collection-play" aria-hidden="true"></i><h2>${session.t("Nothing added yet")}</h2><p>${session.t("Add a video, a picture or music to start.")}</p>`;
      list.replaceChildren(empty);
      return;
    }
    const uses = new Map();
    for (const track of session.document.presentation.tracks) for (const c of track.clips) if (c.asset?.startsWith("asset:")) uses.set(c.asset.slice(6), (uses.get(c.asset.slice(6)) ?? 0) + 1);
    list.replaceChildren(...[...assets].reverse().map(a => this.card(a, uses.get(a.id) ?? 0)));
    if (focused) list.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`)?.focus();
  }

  card(asset, uses) {
    const { session } = this;
    const { icon, label } = KINDS[asset.kind];
    const card = session.el("article", "studio-render studio-asset");
    card.dataset.asset = asset.id;
    const picture = session.el("div", "studio-asset-picture");
    const showIcon = () => { picture.innerHTML = `<i class="bi bi-${icon}" aria-hidden="true"></i>`; };
    if (asset.kind === "image") {
      const img = session.el("img");
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.src = this.url(asset);
      img.addEventListener("error", showIcon, { once: true });
      picture.append(img);
    } else showIcon();
    const info = session.el("div", "studio-render-info");
    const name = Object.assign(session.el("strong"), { textContent: asset.facts?.sourceName ?? asset.id });
    name.setAttribute("data-i18n-skip", "");
    name.title = name.textContent;
    const facts = [session.t(label), asset.facts?.duration ? formatLength(asset.facts.duration) : null, formatBytes(asset.facts?.bytes, session.app.appClient?.tx?.currentLanguage || undefined)];
    info.append(name, Object.assign(session.el("small"), { textContent: facts.filter(Boolean).join(" · ") }),
      Object.assign(session.el("small"), { textContent: uses ? session.t("On the timeline: {count}", { count: uses }) : session.t("Not on the timeline") }));
    const actions = session.el("div", "studio-render-actions");
    const choices = asset.kind === "audio" ? [["Add as music", "music-note-beamed", "music"], ["Add as voice", "mic", "narration"]] : [["Add to timeline", "plus-square", null]];
    for (const [text, glyph, role] of choices) {
      const b = session.el("button", "studio-btn");
      b.type = "button";
      b.dataset.focusKey = `${asset.id}:${role ?? "add"}`;
      b.innerHTML = `<i class="bi bi-${glyph}" aria-hidden="true"></i><span>${session.t(text)}</span>`;
      session.app.bindCommand(b, { commandId: "studio.timeline.edit", input: () => session.scope({ op: "insert", asset: asset.id, ...(role ? { role } : {}) }), onError: error => session.notice(session.editRefusal(error)) });
      actions.append(b);
    }
    card.append(picture, info);
    if (asset.kind === "audio") {
      const player = session.el("audio", "studio-asset-sound");
      player.controls = true;
      player.preload = "none";
      player.src = this.url(asset);
      card.append(player);
    }
    card.append(actions);
    return card;
  }

  url(asset) { return `/api/files/stream?path=${encodeURIComponent(`${this.session.document.dir}/${asset.media}`)}`; }
}
