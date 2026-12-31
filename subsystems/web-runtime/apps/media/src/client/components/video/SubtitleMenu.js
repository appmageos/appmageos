import { escapeMediaText as esc, mediaText as t } from "../../MediaSearch.js";

/** "German", "German (forced)", "Commentary", or "Subtitles 2" when the film says nothing about them. */
export function subtitleName(track, index, locale = globalThis.translationManager?.currentLanguage || "en") {
  let language = "";
  try { language = track.language ? new Intl.DisplayNames([locale], { type: "language" }).of(track.language) : ""; } catch { language = track.language; }
  if (language && track.label && track.label.toLowerCase() !== language.toLowerCase()) return `${language} (${track.label})`;
  return language || track.label || t("Subtitles {number}", { number: index + 1 });
}

/** The names for the menu. Two of the same name can't be told apart: a file beside the film then says its file name, the rest a number. */
export function subtitleNames(tracks, locale) {
  const names = tracks.map((track, index) => subtitleName(track, index, locale));
  return names.map((name, index) => {
    if (names.indexOf(name) === names.lastIndexOf(name)) return name;
    const { file } = tracks[index];
    if (file) return `${name} (${file})`;
    const before = names.slice(0, index).filter((other, at) => other === name && !tracks[at].file).length;
    return before ? `${name} ${before + 1}` : name;
  });
}

/** The subtitle button of the video player and its menu: off, each track, and a file from another place. */
export class SubtitleMenu {
  constructor({ playback, chooseFile }) {
    this.playback = playback;
    this.chooseFile = chooseFile;
  }

  html() {
    const name = esc(t("Subtitles (C)"));
    return `
      <div class="media-subtitles">
        <button type="button" class="media-btn-icon media-btn-v-subtitles" aria-haspopup="menu" aria-expanded="false" title="${name}" aria-label="${name}"><i class="bi bi-badge-cc"></i></button>
        <div class="media-subtitles-menu" role="menu" aria-label="${esc(t("Subtitles"))}" hidden></div>
      </div>`;
  }

  attach(root) {
    this.button = root.querySelector(".media-btn-v-subtitles");
    this.menu = root.querySelector(".media-subtitles-menu");
    if (!this.button || !this.menu) return;
    this.button.addEventListener("click", (event) => { event.stopPropagation(); this.open(this.menu.hidden); });
    this.menu.addEventListener("click", (event) => {
      event.stopPropagation();
      const item = event.target.closest("button");
      if (item) void (item.dataset.file ? this.pickFile() : this.choose(item.dataset.track || null));
    });
    // not-a-text-field: the menu holds only buttons
    this.menu.addEventListener("keydown", (event) => {
      const items = [...this.menu.querySelectorAll("button")];
      const at = items.indexOf(this.menu.ownerDocument.activeElement);
      const next = { ArrowDown: (at + 1) % items.length, ArrowUp: (at - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[event.key];
      if (next !== undefined) { event.preventDefault(); items[next].focus(); }
      else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.open(false); this.button.focus(); }
    });
    this.menu.addEventListener("focusout", (event) => { if (event.relatedTarget && !this.menu.contains(event.relatedTarget) && event.relatedTarget !== this.button) this.open(false); });
    this.outside = (event) => { if (!this.menu.hidden && !this.menu.contains(event.target) && !this.button.contains(event.target)) this.open(false); };
    globalThis.document?.addEventListener?.("pointerdown", this.outside, true);
    this.update();
  }

  destroy() { if (this.outside) globalThis.document?.removeEventListener?.("pointerdown", this.outside, true); }

  open(show) {
    this.menu.hidden = !show;
    this.button.setAttribute("aria-expanded", String(show));
    if (!show) return;
    this.problem = "";
    this.draw();
    this.menu.querySelector('[aria-checked="true"]')?.focus();
  }

  draw() {
    const { subtitleTracks, activeSubtitleTrack } = this.playback.state;
    const row = (id, name) => `<button type="button" role="menuitemradio" aria-checked="${id === (activeSubtitleTrack || "")}" data-track="${esc(id)}"><i class="bi bi-check-lg" aria-hidden="true"></i><span ${id ? "data-i18n-skip" : ""}>${esc(name)}</span></button>`;
    const names = subtitleNames(subtitleTracks || []);
    this.menu.innerHTML = `${row("", t("Off"))}${(subtitleTracks || []).map((track, index) => row(track.id, names[index])).join("")}
      <button type="button" role="menuitem" data-file="1"><i class="bi bi-check-lg" aria-hidden="true"></i><span>${esc(t("Choose a subtitle file..."))}</span></button>
      <p class="media-subtitles-status" role="alert">${esc(this.problem || "")}</p>`;
  }

  /** Something changed in what plays: the button shows whether subtitles are on. */
  update() {
    if (!this.button) return;
    const { subtitleTracks, activeSubtitleTrack } = this.playback.state;
    const icon = this.button.querySelector("i");
    if (icon) icon.className = `bi ${activeSubtitleTrack ? "bi-badge-cc-fill" : "bi-badge-cc"}`;
    const key = JSON.stringify([subtitleTracks, activeSubtitleTrack]);
    if (key !== this.drawn && !this.menu.hidden) this.draw();
    this.drawn = key;
  }

  async change(work) {
    try { await work(); this.open(false); this.button.focus(); }
    catch { this.menu.hidden = false; this.problem = t("These subtitles could not be read. Choose others."); this.draw(); }
  }

  choose(id) { return this.change(() => this.playback.subtitleManager.selectSubtitleTrack(id)); }

  async pickFile() {
    const path = await this.chooseFile?.();
    if (path) await this.change(() => this.playback.subtitleManager.addFile(path));
  }
}
