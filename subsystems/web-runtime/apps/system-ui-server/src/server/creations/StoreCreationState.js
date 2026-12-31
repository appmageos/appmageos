// (A Publish click on Aquarium seemed to do nothing while the operator panel
// already showed it as ready): one answer to "where is this creation
// in the AppMageOS store?", from the store's own records, for App Center's My creations, the
// Assistant and os-cfg alike. Pure: the caller fetches, this decides.
//
// The store's records (the portal's store API, §3):
//   submission  checking -> rejected | in-review | approved -> published; in-review -> approved |
//               rejected | changes-requested; withdrawn (by the publisher); superseded (a newer
//               submit replaced a changes-requested one)
//   app         active | pulled (the kill switch); its live version is the newest published release
// An app id belongs to the first publisher who claimed it. The public catalog lists every live
// app; an id there that is not among the signed-in person's own apps belongs to another account
// (Aquarium on 2026-12-08: published from the person's earlier account, while the
// computer is now signed in as another one, so My creations had no record of it at all).

/** Every state this returns; App Center has a chip for each (StoreViews.js CREATION_CHIPS). */
export const STORE_STATES = Object.freeze([
  "draft", "taken", "checking", "in-review", "approved", "changes-requested", "rejected", "published", "pulled", "withdrawn",
]);

/** Submission states that are still with the store (nothing to publish until they finish). */
export const WAITING_STATES = Object.freeze(["submitted", "checking", "in-review", "approved"]);
const ATTENTION = new Set(["changes-requested", "rejected"]);
const OPEN = new Set([...WAITING_STATES, ...ATTENTION]);

const time = (value) => {
  const t = Date.parse(value || "");
  return Number.isFinite(t) ? t : 0;
};

/** The person's newest submission for this id (by when it was made). */
export function latestSubmission(appId, submissions = []) {
  return (Array.isArray(submissions) ? submissions : [])
    .filter((s) => s?.appId === appId && s.status !== "superseded")
    .sort((a, b) => time(b.createdAt) - time(a.createdAt))[0] || null;
}

/**
 * The store state of one creation.
 *   creation      { id, project, projectHere, deployedAt?, changedAt? }
 *   submissions   the signed-in person's submissions (StoreRpc.listSubmissions)
 *   myApps        the signed-in person's store apps (StoreRpc.listMyApps)
 *   catalogEntry  the public catalog's entry for this id, or null
 *   signedIn      whether this computer is signed in to the store
 *   storeKnown    false when the person's records could not be read (never guess "taken" then)
 * Returns { state, version, liveVersion, at, submissionId, problems, reason, appeal, pulledReason,
 * review, primary, secondary[] } where actions are ids App Center maps to buttons. `review` is the
 * store's review report of the newest submission (OSPortal store/StoreReviewReport.js), shown by
 * "View review" (Omnix was published and no AI review report was anywhere).
 */
export function storeStateFor({ creation, submissions = [], myApps = [], catalogEntry = null, signedIn = false, storeKnown = true }) {
  const id = creation?.id;
  const mine = (Array.isArray(myApps) ? myApps : []).find((a) => a?.appId === id) || null;
  const latest = latestSubmission(id, submissions);
  const liveVersion = mine?.latest || (!mine && catalogEntry?.latest?.version) || null;
  const pulled = mine?.status === "pulled";
  const takenByOther = Boolean(signedIn && storeKnown && catalogEntry && !mine && !latest);

  let state;
  if (pulled) state = "pulled";
  else if (latest && OPEN.has(latest.status)) state = latest.status === "submitted" ? "checking" : latest.status;
  else if (takenByOther) state = "taken";
  else if (liveVersion) state = "published";
  else if (latest?.status === "withdrawn") state = "withdrawn";
  else state = "draft";

  const canPublish = Boolean(signedIn && creation?.project && creation?.projectHere !== false);
  let primary = null;
  const secondary = [];
  switch (state) {
    case "draft":
    case "withdrawn":
      primary = canPublish ? "publish" : signedIn ? null : "sign-in";
      break;
    case "taken":
      primary = "view-in-store";
      break;
    case "checking":
    case "in-review":
    case "approved":
      primary = "view-status";
      if (state !== "approved") secondary.push("withdraw");
      break;
    case "changes-requested":
    case "rejected":
      primary = "fix-issues";
      secondary.push("fix-with-assistant");
      if (canPublish) secondary.push("publish-again");
      if (state === "rejected" && !latest?.appeal) secondary.push("appeal");
      if (state === "changes-requested") secondary.push("withdraw");
      break;
    case "published":
      primary = "view-in-store";
      if (canPublish) secondary.push("publish-update", "update-listing");
      break;
    case "pulled":
      primary = "view-status";
      if (canPublish) secondary.push("publish-update");
      break;
    default:
      break;
  }
  if (liveVersion && primary !== "view-in-store" && state !== "pulled") secondary.push("view-in-store");
  const review = reviewReport(latest?.review);
  if (review && ["checking", "in-review", "approved", "changes-requested", "rejected", "published", "pulled"].includes(state)) secondary.unshift("view-review");
  if (creation?.project && creation?.projectHere !== false) secondary.push("delete-project");

  const version = ["published", "taken"].includes(state) ? liveVersion : latest?.version || liveVersion || null;
  return {
    state,
    version: version || null,
    liveVersion: liveVersion || null,
    at: latest?.updatedAt || latest?.createdAt || creation?.deployedAt || creation?.changedAt || null,
    submissionId: latest?.submissionId || null,
    problems: ATTENTION.has(state) ? (latest?.problems || []).map(({ code, message, fix, file }) => ({ code, message, fix, ...(file ? { file } : {}) })) : [],
    reason: ATTENTION.has(state) ? latest?.reason || "" : "",
    appeal: Boolean(latest?.appeal),
    pulledReason: pulled ? mine?.pulledReason || "" : "",
    history: (latest?.history || []).slice(-10).map((h) => ({ status: h.status, at: h.at })),
    review: review && secondary.includes("view-review") ? { ...review, version: latest.version } : null,
    primary,
    secondary,
  };
}

