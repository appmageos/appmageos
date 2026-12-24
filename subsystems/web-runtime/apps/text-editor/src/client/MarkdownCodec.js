/**
 * The one Markdown <-> editor-HTML codec of the Text Editor.
 *
 * `serializeEditorState`, `_onRichChanged` (editor HTML -> Markdown) and the Markdown tab mount (Markdown -> editor HTML) all go
 * through one instance, so what the editor can express and what the file keeps cannot drift apart again. Before this codec the
 * bundled Turndown had no rule for del, s, strike or u: strike-through and underline were written as plain text and the save was
 * reported clean while the file had lost the marks.
 *
 * Representation:
 *   - strike-through (del, s, strike) -> GFM `~~text~~` (marked reads it back as <del>, TipTap Strike parses del/s/strike)
 *   - underline (u)                   -> inline `<u>text</u>`, valid Markdown inline HTML that marked passes through and TipTap
 *                                        Underline parses back
 *   - everything else keeps the Turndown defaults, so existing files do not churn.
 *
 * `inspectFormattingRoundTrip` is a bounded DIAGNOSTIC, not a proof of equality. It reduces the editor HTML and the HTML that
 * the produced Markdown parses back to into ordered runs of (text, marks, block kind) per text node and compares them exactly.
 * It covers bold, italic, underline, strike-through and inline code, and the block kinds heading 1-6, bullet and ordered list,
 * blockquote, code block and horizontal rule. It does NOT compare paragraph structure, links, images, tables or alignment; tags
 * it does not model are reported as `unverifiedTags`, never as preserved.
 *
 * Bounds (all checked BEFORE any diagnostic work, and failing typed): editor HTML and Markdown each at most 2,000,000 characters,
 * at most 200,000 tags per document and at most 64 levels of nesting. A rich-text Markdown document past a bound cannot be
 * verified, so a strict save of it fails `SAVE_FORMATTING_UNVERIFIABLE` instead of being written unverified: save it from source
 * code mode (where the file is written as typed) or split it. Comparison streams over the runs with one reusable cursor per
 * document and allocates nothing per character.
 */

export const CODEC_LIMITS = Object.freeze({ maxChars: 2_000_000, maxTags: 200_000, maxDepth: 64 });

function limitError(what) {
  return Object.assign(new Error(`The document is too large to verify its Markdown formatting (${what}); save it from source-code mode`), { code: "SAVE_FORMATTING_UNVERIFIABLE" });
}

/**
 * Tags the rich editor's schema (TipTap StarterKit) cannot represent: its parser drops them, so a rich save of a document that
 * holds one would lose it silently. Links, hard breaks, rules and the modelled marks are representable and absent.
 */
export const RICH_UNREPRESENTABLE = Object.freeze([
  "img", "picture", "svg", "video", "audio", "iframe", "object", "embed",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "input"
]);
const RICH_UNREPRESENTABLE_SET = new Set(RICH_UNREPRESENTABLE);

const MARK_OF_TAG = Object.freeze({ strong: "bold", b: "bold", em: "italic", i: "italic", u: "underline", s: "strike", del: "strike", strike: "strike", code: "code" });
const MARK_NAMES = ["bold", "code", "italic", "strike", "underline"];   // sorted: marks are emitted in this fixed order
const BLOCK_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "blockquote", "pre"]);
const TRANSPARENT_TAGS = new Set(["p", "div", "li", "br", "html", "body", "head", "span"]);   // structure or layout, not formatting
const VOID_TAGS = new Set(["br", "hr", "img", "input"]);
const MODELLED = new Set([...Object.keys(MARK_OF_TAG), ...BLOCK_TAGS, ...TRANSPARENT_TAGS, "hr"]);

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower === "nbsp") return " ";
    const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match;
  });
}

/**
 * Reduce HTML to ordered formatting runs. A small tolerant tokenizer over the tag subset an editor emits, deliberately not a
 * browser parser, so it runs and is testable without a DOM.
 */
