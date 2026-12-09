import assert from "node:assert/strict";
import test from "node:test";
import { closeReaderBilling } from "../deploy/cloudflare/account-closure.mjs";

const origin = "https://app.satinlore.com";
const orderId = "00000000-0000-4000-8000-000000000001";
const sessionId = "cs_test_Closure";
const checkoutPath = "/v1/checkout/sessions";
const checkout = (status, extra = {}) => ({ object: "checkout.session", id: sessionId, mode: "subscription", livemode: false,
  status, client_reference_id: orderId, ...extra });

async function runClosure(order, stripeReplies = []) {
  const confirmedOrders = [], calls = [];
  let ledgerReads = 0, scanCursor;
  const ledger = { async fetch(request) {
    const { fields } = await request.json();
    ledgerReads++;
    if (fields.scannedOrderId === orderId) scanCursor = fields.scanCursor;
    if (fields.closedOrderId) confirmedOrders.push(fields.closedOrderId);
    return Response.json({ order: confirmedOrders.length ? null : { id: orderId, provider: "stripe", kind: "monthly", ...order, scanCursor } });
  } };
  const env = { COMMERCE: { idFromName: name => name, get: () => ledger }, LAUNCH_PAYMENT_PROVIDER: "stripe",
    STRIPE_MODE: "test", STRIPE_SECRET_KEY: "sk_test_CloseFixture123456" };
  const session = { authMode: "email", subject: "email-v1:" + "a".repeat(64), expiresAt: Date.now() + 60_000 };
  const response = await closeReaderBilling(env, { origin, issuer: origin }, session, async (uri, init) => {
    const url = new URL(uri);
    calls.push({ path: url.pathname, method: init.method, params: url.searchParams, headers: new Headers(init.headers) });
    const reply = stripeReplies[calls.length - 1];
    return reply ? Response.json(reply) : new Response(null, { status: 500 });
  });
  assert.ok(ledgerReads > 0);
  return { response, confirmedOrders, calls };
}

test("open checkout is expired and confirmed before local closure", async () => {
  const { response, calls, confirmedOrders } = await runClosure({ sessionId }, [checkout("open"), checkout("expired")]);
  assert.equal(response, null);
  assert.deepEqual(calls.map(call => [call.method, call.path]), [
    ["GET", checkoutPath + "/" + sessionId], ["POST", checkoutPath + "/" + sessionId + "/expire"],
  ]);
  assert.equal(calls[1].headers.get("Idempotency-Key"), "satinlore-expire-" + orderId);
  assert.deepEqual(confirmedOrders, [orderId]);
});

test("another checkout cannot be expired or recorded as closed", async () => {
  const { response, calls, confirmedOrders } = await runClosure({ sessionId }, [checkout("open", { client_reference_id: "other-order" })]);
  assert.equal(response.status, 503);
  assert.deepEqual(calls.map(call => call.method), ["GET"]);
  assert.deepEqual(confirmedOrders, []);
});

test("an order without a Stripe ID waits for its checkout deadline", async () => {
  const { response, calls, confirmedOrders } = await runClosure({ expiresAt: Date.now() + 1_800_000 });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /retry deletion/i);
  assert.deepEqual(calls, []);
  assert.deepEqual(confirmedOrders, []);
});

test("legacy checkout lookup paginates and expires only the matching checkout", async () => {
  const expiresAt = Date.now() - 60_000;
  const createdAt = expiresAt - 1_800_000;
  const unrelated = checkout("open", { id: "cs_test_Other", client_reference_id: "other-order" });
  const { response, calls, confirmedOrders } = await runClosure({ createdAt, expiresAt }, [
    { object: "list", data: [unrelated], has_more: true },
    { object: "list", data: [checkout("open")], has_more: false },
    checkout("expired"),
  ]);
  assert.equal(response, null);
  assert.deepEqual(calls.map(call => [call.method, call.path]), [
    ["GET", checkoutPath], ["GET", checkoutPath], ["POST", checkoutPath + "/" + sessionId + "/expire"],
  ]);
  assert.equal(calls[0].params.get("starting_after"), null);
  assert.equal(calls[1].params.get("starting_after"), unrelated.id);
  for (const { params } of calls.slice(0, 2)) {
    assert.equal(Number(params.get("created[gte]")), Math.floor(createdAt / 1000) - 1);
    assert.equal(Number(params.get("created[lte]")), Math.ceil(expiresAt / 1000) + 1);
  }
  assert.deepEqual(confirmedOrders, [orderId]);
});

test("retry after Stripe already canceled the subscription records closure without a second cancellation", async () => {
  const saleId = "sub_ClosureFixture";
  const { response, calls, confirmedOrders } = await runClosure({ saleId }, [
    { object: "subscription", id: saleId, status: "canceled", livemode: false, metadata: { satinlore_reader: "v1", satinlore_checkout: orderId } },
  ]);
  assert.equal(response, null);
  assert.deepEqual(calls.map(call => [call.method, call.path]), [["GET", "/v1/subscriptions/" + saleId]]);
  assert.deepEqual(confirmedOrders, [orderId]);
});
