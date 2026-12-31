// A mailbox on a mail server in this computer, for the requests to the Assistant. No mail leaves the computer.
import { mailbox } from "../helpers/live-mailbox.js";
import { hold } from "./stand-in.mjs";

const box = await mailbox();
const { app, rpc, imap, smtp, accountId } = box;
const outbox = async () => { const all = await rpc("getOutbox"); return Array.isArray(all) ? all : all.outbox || all.items; };
try {
  const mails = [["lunch", "Lunch on Friday", "Ana <ana@people.test>"], ["trip", "Trip to Rome", "Bob <bob@people.test>"], ["bill", "Water bill", "City <city@water.test>"], ["club", "Chess club", "Cy <cy@people.test>"],
    ["old", "Old flyer", "Shop <shop@ads.test>"], ["party", "Birthday party", "Dee <dee@people.test>"], ["parcel", "Your parcel", "Post <post@parcel.test>"]];
  for (const [id, subject, from] of mails) box.arrive(id, subject, { from });
  box.arrive("offer", "Big offer", { from: "Shop <shop@ads.test>", headers: "List-Unsubscribe: <mailto:leave@ads.test?subject=off>" });
  imap.put("INBOX", `Message-ID: <file@example.test>\nFrom: Cy <cy@people.test>\nTo: ${box.me}\nSubject: The plan\nMIME-Version: 1.0\nContent-Type: multipart/mixed; boundary=b1\n\n--b1\nContent-Type: text/plain\n\nSee the file\n--b1\nContent-Type: text/plain; name=plan.txt\nContent-Disposition: attachment; filename=plan.txt\n\nThe plan\n--b1--`);
  imap.put("INBOX", `Message-ID: <pic@example.test>\nFrom: Shop <shop@ads.test>\nTo: ${box.me}\nSubject: Our pictures\nContent-Type: text/html\n\n<p>Look</p><img src="https://127.0.0.1:9/x.png">`);
  await box.sync();
  await box.there("Our pictures");
  await hold({
    trashed: async () => { box.arrive("gone", "Thrown away", { from: "Ana <ana@people.test>" }); await box.sync(); const mail = await box.there("Thrown away"); await rpc("deleteMessage", { messageId: mail.id }); },
    waiting: async () => {
      for (const old of (await outbox()).filter((item) => item.draft.subject === "It did not go")) await rpc("discardOutbox", { id: old.id }); // one is enough to talk about
      smtp.plan = { refuse: "eva@people.test" };
      try { await rpc("sendMail", { accountId, to: ["eva@people.test"], subject: "It did not go", bodyText: "x" }).catch(() => {}); } finally { smtp.plan = {}; }
      await app.until(async () => (await outbox()).some((item) => item.draft.subject === "It did not go"), "It is not in the Outbox");
    },
    draft: () => rpc("saveDraft", { accountId, to: ["ana@people.test"], subject: "Half a letter", bodyText: "Dear Ana" }),
    folder: async () => { if (!(await rpc("getInboxes")).accounts.find((a) => a.accountId === accountId).folders.some((f) => f.name === "Garden")) await rpc("createFolder", { accountId, name: "Garden" }); },
  });
} finally { await app.finish(); }
