import { billingIdentity } from "./accounts.mjs";
import { launchCommerceNamespace, nextAccountClosure } from "./commerce.mjs";
import { stripeIdentifier, stripeRequest } from "./stripe-billing.mjs";

const failure = (message, status = 503) => Response.json({error: message}, {status, headers: {"Cache-Control": "no-store"}});

async function endSubscription(id, order, env, fetcher) {
  if (!stripeIdentifier(id, "sub")) throw new Error("Unknown subscription");
  const path = `subscriptions/${id}`;
  const owned = subscription => subscription?.object === "subscription" && subscription.id === id &&
    subscription.metadata?.satinlore_reader === "v1" && subscription.metadata?.satinlore_checkout === order.id;
  const subscription = await stripeRequest(env, path, null, fetcher);
  if (!owned(subscription)) throw new Error("Subscription identity mismatch");
  if (["canceled", "incomplete_expired"].includes(subscription.status)) return;
  // Account deletion ends the subscription immediately without invoicing or prorating the unused period.
  const ended = await stripeRequest(env, path, {invoice_now: "false", prorate: "false"}, fetcher, undefined, "DELETE");
  if (!owned(ended) || ended.status !== "canceled") throw new Error("Cancellation was not confirmed");
}

async function closeSession(session, order, env, fetcher) {
  const mode = order.kind === "monthly" ? "subscription" : "payment";
  const owned = value => value?.object === "checkout.session" && value.client_reference_id === order.id &&
    value.mode === mode && stripeIdentifier(value.id, "cs") && value.livemode === (env.STRIPE_MODE === "live");
  if (!owned(session)) throw new Error("Checkout identity mismatch");
  if (session.status === "open") {
    const expired = await stripeRequest(env, `checkout/sessions/${session.id}/expire`, {}, fetcher, `satinlore-expire-${order.id}`);
    if (!owned(expired) || expired.id !== session.id || expired.status !== "expired") throw new Error("Checkout expiration unconfirmed");
    return;
  }
  if (session.status === "expired") return;
  if (session.status !== "complete") throw new Error("Checkout status unconfirmed");
  if (mode === "subscription") await endSubscription(session.subscription, order, env, fetcher);
}

async function closeOrder(order, env, fetcher) {
  if (order.provider !== "stripe") throw new Error("Provider review required");
  if (order.saleId && order.kind === "monthly") {
    await endSubscription(order.saleId, order, env, fetcher);
  } else if (order.sessionId) {
    const session = await stripeRequest(env, `checkout/sessions/${order.sessionId}`, null, fetcher);
    if (session.id !== order.sessionId) throw new Error("Checkout ID mismatch");
    await closeSession(session, order, env, fetcher);
  } else {
    // Older releases didn't record Checkout session IDs, and an interrupted creation can reach Stripe
    // before the local ID is stored. After the order deadline no new session with its expires_at can be created.
    if (order.expiresAt > Date.now()) return false;
    const query = new URLSearchParams({"created[gte]": String(Math.floor(order.createdAt / 1000) - 1),
      "created[lte]": String(Math.ceil(order.expiresAt / 1000) + 1), limit: "10"});
    if (order.scanCursor) query.set("starting_after", order.scanCursor);
    const page = await stripeRequest(env, `checkout/sessions?${query}`, null, fetcher);
    if (page?.object !== "list" || !Array.isArray(page.data) || typeof page.has_more !== "boolean") throw new Error("Incomplete checkout list");
    for (const session of page.data) {
      if (session.client_reference_id === order.id) await closeSession(session, order, env, fetcher);
    }
    if (page.has_more) {
      const cursor = page.data.at(-1)?.id;
      if (!stripeIdentifier(cursor, "cs") || cursor === order.scanCursor) throw new Error("Invalid checkout cursor");
      return cursor;
    }
  }
  return true;
}

// A retry resumes at the first unconfirmed order. Keep all private reader records and portal access
// until the provider has confirmed every cancellation and the serialized ledger blocks new checkout.
export async function closeReaderBilling(env, config, session, fetcher = fetch) {
  try {
    const namespace = launchCommerceNamespace(env);
    const subject = await billingIdentity(config, session);
    let fields = {subject};
    for (;;) {
      if (session.expiresAt <= Date.now()) return failure("Sign in again to finish deleting your account.", 401);
      const next = await nextAccountClosure(namespace, fields);
      if (!next.ok) throw new Error("Could not check billing");
      const {order} = await next.json();
      // Only an explicit empty ledger authorizes deletion, including for a free reader.
      if (order === null) return null;
      if (!order || !order.id || !["monthly", "one-time"].includes(order.kind)) throw new Error("Invalid ledger response");
      const progress = await closeOrder(order, env, fetcher);
      if (progress === false) {
        const minutes = Math.max(1, Math.ceil((order.expiresAt - Date.now()) / 60000));
        return failure(`A recent checkout is still being confirmed. Retry deletion in ${minutes} minute${minutes === 1 ? "" : "s"}. Your account is still available.`, 409);
      }
      fields = progress === true ? {subject, closedOrderId: order.id} : {subject, scannedOrderId: order.id, scanCursor: progress};
    }
  } catch {
    return failure("Billing closure could not be confirmed. Your account and stories are still available. Retry deleting your account.");
  }
}
