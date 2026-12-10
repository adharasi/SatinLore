import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { REGISTRATION_TERMS_VERSION } from "../deploy/cloudflare/public-auth.mjs";
import { accountIdentity } from "../deploy/cloudflare/accounts.mjs";

const origin = "https://app.satinlore.com";
const key = "1a".repeat(32);
const email = "deletion-retry@example.test";
const password = "long synthetic original password";
const newPassword = "long synthetic replacement password";

test("durable deletion waits for revocation, survives lost acknowledgements, and isolates a new signup", {timeout: 30_000}, async t => {
  const compiled = await build({stdin: {resolveDir: fileURLToPath(new URL("../", import.meta.url)), contents: `
    export {default, SatinLoreCommerce, LaunchUsage} from "./deploy/cloudflare/worker.mjs";
    import {PublicReaderAuth as Auth, ReaderAccount as Account} from "./deploy/cloudflare/worker.mjs";
    export class ReaderAccount extends Account {
      async fetch(request) {
        if (new URL(request.url).pathname === "/test/alarm") {
          await this.alarm();
          return Response.json({});
        }
        if (new URL(request.url).pathname === "/test/status") {
          const state = await this.storage.get("state");
          const library = await this.storage.get("cloud-library:v1");
          return Response.json({profile: Boolean(state?.account), stories: library?.entries.length ?? 0,
            scheduled: (await this.storage.getAlarm()) !== null});
        }
        return super.fetch(request);
      }
    }
    export class PublicReaderAuth extends Auth {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/test/mode") {
          await this.storage.put("fixture-mode", await request.text());
          this.sql.exec("DELETE FROM quota WHERE key LIKE 'resend:%'");
          return Response.json({});
        }
        if (path === "/test/replay") {
          const body = await this.storage.get("fixture-last-revocation");
          return super.fetch(new Request("https://reader-auth.internal/revoke", {method: "POST", body}));
        }
        if (path === "/revoke") {
          await this.storage.put("fixture-last-revocation", await request.clone().text());
          const mode = await this.storage.get("fixture-mode");
          if (mode === "before") return Response.json({}, {status: 503});
          const result = await super.fetch(request);
          if (mode === "after" && result.ok) return Response.json({}, {status: 503});
          return result;
        }
        return super.fetch(request);
      }
    }
  `}, bundle: true, write: false, format: "esm", external: ["node:crypto"]});

  let code, deliverReset;
  const resetCode = new Promise(resolve => { deliverReset = resolve; });
  const mf = new Miniflare({
    modules: [{type: "ESModule", path: "deletion-recovery.mjs", contents: compiled.outputFiles[0].text}],
    compatibilityDate: "2026-05-22", compatibilityFlags: ["nodejs_compat"], cf: false, port: 0, inspectorPort: 0,
    bindings: {BETA_PREVIEW_PREFIX: "/beta", LAUNCH_BILLING_ENABLED: "true", LAUNCH_BILLING_POSTBACK_ENABLED: "true",
      LAUNCH_PAYMENT_PROVIDER: "stripe", STRIPE_MODE: "test", STRIPE_SECRET_KEY: "sk_test_123456FixtureBeta",
      STRIPE_WEBHOOK_SECRET: "whsec_123456FixtureBeta", LAUNCH_AI_COST_METERING_ENABLED: "true",
      PRIVATE_APP_ENABLED: "true", PUBLIC_READER_ENABLED: "true", PUBLIC_APP_ORIGIN: origin,
      PUBLIC_READER_OTP_KEY: key, AUTH_SES_REGION: "eu-north-1", AUTH_SES_FROM_EMAIL: "team@example.test",
      AUTH_SES_ACCESS_KEY_ID: "A".repeat(20), AUTH_SES_SECRET_ACCESS_KEY: "B".repeat(40)},
    durableObjects: {LAUNCH_USAGE: {className: "LaunchUsage", useSQLite: true}, COMMERCE: {className: "SatinLoreCommerce", useSQLite: true}, READER_ACCOUNTS: {className: "ReaderAccount", useSQLite: true},
      PUBLIC_READER_AUTH: {className: "PublicReaderAuth", useSQLite: true}},
    serviceBindings: {ASSETS: async () => new Response("<html><head></head></html>")},
    async outboundService(request) {
      assert.equal(request.url, "https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails");
      const mail = await request.json();
      assert.deepEqual(mail.Destination.ToAddresses, [email]);
      code = mail.Content.Simple.Body.Text.Data.match(/^(\d{6})$/mu)[1];
      if (mail.Content.Simple.Subject.Data.includes("password reset")) deliverReset(code);
      return Response.json({MessageId: "fixture"});
    },
  });
  t.after(() => mf.dispose());
  let marker;
  const req = (path, body, cookie) => mf.dispatchFetch(origin + path, {method: body ? "POST" : "GET",
    headers: {Origin: origin, "CF-Connecting-IP": "192.0.2.10", ...(body ? {"Content-Type": "application/json"} : {}),
      ...(body && path.startsWith("/api/account/") ? {"X-SatinLore-Reader-Page": marker} : {}),
      ...(cookie ? {Cookie: cookie} : {})}, ...(body ? {body: JSON.stringify(body)} : {})});
  const authNs = await mf.getDurableObjectNamespace("PUBLIC_READER_AUTH");
  const auth = authNs.get(authNs.idFromName("public-reader-auth:v1"));
  const setMode = mode => auth.fetch("https://reader-auth.internal/test/mode", {method: "POST", body: mode});
  const subject = "email-v1:" + createHmac("sha256", Buffer.from(key, "hex")).update("satinlore:email-identity:v1:" + email).digest("hex");
  const accountNs = await mf.getDurableObjectNamespace("READER_ACCOUNTS");
  const identity = await accountIdentity({issuer: origin, origin}, {subject, authMode: "email"});
  const account = accountNs.get(accountNs.idFromName(identity));
  const inspect = async () => (await account.fetch("https://accounts.internal/test/status")).json();
  const runRetry = () => account.fetch("https://accounts.internal/test/alarm");
  const login = value => req("/api/auth/login", {email, password: value, remember: false});
  const register = async value => {
    const issued = await req("/api/auth/register", {email, password: value, adult: true, acceptedTermsVersion: REGISTRATION_TERMS_VERSION});
    assert.equal(issued.status, 202);
    const {challenge} = await issued.json();
    return req("/api/auth/verify", {challenge, code});
  };
  assert.equal((await register(password)).status, 200);
  const signed = await login(password);
  assert.equal(signed.status, 200);
  const cookie = signed.headers.get("Set-Cookie").split(";")[0];
  marker = (await (await req("/", null, cookie)).text()).match(/name="satinlore-reader-page" content="([^"]+)"/)?.[1];
  assert.ok(marker);
  const profile = await (await req("/api/account", null, cookie)).json();
  const library = await (await req("/api/account/library", null, cookie)).json();
  assert.equal((await req("/api/account/library", {action: "saveStory", expectedOwner: library.owner, expectedRevision: library.revision,
    story: {id: crypto.randomUUID(), title: "Fixture", text: "A synthetic story.", corrections: [0], position: 0, analysisVersion: "fixture"}}, cookie)).status, 200);

  const {plans} = await (await req("/api/billing/plans", null, cookie)).json();
  const pack = plans.find(plan => plan.kind === "one-time");
  assert.equal((await req("/api/billing/quote", {planId: pack.id}, cookie)).status, 200);
  await setMode("normal");
  const forgotten = await req("/api/auth/forgot", {email});
  assert.equal(forgotten.status, 202);
  const {challenge: oldReset} = await forgotten.json();
  const oldResetCode = await resetCode;
  await setMode("before");
  const deletion = await req("/api/account/delete", {confirm: true, expectedRevision: profile.revision}, cookie);
  assert.equal(deletion.status, 503);
  assert.match((await deletion.json()).error, /will retry automatically/i);
  assert.deepEqual(await inspect(), {profile: true, stories: 1, scheduled: true});
  const quote = await req("/api/billing/quote", {planId: pack.id}, cookie);
  assert.equal(quote.status, 409);
  assert.match((await quote.json()).error, /closing/);
  assert.equal((await req("/api/account/library", null, cookie)).status, 503);
  assert.equal((await req("/api/account/library", {action: "savePreferences", expectedOwner: library.owner, expectedRevision: null,
    preferences: {appearance: "dark", width: "wide", fontSize: "small", spacing: "comfortable", follow: "page"}}, cookie)).status, 503,
    "Account writes are locked while deletion is pending.");
  assert.equal((await register(newPassword)).status, 503, "Re-enrollment waits for the earlier deletion.");

  await setMode("after");
  await runRetry();
  assert.deepEqual(await inspect(), {profile: true, stories: 1, scheduled: true}, "A missing acknowledgement cannot erase data early.");
  assert.equal((await req("/api/account", null, cookie)).status, 401);
  assert.equal((await login(password)).status, 401);
  await setMode("normal");
  await runRetry();
  assert.deepEqual(await inspect(), {profile: false, stories: 0, scheduled: false});
  assert.equal((await register(newPassword)).status, 200);
  const next = await login(newPassword);
  assert.equal(next.status, 200);
  const nextCookie = next.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await auth.fetch("https://reader-auth.internal/test/replay")).status, 200);
  assert.equal((await req("/api/auth/reset", {challenge: oldReset, code: oldResetCode, password})).status, 401,
    "An old recovery code cannot replace the new account password.");
  assert.equal((await login(password)).status, 401);
  const again = await req("/api/account/library", null, nextCookie);
  assert.equal(again.status, 200, "An old revocation cannot delete the recreated credential and sessions.");
  const fresh = await again.json();
  assert.notEqual(fresh.owner, library.owner);
  assert.equal(fresh.stories.length, 0);
});
