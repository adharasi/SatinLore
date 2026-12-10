// Exercise the beta Worker's real account, checkout, signed webhook and SQLite ledgers.
// The clock is replaced only in this in-memory bundle. No external service is contacted.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { launchCommerceNamespace } from "../deploy/cloudflare/commerce.mjs";
import { REGISTRATION_TERMS_VERSION } from "../deploy/cloudflare/public-auth.mjs";
import { STRIPE_API_VERSION, STRIPE_WEBHOOK_PATH } from "../deploy/cloudflare/stripe-billing.mjs";

const origin = "https://app.satinlore.com";
const reader = {email: "renewal@example.test", password: "temporary local test passphrase"};
const subscription = "sub_BetaRenewal";
const first = Date.UTC(2030, 0, 15, 10), renewal = Date.UTC(2030, 1, 15, 10), end = Date.UTC(2030, 2, 15, 10);
const plus = {amount: 1999, credits: 5_500_000_000};

test("a failed Stripe renewal expires, then a delayed paid invoice restores exactly one Plus period", {timeout: 30_000}, async t => {
  const compiled = await build({
    entryPoints: [fileURLToPath(new URL("../deploy/cloudflare/worker.mjs", import.meta.url))],
    bundle: true, write: false, format: "esm", external: ["node:crypto"], define: {"Date.now": "billingTestNow"},
  });
  let now = first, cookie, code, order, providerError;
  const payments = new Map();
  const bindings = {
    BETA_PREVIEW_PREFIX: "/beta", PRIVATE_APP_ENABLED: "true", PUBLIC_APP_ORIGIN: origin, PUBLIC_READER_ENABLED: "true",
    PUBLIC_READER_OTP_KEY: "2c".repeat(32), AUTH_SES_REGION: "eu-north-1", AUTH_SES_FROM_EMAIL: "team@example.test",
    AUTH_SES_ACCESS_KEY_ID: "A".repeat(20), AUTH_SES_SECRET_ACCESS_KEY: "B".repeat(40),
    LAUNCH_BILLING_ENABLED: "true", LAUNCH_BILLING_POSTBACK_ENABLED: "true", LAUNCH_AI_COST_METERING_ENABLED: "true",
    LAUNCH_AI_APP_MONTHLY_CAP_NANO_USD: "100000000000", LAUNCH_PAYMENT_PROVIDER: "stripe", STRIPE_MODE: "test",
    STRIPE_SECRET_KEY: "sk_test_RenewalFixtureOnly", STRIPE_WEBHOOK_SECRET: "whsec_RenewalFixtureOnly",
  };
  async function providers(request) {
    if (request.url === "https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails" && request.method === "POST") {
      const email = await request.json();
      assert.deepEqual(email.Destination.ToAddresses, [reader.email]);
      code = email.Content.Simple.Body.Text.Data.match(/^(\d{6})$/mu)[1];
      return Response.json({MessageId: "local"});
    }
    const url = new URL(request.url);
    assert.equal(url.origin, "https://api.stripe.com");
    assert.equal(request.headers.get("Stripe-Version"), STRIPE_API_VERSION);
    if (url.pathname === "/v1/checkout/sessions" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      order = form.get("client_reference_id");
      assert.equal(form.get("subscription_data[metadata][satinlore_checkout]"), order);
      assert.equal(form.get("subscription_data[metadata][satinlore_reader]"), "v1");
      assert.equal(form.get("line_items[0][price_data][unit_amount]"), String(plus.amount));
      return Response.json({object: "checkout.session", id: "cs_test_Renewal", mode: "subscription", livemode: false,
        client_reference_id: order, currency: "usd", amount_total: plus.amount, adaptive_pricing: {enabled: true},
        url: "https://checkout.stripe.com/c/pay/cs_test_Renewal"});
    }
    assert.equal(request.method, "GET");
    assert.equal(url.pathname, "/v1/invoice_payments");
    assert.equal(url.searchParams.get("status"), "paid");
    const invoice = url.searchParams.get("invoice");
    const payment = payments.get(invoice);
    assert.ok(payment, "Only settled invoices should need verification.");
    return Response.json({object: "list", has_more: false, data: [{object: "invoice_payment", invoice, status: "paid",
      currency: "usd", livemode: false, amount_paid: plus.amount, payment: {type: "payment_intent", payment_intent: payment}}]});
  }
  const config = () => ({
    modules: [{type: "ESModule", path: "renewal-test-worker.mjs",
      contents: `const billingTestNow = () => ${now};\n${compiled.outputFiles[0].text}`}],
    compatibilityDate: "2026-05-22", compatibilityFlags: ["nodejs_compat"], cf: false, port: 0, inspectorPort: 0, bindings,
    durableObjects: {
      PUBLIC_READER_AUTH: {className: "PublicReaderAuth", useSQLite: true},
      READER_ACCOUNTS: {className: "ReaderAccount", useSQLite: true},
      LAUNCH_USAGE: {className: "LaunchUsage", useSQLite: true},
      COMMERCE: {className: "SatinLoreCommerce", useSQLite: true},
    },
    async outboundService(request) {
      try { return await providers(request); }
      catch (error) { providerError = error; return new Response(null, {status: 500}); }
    },
  });
  const mf = new Miniflare(config());
  t.after(() => mf.dispose());

  async function api(path, fields, expected = 200) {
    const response = await mf.dispatchFetch(origin + "/api/" + path, {
      method: fields ? "POST" : "GET",
      headers: {"CF-Connecting-IP": "192.0.2.2", ...(cookie ? {Cookie: cookie} : {}),
        ...(fields ? {Origin: origin, "Content-Type": "application/json"} : {})},
      ...(fields ? {body: JSON.stringify(fields)} : {}),
    });
    assert.ifError(providerError);
    assert.equal(response.status, expected, path);
    if (path === "auth/login") cookie = response.headers.get("Set-Cookie").split(";")[0];
    return response.json();
  }
  async function advance(time) {
    // Reload with the same SQLite stores and a new clock for both the Worker and Durable Objects.
    now = time;
    await mf.setOptions(config());
    cookie = null;
    await api("auth/login", {...reader, remember: false});
  }
  function invoice(id, start, finish, paid) {
    const details = {subscription, metadata: {satinlore_reader: "v1", satinlore_checkout: order}};
    const line = {amount: plus.amount, currency: "usd", period: {start: start / 1000, end: finish / 1000},
      parent: {type: "subscription_item_details", subscription_item_details: {subscription, proration: false}}};
    return {object: "invoice", id, livemode: false, status: paid ? "paid" : "open", collection_method: "charge_automatically",
      billing_reason: start === first ? "subscription_create" : "subscription_cycle", currency: "usd",
      amount_due: plus.amount, amount_paid: paid ? plus.amount : 0, amount_remaining: paid ? 0 : plus.amount,
      parent: {type: "subscription_details", subscription_details: details}, lines: {has_more: false, data: [line]}};
  }
  function event(id, value) {
    return {object: "event", id, created: now / 1000, livemode: false, api_version: STRIPE_API_VERSION,
      type: value.status === "paid" ? "invoice.payment_succeeded" : "invoice.payment_failed", data: {object: value}};
  }
  async function deliver(value) {
    const body = JSON.stringify(value), timestamp = now / 1000;
    const digest = createHmac("sha256", bindings.STRIPE_WEBHOOK_SECRET).update(timestamp + "." + body).digest("hex");
    const result = await mf.dispatchFetch(origin + STRIPE_WEBHOOK_PATH, {method: "POST", body,
      headers: {"Content-Type": "application/json", "Stripe-Signature": "t=" + timestamp + ",v1=" + digest}});
    assert.ifError(providerError);
    assert.equal(result.status, 204, value.id);
  }
  async function check(status, paidThrough, grant) {
    const {subscription: plan} = await api("billing/subscription");
    assert.equal(plan.id, order);
    assert.equal(plan.status, status);
    assert.equal(plan.paidThrough, paidThrough);
    const usage = await api("account/usage");
    assert.deepEqual(usage.subscription, {granted: grant, used: 0, reserved: 0, remaining: grant, endsAt: grant ? paidThrough : null});
    assert.equal(usage.credits.remaining, 1_000_000_000, "The independent welcome allowance stays intact.");
    assert.equal(usage.credits.purchased, 0);
  }

  const {challenge} = await api("auth/register", {...reader, adult: true, acceptedTermsVersion: REGISTRATION_TERMS_VERSION}, 202);
  await api("auth/verify", {challenge, code});
  await api("auth/login", {...reader, remember: false});
  const {plans} = await api("billing/plans");
  const plan = plans.find(p => p.id === "monthly-plus");
  const {checkout} = await api("billing/checkout", {planId: plan.id, idempotencyKey: randomUUID(),
    expectedAmountMinor: plan.amountMinor, expectedCurrency: plan.currency, expectedCredits: plan.credits,
    expectedKind: plan.kind, expectedRebillAmountMinor: plan.rebillAmountMinor});
  assert.equal(checkout.id, order);
  await check("pending", null, 0);
  payments.set("in_First", "pi_First");
  const initial = event("evt_First", invoice("in_First", first, renewal, true));
  await deliver(initial);
  await check("active", renewal, plus.credits);

  await advance(renewal);
  const failed = event("evt_Failed", invoice("in_Second", renewal, end, false));
  await deliver(failed);
  await check("past-due", renewal, 0);
  await advance(renewal + 2 * 86_400_000);
  await deliver(failed);
  await check("past-due", renewal, 0);
  payments.set("in_Second", "pi_Second");
  const recovered = event("evt_Recovered", invoice("in_Second", renewal, end, true));
  await deliver(recovered);
  await check("active", end, plus.credits);
  for (const replay of [recovered, {...recovered, id: "evt_Reissued"}, failed, initial]) await deliver(replay);
  await check("active", end, plus.credits);

  const ledger = launchCommerceNamespace({...bindings, COMMERCE: await mf.getDurableObjectNamespace("COMMERCE")});
  const response = await ledger.get(ledger.idFromName("launch")).fetch("https://commerce.internal/command", {
    method: "POST", body: JSON.stringify({action: "reconcilePayments", fields: {reference: order}}),
  });
  const {transactions} = await response.json();
  assert.deepEqual(transactions.map(tx => [tx.kind, tx.providerTransactionId, tx.amountMinor]), [
    ["subscription-rebill", "in_Second", plus.amount], ["subscription-initial", "in_First", plus.amount],
  ]);
  await advance(end);
  await check("past-due", end, 0);
});
