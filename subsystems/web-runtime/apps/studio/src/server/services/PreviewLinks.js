// Shared preview links (Studio UI spec §6 step 3, 2026-12-10): a link lets someone watch one
// document's live preview without a session. Each link is a random token, scoped to one document (and format/tier),
// read-only (the preview route serves files, never an RPC), expiring (7 days by default, at most 30), and revocable.
// Only a hash of the token is kept; the token itself is shown once, when the link is made.
// Kept in the user's state folder (0600), never in the document (a document can be copied or shared).
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readJsonSafe, writeJsonAtomic, withFileLock } from "@appmage/app-sdk/server";

export const LINK_DAYS = 7, LINK_MAX_DAYS = 30;
const MAX_LINKS = 200;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
const hash = token => createHash("sha256").update(token).digest("hex");

export class PreviewLinks {
  /** @param {{file: string, now?: () => number}} options */
  constructor({ file, now = () => Date.now() }) {
    this.file = file;
    this.now = now;
  }

  static defaultFile(home) { return path.join(home, ".local", "state", "appmage", "studio", "preview-links.json"); }

  async read() {
    const data = await readJsonSafe(this.file, null);
    return { links: Array.isArray(data?.links) ? data.links : [], settings: { lan: false, port: 47900, ...(data?.settings ?? {}) } };
  }

  async update(fn) {
    return withFileLock(this.file, async () => {
      const data = await this.read();
      const out = await fn(data);
      await writeJsonAtomic(this.file, data, { mode: 0o600 });
      return out;
    });
  }

  /** Make a link. Returns the token once; afterwards only its id (the first 12 hex of the hash) names it. */
  async create({ project, format = null, tier = "final", days = LINK_DAYS, lan = false, label = null, quality = "540p" }) {
    const d = Math.min(LINK_MAX_DAYS, Math.max(1 / 24, Number(days) || LINK_DAYS));
    const token = randomBytes(24).toString("base64url"); // 32 characters, 192 bits
    const now = this.now();
    const link = { id: hash(token).slice(0, 12), hash: hash(token), project, format, tier, quality: quality === "1080p" ? "1080p" : "540p", lan: Boolean(lan), label,
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + d * 86_400_000).toISOString(), revokedAt: null };
    await this.update(data => {
      data.links = data.links.filter(l => this.live(l) || Date.parse(l.expiresAt) > now - 30 * 86_400_000); // forget long-dead links
      data.links.push(link);
      if (data.links.length > MAX_LINKS) data.links = data.links.slice(-MAX_LINKS);
    });
    return { token, link: this.describe(link) };
  }

  live(l) { return !l.revokedAt && Date.parse(l.expiresAt) > this.now(); }

  /** The link a token opens, or null: unknown, malformed, expired or revoked tokens all answer null. */
  async resolve(token) {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
    const h = Buffer.from(hash(token), "hex");
    const { links } = await this.read();
    const l = links.find(x => typeof x.hash === "string" && x.hash.length === 64 && timingSafeEqual(Buffer.from(x.hash, "hex"), h));
    return l && this.live(l) ? { project: l.project, format: l.format ?? null, tier: l.tier ?? "final", quality: l.quality ?? "540p", lan: Boolean(l.lan), id: l.id } : null;
  }

  async revoke(id) {
    return this.update(data => {
      const l = data.links.find(x => x.id === id);
      if (!l) return null;
      l.revokedAt ??= new Date(this.now()).toISOString();
      return this.describe(l);
    });
  }

  async list({ project } = {}) {
    const { links } = await this.read();
    return links.filter(l => !project || l.project === project).map(l => this.describe(l));
  }

  /** Whether anything is open to the LAN: the setting, or a live link made for the LAN. */
  async lanWanted() {
    const { links, settings } = await this.read();
    return { on: Boolean(settings.lan) || links.some(l => l.lan && this.live(l)), port: settings.port };
  }

  async setLan({ on, port }) {
    return this.update(data => {
      if (on !== undefined) data.settings.lan = Boolean(on);
      if (port !== undefined) data.settings.port = port;
      return { ...data.settings };
    });
  }

  describe(l) {
    return { id: l.id, project: l.project, format: l.format ?? null, tier: l.tier ?? "final", quality: l.quality ?? "540p", lan: Boolean(l.lan), label: l.label ?? null,
      createdAt: l.createdAt, expiresAt: l.expiresAt, revokedAt: l.revokedAt ?? null, active: this.live(l) };
  }
}