export function formattingRuns(html, limits = CODEC_LIMITS) {
  const source = String(html ?? "");
  if (source.length > limits.maxChars) throw limitError("characters");
  const unverified = new Set();
  const runs = [];
  const stack = [];                      // open tags: { tag, mark, block }
  const markDepth = Object.create(null); // mark name -> how many open elements apply it
  let preDepth = 0;
  let blockInstance = 0;
  let tags = 0;
  const instanceStack = [0];
  const pattern = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/gu;
  let match;
  const push = text => {
    const collapsed = decodeEntities(text).replace(/\s+/gu, " ");
    if (!collapsed.length) return;
    const marks = [];
    for (const name of MARK_NAMES) if (markDepth[name] > 0) marks.push(name);
    const blocks = [];
    for (const entry of stack) if (entry.block) blocks.push(entry.tag);
    runs.push({ text: collapsed, marks, block: blocks.join(">"), instance: instanceStack[instanceStack.length - 1] });
  };
  while ((match = pattern.exec(source)) !== null) {
    if (match[0].startsWith("<!--")) continue;
    if (match[4] !== undefined) { push(match[4]); continue; }
    if (++tags > limits.maxTags) throw limitError("tags");
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    if (!MODELLED.has(tag)) unverified.add(tag);
    if (tag === "hr" && !closing) { runs.push({ text: "", marks: [], block: "hr", instance: ++blockInstance }); continue; }
    if (VOID_TAGS.has(tag) && !closing) continue;
    if (closing) {
      let index = -1;
      for (let k = stack.length - 1; k >= 0; k--) if (stack[k].tag === tag) { index = k; break; }   // depth is bounded
      if (index >= 0) {
        const [entry] = stack.splice(index, 1);
        if (entry.mark) markDepth[entry.mark] -= 1;
        if (tag === "pre") preDepth -= 1;
        if (entry.block || tag === "p" || tag === "li") instanceStack.pop();
      }
      continue;
    }
    if (stack.length >= limits.maxDepth) throw limitError("nesting depth");
    const block = BLOCK_TAGS.has(tag);
    // a code element inside a code block is the block's own markup, not the inline code mark
    const mark = MARK_OF_TAG[tag] && !(tag === "code" && preDepth > 0) ? MARK_OF_TAG[tag] : null;
    stack.push({ tag, mark, block });
    if (mark) markDepth[mark] = (markDepth[mark] || 0) + 1;
    if (tag === "pre") preDepth += 1;
    if (block || tag === "p" || tag === "li") instanceStack.push(++blockInstance);
  }
  // runs of one block instance with the same marks and block kind are one run: only the formatting placement is compared
  const merged = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && last.instance === run.instance && last.block === run.block && last.marks.join() === run.marks.join()) last.text += run.text;
    else merged.push({ text: run.text, marks: run.marks, block: run.block, instance: run.instance });
  }
  return { runs: merged.filter(run => run.text.trim().length || run.block === "hr"), unverifiedTags: [...unverified].sort() };
}

function normalizedRuns(html, limits) {
  const { runs, unverifiedTags } = formattingRuns(html, limits);
  // whitespace at run edges is layout (a space moves across a mark boundary when Markdown is written), not content
  return { runs: runs.map(run => ({ ...run, text: run.text.replace(/\s+/gu, " ").trim() })).filter(run => run.text.length || run.block === "hr"), unverifiedTags };
}

/**
 * A Markdown file's front matter: the YAML (`---` ... `---` or `...`) or TOML (`+++` ... `+++`) block at the very start, with
 * the blank lines after it. The rich editor never shows it (marked would read the opening `---` as a rule and the block as a
 * setext heading: a bold paragraph of `key: value` pairs), and a rich save writes it back exactly as it was read.
 */
const FRONT_MATTER = /^(\uFEFF?)(?:---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)|\+\+\+[ \t]*\r?\n(?:[\s\S]*?\r?\n)?\+\+\+)[ \t]*(?:\r?\n|$)(?:[ \t]*\r?\n)*/u;

/** `{frontMatter, body}`: frontMatter is the exact leading text ("" when there is none), body the Markdown after it. */
export function splitFrontMatter(markdown) {
  const text = String(markdown ?? "");
  const match = FRONT_MATTER.exec(text);
  return match ? { frontMatter: match[0], body: text.slice(match[0].length) } : { frontMatter: "", body: text };
}

/** The exact front matter of `markdown` ("" when it has none). */
export const frontMatterOf = markdown => splitFrontMatter(markdown).frontMatter;

