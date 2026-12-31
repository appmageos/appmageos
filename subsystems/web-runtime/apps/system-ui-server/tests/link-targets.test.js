import test from "node:test";
import assert from "node:assert/strict";
import { chatFromLink, dialTargetFromLink, linkFromMail, mailFromLink, peerLabel } from "../src/client/core/LinkTargets.js";

test("a mail link gives only what the composer shows", () => {
  assert.deepEqual(mailFromLink("mailto:ada%40example.org"), { to: ["ada@example.org"], cc: [], bcc: [], subject: "", body: "" });
  assert.deepEqual(
    mailFromLink("MAILTO:a@example.org,b+tag@example.org?CC=c@example.org&bcc=d@example.org&subject=1%2B1%20+%202&body=Hi%0D%0Athere"
      + "&attach=/etc/passwd&attachment=file:///home/u/.ssh/id&from=x@example.org&in-reply-to=1&x-any=1"),
    { to: ["a@example.org", "b+tag@example.org"], cc: ["c@example.org"], bcc: ["d@example.org"], subject: "1+1 + 2", body: "Hi\nthere" });
});

test("hostile mail links: no header or direction tricks, no endless lists, nothing that is not an address", () => {
  const mail = mailFromLink("mailto:not-an-address,<img src=x>@example.org,A@example.org,a@example.org?subject=Hi%0D%0ABcc:%20evil@example.org%E2%80%AEtxt&body=%00a%E2%80%AEb&cc=%zz");
  assert.deepEqual(mail, { to: ["A@example.org"], cc: [], bcc: [], subject: "Hi Bcc: evil@example.org txt", body: "ab" });
  const many = mailFromLink(`mailto:${Array.from({ length: 500 }, (_, i) => `u${i}@example.org`).join(",")}?subject=${"s".repeat(9000)}&body=${"b".repeat(90000)}`);
  assert.equal(many.to.length, 50);
  assert.equal(many.subject.length, 500);
  assert.equal(many.body.length, 20000);
  assert.equal(mailFromLink("https://example.org/"), null);
});

test("another mail app gets the cleaned link", () => {
  const link = linkFromMail(mailFromLink("mailto:a@example.org?subject=a%26attach=/etc/passwd&body=x%0Ay&attach=/etc/shadow"));
  assert.equal(link, "mailto:a%40example.org?subject=a%26attach%3D%2Fetc%2Fpasswd&body=x%0D%0Ay");
  assert.equal(linkFromMail(mailFromLink("mailto:")), "mailto:");
});

test("a phone link gives only what can be dialled", () => {
  for (const [link, target] of [
    ["tel:+1-555-0100", "+15550100"], ["tel:%2B15550100", "+15550100"], ["tel:(555) 01.00;ext=12", "5550100"], ["TEL:*100#", "*100#"],
    ["sip:ada@example.org;transport=tcp?Subject=x", "sip:ada@example.org"], ["sips:ada@example.org:5061", "sip:ada@example.org:5061"],
    ["tel:", null], ["tel:javascript:alert(1)", null], ["tel:<img src=x>", null], ["sip:a b@example.org", null], [`tel:${"1".repeat(40)}`, null], ["https://example.org", null]
  ]) assert.equal(dialTargetFromLink(link), target, link);
});

test("a WhatsApp link gives a full number and plain text, and nothing else", () => {
  assert.deepEqual(chatFromLink("whatsapp://send?phone=15550100123&text=Hello%20there+all%0Ayes&media=/etc/passwd"), { phone: "+15550100123", text: "Hello there all\nyes" });
  assert.deepEqual(chatFromLink("WHATSAPP://send/?phone=%2B1%20(555)%20010-0123"), { phone: "+15550100123", text: "" });
  assert.deepEqual(chatFromLink("whatsapp://send?text=a%00b%E2%80%AEc"), { phone: null, text: "abc" });
  assert.deepEqual(chatFromLink("whatsapp:"), { phone: null, text: "" });
  assert.equal(chatFromLink(`whatsapp://send?text=${"x".repeat(9000)}`).text.length, 4000);
  for (const link of ["whatsapp://chat?code=abc", "whatsapp://send?phone=me", "whatsapp://send?phone=123", "tg://resolve?domain=x", "", null]) assert.equal(chatFromLink(link), null, String(link));
});

test("the other side of a call is shown as people write it, without the line's own server", () => {
  assert.equal(peerLabel("sip:+12025550147@pbx.example.test;transport=tls"), "+12025550147");
  assert.equal(peerLabel("sip:1004@pbx.example.test"), "1004");
  assert.equal(peerLabel("sips:ada@example.org;transport=tls"), "ada@example.org");
  assert.equal(peerLabel("tel:+12025550147"), "+12025550147");
  assert.equal(peerLabel("Anna: office"), "Anna: office", "a name stays as it is");
  assert.equal(peerLabel(undefined), "");
});
