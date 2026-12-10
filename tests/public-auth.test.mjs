import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { createPrivateAppWorker } from "../deploy/cloudflare/worker.mjs";

import { publicReaderConfiguration, REGISTRATION_TERMS_VERSION } from "../deploy/cloudflare/public-auth.mjs";
import { sendReaderCode } from "../deploy/cloudflare/reader-auth-email.mjs";

const origin = "https://app.satinlore.com";
const beta = "https://beta.satinlore.com";
const sesUrl = "https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails";
const analysisUrl = "https://api.openai.com/v1/responses";
const cues = [{ id: 2, phase: "peak", rhythm: "dynamic", previous: "sustain", next: "recover", movementCount: 2, shape: "accented" }];
const labels = [{ id: 2, label: "accents" }];
const password = "long synthetic original password";
const changedPassword = "long synthetic replacement password";
const root = fileURLToPath(new URL("../", import.meta.url));
const settings = {
  PRIVATE_APP_ENABLED: "true",
  PUBLIC_APP_ORIGIN: origin,
  PUBLIC_READER_ENABLED: "true",
  PUBLIC_READER_OTP_KEY: "1a".repeat(32),
  AUTH_SES_ACCESS_KEY_ID: "A".repeat(20),
  AUTH_SES_SECRET_ACCESS_KEY: "B".repeat(40),
  AUTH_SES_REGION: "eu-north-1",
  AUTH_SES_FROM_EMAIL: "team@example.test",
  AUTH_SES_SESSION_TOKEN: "syntheticsessiontoken01234",
  ACCESS_TEAM_DOMAIN: "synthetic.cloudflareaccess.com",
  ACCESS_AUD: "a".repeat(64),
  FOUNDER_EMAIL: "founder@example.test",
  OPENAI_API_KEY: "sk-proj-synthetic_credential_for_tests",
};
const hash = value => createHash("sha256").update(value).digest("hex");
const sign = (key, value) => createHmac("sha256", key).update(value).digest();

function verifySesSignature(headers, text) {
  const sent = headers.get("authorization");
  const date = headers.get("x-amz-date");
  assert.match(date, /^\d{8}T\d{6}Z$/);
  assert.equal(headers.get("x-amz-security-token"), settings.AUTH_SES_SESSION_TOKEN);
  const names = ["content-type", "host", "x-amz-content-sha256", "x-amz-date", "x-amz-security-token"];
  const headerText = names.map(name => name + ":" + (name === "host" ? new URL(sesUrl).host : headers.get(name)) + "\n").join("");
  const payloadHash = hash(text);
  assert.equal(headers.get("x-amz-content-sha256"), payloadHash);
  const canonical = ["POST", new URL(sesUrl).pathname, "", headerText, names.join(";"), payloadHash].join("\n");
  const shortDate = date.slice(0, 8);
  const scope = shortDate + "/eu-north-1/ses/aws4_request";
  const key = [shortDate, "eu-north-1", "ses", "aws4_request"].reduce(sign, "AWS4" + settings.AUTH_SES_SECRET_ACCESS_KEY);
  const signature = sign(key, ["AWS4-HMAC-SHA256", date, scope, hash(canonical)].join("\n")).toString("hex");
  assert.equal(sent, "AWS4-HMAC-SHA256 Credential=" + settings.AUTH_SES_ACCESS_KEY_ID + "/" + scope +
    ", SignedHeaders=" + names.join(";") + ", Signature=" + signature);
}

test("production mail RPC passes only the code, recipient and purpose and propagates failures once", async () => {
  const delivery = [];
  const service = { async sendCode(...args) {
    delivery.push(args);
    if (args[2] === "reset") throw new Error("unavailable");
  } };
  const namespace = { idFromName() {}, get() {} };
  const env = { ...settings, PUBLIC_READER_AUTH: namespace, READER_ACCOUNTS: namespace, AUTH_MAILER: service };
  assert.equal(publicReaderConfiguration(env).email.service, undefined, "direct SES configuration takes priority");
  delete env.AUTH_SES_SECRET_ACCESS_KEY;
  assert.equal(publicReaderConfiguration(env), null, "incomplete credentials fail closed");
  delete env.AUTH_SES_ACCESS_KEY_ID;
  assert.equal(publicReaderConfiguration({ ...env, BETA_PREVIEW_PREFIX: "/beta" }), null, "beta must use its own sender");
  const config = publicReaderConfiguration(env).email;
  await sendReaderCode(config, "reader@example.test", "123456", "verify");
  await assert.rejects(sendReaderCode(config, "reader@example.test", "654321", "reset"), /unavailable/);
  assert.deepEqual(delivery, [["reader@example.test", "123456", "verify"], ["reader@example.test", "654321", "reset"]]);
});

