import assert from "node:assert/strict";
import test from "node:test";
import { readerCodeMessage } from "../deploy/cloudflare/reader-code-message.mjs";
import { sendReaderCode } from "../deploy/cloudflare/reader-auth-email.mjs";

for (const [purpose, title] of [["verify", "Verify your email"], ["reset", "Reset your password"]]) {
  test(`direct SES sends themed HTML and an equivalent plain-text ${purpose} message`, async () => {
    const code = "012345";
    let outgoing;
    await sendReaderCode({region: "eu-north-1", from: "team@example.test", accessKey: "test", secretKey: "test"},
      "reader@example.test", code, purpose, async (_url, {body}) => {
        outgoing = JSON.parse(body).Content.Simple;
        return Response.json({MessageId: "synthetic"});
      });
    const {subject, preheader, text, html} = readerCodeMessage(code, purpose);
    assert.deepEqual(outgoing, {Subject: {Charset: "UTF-8", Data: subject},
      Body: {Text: {Charset: "UTF-8", Data: text}, Html: {Charset: "UTF-8", Data: html}}});
    assert.doesNotMatch(subject + preheader, /012345/);
    assert.equal(text.split("\n").filter(line => line === code).length, 1);
    assert.equal(html.split(code).length, 2);
    assert.ok(html.includes(`>${code}</span>`));
    for (const alternative of [text, html]) {
      assert.ok(alternative.includes(title));
      assert.match(alternative, /expires 10 minutes after you request it/);
      assert.match(alternative, /ignore this email/);
      assert.doesNotMatch(alternative, /reader@example|https?:\/\/|<script|<img|href=/i);
    }
  });
}

test("the template accepts only six ASCII digits and known account actions", () => {
  for (const code of ["12345", "1234567", "<script>", 123456, "123 456", "０１２３４５"]) {
    assert.throws(() => readerCodeMessage(code, "verify"));
  }
  assert.throws(() => readerCodeMessage("123456", "other"));
});
