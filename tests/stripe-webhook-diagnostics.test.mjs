import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { handleStripeWebhook } from "../deploy/cloudflare/stripe-billing.mjs";

const endpoint = "https://app.satinlore.com/beta/api/billing/stripe/webhook";
const sandbox = {
  BETA_PREVIEW_PREFIX: "/beta",
  LAUNCH_PAYMENT_PROVIDER: "stripe",
  STRIPE_MODE: "test",
  STRIPE_SECRET_KEY: "sk_test_diagnosticFixture",
  STRIPE_WEBHOOK_SECRET: "whsec_diagnosticFixture",
  COMMERCE: {},
};

function event(overrides = {}) {
  return {object: "event", type: "payment_intent.succeeded", id: "evt_DiagnosticFixture",
    api_version: "2026-11-18.endive", livemode: false, created: Math.floor(Date.now() / 1000),
    data: {object: {object: "payment_intent", id: "pi_DiagnosticFixture", status: "succeeded",
      amount: 499, amount_received: 499, currency: "usd", metadata: {note: "private fixture text"}}},
    ...overrides};
}

function request({payload = event(), raw = JSON.stringify(payload), timestamp = Math.floor(Date.now() / 1000),
  secret = sandbox.STRIPE_WEBHOOK_SECRET, query = "", headers = {}} = {}) {
  const digest = createHmac("sha256", secret).update(timestamp + "." + raw).digest("hex");
  return new Request(endpoint + query, {method: "POST", body: raw, headers: {"Content-Type": "application/json",
    "Stripe-Signature": "t=" + timestamp + ",v1=" + digest, ...headers}});
}

test("beta webhook rejection logs identify the failing check and never contain request values", async t => {
  const warning = t.mock.method(console, "warn", () => {});
  const cases = [
    ["request_query", {query: "?private=fixture"}],
    ["request_content_type", {headers: {"Content-Type": "text/plain"}}],
    ["body_read_failed", {raw: null}],
    ["signature_header", {headers: {"Stripe-Signature": "fixture without a timestamp or signature"}}],
    ["signature_timestamp", {timestamp: Math.floor(Date.now() / 1000) - 600}],
    ["signature_mismatch", {secret: "different fixture signing secret"}],
    ["body_json", {raw: "unparseable private fixture text"}],
    ["event_shape", {payload: event({id: "private fixture id"})}],
    ["event_mode", {payload: event({livemode: true})}],
    ["event_api_version", {payload: event({api_version: "unsupported private fixture version"})}],
    ["event_account", {payload: event({account: "acct_DiagnosticFixture"})}],
    ["provider_event", {payload: event({data: {object: null}})}],
  ];
  for (const [reason, options] of cases) {
    warning.mock.resetCalls();
    const response = await handleStripeWebhook(request(options), sandbox);
    assert.equal(response.status, 400, reason);
    assert.equal(await response.text(), "Invalid Stripe event", reason);
    assert.deepEqual(warning.mock.calls.map(call => call.arguments), [[{event: "stripe_webhook_rejected", reason}]], reason);
  }
});

test("a failed ledger lookup only records the reconciliation category", async t => {
  const warning = t.mock.method(console, "warn", () => {});
  const commerce = {idFromName: name => name, get: () => ({
    fetch: async () => new Response("private diagnostic fixture", {status: 503}),
  })};
  const refund = {object: "refund", id: "re_DiagnosticFixture", payment_intent: "pi_DiagnosticFixture",
    status: "succeeded", amount: 499, currency: "usd"};
  const response = await handleStripeWebhook(request({payload: event({type: "refund.created", data: {object: refund}})}),
    {...sandbox, COMMERCE: commerce});
  assert.equal(response.status, 503);
  assert.equal(await response.text(), "Reconciliation unavailable");
  assert.deepEqual(warning.mock.calls.map(call => call.arguments),
    [[{event: "stripe_webhook_rejected", reason: "provider_reconciliation"}]]);
});

test("valid Endive, replayed legacy and unsubscribed events are acknowledged silently", async t => {
  const warning = t.mock.method(console, "warn", () => {});
  for (const changes of [{}, {api_version: "2024-06-20"}, {type: "customer.created", data: {object: {object: "customer"}}}]) {
    const response = await handleStripeWebhook(request({payload: event(changes)}), sandbox);
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
  }
  assert.equal(warning.mock.callCount(), 0);
});

test("webhook diagnostics require both the beta prefix and test mode", async t => {
  const warning = t.mock.method(console, "warn", () => {});
  for (const [overrides, status] of [
    [{BETA_PREVIEW_PREFIX: undefined}, 400],
    [{BETA_PREVIEW_PREFIX: undefined, STRIPE_MODE: "live", STRIPE_SECRET_KEY: "sk_live_diagnosticFixture"}, 400],
    [{STRIPE_MODE: "live", STRIPE_SECRET_KEY: "sk_live_diagnosticFixture"}, 503],
  ]) {
    const response = await handleStripeWebhook(request({secret: "different fixture signing secret"}), {...sandbox, ...overrides});
    assert.equal(response.status, status);
    assert.equal(await response.text(), status === 400 ? "Invalid Stripe event" : "Reconciliation unavailable");
  }
  assert.equal(warning.mock.callCount(), 0);
});
