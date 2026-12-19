// Derivation graph over a Studio Document's assets (spec §7.2). Each asset may
// name a generator, its inputs and the asset ids it depends on. The graph
// answers "what depends on X", "why does X exist", and marks dependants stale
// when an input changes so only affected assets/segments are rebuilt.

export class DerivationGraph {
  constructor(assets = []) {
    this.byId = new Map(assets.map(a => [a.id, a]));
    this.dependants = new Map();
    for (const a of assets) {
      for (const dep of a.derivation?.dependsOn ?? []) {
        if (!this.dependants.has(dep)) this.dependants.set(dep, new Set());
        this.dependants.get(dep).add(a.id);
      }
    }
  }

  /** Unknown dependency ids and cycles, as human-readable problems. */
  validate() {
    const problems = [];
    for (const a of this.byId.values()) {
      for (const dep of a.derivation?.dependsOn ?? []) {
        if (!this.byId.has(dep)) problems.push(`asset ${a.id} depends on unknown asset ${dep}`);
      }
    }
    const state = new Map();
    const visit = (id, stack) => {
      if (state.get(id) === "done") return;
      if (state.get(id) === "active") { problems.push(`derivation cycle: ${[...stack, id].join(" -> ")}`); return; }
      state.set(id, "active");
      for (const dep of this.byId.get(id)?.derivation?.dependsOn ?? []) if (this.byId.has(dep)) visit(dep, [...stack, id]);
      state.set(id, "done");
    };
    for (const id of this.byId.keys()) visit(id, []);
    return problems;
  }

  /** All assets transitively derived from `id`, nearest first. */
  dependantsOf(id) {
    const out = [];
    const seen = new Set([id]);
    const queue = [id];
    while (queue.length) {
      const cur = queue.shift();
      for (const next of this.dependants.get(cur) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next); out.push(next); queue.push(next);
      }
    }
    return out;
  }

  /** The provenance chain of `id`: its derivation and its inputs', recursively. */
  whyExists(id, seen = new Set()) {
    const asset = this.byId.get(id);
    if (!asset) return null;
    if (seen.has(id)) return { id, cycle: true };
    seen.add(id);
    const d = asset.derivation;
    return {
      id,
      kind: asset.kind,
      origin: d ? "derived" : "source",
      license: asset.license,
      generator: d?.generator ?? null,
      capability: d?.capability ?? null,
      provider: d?.provider ?? null,
      model: d?.model ?? null,
      inputs: d?.inputs ?? null,
      from: (d?.dependsOn ?? []).map(dep => this.whyExists(dep, seen)),
    };
  }

  /** Ids to mark stale after `changedIds` change (the changed ids' dependants). */
  staleAfter(changedIds) {
    const out = new Set();
    for (const id of changedIds) for (const dep of this.dependantsOf(id)) out.add(dep);
    return [...out];
  }

  /** Topological order (dependencies first) for rebuilding a set of ids. */
  rebuildOrder(ids) {
    const want = new Set(ids);
    const order = [];
    const done = new Set();
    const visit = id => {
      if (done.has(id)) return;
      done.add(id);
      for (const dep of this.byId.get(id)?.derivation?.dependsOn ?? []) if (want.has(dep)) visit(dep);
      order.push(id);
    };
    for (const id of ids) visit(id);
    return order;
  }
}
