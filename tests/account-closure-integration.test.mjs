import { REGISTRATION_TERMS_VERSION } from "../deploy/cloudflare/public-auth.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { launchCommerceNamespace } from "../deploy/cloudflare/commerce.mjs";

const origin = "https://app.satinlore.com";
const email = "closure-reader@example.test";
const password = "long synthetic reader password";
// The fixture models the production namespace. Miniflare intercepts every outbound request.
const stripeMode = { LAUNCH_PAYMENT_PROVIDER: "stripe", STRIPE_MODE: "live" };

async function readJson(result, status = 200) {
  const response = await result;
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

test("deleting a paid account confirms cancellation, preserves billing history and isolates re-enrollment", { timeout: 30_000 }, async t => {
  const compiled = await build({ stdin: {
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
    contents: `
      export { ReaderAccount, SatinLoreCommerce, LaunchUsage, SceneAnalysisBudget } from "./deploy/cloudflare/worker.mjs";
      import worker, { PublicReaderAuth as Auth } from "./deploy/cloudflare/worker.mjs";
      export default {
        fetch(request, env, ctx) {
          const paused = request.headers.get("X-Fixture-Sales");
          if (paused) env = { ...env, LAUNCH_BILLING_ENABLED: "false", LAUNCH_BILLING_POSTBACK_ENABLED: "false" };
          if (paused === "unconfigured") {
            delete env.STRIPE_MODE;
            delete env.STRIPE_SECRET_KEY;
            delete env.STRIPE_WEBHOOK_SECRET;
          }
          if (paused === "rolled-back") {
            env.STRIPE_MODE = "test";
            env.STRIPE_SECRET_KEY = "sk_test_123456FixtureOnly";
          }
          return worker.fetch(request, env, ctx);
        }
      };
      export class PublicReaderAuth extends Auth {
        async fetch(request) {
          if (new URL(request.url).pathname === "/test/age-signup-cooldown") {
            this.sql.exec("DELETE FROM quota WHERE key LIKE 'resend:%'");
            return new Response(null, { status: 204 });
          }
          return super.fetch(request);
        }
      }
    `,
  }, bundle: true, write: false, format: "esm", external: ["node:crypto"] });

  let code, order, outboundError;
  let matchesOrder = false;
  let cancellationFails = true;
  let subscriptionStatus = "active";
  const subscriptionCalls = [];
  const subscriptionId = "sub_ClosureTest";
  async function providers(request) {
    if (request.url === "https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails" && request.method === "POST") {
      const message = await request.json();
      assert.deepEqual(message.Destination.ToAddresses, [email]);
      code = message.Content.Simple.Body.Text.Data.match(/^(\d{6})$/mu)[1];
      return Response.json({ MessageId: "fixture" });
    }
    assert.equal(request.headers.get("Authorization"), "Bearer sk_live_123456FixtureOnly");
    if (request.url === "https://api.stripe.com/v1/checkout/sessions" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      order = form.get("client_reference_id");
      assert.equal(form.get("subscription_data[metadata][satinlore_checkout]"), order);
      return Response.json({ object: "checkout.session", id: "cs_live_MonthlyClosure", mode: "subscription",
        client_reference_id: order, amount_total: 999, currency: "usd", livemode: true,
        url: "https://checkout.stripe.com/c/pay/cs_live_MonthlyClosure" });
    }
    assert.equal(request.url, "https://api.stripe.com/v1/subscriptions/" + subscriptionId);
    subscriptionCalls.push(request.method);
    if (request.method === "DELETE") {
      assert.deepEqual(Object.fromEntries(new URLSearchParams(await request.text())), { invoice_now: "false", prorate: "false" });
      if (cancellationFails) return Response.json({ error: { type: "api_error" } }, { status: 503 });
      subscriptionStatus = "canceled";
    } else {
      assert.equal(request.method, "GET");
    }
    return Response.json({ object: "subscription", id: subscriptionId, status: subscriptionStatus, livemode: true,
      cancel_at_period_end: false, canceled_at: subscriptionStatus === "canceled" ? Math.floor(Date.now() / 1000) : null,
      customer: "cus_ClosureTest", metadata: { satinlore_reader: "v1", satinlore_checkout: matchesOrder ? order : "unrelated-checkout" } });
  }
  const mf = new Miniflare({
    modules: [{ type: "ESModule", path: "account-closure-worker.mjs", contents: compiled.outputFiles[0].text }],
    compatibilityDate: "2026-05-22", compatibilityFlags: ["nodejs_compat"], cf: false, port: 0, inspectorPort: 0,
    bindings: { ...stripeMode, OPENAI_API_KEY: "sk-proj-synthetic_credential_for_tests", PRIVATE_APP_ENABLED: "true", PUBLIC_APP_ORIGIN: origin,
      PUBLIC_READER_ENABLED: "true", PUBLIC_READER_OTP_KEY: "1a".repeat(32), AUTH_SES_ACCESS_KEY_ID: "A".repeat(20),
      AUTH_SES_SECRET_ACCESS_KEY: "B".repeat(40), AUTH_SES_REGION: "eu-north-1", AUTH_SES_FROM_EMAIL: "team@example.test",
      LAUNCH_BILLING_ENABLED: "true", LAUNCH_BILLING_POSTBACK_ENABLED: "true", LAUNCH_AI_COST_METERING_ENABLED: "true",
      LAUNCH_AI_APP_MONTHLY_CAP_NANO_USD: "2000000000", STRIPE_SECRET_KEY: "sk_live_123456FixtureOnly", STRIPE_WEBHOOK_SECRET: "whsec_123456FixtureOnly" },
    durableObjects: {
      PUBLIC_READER_AUTH: { className: "PublicReaderAuth", useSQLite: true },
      READER_ACCOUNTS: { className: "ReaderAccount", useSQLite: true },
      LAUNCH_USAGE: { className: "LaunchUsage", useSQLite: true },
      SCENE_ANALYSIS_BUDGET: { className: "SceneAnalysisBudget", useSQLite: true },
      COMMERCE: { className: "SatinLoreCommerce", useSQLite: true },
    },
    serviceBindings: { ASSETS: async () => new Response("<html><head></head></html>") },
    async outboundService(request) {
      try { return await providers(request); } catch (error) { outboundError = error; return new Response(null, { status: 500 }); }
    },
  });
  t.after(() => mf.dispose());

  let cookie, readerPage;
  async function api(path, body, headers = {}) {
    const response = await mf.dispatchFetch(origin + "/api/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body && path.startsWith("account/") ? { "X-SatinLore-Reader-Page": readerPage } : {}),
        ...(cookie ? { Cookie: cookie } : {}), "CF-Connecting-IP": "192.0.2.14",
        ...(body === undefined ? {} : { Origin: origin, "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.ifError(outboundError);
    return response;
  }
  async function enroll() {
    const { challenge } = await readJson(api("auth/register", { email, password, adult: true, acceptedTermsVersion: REGISTRATION_TERMS_VERSION }), 202);
    assert.match(code, /^\d{6}$/);
    await readJson(api("auth/verify", { challenge, code }));
    const login = await api("auth/login", { email, password, remember: false });
    await readJson(login);
    cookie = login.headers.get("Set-Cookie").split(";")[0];
    const shell = await mf.dispatchFetch(origin + "/", { headers: { Cookie: cookie, "CF-Connecting-IP": "192.0.2.14" } });
    readerPage = (await shell.text()).match(/name="satinlore-reader-page" content="([^"]+)"/)?.[1];
    assert.ok(readerPage);
  }

  await enroll();
  const oldPage = { "X-SatinLore-Reader-Page": readerPage };
  const library = await readJson(api("account/library"));
  const story = { id: randomUUID(), title: "Library fixture", text: "The two characters walked into the library.",
    corrections: [0], position: 0, analysisVersion: "fixture" };
  await readJson(api("account/library", { action: "saveStory", expectedOwner: library.owner, expectedRevision: library.revision, story }));
  const { plans } = await readJson(api("billing/plans"));
  const monthly = plans.find(plan => plan.kind === "monthly");
  const { checkout } = await readJson(api("billing/checkout", { planId: monthly.id, idempotencyKey: randomUUID(),
    expectedAmountMinor: monthly.amountMinor, expectedCurrency: monthly.currency, expectedCredits: monthly.credits,
    expectedKind: monthly.kind, expectedRebillAmountMinor: monthly.rebillAmountMinor }, oldPage));
  assert.equal(checkout.id, order);

  // Settle the fixture invoice through the same ledger command used by the verified Stripe webhook.
  const commerce = launchCommerceNamespace({ ...stripeMode, COMMERCE: await mf.getDurableObjectNamespace("COMMERCE") });
  const ledger = commerce.get(commerce.idFromName("launch"));
  const command = (action, fields) => ledger.fetch("https://commerce.internal/command", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, fields }),
  });
  const start = Date.now();
  await readJson(command("settleSubscription", { id: order, eventId: "stripe:in_ClosureTest", providerSaleId: subscriptionId,
    providerTransactionId: "in_ClosureTest", paymentId: "pi_ClosureTest", amountMinor: monthly.amountMinor, currency: monthly.currency,
    periodStart: start, periodEnd: start + 30 * 86400000, renewal: false }));
  assert.equal((await readJson(api("account/usage"))).subscription.granted, monthly.credits);
  const remove = (expectedRevision, sales) => api("account/delete", { confirm: true, expectedRevision },
    sales ? { "X-Fixture-Sales": sales } : {});
  const { revision } = await readJson(api("account"));
  await readJson(remove(revision + 1), 409);
  await readJson(api("account/delete", { confirm: false, expectedRevision: revision }), 400);
  await readJson(remove(revision, "unconfigured"), 503);
  await readJson(remove(revision, "rolled-back"), 503);
  assert.deepEqual(subscriptionCalls, []);
  await readJson(remove(revision), 503);
  assert.deepEqual(subscriptionCalls, ["GET"], "A subscription belonging to another order cannot be canceled.");
  matchesOrder = true;
  await readJson(remove(revision), 503);
  assert.deepEqual(subscriptionCalls, ["GET", "GET", "DELETE"]);
  assert.equal(subscriptionStatus, "active");
  assert.equal((await readJson(api("access"))).authenticated, true);
  assert.equal((await readJson(api("account/library"))).stories[0].id, story.id);

  const pack = plans.find(plan => plan.kind === "one-time");
  const paused = await readJson(api("billing/quote", { planId: pack.id }), 409);
  assert.match(paused.error, /closing/);

  cancellationFails = false;
  const deleted = await remove(revision, "paused");
  assert.equal((await readJson(deleted)).registered, false);
  assert.match(deleted.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.deepEqual(subscriptionCalls, ["GET", "GET", "DELETE", "GET", "DELETE"]);
  assert.equal(subscriptionStatus, "canceled");
  assert.equal((await readJson(api("access"))).authenticated, false);
  await readJson(api("auth/login", { email, password, remember: false }), 401);
  const history = await readJson(command("reconcilePayments", { reference: order }));
  assert.ok(history.transactions.some(row => row.checkoutId === order && row.providerTransactionId === "in_ClosureTest"));

  const auth = await mf.getDurableObjectNamespace("PUBLIC_READER_AUTH");
  const reset = await auth.get(auth.idFromName("public-reader-auth:v1")).fetch("https://reader-auth.internal/test/age-signup-cooldown");
  assert.equal(reset.status, 204);
  cookie = undefined;
  await enroll();
  // A stale tab for the same email must not affect the new account, even after re-enrollment.
  await readJson(api("billing/plans", undefined, oldPage), 409);
  await readJson(api("account/billing/subscription", undefined, oldPage), 409);
  await readJson(api("billing/quote", { planId: pack.id }, oldPage), 409);
  await readJson(api("billing/quote", { planId: pack.id }, { "X-SatinLore-Reader-Page": readerPage }));
  assert.deepEqual((await readJson(api("account/library"))).stories, []);
  assert.equal((await readJson(api("account/usage"))).subscription.granted, 0);
  assert.equal((await readJson(api("billing/subscription"))).subscription, null);
  await readJson(api("billing/order?id=" + order), 404);
  // A free reader with no orders can delete while the Stripe credentials are absent.
  assert.equal((await readJson(remove((await readJson(api("account"))).revision, "unconfigured"))).registered, false);
  assert.equal(subscriptionCalls.length, 5);
});
