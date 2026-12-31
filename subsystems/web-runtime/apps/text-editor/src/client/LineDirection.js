import { directionOf } from "@appmage/app-sdk/component";

const PROSE = new Set(["", ".txt", ".md", ".mdx", ".markdown", ".text", ".log", ".csv"]);

/** Text for people has the direction of each line's own content; code always runs left to right. */
export const isProse = (ext) => PROSE.has(String(ext || "").toLowerCase());

/**
 * Gives each line the direction of its own text; a line without any keeps the interface's. CodeMirror moves the caret
 * and draws the selection by it (perLineTextDirection). `activeLine` is the editor's highlightActiveLine() extension:
 * the bundled CodeMirror does not export its Decoration class, so the class is taken from a decoration of that one.
 */
export function lineDirections(EditorView, activeLine) {
  let make = null;
  const lines = (view) => {
    const sample = view.plugin(activeLine)?.decorations;
    if (!make) {
      const line = sample?.iter?.().value;
      if (!line) return sample;
      const byDirection = Object.fromEntries(["ltr", "rtl"].map((dir) => [dir, new line.constructor({ attributes: { dir } })]));
      const { constructor: RangeSet } = sample;
      make = (ranges) => RangeSet.of(ranges.map(([dir, at]) => byDirection[dir].range(at)));
    }
    const ranges = [], { doc } = view.state;
    for (let at = view.viewport.from; at <= view.viewport.to;) {
      const line = doc.lineAt(at), dir = directionOf(line.text);
      if (dir) ranges.push([dir, line.from]);
      at = line.to + 1;
    }
    return make(ranges);
  };
  return [EditorView.perLineTextDirection.of(true), EditorView.decorations.of(lines)];
}