test("public email is opt-in and missing auth configuration fails closed", async () => {
  const worker = createPrivateAppWorker();
  const request = () => new Request(origin + "/");
  assert.equal((await worker.fetch(request(), { ...settings, PUBLIC_READER_ENABLED: "false" })).status, 403);
  assert.equal((await worker.fetch(request(), settings)).status, 503);
  assert.equal((await worker.fetch(new Request("https://other.example.test/"), settings)).status, 403);
});

test("password registration, verification, login and recovery run on SQLite with signed SES and isolated access", { timeout: 30_000 }, async t => {
  const compiled = await build({ stdin: { resolveDir: root, sourcefile: "public-auth-fixture.mjs", contents: `
    import worker, { PublicReaderAuth as Auth } from "./deploy/cloudflare/worker.mjs";
    import { ensureEmailAccount } from "./deploy/cloudflare/accounts.mjs";
    export { ReaderAccount, PrivateFeedback, SceneAnalysisBudget, LaunchUsage, SatinLoreCommerce } from "./deploy/cloudflare/worker.mjs";
    export class PublicReaderAuth extends Auth {
      async fetch(request) {
        if (new URL(request.url).pathname === '/test/terms') {
          const { subject, challenge, removePending, removeRecord } = await request.json();
          if (removePending) this.sql.exec("DELETE FROM challenge_terms WHERE id = ?", challenge);
          if (removeRecord) this.sql.exec("DELETE FROM registration_terms WHERE subject = ?", subject);
          const record = subject && this.sql.exec("SELECT version, accepted_at FROM registration_terms WHERE subject = ?", subject).toArray()[0];
          const pending = challenge && this.sql.exec("SELECT p.issued, t.version FROM password_challenges p JOIN challenge_terms t ON t.id=p.id WHERE p.id=?", challenge).toArray()[0];
          return Response.json({record: record ?? null, pending: pending ?? null});
        }
        if (new URL(request.url).pathname === '/test/grants') {
          return Response.json(this.sql.exec("SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE revoked_at IS NULL) AS active FROM verified_welcome_grants").one());
        }
        if (new URL(request.url).pathname === '/test/clock') {
          const { challenge, ageLoginWindow } = await request.json();
          if (ageLoginWindow) this.sql.exec("DELETE FROM quota WHERE key LIKE 'login-%'");
          if (challenge) this.sql.exec('UPDATE password_challenges SET expires = ? WHERE id = ?', Date.now() - 1, challenge);
          this.sql.exec("DELETE FROM quota WHERE key LIKE 'resend:%'");
          return Response.json({ ok: true });
        }
        return super.fetch(request);
      }
    }
    export default { async fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/test/legacy') {
        const subject = (await request.json()).subject;
        const config = { issuer: 'https://app.satinlore.com', origin: 'https://app.satinlore.com', audience: 'satinlore-public-email-v1' };
        const ok = await ensureEmailAccount(env, config, { subject, authMode: 'email', expiresAt: Date.now() + 60000 }, Date.now());
        return Response.json({ ok });
      }
      const ASSETS = { fetch: async asset => new Response(asset.url.endsWith("/device-bridge.html") ?
        '<script id="lovense-isolated-bundle">void 0;</script>' : '<html><head></head><body>Reader</body></html>',
        { headers: { "content-type": "text/html", "ETag": "fixture" } }) };
      return worker.fetch(request, { ...env, ASSETS }, ctx);
    } };
  ` }, bundle: true, write: false, format: "esm", external: ["node:crypto"] });
  const outbound = [];
  const mf = new Miniflare({
    modules: [{ type: "ESModule", path: "public-auth-fixture.mjs", contents: compiled.outputFiles[0].text }],
    compatibilityDate: "2026-05-22", compatibilityFlags: ["nodejs_compat"], cf: false, port: 0, inspectorPort: 0,
    bindings: {...settings, LAUNCH_AI_COST_METERING_ENABLED: "true"},
    durableObjects: {
      PUBLIC_READER_AUTH: { className: "PublicReaderAuth", useSQLite: true },
      READER_ACCOUNTS: { className: "ReaderAccount", useSQLite: true },
      LAUNCH_USAGE: {className: "LaunchUsage", useSQLite: true},
      COMMERCE: {className: "SatinLoreCommerce", useSQLite: true},
      PRIVATE_FEEDBACK: { className: "PrivateFeedback", useSQLite: true },
      SCENE_ANALYSIS_BUDGET: { className: "SceneAnalysisBudget", useSQLite: true },
    },
    async outboundService(request) {
      if (request.url === analysisUrl) {
        assert.equal(request.headers.get("Cookie"), null);
        assert.equal(request.headers.get("Authorization"), "Bearer " + settings.OPENAI_API_KEY);
        const body = await request.json();
        assert.equal(body.model, "gpt-6-luna");
        assert.equal(body.store, false);
        assert.deepEqual(JSON.parse(body.input), { cues });
        return Response.json({ status: "completed", output: [{ type: "message", role: "assistant",
          content: [{ type: "output_text", text: JSON.stringify({ labels }) }] }] });
      }
      assert.equal(request.url, sesUrl, "Email must only reach the configured SES endpoint.");
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("Cookie"), null);
      const body = await request.text();
      verifySesSignature(request.headers, body);
      const message = JSON.parse(body);
      assert.equal(message.FromEmailAddress, settings.AUTH_SES_FROM_EMAIL);
      assert.equal(message.Destination.ToAddresses.length, 1);
      const recipient = message.Destination.ToAddresses[0];
      const code = message.Content.Simple.Body.Text.Data.match(/^(\d{6})$/mu)?.[1];
      assert.ok(code, "Email includes a six-digit code.");
      assert.doesNotMatch(body, /synthetic (?:original|replacement) password/);
      outbound.push({ recipient, code, subject: message.Content.Simple.Subject.Data });
      if (recipient === "redirect@example.test") return Response.redirect("https://other.example.test/", 302);
      return Response.json({ MessageId: "synthetic-email" });
    },
  });
  t.after(() => mf.dispose());
  const request = (path, { body, cookie, host = origin, source = origin, headers = {} } = {}) => mf.dispatchFetch(host + path, {
    method: body === undefined ? "GET" : "POST", redirect: "manual",
    headers: {
      ...(body === undefined ? {} : { Origin: source, "Content-Type": "application/json" }),
      ...(cookie ? { Cookie: cookie } : {}),
      "CF-Connecting-IP": "192.0.2.14", ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const auth = (action, body, extra) => request(`/api/auth/${action}`, { body, ...extra });
  const send = (email, value = password, adult = true) => auth("register", { email, password: value, adult, acceptedTermsVersion: REGISTRATION_TERMS_VERSION });
  const verify = (challenge, code) => auth("verify", { challenge, code });
  const login = (email, value = password, remember = false) => auth("login", { email, password: value, remember });
  const reset = (challenge, code, value = changedPassword) => auth("reset", { challenge, code, password: value });
  const terms = async body => {
    const namespace = await mf.getDurableObjectNamespace("PUBLIC_READER_AUTH");
    return (await namespace.get(namespace.idFromName("public-reader-auth:v1")).fetch("https://reader-auth.internal/test/terms",
      {method: "POST", body: JSON.stringify(body)})).json();
  };
  const resetCooldown = async (challenge, ageLoginWindow = false) => {
    const namespace = await mf.getDurableObjectNamespace("PUBLIC_READER_AUTH");
    const stub = namespace.get(namespace.idFromName("public-reader-auth:v1"));
    assert.equal((await stub.fetch("https://reader-auth.internal/test/clock", { method: "POST", body: JSON.stringify({ challenge, ageLoginWindow }) })).ok, true);
  };
  const grantCounts = async () => {
    const namespace = await mf.getDurableObjectNamespace("PUBLIC_READER_AUTH");
    return (await namespace.get(namespace.idFromName("public-reader-auth:v1")).fetch("https://reader-auth.internal/test/grants")).json();
  };
  const awaitMail = async (email, subject) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const message = outbound.findLast(item => item.recipient === email && item.subject.includes(subject));
      if (message) return message;
      await delay(10);
    }
    assert.fail("Expected synthetic email to reach the SES fixture.");
  };

  const page = await request("/");
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("Location"), "/login");
  assert.equal(await page.text(), "");
  for (const path of ["/help", "/help.html", "/support", "/feedback.html", "/signup", "/login"]) {
    assert.equal((await request(path)).status, 200, path);
  }
  assert.equal(page.headers.get("Cache-Control"), "no-store");
  assert.equal(page.headers.get("ETag"), null);
  assert.doesNotMatch(await (await request("/support")).text(), /satinlore-reader-page/);
  const guest = { authenticated: false, expiresAt: null };
  assert.deepEqual(await (await request("/api/access")).json(), guest);
  for (const path of ["/api/account", "/api/account/library", "/api/lovense/status", "/api/scene-analysis", "/api/feedback", "/device-bridge"]) {
    assert.equal((await request(path)).status, 401, path);
  }
  assert.equal((await request("/beta-admin.html")).status, 404);
  assert.equal((await request("/", { host: beta })).status, 403);
  assert.equal((await auth("register", { email: "alpha@example.test", password, adult: true }, { host: beta, source: beta })).status, 403);
  assert.equal((await auth("login", { email: "alpha@example.test", password, remember: true }, { source: beta })).status, 403);
  assert.equal((await auth("forgot", { email: "alpha@example.test" }, { headers: { "Sec-Fetch-Site": "same-site" } })).status, 403);
  assert.equal((await auth("change-password", { currentPassword: password, password: changedPassword })).status, 401);
  assert.equal((await auth("logout-all", {})).status, 401);
  assert.equal((await auth("request", { email: "alpha@example.test" })).status, 410);
  assert.equal((await send("invalid..address@example.test")).status, 400);
  assert.equal((await send("founder@example.test", "short")).status, 400);
  assert.equal((await send("founder@example.test", password, false)).status, 400);
  for (const consent of [{}, {acceptedTermsVersion: false}, {acceptedTermsVersion: "outdated"}]) {
    assert.equal((await auth("register", {email: "founder@example.test", password, adult: true, ...consent})).status, 400);
  }
  assert.equal(outbound.length, 0);

  const usage = async cookie => {
    const response = await request("/api/account/usage", {cookie});
    assert.equal(response.status, 200);
    return response.json();
  };
  const legacySubject = "email-v1:" + sign(Buffer.from(settings.PUBLIC_READER_OTP_KEY, "hex"),
    "satinlore:email-identity:v1:founder@example.test").toString("hex");
  assert.deepEqual(await (await request("/test/legacy", { body: { subject: legacySubject } })).json(), { ok: true });
  const issued = await send(" FOUNDER@EXAMPLE.TEST ");
  assert.equal(issued.status, 202, issued.status === 202 ? "" : await issued.text());
  const { challenge, expiresIn, resendAfter } = await issued.json();
  const initialTerms = await terms({subject: legacySubject, challenge});
  assert.equal(initialTerms.record, null);
  assert.equal(initialTerms.pending.version, REGISTRATION_TERMS_VERSION);
  assert.match(challenge, /^[a-f0-9]{64}$/);
  assert.equal(expiresIn, 600);
  assert.equal(resendAfter, 60);
  assert.equal(issued.headers.get("Set-Cookie"), null);
  assert.equal(outbound[0].recipient, "founder@example.test");
  const code = outbound[0].code;
  assert.match(outbound[0].subject, /verification code/);
  const absent = await login("absent@example.test");
  assert.equal(absent.status, 401);
  const absentError = await absent.json();
  const unverified = await login("founder@example.test");
  assert.equal(unverified.status, 401);
  assert.deepEqual(absentError, await unverified.json());
  const wrong = code === "000000" ? "111111" : "000000";
  assert.equal((await verify(challenge, wrong)).status, 401);
  const limited = await send("founder@example.test");
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get("Retry-After"), /^\d+$/);
  assert.equal(outbound.length, 1);
  assert.equal((await auth("resend", { challenge, email: "not-this-account@example.test" })).status, 401);
  const verified = await Promise.all([verify(challenge, code), verify(challenge, code)]);
  assert.deepEqual(verified.map(result => result.status).sort(), [200, 401]);
  const confirmation = verified.find(result => result.ok);
  assert.deepEqual(await confirmation.json(), { verified: true });
  const acceptedTerms = {version: REGISTRATION_TERMS_VERSION, accepted_at: initialTerms.pending.issued};
  assert.ok(Number.isSafeInteger(acceptedTerms.accepted_at));
  assert.deepEqual(await terms({subject: legacySubject, challenge}), {record: acceptedTerms, pending: null});
  assert.equal(confirmation.headers.get("Set-Cookie"), null);
  assert.deepEqual(await (await request("/api/access")).json(), guest);
  const accepted = await login("founder@example.test", password, true);
  assert.equal(accepted.status, 200, accepted.status === 200 ? "" : await accepted.text());
  const session = await accepted.json();
  assert.ok(session.authenticated);
  assert.ok(session.expiresAt > Date.now());
  const sessionHeader = accepted.headers.get("Set-Cookie");
  assert.match(sessionHeader, /^__Host-satinlore-reader=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  assert.doesNotMatch(sessionHeader, /Domain=/i);
  const cookie = sessionHeader.split(";")[0];
  const reader = await request("/", {cookie});
  assert.equal(reader.status, 200);
  assert.equal(reader.headers.get("Cache-Control"), "no-store");
  const shell = await reader.text();
  assert.match(shell, /data-reader-locked="checking"/);
  assert.match(shell, /satinlore-public-auth/);
  const pageCheck = shell.match(/name="satinlore-reader-page" content="([^"]+)"/)?.[1];
  assert.ok(pageCheck);
  assert.equal((await request("/api/access", {cookie, headers: {"X-SatinLore-Reader-Page": pageCheck}})).status, 200);
  assert.equal((await request("/api/access", {cookie, headers: {"X-SatinLore-Reader-Page": pageCheck + "x"}})).status, 409);
  const account = await (await request("/api/account", { cookie })).json();
  assert.equal(account.registered, true);
  assert.equal(account.revision, 1, "Password enrollment preserves the previously created reader account.");
  assert.equal(account.presets.length, 0);
  assert.equal((await usage(cookie)).credits.trial, 0, "A previously stored passwordless reader earns no new signup grant.");
  const pageHeaders = {"X-SatinLore-Reader-Page": pageCheck};
  const support = await request("/support", {cookie});
  assert.equal(support.headers.get("Cache-Control"), "no-store");
  const supportPage = (await support.text()).match(/name="satinlore-reader-page" content="([^"]+)"/)?.[1];
  assert.ok(supportPage);
  assert.notEqual(supportPage, pageCheck);
  const supportHeaders = {"X-SatinLore-Reader-Page": supportPage};
  const note = {idempotencyKey: crypto.randomUUID(), category: "idea", message: "A synthetic navigation note.", rating: null};
  const feedbackActions = [["/api/feedback"], ["/api/my-data"], ["/api/feedback", note], ["/api/my-data/delete", {confirm: true}]];
  for (const [path, body] of feedbackActions) {
    assert.equal((await request(path, {cookie, body})).status, 403);
    assert.equal((await request(path, {cookie, body, headers: {...supportHeaders, "Sec-Fetch-Site": "cross-site"}})).status, 403);
  }
  assert.equal((await request("/api/feedback", {cookie, headers: supportHeaders, body: note})).status, 201);
  const history = await (await request("/api/feedback", {cookie, headers: pageHeaders})).json();
  assert.equal(history.feedback[0].message, note.message);
  const notes = await request("/api/my-data", {cookie, headers: supportHeaders});
  assert.equal(notes.headers.get("Cache-Control"), "no-store");
  assert.deepEqual((await notes.json()).feedback, history.feedback);
  assert.equal((await request("/api/my-data/delete", {cookie, headers: supportHeaders, body: {confirm: true}})).status, 200);
  assert.deepEqual((await (await request("/api/feedback", {cookie, headers: supportHeaders})).json()).feedback, []);
  const saved = await request("/api/presets", { cookie, headers: pageHeaders, body: {
    expectedRevision: account.revision, preset: {
      id: crypto.randomUUID(), name: "Synthetic setting", toy: "flexer", scope: "account", storyId: null, mode: "story",
      channels: { vibrate: { minimum: 0, background: 1, preferred: 3, maximum: 5, recovery: 0, gain: 1, rhythm: "steady" } },
    },
  } });
  assert.equal(saved.status, 200);
  const savedAccount = await saved.json();
  assert.equal(savedAccount.presets.length, 1);
  const library = await (await request("/api/account/library", { cookie })).json();
  assert.deepEqual(library.stories, []);
  const story = { id: crypto.randomUUID(), title: "Synthetic story", text: "The two characters walked into the library.",
    corrections: [0], position: 0, analysisVersion: "fixture" };
  const savedStory = await request("/api/account/library", { cookie, headers: pageHeaders, body: {
    action: "saveStory", expectedOwner: library.owner, expectedRevision: library.revision, story,
  } });
  assert.equal(savedStory.status, 200, savedStory.status === 200 ? "" : await savedStory.text());
  const exportPath = "/api/account/data";
  const exportHeaders = {"X-SatinLore-Reader-Page": pageCheck, "Sec-Fetch-Site": "same-origin"};
  assert.equal((await request(exportPath)).status, 401);
  assert.equal((await request(exportPath, {cookie})).status, 403);
  for (const source of ["same-site", "cross-site", "none"]) {
    assert.equal((await request(exportPath, {cookie, headers: {...exportHeaders, "Sec-Fetch-Site": source}})).status, 403);
  }
  assert.equal((await request(exportPath, {cookie, headers: {"X-SatinLore-Reader-Page": pageCheck + "x"}})).status, 409);
  const download = await request(exportPath, {cookie, headers: exportHeaders});
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("Cache-Control"), "no-store");
  const archive = await download.json();
  assert.equal(archive.account.id, account.account.id);
  assert.equal(archive.library.stories[0].text, story.text);
  assert.equal(archive.presets.length, 1);
  assert.deepEqual(await (await request("/api/scene-analysis", { cookie })).json(), { available: false });
  const analysis = await request("/api/scene-analysis", { cookie, body: { cues } });
  assert.equal(analysis.status, 429, "Signing in cannot fund an existing account.");
  assert.deepEqual(await (await request("/api/access", { cookie })).json(), session);
  assert.deepEqual(await (await request("/api/access", { cookie: cookie + "; " + cookie })).json(), guest);
  assert.equal((await request("/device-bridge", { cookie })).status, 200);
  assert.equal((await request("/feedback-admin", { cookie })).status, 403);
  assert.equal((await request("/feedback-admin", { cookie, host: beta })).status, 403);
  assert.equal((await request("/alpha/api/access", { cookie })).status, 401);

  await resetCooldown();
  const duplicate = await (await send("founder@example.test", changedPassword)).json();
  assert.equal(duplicate.existingAccount, undefined, "No account hint before inbox verification.");
  const repeated = await verify(duplicate.challenge, outbound.at(-1).code);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.headers.get("Set-Cookie"), null);
  assert.deepEqual(await repeated.json(), {verified: true, existingAccount: true});
  assert.deepEqual((await terms({subject: legacySubject})).record, acceptedTerms);
  assert.equal((await login("founder@example.test", changedPassword)).status, 401, "Signup cannot replace an existing password.");
  const otherLogin = await login("founder@example.test");
  const otherHeader = otherLogin.headers.get("Set-Cookie");
  assert.match(otherHeader, /^__Host-satinlore-reader=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  assert.ok((await otherLogin.json()).expiresAt <= Date.now() + 12 * 60 * 60 * 1000);
  const otherCookie = otherHeader.split(";")[0];

  await resetCooldown();
  const recovery = await auth("forgot", { email: "founder@example.test" });
  const unknownRecovery = await auth("forgot", { email: "absent@example.test" });
  assert.equal(recovery.status, 202);
  assert.equal(unknownRecovery.status, 202);
  const recover = await recovery.json();
  const unknown = await unknownRecovery.json();
  assert.deepEqual({ ...recover, challenge: "" }, { ...unknown, challenge: "" });
  const recoveryCode = (await awaitMail("founder@example.test", "password reset")).code;
  assert.equal(outbound.some(item => item.recipient === "absent@example.test"), false);
  assert.equal((await verify(recover.challenge, recoveryCode)).status, 401, "Verification cannot consume a reset code.");
  assert.equal((await reset(unknown.challenge, recoveryCode)).status, 401);
  const replaced = await reset(recover.challenge, recoveryCode);
  assert.deepEqual(await replaced.json(), { reset: true });
  assert.match(replaced.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal((await reset(recover.challenge, recoveryCode)).status, 401);
  for (const oldCookie of [cookie, otherCookie]) assert.deepEqual(await (await request("/api/access", { cookie: oldCookie })).json(), guest);
  assert.equal((await login("founder@example.test")).status, 401);
  const afterReset = await login("founder@example.test", changedPassword);
  assert.equal(afterReset.status, 200);
  const resetCookie = afterReset.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await (await request("/api/account", { cookie: resetCookie })).json()).presets.length, 1);
  const restored = await (await request("/api/account/library", { cookie: resetCookie })).json();
  assert.equal(restored.owner, library.owner);
  assert.equal(restored.stories[0]?.text, story.text);
  const second = await (await send("second@example.test")).json();
  const secondCode = outbound.at(-1).code;
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await verify(second.challenge, secondCode === "000000" ? "111111" : "000000")).status, 401);
  }
  assert.equal((await verify(second.challenge, secondCode)).status, 401, "Five guesses exhaust the challenge.");

  const third = await (await send("third@example.test")).json();
  const thirdSubject = "email-v1:" + sign(Buffer.from(settings.PUBLIC_READER_OTP_KEY, "hex"), "satinlore:email-identity:v1:third@example.test").toString("hex");
  const thirdTerms = (await terms({challenge: third.challenge})).pending;
  const thirdFirstCode = outbound.at(-1).code;
  await resetCooldown();
  const reissued = await auth("resend", { challenge: third.challenge, email: "third@example.test" });
  assert.equal(reissued.status, 202);
  const replacement = await reissued.json();
  assert.deepEqual((await terms({challenge: replacement.challenge})).pending, thirdTerms);
  assert.notEqual(third.challenge, replacement.challenge);
  assert.equal((await verify(third.challenge, thirdFirstCode)).status, 401);
  assert.deepEqual(await grantCounts(), {total: 0, active: 0}, "Abandoned challenges and pre-existing profiles have no award.");
  const newCode = outbound.at(-1).code;
  const firstConfirmations = await Promise.all([verify(replacement.challenge, newCode), verify(replacement.challenge, newCode)]);
  assert.deepEqual(firstConfirmations.map(result => result.status).sort(), [200, 401]);
  assert.deepEqual(await grantCounts(), {total: 1, active: 1});
  assert.deepEqual((await terms({subject: thirdSubject})).record, {version: REGISTRATION_TERMS_VERSION, accepted_at: thirdTerms.issued});
  await terms({subject: thirdSubject, removeRecord: true}); // Simulate a password account created before versioned acceptance.
  const thirdSession = await login("third@example.test");
  assert.equal(thirdSession.status, 200);
  assert.equal((await terms({subject: thirdSubject})).record, null);
  const thirdCookie = thirdSession.headers.get("Set-Cookie").split(";")[0];
  const fresh = await usage(thirdCookie);
  assert.equal(fresh.credits.trial, 1_000_000_000);
  assert.equal(fresh.credits.remaining, 1_000_000_000);
  assert.equal(fresh.available, false, "Credits stay visible while the aggregate cost cap is unset.");
  const secondBrowser = await login("third@example.test", password, true);
  assert.equal(secondBrowser.status, 200);
  const secondBrowserCookie = secondBrowser.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await request("/api/auth/logout", { body: {}, cookie: thirdCookie, source: beta })).status, 403);
  const loggedOut = await request("/api/auth/logout", { body: {}, cookie: thirdCookie });
  assert.deepEqual(await loggedOut.json(), guest);
  assert.match(loggedOut.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.deepEqual(await (await request("/api/access", { cookie: thirdCookie })).json(), guest);
  assert.equal((await (await request("/api/access", { cookie: secondBrowserCookie })).json()).authenticated, true);

  const change = (currentPassword, next = changedPassword, cookie = secondBrowserCookie, extra) =>
    auth("change-password", { currentPassword, password: next }, { cookie, ...extra });
  assert.equal((await change(password, changedPassword, thirdCookie)).status, 401);
  assert.equal((await change(password, changedPassword, secondBrowserCookie, { source: beta })).status, 403);
  assert.equal((await change(password, password)).status, 400);
  assert.equal((await change(password, "short")).status, 400);
  assert.equal((await change("long synthetic incorrect password")).status, 401);
  assert.equal((await (await request("/api/access", { cookie: secondBrowserCookie })).json()).authenticated, true);
  await resetCooldown();
  const pendingReset = await auth("forgot", { email: "third@example.test" });
  assert.equal(pendingReset.status, 202);
  const { challenge: pendingResetChallenge } = await pendingReset.json();
  const pendingResetCode = (await awaitMail("third@example.test", "password reset")).code;
  const replacements = await Promise.all([change(password), change(password)]);
  assert.deepEqual(replacements.map(result => result.status).sort(), [200, 401]);
  const changed = replacements.find(result => result.ok);
  assert.deepEqual(await changed.json(), { changed: true });
  assert.match(changed.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.deepEqual(await (await request("/api/access", { cookie: secondBrowserCookie })).json(), guest);
  assert.equal((await reset(pendingResetChallenge, pendingResetCode, password)).status, 401);
  assert.equal((await login("third@example.test", password)).status, 401);
  const devices = await Promise.all([login("third@example.test", changedPassword), login("third@example.test", changedPassword, true)]);
  assert.deepEqual(devices.map(device => device.status), [200, 200]);
  const cookies = devices.map(device => device.headers.get("Set-Cookie").split(";")[0]);
  const anotherClient = { headers: { "CF-Connecting-IP": "192.0.2.15" } };
  // The concurrent request may observe the revocation before or after spending an attempt.
  let changesLimited = await change(password, changedPassword, cookies[0], anotherClient);
  if (changesLimited.status === 401) changesLimited = await change(password, changedPassword, cookies[0], anotherClient);
  assert.equal(changesLimited.status, 429, "Changing IPs does not bypass the shared account password-attempt limit.");
  assert.match(changesLimited.headers.get("Retry-After"), /^\d+$/);
  assert.equal((await auth("logout-all", { subject: legacySubject }, { cookie: cookies[0] })).status, 400);
  assert.equal((await auth("logout-all", {}, { cookie: cookies[0], source: beta })).status, 403);
  const loggedOutAll = await auth("logout-all", {}, { cookie: cookies[0] });
  assert.deepEqual(await loggedOutAll.json(), guest);
  assert.match(loggedOutAll.headers.get("Set-Cookie"), /Max-Age=0/);
  for (const revokedCookie of cookies) assert.deepEqual(await (await request("/api/access", { cookie: revokedCookie })).json(), guest);
  assert.equal((await auth("logout-all", {}, { cookie: cookies[0] })).status, 401);
  assert.equal((await (await request("/api/access", { cookie: resetCookie })).json()).authenticated, true);

  const response = await request("/api/account/delete", { headers: pageHeaders, body: { confirm: true, expectedRevision: savedAccount.revision }, cookie: resetCookie });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).registered, false);
  assert.match(response.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.deepEqual(await (await request("/api/access", { cookie: resetCookie })).json(), guest);
  assert.equal((await request("/api/account", { cookie: resetCookie })).status, 401);
  assert.equal((await login("founder@example.test", changedPassword)).status, 401, "Deletion removes the password credential.");
  assert.equal((await terms({subject: legacySubject})).record, null);

  const expired = await (await send("expired@example.test")).json();
  await terms({challenge: expired.challenge, removePending: true});
  const expiredCode = outbound.at(-1).code;
  assert.equal((await verify(expired.challenge, expiredCode)).status, 409, "A registration started before consent was introduced must restart.");
  assert.equal((await auth("resend", {email: "expired@example.test", challenge: expired.challenge})).status, 409);
  await resetCooldown(expired.challenge);
  assert.equal((await verify(expired.challenge, outbound.at(-1).code)).status, 401);
  for (let attempt = 0; attempt < 8; attempt++) assert.equal((await login("limited@example.test")).status, 401);
  assert.equal((await login("limited@example.test")).status, 429);

  const failed = await send("redirect@example.test");
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: "Email sign-in is temporarily unavailable. Try again shortly." });
  assert.equal(outbound.length, 9);

  await resetCooldown(null, true);
  const returning = await login("third@example.test", changedPassword);
  assert.equal(returning.status, 200);
  const returningCookie = returning.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await usage(returningCookie)).credits.remaining, 1_000_000_000);
  const revision = (await (await request("/api/account", {cookie: returningCookie})).json()).revision;
  // The original tab still has the first reader's marker. A matching revision
  // must never let its pending changes apply to the newly signed-in reader.
  const removal = {confirm: true, expectedRevision: revision};
  assert.equal(revision, account.revision);
  for (const [path, body] of [
    ["/api/account/delete", removal], ["/api/account", {action: "create"}],
    ["/api/presets", {preset: savedAccount.presets[0], expectedRevision: revision}],
    ["/api/presets/delete", {id: savedAccount.presets[0].id, expectedRevision: revision}],
    ["/api/account/library", {action: "saveStory", story, expectedOwner: library.owner, expectedRevision: 0}],
  ]) {
    assert.equal((await request(path, {cookie: returningCookie, body})).status, 403);
    const stale = await request(path, {cookie: returningCookie, headers: pageHeaders, body});
    assert.equal(stale.status, 409);
    assert.equal(stale.headers.get("Set-Cookie"), null);
    assert.match((await stale.json()).error, /different account/i);
  }
  for (const path of ["/api/account", "/api/account/library", "/api/account/data"]) {
    assert.equal((await request(path, {cookie: returningCookie, headers: pageHeaders})).status, 409);
  }
  for (const [path, body] of feedbackActions) {
    assert.equal((await request(path, {cookie: returningCookie, body, headers: supportHeaders})).status, 409);
  }
  const currentPage = await (await request("/", {cookie: returningCookie})).text();
  const currentMarker = currentPage.match(/name="satinlore-reader-page" content="([^"]+)"/)?.[1];
  assert.ok(currentMarker);
  assert.equal((await request("/api/account/delete", {cookie: returningCookie, headers: {"X-SatinLore-Reader-Page": currentMarker}, body: removal})).status, 200);
  await resetCooldown();
  const again = await (await send("third@example.test")).json();
  const againCode = outbound.at(-1).code;
  const confirmations = await Promise.all([verify(again.challenge, againCode), verify(again.challenge, againCode)]);
  assert.deepEqual(confirmations.map(result => result.status).sort(), [200, 401]);
  const newLogin = await login("third@example.test");
  assert.equal(newLogin.status, 200);
  const newCookie = newLogin.headers.get("Set-Cookie").split(";")[0];
  assert.deepEqual(await grantCounts(), {total: 1, active: 0});
  assert.equal((await usage(newCookie)).credits.remaining, 0, "A second registration cannot reclaim unused welcome credits.");
});
