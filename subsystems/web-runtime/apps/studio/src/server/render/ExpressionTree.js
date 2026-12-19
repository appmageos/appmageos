// Long ffmpeg expressions as balanced trees.
//
// ffmpeg 9 refuses an expression whose operator chain is about 100 deep: a flat `a+b+c+…` of 100 operands fails with
// "Invalid argument" while setting up the filter graph (99 still parse; ffmpeg 6.1 took any length). A film's music bed
// ducks and swells about a hundred times, so its volume expression crossed that line and every whole-film audio mix,
// and with it every render, failed (found 2026-12-11). Joined as a balanced tree, n operands are only about log2(n)
// parentheses deep, so any number parses.

const LEAF = 8; // operands joined flat at the bottom of the tree

/** `parts` joined with `op` (+ or *) as a balanced, parenthesised tree; "" for none. Same value as the flat join. */
export function joinBalanced(parts, op = "+") {
  if (parts.length <= LEAF) return parts.join(op);
  const half = Math.ceil(parts.length / 2);
  return `(${joinBalanced(parts.slice(0, half), op)})${op}(${joinBalanced(parts.slice(half), op)})`;
}
