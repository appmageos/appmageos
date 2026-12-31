// The AppMageOS store on this computer: the person's store account, publishing what the
// Assistant built for them (and following it through review), and installing, updating, rating
// and reviewing store apps. See services/AppStoreService.js. Outward calls carry risk "outward".
import { AgreedPermissions } from "../creations/AgreedPermissions.js";
import { describePermissions } from "../permissions/AppPermissions.js";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const appId = z.string().min(3).max(120).describe("The app's id, like local.me.WaterTracker");
const submissionId = z.string().min(3).max(120).describe("From create submission list / create publish");

export default class AppStoreRpc extends BaseRpc {
  static ownerApps = ["org.appmage.AppCenter"];

  service() {
    return this.appServer.getService("AppStoreService");
  }

  runStoreTask(operation, { appId, acceptPermissions }) {
    return this.guard(async () => {
      const center = await this.appServer.getService("AppCenterService");
      return center.mutate(operation, "store", appId, { acceptPermissions, waitForResult: true });
    });
  }

  async guard(callback) {
    try {
      return await callback();
    } catch (error) {
      return { ok: false, code: error.code || "STORE_FAILED", error: error.message, ...(error.added ? { added: error.added, asksFor: describePermissions(error.added) } : {}), ...(error.next ? { next: error.next } : {}) };
    }
  }

