// Asset Engine v1 -- built-in/offline seed provider (item 10). A small,
// deliberately compact set of primitive-shape placeholder "assets" that
// need no network access at all: content is generated in-process, not
// fetched. This is the fastest tier in the progressive-resolution chain
// (item 11) -- it resolves before any provider search/download is even
// attempted. Do NOT grow this into a real asset library; it exists to
// prove the provider-adapter architecture works uniformly for a source
// that isn't HTTP at all, and to give every project a same-session
// placeholder better than a bare gray primitive while a real download (if
// any) is in flight.
//
// "Content" here is a tiny JSON material/shape descriptor, not a binary
// model -- see AssetSet's consumer contract in the default project's
// entrypoints for how a project turns this into an actual Babylon
// material. Real geometry/texture formats are a provider concern (see
// PolyHavenProvider), not this one.
const SEED_ASSETS = [
  {
    sourceId: "tree-conifer",
    name: "Seed Conifer Tree",
    description: "Built-in offline placeholder: a simple cone-on-cylinder tree shape.",
    type: "model",
    categories: ["nature"],
    tags: ["tree", "conifer", "plant", "outdoor", "nature"],
    license: "CC0",
    content: { kind: "primitive-composite", parts: [
      { shape: "cylinder", color: [0.36, 0.25, 0.16], height: 0.6, diameter: 0.15, offsetY: 0.3 },
      { shape: "cone", color: [0.13, 0.34, 0.16], height: 1.2, diameterBottom: 0.9, offsetY: 1.0 },
    ] },
  },
  {
    sourceId: "rock-boulder",
    name: "Seed Boulder Rock",
    description: "Built-in offline placeholder: an irregular gray rock stand-in.",
    type: "model",
    categories: ["nature"],
    tags: ["rock", "boulder", "stone", "outdoor", "nature"],
    license: "CC0",
    content: { kind: "primitive-composite", parts: [
      { shape: "sphere", color: [0.45, 0.44, 0.42], diameter: 0.9, offsetY: 0.3 },
    ] },
  },
  {
    sourceId: "building-block",
    name: "Seed Building Block",
    description: "Built-in offline placeholder: a simple box building with a pitched roof.",
    type: "model",
    categories: ["structure"],
    tags: ["building", "structure", "house", "outdoor"],
    license: "CC0",
    content: { kind: "primitive-composite", parts: [
      { shape: "box", color: [0.8, 0.75, 0.65], width: 1.4, height: 1.2, depth: 1.4, offsetY: 0.6 },
      { shape: "cone", tessellation: 4, color: [0.55, 0.22, 0.18], height: 0.7, diameterBottom: 1.9, offsetY: 1.55 },
    ] },
  },
  {
    sourceId: "vehicle-car",
    name: "Seed Racing Car",
    description: "Built-in offline placeholder: a simple low-poly car body.",
    type: "model",
    categories: ["vehicle"],
    tags: ["vehicle", "car", "racing"],
    license: "CC0",
    content: { kind: "primitive-composite", parts: [
      { shape: "box", color: [0.8, 0.15, 0.15], width: 0.9, height: 0.35, depth: 1.8, offsetY: 0.3 },
      { shape: "box", color: [0.15, 0.15, 0.18], width: 0.7, height: 0.3, depth: 0.9, offsetY: 0.55 },
    ] },
  },
];

export class BuiltInSeedProvider {
  static id = "seed";
  get id() { return BuiltInSeedProvider.id; }

  _matches(asset, query) {
    const text = `${asset.name} ${asset.description} ${asset.tags.join(" ")}`.toLowerCase();
    if (query.type && asset.type !== query.type) return false;
    if (query.text && !text.includes(String(query.text).toLowerCase())) return false;
    if (Array.isArray(query.tags) && query.tags.length && !query.tags.some((t) => asset.tags.includes(String(t).toLowerCase()))) return false;
    return true;
  }

  async search(query = {}) {
    return SEED_ASSETS.filter((a) => this._matches(a, query)).map((a) => this._normalize(a));
  }

  async describe(sourceId) {
    const asset = SEED_ASSETS.find((a) => a.sourceId === sourceId);
    return asset ? this._normalize(asset) : null;
  }

  /** No network fetch -- the "content" IS the resolved payload, encoded inline. */
  async resolve(sourceId) {
    const asset = SEED_ASSETS.find((a) => a.sourceId === sourceId);
    if (!asset) return null;
    return { inline: JSON.stringify(asset.content), suggestedFileName: `${sourceId}.json` };
  }

  _normalize(asset) {
    return {
      id: `${BuiltInSeedProvider.id}:${asset.sourceId}`,
      source: BuiltInSeedProvider.id,
      sourceId: asset.sourceId,
      name: asset.name,
      description: asset.description,
      type: asset.type,
      categories: asset.categories,
      tags: asset.tags,
      license: asset.license,
      licenseUrl: null,
      attribution: null,
      sourceUrl: null,
      formats: ["json"],
      variants: null,
      downloadSize: Buffer.byteLength(JSON.stringify(asset.content)),
      provenance: { provider: BuiltInSeedProvider.id, seeded: true },
    };
  }
}