const REVIEW_CHECK_IDS = new Set(["security", "privacy", "content", "functionality", "listing"]);
const REVIEW_RESULTS = new Set(["pass", "warning", "fail", "not-checked"]);
const REVIEW_SEVERITIES = new Set(["none", "low", "medium", "high"]);
const REVIEW_VERDICTS = new Set(["passed", "needs-person", "not-accepted", "incomplete"]);
const words = (value, max) => String(value ?? "").slice(0, max);

/** The store's review report, kept to its known fields (it comes over the network). */
export function reviewReport(report) {
  if (!report || typeof report !== "object" || !Array.isArray(report.checks)) return null;
  const checks = report.checks.filter((c) => REVIEW_CHECK_IDS.has(c?.id)).map((c) => ({
    id: c.id, result: REVIEW_RESULTS.has(c.result) ? c.result : "not-checked", severity: REVIEW_SEVERITIES.has(c.severity) ? c.severity : "none", note: words(c.note, 1500),
  }));
  if (!checks.length) return null;
  return {
    verdict: REVIEW_VERDICTS.has(report.verdict) ? report.verdict : "incomplete", summary: words(report.summary, 600), outcome: words(report.outcome, 1500), checks,
    ai: { ran: Boolean(report.ai?.ran), model: report.ai?.model ? words(report.ai.model, 120) : null }, reviewedAt: report.reviewedAt || null,
  };
}

/** Why a creation can't be sent to the store right now (checked before anything is packaged). */
export function publishBlocker({ appId, submissions = [], myApps = [], catalogEntry = null }) {
  if (/^(org|com)\.appmage\./iu.test(String(appId || ""))) {
    return { code: "SYSTEM_ID", message: "Ids starting with org.appmage. or com.appmage. are reserved for AppMageOS.", next: "Give your creation its own id, then publish." };
  }
  const mine = (Array.isArray(myApps) ? myApps : []).some((a) => a?.appId === appId);
  const latest = latestSubmission(appId, submissions);
  if (catalogEntry && !mine && !latest) {
    return { code: "ID_TAKEN", message: `"${appId}" is already in the AppMageOS store under another account.`,
      next: "Sign in with the account that published it to update it, or give your creation a new id." };
  }
  if (latest && WAITING_STATES.includes(latest.status)) {
    return { code: "ALREADY_WAITING", version: latest.version, message: `Version ${latest.version} is still with the store (${latest.status}).`,
      next: "Wait for its review, or withdraw it, before you send another version." };
  }
  return null;
}

/**
 * One entry per creation: the deployed record and the project draft of the same id are the same
 * creation (CreationService.list lists both when a deployed creation's project is also open).
 */
export function mergeCreations(list = []) {
  const byKey = new Map();
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry?.id) continue;
    const key = `${entry.kind}:${entry.id}`;
    const seen = byKey.get(key);
    const installed = entry.installed ?? (Number.isInteger(entry.current) && entry.current >= 0);
    if (!seen) { byKey.set(key, { ...entry, installed }); continue; }
    const preferNew = (!seen.project || seen.projectHere === false) && entry.project && entry.projectHere !== false;
    const base = preferNew ? { ...seen, ...entry } : { ...entry, ...seen };
    base.installed = seen.installed || installed;
    base.name = seen.name || entry.name;
    base.version = seen.version || entry.version;
    base.deployedAt = seen.deployedAt || entry.deployedAt;
    base.changedAt = [seen.changedAt, entry.changedAt].filter(Boolean).sort().at(-1);
    byKey.set(key, base);
  }
  return [...byKey.values()];
}
