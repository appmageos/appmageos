import { titleKindOf } from "./titles.js";

// What a person can change about the clip they selected on the timeline: a title's words, a clip's sound and its fades. Every field is one
// studio.timeline.edit (op set), so a change here, a key on the timeline and an agent's call take the same path.
export class ClipPanel {
  constructor({ session, root }) {
    this.session = session;
    this.root = root;
    this.shown = null;
    this.loud = new Map(); // clip id → its volume before it was muted
  }

  /** The document's clip `id` with its track and asset, or null. */
  find(id) {
    for (const track of this.session.document?.presentation?.tracks ?? []) {
      const clip = track.clips.find(c => c.id === id);
      if (clip) return { clip, track, asset: (this.session.document.assets?.assets ?? []).find(a => `asset:${a.id}` === clip.asset) ?? null };
    }
    return null;
  }

  /** Show the one selected clip, or nothing. A field someone is writing in is left alone. */
  render(selection) {
    const hit = selection?.length === 1 ? this.find(selection[0]) : null;
    const fields = hit ? this.fields(hit) : [];
    const shape = hit && fields.length ? `${hit.clip.id}|${fields.map(f => f.key).join()}` : null;
    if (shape !== this.shown) this.build(shape, fields);
    if (!shape) return;
    for (const f of fields) {
      const el = this.root.querySelector(`[data-field="${f.key}"]`);
      if (el && el !== document.activeElement) this.show(el, f);
    }
  }

  fields({ clip, track, asset }) {
    const out = [];
    const kind = titleKindOf(clip);
    if (kind) {
      out.push({ key: "text", label: "Text", type: "text", value: clip.params?.[kind.main] ?? "", edit: v => ({ params: { [kind.main]: v.trim() } }), required: true });
      if (kind.second) out.push({ key: "second", label: "Second line", type: "text", value: clip.params?.[kind.second] ?? "", edit: v => ({ params: { [kind.second]: v.trim() } }) });
    }
    if (track?.kind === "audio" || (asset?.kind === "video" && asset.facts?.hasAudio)) {
      const volume = clip.volume ?? 1;
      if (volume > 0) this.loud.set(clip.id, volume);
      out.push({ key: "volume", label: "Volume", type: "range", attrs: { min: "0", max: "200", step: "5" }, value: Math.round(Math.min(2, volume) * 100), edit: v => ({ volume: Number(v) / 100 }),
        note: v => new Intl.NumberFormat(document.documentElement?.lang || undefined, { style: "percent" }).format(Number(v) / 100) });
      out.push({ key: "mute", label: "Mute", type: "checkbox", value: volume === 0, edit: on => ({ volume: on ? 0 : this.loud.get(clip.id) ?? 1 }) }); // back to how loud it was
    }
    if (clip.asset && asset) {
      const bed = clip.effects?.find(e => e.plugin === "bed"), fade = clip.effects?.find(e => e.plugin === "fade");
      const [fadeIn, fadeOut] = bed ? [bed.params?.fadeIn ?? 1.5, bed.params?.fadeOut ?? 3] : fade ? [fade.params?.in ?? 0.4, fade.params?.out ?? 0.4] : [0, 0]; // the plugins' defaults
      const seconds = v => Math.min(10, Math.max(0, Number(v) || 0));
      const sound = track.kind === "audio" || (asset.kind === "video" && asset.facts?.hasAudio); // a video's own sound fades with its picture
      out.push({ key: "fadeIn", label: sound ? "Fade in (seconds)" : "Fade picture in (seconds)", type: "number", attrs: { min: "0", max: "10", step: "0.5" }, value: fadeIn, edit: v => ({ fadeIn: seconds(v) }) });
      out.push({ key: "fadeOut", label: sound ? "Fade out (seconds)" : "Fade picture out (seconds)", type: "number", attrs: { min: "0", max: "10", step: "0.5" }, value: fadeOut, edit: v => ({ fadeOut: seconds(v) }) });
    }
    return out;
  }

  build(shape, fields) {
    const { session, root } = this;
    session.app.releaseCommandBindings(root);
    this.shown = shape;
    root.hidden = !shape;
    root.replaceChildren();
    if (!shape) return;
    const id = shape.split("|")[0];
    for (const f of fields) {
      const label = session.el("label", `studio-field studio-clip-field studio-clip-${f.type}`);
      const input = session.el("input", f.type === "range" ? "" : "os-field");
      input.type = f.type;
      input.dataset.field = f.key;
      Object.assign(input, f.attrs ?? {});
      if (f.type === "text") input.maxLength = 300;
      label.append(Object.assign(session.el("span"), { textContent: session.t(f.label) }), input);
      if (f.note) label.append(Object.assign(session.el("small", "studio-clip-note"), { textContent: f.note(f.value) }));
      session.app.bindCommand(input, {
        commandId: "studio.timeline.edit", event: "change",
        input: ({ element }) => {
          if (f.required && !element.value.trim()) { this.show(element, f); throw Object.assign(new Error(session.t("Write the title's text first.")), { code: "INVALID_INPUT" }); }
          return session.scope({ op: "set", clip: id, ...f.edit(element.type === "checkbox" ? element.checked : element.value) });
        },
        onError: error => { session.notice(session.editRefusal(error)); this.render([id]); },
      });
      root.append(label);
    }
  }

  show(el, f) {
    if (el.type === "checkbox") el.checked = Boolean(f.value); else el.value = String(f.value);
    const note = el.parentElement.querySelector(".studio-clip-note");
    if (note && f.note) note.textContent = f.note(f.value);
  }

  destroy() {
    this.session.app.releaseCommandBindings(this.root);
    this.shown = null;
  }
}
