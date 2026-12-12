// Production routes and live-shaped Stripe objects in an isolated Worker.
// Every outbound request terminates in the local fixture, including sign-up mail.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { REGISTRATION_TERMS_VERSION } from "../deploy/cloudflare/public-auth.mjs";

const origin = "https://app.satinlore.com";
const version = "2026-11-18.endive";
const reader = {email: "checkout@example.test", password: "temporary synthetic passphrase"};
const billing = origin + "/billing";
const portal = "https://billing.stripe.com/p/session/flow?secret=fixture";
const metadata = id => ({satinlore_reader: "v1", satinlore_checkout: id});

test("production Stripe checkout credits only signed live payments and reconciles portal cancellation and refunds", {timeout: 30_000}, async t => {
  const compiled = await build({
    entryPoints: [fileURLToPath(new URL("../deploy/cloudflare/worker.mjs", import.meta.url))],
    bundle: true, write: false, format: "esm", external: ["node:crypto"],
  });
  const bindings = {
    PRIVATE_APP_ENABLED: "true", PUBLIC_APP_ORIGIN: origin, PUBLIC_READER_ENABLED: "true",
    PUBLIC_READER_OTP_KEY: "2d".repeat(32), AUTH_SES_REGION: "eu-north-1", AUTH_SES_FROM_EMAIL: "team@example.test",
    AUTH_SES_ACCESS_KEY_ID: "A".repeat(20), AUTH_SES_SECRET_ACCESS_KEY: "B".repeat(40),
    OPENAI_API_KEY: "sk-proj-fixture-only", LAUNCH_AI_COST_METERING_ENABLED: "true",
    LAUNCH_AI_APP_MONTHLY_CAP_NANO_USD: "100000000000", LAUNCH_PAYMENT_PROVIDER: "stripe",
    LAUNCH_BILLING_ENABLED: "true", LAUNCH_BILLING_POSTBACK_ENABLED: "true", STRIPE_MODE: "live",
    STRIPE_SECRET_KEY: "sk_live_LocalFixtureOnly", STRIPE_WEBHOOK_SECRET: "whsec_LocalSigningFixture",
    STRIPE_PORTAL_CONFIGURATION_ID: "bpc_Local",
  };
  let cookie, code, providerError, pendingSession, invoiceLookups = 0;
  const subscription = {object: "subscription", id: "sub_Local", customer: "cus_Local", livemode: true,
    status: "active", cancel_at: null, cancel_at_period_end: false};

  async function provider(request) {
    if (request.url === "https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails") {
      const mail = await request.json();
      assert.deepEqual(mail.Destination.ToAddresses, [reader.email]);
      code = mail.Content.Simple.Body.Text.Data.match(/^(\d{6})$/mu)[1];
      return Response.json({MessageId: "local"});
    }
    const url = new URL(request.url);
    assert.equal(url.origin, "https://api.stripe.com");
    assert.equal(request.headers.get("Authorization"), "Bearer " + bindings.STRIPE_SECRET_KEY);
    assert.equal(request.headers.get("Stripe-Version"), version);
    const form = new URLSearchParams(await request.text());
    if (url.pathname === "/v1/checkout/sessions") {
      assert.equal(request.method, "POST");
      const order = form.get("client_reference_id");
      const mode = form.get("mode"), monthly = mode === "subscription";
      const field = monthly ? "subscription_data" : "payment_intent_data";
      assert.equal(form.get(field + "[metadata][satinlore_checkout]"), order);
      assert.equal(form.get(field + "[metadata][satinlore_reader]"), "v1");
      assert.equal(form.get("allowed_payment_method_types[0]"), "card");
      assert.equal(form.get("line_items[0][price_data][currency]"), "usd");
      assert.equal(form.get("line_items[0][price_data][unit_amount]"), monthly ? "999" : "499");
      assert.equal(form.get("line_items[0][price_data][recurring][interval]"), monthly ? "month" : null);
      assert.equal(form.get("success_url"), billing + "?order=" + order);
      assert.equal(form.get("cancel_url"), billing + "?order=" + order + "&cancelled=1");
      assert.equal(request.headers.get("Idempotency-Key"), "satinlore-checkout-" + order);
      if (monthly) subscription.metadata = metadata(order);
      const id = "cs_live_" + mode;
      const session = {object: "checkout.session", id, mode, livemode: true, client_reference_id: order,
        currency: "usd", amount_total: monthly ? 999 : 499, adaptive_pricing: {enabled: true},
        status: "open", expires_at: Number(form.get("expires_at")),
        url: "https://checkout.stripe.com/g/pay/" + id + "#fixture"};
      if (monthly) pendingSession = session;
      return Response.json(session);
    }
    if (url.pathname === "/v1/checkout/sessions/cs_live_subscription") {
      assert.equal(request.method, "GET");
      return Response.json(pendingSession);
    }
    if (url.pathname === "/v1/invoice_payments") {
      assert.equal(request.method, "GET");
      assert.equal(url.searchParams.get("invoice"), "in_Local");
      assert.equal(url.searchParams.get("status"), "paid");
      invoiceLookups++;
      return Response.json({object: "list", has_more: false, data: [{object: "invoice_payment", invoice: "in_Local",
        status: "paid", currency: "usd", livemode: true, amount_paid: 999,
        payment: {type: "payment_intent", payment_intent: "pi_Monthly"}}]});
    }
    if (url.pathname === "/v1/subscriptions/" + subscription.id) {
      assert.equal(request.method, "GET");
      return Response.json(subscription);
    }
    assert.equal(url.pathname, "/v1/billing_portal/sessions");
    assert.equal(request.method, "POST");
    assert.equal(form.get("customer"), subscription.customer);
    assert.equal(form.get("configuration"), bindings.STRIPE_PORTAL_CONFIGURATION_ID);
    assert.equal(form.get("flow_data[type]"), "subscription_cancel");
    assert.equal(form.get("flow_data[subscription_cancel][subscription]"), subscription.id);
    assert.equal(form.get("flow_data[after_completion][redirect][return_url]"), billing);
    return Response.json({object: "billing_portal.session", customer: subscription.customer, livemode: true, url: portal});
  }

  const mf = new Miniflare({
    modules: [{type: "ESModule", path: "live-fixture.mjs", contents: compiled.outputFiles[0].text}],
    compatibilityDate: "2026-05-22", compatibilityFlags: ["nodejs_compat"], cf: false, port: 0, inspectorPort: 0, bindings,
    durableObjects: {
      PUBLIC_READER_AUTH: {className: "PublicReaderAuth", useSQLite: true},
      READER_ACCOUNTS: {className: "ReaderAccount", useSQLite: true},
      LAUNCH_USAGE: {className: "LaunchUsage", useSQLite: true},
      COMMERCE: {className: "SatinLoreCommerce", useSQLite: true},
      SCENE_ANALYSIS_BUDGET: {className: "SceneAnalysisBudget", useSQLite: true},
    },
    async outboundService(request) {
      try { return await provider(request); }
      catch (error) { providerError = error; return new Response(null, {status: 500}); }
    },
  });
  t.after(() => mf.dispose());
  async function api(path, fields, status = 200) {
    const response = await mf.dispatchFetch(origin + "/api/" + path, {
      method: fields ? "POST" : "GET",
      headers: {"CF-Connecting-IP": "192.0.2.9", ...(cookie ? {Cookie: cookie} : {}),
        ...(fields ? {Origin: origin, "Content-Type": "application/json"} : {})},
      ...(fields ? {body: JSON.stringify(fields)} : {}),
    });
    assert.ifError(providerError);
    assert.equal(response.status, status, path);
    if (path === "auth/login") cookie = response.headers.get("Set-Cookie").split(";")[0];
    return response.json();
  }
  async function deliver(type, object, {live = true, key = bindings.STRIPE_WEBHOOK_SECRET, previous, expected = 204} = {}) {
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({object: "event", id: "evt_" + randomUUID().replaceAll("-", ""),
      type, created: timestamp, livemode: live, api_version: version,
      data: {object: {...object, livemode: live}, previous_attributes: previous}});
    const hash = createHmac("sha256", key).update(timestamp + "." + body).digest("hex");
    const response = await mf.dispatchFetch(origin + "/api/billing/stripe/webhook", {method: "POST", body,
      headers: {"Content-Type": "application/json", "Stripe-Signature": "t=" + timestamp + ",v1=" + hash}});
    assert.ifError(providerError);
    assert.equal(response.status, expected, type);
  }
  const {challenge} = await api("auth/register", {...reader, adult: true, acceptedTermsVersion: REGISTRATION_TERMS_VERSION}, 202);
  await api("auth/verify", {challenge, code});
  await api("auth/login", {...reader, remember: false});
  const catalog = await api("account/billing/plans");
  assert.equal(catalog.provider, "stripe");
  async function order(id, mode) {
    const plan = catalog.plans.find(item => item.id === id);
    const result = await api("billing/checkout", {planId: id, idempotencyKey: randomUUID(),
      expectedAmountMinor: plan.amountMinor, expectedCurrency: plan.currency, expectedCredits: plan.credits,
      expectedKind: plan.kind, expectedRebillAmountMinor: plan.rebillAmountMinor});
    assert.equal(result.checkoutUrl, "https://checkout.stripe.com/g/pay/cs_live_" + mode + "#fixture");
    return result.checkout.id;
  }
  const usage = () => api("account/usage");
  const pack = await order("starter-top-up", "payment");
  const payment = {object: "payment_intent", id: "pi_Pack", status: "succeeded", metadata: metadata(pack),
    amount: 499, amount_received: 499, currency: "usd", presentment_details: {presentment_amount: 395, presentment_currency: "gbp"}};
  await deliver("payment_intent.succeeded", payment, {live: false, expected: 400});
  await deliver("payment_intent.succeeded", payment, {key: "wrong-signature", expected: 400});
  assert.equal((await usage()).credits.purchased, 0);
  await deliver("payment_intent.succeeded", payment);
  await deliver("payment_intent.succeeded", payment);
  assert.equal((await usage()).credits.purchased, 1_000_000_000);

  const monthly = await order("monthly-reader", "subscription");
  const pending = (await api("account/billing/subscription")).subscription;
  assert.equal(pending.canResumeCheckout, true);
  assert.equal(Object.hasOwn(pending, "resumeSessionId"), false);
  const resumed = await api("billing/resume-checkout", {id: monthly});
  assert.equal(resumed.checkoutUrl, pendingSession.url);
  const start = Math.floor(Date.now() / 1000), end = start + 30 * 86400;
  const invoice = {object: "invoice", id: "in_Local", billing_reason: "subscription_create", status: "paid",
    collection_method: "charge_automatically", amount_paid: 999, currency: "usd",
    parent: {type: "subscription_details", subscription_details: {subscription: subscription.id, metadata: metadata(monthly)}},
    lines: {has_more: false, data: [{amount: 999, currency: "usd", period: {start, end},
      parent: {type: "subscription_item_details", subscription_item_details: {subscription: subscription.id, proration: false}}}]}};
  assert.equal((await usage()).subscription.granted, 0);
  await deliver("invoice.payment_succeeded", invoice);
  await deliver("invoice.payment_succeeded", invoice);
  assert.ok(invoiceLookups > 0);
  assert.equal((await usage()).subscription.granted, 2_500_000_000);
  await api("billing/resume-checkout", {id: monthly}, 409);
  const {cancelUrl} = await api("billing/cancel-subscription", {id: monthly, confirm: true});
  assert.equal(cancelUrl, portal);
  subscription.cancel_at = end;
  subscription.items = {has_more: false, data: [{current_period_end: end}]};
  await deliver("customer.subscription.updated", subscription, {previous: {cancel_at: null}});
  const summary = (await api("account/billing/subscription")).subscription;
  assert.equal(summary.renews, false);
  assert.equal(summary.paidThrough, end * 1000);
  const refund = {object: "refund", id: "re_Monthly", status: "succeeded", amount: 999,
    payment_intent: "pi_Monthly", currency: "usd"};
  await deliver("refund.created", refund);
  await deliver("refund.updated", refund);
  const balance = await usage();
  assert.equal(balance.subscription.granted, 0);
  assert.equal(balance.credits.purchased, 1_000_000_000);
});
