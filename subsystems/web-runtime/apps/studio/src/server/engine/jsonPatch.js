// Minimal RFC 6902 JSON Patch (add, remove, replace, move, copy, test) used
// as Studio's editing primitive. Applies to a deep copy; throws on any
// invalid operation so a patch is all-or-nothing.

export class JsonPatchError extends Error {
  constructor(message, index) {
    super(`patch op ${index}: ${message}`);
    this.name = "JsonPatchError";
    this.index = index;
  }
}

function decode(pointer, index) {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new JsonPatchError(`invalid pointer '${pointer}'`, index);
  return pointer.slice(1).split("/").map(s => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function parentOf(root, tokens, index) {
  let node = root;
  for (const t of tokens.slice(0, -1)) {
    if (node === null || typeof node !== "object" || !(t in node)) throw new JsonPatchError(`path not found at '${t}'`, index);
    node = node[t];
  }
  return node;
}

function arrayIndex(arr, token, index, allowEnd) {
  if (allowEnd && token === "-") return arr.length;
  if (!/^(0|[1-9][0-9]*)$/.test(token)) throw new JsonPatchError(`invalid array index '${token}'`, index);
  const n = Number(token);
  if (n > arr.length || (!allowEnd && n >= arr.length)) throw new JsonPatchError(`array index ${n} out of range`, index);
  return n;
}

function get(root, tokens, index) {
  let node = root;
  for (const t of tokens) {
    if (node === null || typeof node !== "object") throw new JsonPatchError(`path not found at '${t}'`, index);
    if (Array.isArray(node)) node = node[arrayIndex(node, t, index, false)];
    else if (t in node) node = node[t];
    else throw new JsonPatchError(`path not found at '${t}'`, index);
  }
  return node;
}

function add(root, tokens, value, index) {
  if (tokens.length === 0) return value;
  const parent = parentOf(root, tokens, index);
  const key = tokens[tokens.length - 1];
  if (Array.isArray(parent)) parent.splice(arrayIndex(parent, key, index, true), 0, value);
  else if (parent && typeof parent === "object") parent[key] = value;
  else throw new JsonPatchError("parent is not a container", index);
  return root;
}

function remove(root, tokens, index) {
  if (tokens.length === 0) throw new JsonPatchError("cannot remove the document root", index);
  const parent = parentOf(root, tokens, index);
  const key = tokens[tokens.length - 1];
  if (Array.isArray(parent)) return parent.splice(arrayIndex(parent, key, index, false), 1)[0];
  if (!parent || typeof parent !== "object" || !(key in parent)) throw new JsonPatchError(`path not found at '${key}'`, index);
  const old = parent[key];
  delete parent[key];
  return old;
}

export function applyPatch(document, ops) {
  if (!Array.isArray(ops)) throw new JsonPatchError("patch must be an array", -1);
  let root = structuredClone(document);
  ops.forEach((op, i) => {
    if (!op || typeof op.op !== "string" || typeof op.path !== "string") throw new JsonPatchError("op and path are required", i);
    const path = decode(op.path, i);
    switch (op.op) {
      case "add": root = add(root, path, structuredClone(op.value), i); break;
      case "remove": remove(root, path, i); break;
      case "replace": get(root, path, i); if (path.length === 0) root = structuredClone(op.value); else { remove(root, path, i); root = add(root, path, structuredClone(op.value), i); } break;
      case "move": {
        const from = decode(op.from ?? "", i);
        if (op.path.startsWith(`${op.from}/`)) throw new JsonPatchError("cannot move a value into its own child", i);
        const value = remove(root, from, i);
        root = add(root, path, value, i);
        break;
      }
      case "copy": root = add(root, path, structuredClone(get(root, decode(op.from ?? "", i), i)), i); break;
      case "test": if (JSON.stringify(get(root, path, i)) !== JSON.stringify(op.value)) throw new JsonPatchError(`test failed at '${op.path}'`, i); break;
      default: throw new JsonPatchError(`unsupported op '${op.op}'`, i);
    }
  });
  return root;
}