  // ── account ──
  @rpcMethod({ ownerApps: ["org.appmage.AppCenter", "org.appmage.Settings"], permission: "system-only", risk: "read", everyday: true,
    description: "The person's AppMageOS store account on this computer: signed in or not (signing in happens only in App Center › My creations, never through the Assistant), their publisher name, and whether this computer's publisher key is registered as an upload key.",
    intents: ["am I signed in to the store", "my store account", "is my publisher key registered"],
    schema: z.object({}).optional(),
  })
  async status() {
    return this.guard(async () => (await this.service()).status());
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", agent: false, check: "AppStoreRpc.status",
    description: "Keep a store session made elsewhere (the Online Accounts AppMage sign-in, or a local development portal's CLI), after the store accepts it. Never from the Assistant; the session is kept in the person's keyring.",
    schema: z.object({ token: z.string().min(20).max(8192) }).strict(),
  })
  async useSession(input) {
    return this.guard(async () => (await this.service()).useSession(input));
  }

  @rpcMethod({ permission: "system-only", risk: "outward", agent: false, check: "AppStoreRpc.status",
    description: "App Center's sign-in form: sign in to the person's AppMage Account. The password goes to the store and nowhere else; the session is kept in their keyring.",
    schema: z.object({ email: z.string().email().max(200), password: z.string().min(1).max(500) }).strict(),
  })
  async signIn(input) {
    return this.guard(async () => (await this.service()).signIn(input));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "AppStoreRpc.status",
    description: "Sign this computer out of the person's AppMageOS store account (removes the saved session from their keyring).",
    schema: z.object({}).optional(),
  })
  async signOut() {
    return this.guard(async () => (await this.service()).signOut());
  }

  // ── publishing ──
  @rpcMethod({ permission: "system-only", risk: "outward", check: "AppStoreRpc.publisherKeys",
    description: "Set up publishing on this computer for the signed-in store account: its own publisher key (one per store account, kept in the Wallet, made when missing) is registered with the store as an upload key by signing a one-time challenge. Publish does this by itself. newKey: only when the store said KEY_TAKEN (this account's key here is registered to another publisher): sets that key aside (kept, so installs pinned to it keep working) and makes a new one.",
    intents: ["register my publisher key", "set up publishing to the store", "set up a new publisher key"],
    schema: z.object({ label: z.string().max(60).optional(), newKey: z.boolean().optional() }).strict(),
  })
  async registerKey(input = {}) {
    return this.guard(async () => (await this.service()).registerKey(input));
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The publisher keys on this computer, one per store account that published from here: the account, when it was made, its status (active = registered with that account; new = not registered yet; revoked; elsewhere = the store says another publisher registered it), how many installed apps are pinned to it, and which one signs local builds. Never the private key.",
    intents: ["which publisher keys does this computer have", "my publisher keys", "show my upload keys"],
    schema: z.object({}).optional(),
  })
  async publisherKeys() {
    return this.guard(async () => (await this.service()).listPublisherKeys());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AppStoreRpc.status",
    description: "Set the name the AppMageOS Store shows as the publisher of the signed-in account's apps (2 to 60 characters). Until it is set the store uses the account's name, or \"Publisher\" when the account has none. Returns the store account status.",
    intents: ["change my publisher name", "set my name in the store", "rename me as a publisher"],
    example: { displayName: "Alex Rivera" },
    schema: z.object({ displayName: z.string().trim().min(2).max(60).describe("The publisher name to show on listings") }).strict(),
  })
  async setPublisherName(input) {
    return this.guard(async () => (await this.service()).setPublisherName(input));
  }

  @rpcMethod({ permission: "system-only", asksPerson: "create key revoke <keyId>", risk: "outward", check: "AppStoreRpc.publisherKeys",
    description: "Revoke one of this computer's publisher keys, with the person's approval: at the store when it is the signed-in account's (packages signed with it are no longer accepted there), and here (it never signs a store upload again). The key stays in the Wallet so apps installed from it keep working; the next publish as that account makes a new key. A key of another account needs that account signed in (SIGN_IN_AS_OWNER).",
    intents: ["revoke my publisher key", "revoke this computer's upload key"],
    example: { keyId: "0123456789abcdef0123456789abcdef" },
    schema: z.object({ keyId: z.string().regex(/^[0-9a-f]{32}$/u).describe("From AppStoreRpc.publisherKeys") }).strict(),
  })
  async revokePublisherKey(input) {
    return this.guard(async () => (await this.service()).revokePublisherKey(input));
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "What the person built and where each is in the AppMageOS store, from the store's own records: state (draft, taken = the id is another account's, checking, in-review, approved, changes-requested, rejected, published, pulled, withdrawn), the version, the live version, the problems to fix and the actions that fit; plus the store account. App Center's My creations shows exactly this.",
    intents: ["what's the store status of my creations", "is my app published", "which of my creations are in the store"],
    schema: z.object({}).optional(),
  })
  async creations() {
    return this.guard(async () => (await this.service()).myCreations());
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "What publishing a creation project would send, for the person to review before create publish (nothing is checked, packaged or sent): name, version, description, category (and the store's categories), the permissions it asks for, its screenshots, its compliance score, and blockers that stop it being sent now (not signed in, the id belongs to another account, a version still waiting, no screenshots).",
    intents: ["what would publishing my app send", "can I publish my widget"],
    example: { project: "app-local-me-watertracker" },
    schema: z.object({ project: z.string().min(1).max(1024) }).strict(),
  })
  async prepare(input) {
    return this.guard(async () => (await this.service()).prepare(input));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "AppStoreRpc.prepare",
    description: "Give a creation a new id before publishing, when the store would refuse its id (reserved org.appmage./com.appmage., malformed, or another account's): changes creation.json and, for an app, app.json. AppStoreRpc.prepare suggests one (suggestedId). What is installed under the old id stays as it is.",
    intents: ["change my app's id", "my app id is reserved"],
    example: { project: "app-org-appmage-watertracker", id: "local.me.WaterTracker" },
    schema: z.object({ project: z.string().min(1).max(1024), id: z.string().min(2).max(120).describe("Apps: reverse-DNS with three parts, like local.me.WaterTracker; other kinds: lowercase-with-dashes") }).strict(),
  })
  async changeId(input) {
    return this.guard(async () => (await this.service()).changeId(input));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "AppStoreRpc.prepare",
    description: "Take store listing screenshots of a creation from its own window: an app or web app is opened afresh for it (an open window is closed and opened again, so it shows current data; one opened only for this is closed after) and its window is captured alone, without anything drawn over it; an experience runs full screen; themes, widgets and applets use the run check's pictures. Saved in the project's artifacts/store/ (JPEG, at most 1 MiB, at most 5 per listing); publish sends them. Do this before publishing when the listing has none.",
    intents: ["take screenshots of my app for the store", "add store screenshots", "capture listing screenshots"],
    example: { project: "app-local-me-watertracker", count: 2 },
    schema: z.object({ project: z.string().min(1).max(1024), count: z.number().int().min(1).max(5).optional().describe("How many pictures, each a different view (default: as many as bring the listing to 3, the store's recommendation)") }).strict(),
  })
  async captureScreenshots(input) {
    return this.guard(async () => (await this.service()).captureScreenshots(input));
  }

  @rpcMethod({ paths: { file: "read" }, permission: "system-only", risk: "local-write", check: "AppStoreRpc.prepare",
    description: "Add a PNG or JPEG from the person's home (at most 1 MiB) to a creation's store listing screenshots (at most 5).",
    intents: ["use this picture as a store screenshot"],
    example: { project: "app-local-me-watertracker", file: "~/Pictures/Screenshots/water.png" },
    schema: z.object({ project: z.string().min(1).max(1024), file: z.string().min(1).max(1024) }).strict(),
  })
  async addScreenshot(input) {
    return this.guard(async () => (await this.service()).addScreenshot(input));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "AppStoreRpc.prepare",
    description: "Remove one of a creation's store listing screenshots, by its place in the list (from 1, as create listing shows them).",
    example: { project: "app-local-me-watertracker", index: 1 },
    schema: z.object({ project: z.string().min(1).max(1024), index: z.number().int().min(1).max(5) }).strict(),
  })
  async removeScreenshot(input) {
    return this.guard(async () => (await this.service()).removeScreenshot(input));
  }

  @rpcMethod({ paths: { "screenshots[]": "read" }, permission: "system-only", asksPerson: "create publish <project>", risk: "outward", check: "AppStoreRpc.submissions",
    description: "Publish a creation project to the AppMageOS store, with the person's approval: the same run check and AI review as packaging, a signed .appmage (the next version after the store's latest unless given), a listing with the package's icon and screenshots (the files named, else the run check's, else a capture of the app's window, opened for it if needed; with none it stops with SCREENSHOTS_NEEDED: ask the person for some), then submitted for the store's checks and review. Returns the submission's status, any problems with how to fix each, and the next step. Needs the person signed in (App Center › My creations).",
    intents: ["publish my app to the store", "submit my widget to the app store", "put my app in the store", "resubmit my app"],
    example: { project: "app-local-me-watertracker", description: "Track how much water you drink in a day." },
    schema: z.object({ project: z.string().min(1).max(1024), version: z.string().min(1).max(64).optional(),
      description: z.string().min(1).max(4000).optional().describe("The store listing's description; default: the manifest's or the original request"),
      category: z.string().min(1).max(40).optional(),
      screenshots: z.array(z.string().min(1).max(1024)).min(1).max(5).optional().describe("PNG/JPEG files in the person's home for the listing (1 MiB each); default: the run check's or a capture of the app's window") }).strict(),
  })
  async publish(input) {
    return this.guard(async () => (await this.service()).publish(input));
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The person's store submissions (newest first): app, version, status (checking, in-review, rejected, changes-requested, published, withdrawn), the problems with how to fix each, the reviewer's reason and what to do next.",
    intents: ["did my app get approved", "status of my store submission", "why was my app rejected"],
    schema: z.object({ status: z.string().max(40).optional(), appId: appId.optional(), limit: z.number().int().min(1).max(100).optional() }).strict().optional(),
  })
  async submissions(input = {}) {
    return this.guard(async () => (await this.service()).submissions(input || {}));
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "One store submission in full: its problems, reviewer notes, AI review findings, history and the next step.",
    schema: z.object({ submissionId }).strict(),
  })
  async submission(input) {
    return this.guard(async () => (await this.service()).submission(input));
  }

  @rpcMethod({ permission: "system-only", risk: "outward", check: "AppStoreRpc.creations",
    description: "Update the store listing of one of your live creations without a new version: sends its saved listing screenshots (take them first with captureScreenshots) and, when given, a new description or category. Only the account that published it can.",
    intents: ["add screenshots to my store listing", "update my app's store listing", "change my app's store description"],
    example: { project: "experience-aquarium" },
    schema: z.object({ project: z.string().min(1).max(1024), description: z.string().max(4000).optional(), category: z.string().max(40).optional() }).strict(),
  })
  async updateListing(input) {
    return this.guard(async () => (await this.service()).updateListing(input));
  }

  @rpcMethod({ permission: "system-only", risk: "outward", check: "AppStoreRpc.submissions",
    description: "Withdraw a store submission that is still being checked or reviewed (or waiting on changes).",
    intents: ["withdraw my store submission", "cancel the app submission"],
    schema: z.object({ submissionId }).strict(),
  })
  async withdraw(input) {
    return this.guard(async () => (await this.service()).withdraw(input));
  }

  @rpcMethod({ permission: "system-only", risk: "outward", check: "AppStoreRpc.submissions",
    description: "Appeal a rejected store submission, once, with the person's reason in their words: it goes back to a store reviewer.",
    intents: ["appeal the rejection", "the store rejected my app wrongly"],
    schema: z.object({ submissionId, message: z.string().min(10).max(2000) }).strict(),
  })
  async appeal(input) {
    return this.guard(async () => (await this.service()).appeal(input));
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The person's apps in the store: status (published, pulled), latest version, versions and rating.",
    intents: ["my apps in the store", "how is my app rated"],
    schema: z.object({}).optional(),
  })
  async myApps() {
    return this.guard(async () => (await this.service()).myApps());
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Reviews people wrote of the person's store apps, with any reply they posted.",
    intents: ["reviews of my app", "what do people say about my app"],
    schema: z.object({ appId: appId.optional(), limit: z.number().int().min(1).max(100).optional() }).strict().optional(),
  })
  async myReviews(input = {}) {
    return this.guard(async () => (await this.service()).myReviews(input || {}));
  }

  @rpcMethod({ permission: "system-only", risk: "outward", check: "AppStoreRpc.myReviews",
    description: "Post (or with empty text remove) the person's public reply, as the publisher, to a review of their app. Say what will be posted and get their OK first.",
    intents: ["reply to the review", "answer that review of my app"],
    schema: z.object({ reviewId: z.string().min(3).max(120), text: z.string().max(2000) }).strict(),
  })
  async reply(input) {
    return this.guard(async () => (await this.service()).reply(input));
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The request to fix a rejected store submission (its problems and the reviewer's reason as steps), for working on it.",
    schema: z.object({ submissionId }).strict(),
  })
  async fixRequest(input) {
    return this.guard(async () => (await this.service()).fixRequest(input));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", agent: false, check: "AppStoreRpc.submission",
    description: "App Center's \"Fix with the Assistant\": start a new Assistant conversation that fixes a rejected submission's problems and publishes it again.",
    schema: z.object({ submissionId }).strict(),
  })
  async fixWithAssistant(input) {
    return this.guard(async () => (await this.service()).fixWithAssistant(input));
  }

  // ── installing from the store ──
  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "Search the AppMageOS store (third-party apps, web apps, themes, widgets made by people) by words; each with version, permissions, rating, and whether it is installed here or has an update. The first step of \"install a/the <kind of> app\" and \"install the top-rated <thing>\": search by what it does, pick the best-rated match, then AppStoreRpc.install. Not the person's own projects (those are CreationRpc.deploy).",
    intents: ["find an app in the store", "search the appmage store", "store apps for water tracking", "top rated", "best rated app for", "highest rated app in the store"],
    schema: z.object({ query: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional() }).strict().optional(),
  })
  async search(input = {}) {
    return this.guard(async () => (await this.service()).search(input || {}));
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "A store app's listing: description, screenshots, permissions, versions, rating and the public reviews with the publisher's replies.",
    schema: z.object({ appId }).strict(),
  })
  async details(input) {
    return this.guard(async () => (await this.service()).details(input));
  }

  @rpcMethod({ permission: "system-only", asksPerson: "app store install <appId>", risk: "outward", check: "AppStoreRpc.search",
    description: "Install an app from the AppMageOS store, with the person's approval: downloaded from the store, checked against the app's store key and listed digest, installed read-only and pinned to that store key (records the install so the person can rate it).",
    intents: ["install the app from the store", "get that store app", "install the top rated one"],
    example: { appId: "local.me.WaterTracker" },
    schema: z.object({ appId, acceptPermissions: AgreedPermissions.optional() }).strict(),
  })
  async install(input) {
    return this.runStoreTask("install", input);
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Store apps installed here that have a newer version in the store, with the permissions the new version asks for.",
    intents: ["any store app updates"],
    schema: z.object({}).optional(),
  })
  async updates() {
    return this.guard(async () => (await this.service()).updates());
  }

  @rpcMethod({ permission: "system-only", asksPerson: ({ acceptPermissions }) => Boolean(acceptPermissions?.length), risk: "outward", check: "AppStoreRpc.updates",
    description: "Update a store app, fetching only the chunks of the new image it lacks; it must still be signed by the store key it was installed with. An update that asks for more permissions stops with PERMISSIONS_ADDED (and what was added): ask the person about these, then pass acceptPermissions with that list. When the version then wants anything more, it stops again.",
    intents: ["update the store app", "update my apps from the store"],
    example: { appId: "local.me.WaterTracker" },
    schema: z.object({ appId, acceptPermissions: AgreedPermissions.optional() }).strict(),
  })
  async update(input) {
    return this.runStoreTask("update", input);
  }

  @rpcMethod({ permission: "system-only", risk: "outward", check: "AppStoreRpc.details",
    description: "Rate (1-5 stars) and optionally review a store app the person installed, in their words; one review per app, posting again edits it. Say what will be posted and get their OK first.",
    intents: ["rate the app", "review the app in the store", "give the app five stars"],
    schema: z.object({ appId, rating: z.number().int().min(1).max(5), text: z.string().max(2000).optional() }).strict(),
  })
  async review(input) {
    return this.guard(async () => (await this.service()).review(input));
  }

  @rpcMethod({ permission: "system-only", risk: "outward", check: "AppStoreRpc.details",
    description: "Delete the person's own review of a store app.",
    schema: z.object({ appId }).strict(),
  })
  async deleteReview(input) {
    return this.guard(async () => (await this.service()).deleteReview(input));
  }

  @rpcMethod({ permission: "system-only", risk: "outward", check: "AppStoreRpc.details",
    description: "Report a store app or a review to the store's operators, with the person's reason.",
    intents: ["report this app", "report that review"],
    schema: z.object({ kind: z.enum(["app", "review"]), targetId: z.string().min(3).max(120), reason: z.string().min(5).max(1000) }).strict(),
  })
  async report(input) {
    return this.guard(async () => (await this.service()).report(input));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Check the store's kill list now (it is also checked every few hours): store apps the store pulled are turned off here, their data kept.",
    schema: z.object({}).optional(),
  })
  async checkKillList() {
    return this.guard(async () => (await this.service()).pollKillList());
  }
}