export function createMarkdownCodec({ Turndown, marked } = {}) {
  if (typeof Turndown !== "function") throw Object.assign(new Error("Turndown is not available"), { code: "CODEC_UNAVAILABLE" });
  if (!marked || typeof marked.parse !== "function") throw Object.assign(new Error("marked is not available"), { code: "CODEC_UNAVAILABLE" });
  const service = new Turndown();
  service.addRule("strikethrough", {
    filter: ["del", "s", "strike"],
    replacement: content => `~~${content}~~`
  });
  service.keep(["u"]);
  const toMarkdown = html => service.turndown(html);
  /** Bound and tokenise editor HTML without converting it; throws typed past a bound. The result can be passed to the inspection. */
  const preflightHtml = html => normalizedRuns(html, CODEC_LIMITS);
  // the editor shows the body only; the front matter stays in the tab's text (frontMatterOf) and is written back on save
  // html-ok: read by the rich editor's own schema (an inert document) and the format checks, never put in the page
  const toHtml = markdown => marked.parse(splitFrontMatter(markdown).body);
  /**
   * Whether this Markdown can be mounted in the rich editor without losing content. Fails closed: a document past a
   * codec bound, or one that cannot be parsed, is reported not compatible. `blockers` are tag kinds only, never document text.
   */
  const richCompatibility = markdown => {
    const text = String(markdown ?? "");
    if (text.length > CODEC_LIMITS.maxChars) return { compatible: false, blockers: [], reason: "too-large" };
    try {
      const { unverifiedTags } = formattingRuns(toHtml(text), CODEC_LIMITS);
      const blockers = unverifiedTags.filter(tag => RICH_UNREPRESENTABLE_SET.has(tag));
      return blockers.length ? { compatible: false, blockers, reason: "unrepresentable" } : { compatible: true, blockers: [], reason: null };
    } catch {
      return { compatible: false, blockers: [], reason: "unverifiable" };
    }
  };
  return {
    toMarkdown,
    richCompatibility,
    toHtml,
    preflightHtml,
    /**
     * Bounded formatting-presence diagnostic. `preserved` is false only for a difference in a MODELLED mark or block kind, with
     * the index of the first differing run and nothing from the document's text.
     */
    inspectFormattingRoundTrip(html, markdown, { before: preflighted } = {}) {
      // every bound is checked before any parsing or comparison work
      // order matters: the editor HTML is bounded and tokenised BEFORE any conversion runs, Markdown is only produced from HTML that
      // passed, and its own length is checked before it is parsed
      const limits = CODEC_LIMITS;
      const before = preflighted || normalizedRuns(html, limits);
      if (markdown === undefined) markdown = toMarkdown(html);
      if (String(markdown ?? "").length > limits.maxChars) throw limitError("characters");
      const roundTrip = toHtml(markdown);
      const after = normalizedRuns(roundTrip, limits);
      // streamed character by character (whitespace aside) with one reusable cursor per document: every visible character carries
      // its marks and block kind, so a run that splits or merges differently in the re-parsed HTML cannot hide a lost or moved mark
      const cursor = runs => ({
        runs, run: 0, at: 0, char: "", marks: "", block: "", count: 0,
        next() {
          for (;;) {
            if (this.run >= this.runs.length) return false;
            const current = this.runs[this.run];
            if (current.block === "hr" && !current.text) { this.run += 1; this.at = 0; this.char = "\u0000hr"; this.marks = ""; this.block = "hr"; this.count += 1; return true; }
            while (this.at < current.text.length) {
              const character = current.text[this.at++];
              if (/\s/u.test(character)) continue;
              this.char = character; this.marks = current.marksKey ??= current.marks.join("+"); this.block = current.block; this.count += 1;
              return true;
            }
            this.run += 1; this.at = 0;
          }
        }
      });
      const a = cursor(before.runs);
      const b = cursor(after.runs);
      const differences = [];
      let index = 0;
      for (;;) {
        const hasA = a.next();
        const hasB = b.next();
        if (!hasA && !hasB) break;
        if (hasA !== hasB) { differences.push({ index, kind: "length" }); break; }
        if (a.char !== b.char) { differences.push({ index, kind: "text" }); break; }   // alignment is gone: stop here
        if (a.marks !== b.marks) differences.push({ index, kind: "marks", expected: a.marks, actual: b.marks });
        else if (a.block !== b.block) differences.push({ index, kind: "block", expected: a.block, actual: b.block });
        if (differences.length >= 8) break;
        index += 1;
      }
      return { preserved: differences.length === 0, differences, unverifiedTags: [...new Set([...before.unverifiedTags, ...after.unverifiedTags])].sort(), characters: a.count, limits: "marks and block kinds listed in the codec header only" };
    }
  };
}
