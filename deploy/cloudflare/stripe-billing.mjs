import { launchCommerceNamespace, readStripePayment, reverseCheckout, settleCheckout, settleSubscription, updateSubscriptionLifecycle } from "./commerce.mjs";
import { APP_ORIGIN } from "./public-auth.mjs";

export const STRIPE_WEBHOOK_PATH = "/api/billing/stripe/webhook";
export const STRIPE_API_VERSION = "2026-11-18.endive";
const LEGACY_STRIPE_VERSION = "2024-06-20";
const requestVersion = env => env.STRIPE_MODE === "test" ? STRIPE_API_VERSION : LEGACY_STRIPE_VERSION;
const STRIPE_ORIGIN = "https://api.stripe.com";
const ORDER_METADATA = "satinlore_checkout";
const SOURCE_METADATA = "satinlore_reader";
const maxPayload = 256 * 1024;
const orderId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const currency = /^[a-z]{3}$/u;
const signaturePattern = /^[a-f0-9]{64}$/u;
const encoder = new TextEncoder();
const webhookTypes = new Set(["payment_intent.succeeded", "invoice.payment_succeeded", "invoice.payment_failed", "customer.subscription.updated",
  "customer.subscription.deleted", "refund.created", "refund.updated", "charge.dispute.closed"]);

export function stripeIdentifier(value, prefix) {
  return typeof value === "string" && value.startsWith(`${prefix}_`) && /^[A-Za-z0-9_]{1,96}$/u.test(value) && value.length > prefix.length + 1;
}

const paymentId = value => stripeIdentifier(value, "pi");
const subscriptionId = value => stripeIdentifier(value, "sub");
const invoiceId = value => stripeIdentifier(value, "in");
const positive = value => Number.isSafeInteger(value) && value > 0 && value <= 100_000_000;
const time = value => Number.isSafeInteger(value) && value >= 1_000_000_000 && value < 10_000_000_000 ? value * 1000 : null;

function stripeKeyConfigured(env) {
  return (env.BETA_PREVIEW_PREFIX !== "/beta" || env.STRIPE_MODE === "test") &&
    ["test", "live"].includes(env.STRIPE_MODE) && typeof env.STRIPE_SECRET_KEY === "string" &&
    /^(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{12,240}$/u.test(env.STRIPE_SECRET_KEY) && env.STRIPE_SECRET_KEY.split("_")[1] === env.STRIPE_MODE;
}

export function stripeConfigured(env) {
  return stripeKeyConfigured(env) && /^whsec_[A-Za-z0-9_-]{16,240}$/u.test(env.STRIPE_WEBHOOK_SECRET ?? "") &&
    (env.STRIPE_PORTAL_CONFIGURATION_ID === undefined || stripeIdentifier(env.STRIPE_PORTAL_CONFIGURATION_ID, "bpc"));
}

async function boundedText(message, limit = maxPayload) {
  const declared = message.headers.get("Content-Length");
  if ((declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > limit)) || !message.body) throw new Error("Invalid Stripe payload");
  const reader = message.body.getReader();
  const decoder = new TextDecoder("utf-8", {fatal: true});
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); }, 5000);
  let result = "", bytes = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (timedOut) throw new Error("Stripe payload timed out");
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("Stripe payload too large");
      result += decoder.decode(value, {stream: true});
    }
    return result + decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { clearTimeout(timeout); reader.releaseLock(); }
}

export async function stripeRequest(env, path, body, fetcher, idempotencyKey, method = body ? "POST" : "GET") {
  if (!stripeKeyConfigured(env)) throw new Error("Stripe API not configured");
  const headers = {Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Stripe-Version": requestVersion(env)};
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (body) headers["Content-Type"] = "application/x-www-form-urlencoded";
  const response = await fetcher(`${STRIPE_ORIGIN}/v1/${path}`, {method, headers, redirect: "manual",
    signal: AbortSignal.timeout(8000), ...(body ? {body: new URLSearchParams(body)} : {})});
  if (!response.ok) throw new Error("Stripe request failed");
  const value = JSON.parse(await boundedText(response));
  if (!value || typeof value !== "object" || (value.object !== "list" && value.livemode !== (env.STRIPE_MODE === "live"))) {
    throw new Error("Unexpected Stripe response");
  }
  return value;
}

function hostedUrl(value, checkoutSessionId = null) {
  const portal = checkoutSessionId === null;
  const url = typeof value === "string" && value.length <= 4096 ? URL.parse(value) : null;
  const host = portal ? "https://billing.stripe.com" : "https://checkout.stripe.com";
  if (!url || url.origin !== host || url.username || url.password) throw new Error("Unexpected Stripe destination");
  if (portal) {
    const secretPath = url.pathname === "/p/session" || url.pathname === "/p/session/flow";
    const validPortal = secretPath
      ? url.searchParams.size === 1 && /^[A-Za-z0-9_-]+$/u.test(url.searchParams.get("secret") ?? "")
      : /^\/p\/session\/[A-Za-z0-9_-]+$/u.test(url.pathname) && !url.search;
    if (!validPortal || url.hash) throw new Error("Unexpected Stripe destination");
  } else if (url.search || (url.pathname !== `/c/pay/${checkoutSessionId}` && url.pathname !== `/g/pay/${checkoutSessionId}`)) {
    throw new Error("Unexpected Stripe destination");
  }
  return url.href;
}

function stripeBillingUrl(env) {
  return `${APP_ORIGIN}${env.BETA_PREVIEW_PREFIX === "/beta" ? "/beta" : ""}/billing`;
}

export async function stripeCheckout(checkout, plan, env, fetcher = fetch) {
  const monthly = plan.kind === "monthly";
  const data = monthly ? "subscription_data" : "payment_intent_data";
  const returnUrl = stripeBillingUrl(env);
  const body = {
    mode: monthly ? "subscription" : "payment",
    [requestVersion(env) === STRIPE_API_VERSION ? "allowed_payment_method_types[0]" : "payment_method_types[0]"]: "card",
    client_reference_id: checkout.id,
    success_url: `${returnUrl}?order=${checkout.id}`,
    cancel_url: `${returnUrl}?order=${checkout.id}&cancelled=1`,
    expires_at: String(Math.floor(checkout.expiresAt / 1000)),
    [`${data}[metadata][${ORDER_METADATA}]`]: checkout.id,
    [`${data}[metadata][${SOURCE_METADATA}]`]: "v1",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": checkout.currency.toLowerCase(),
    "line_items[0][price_data][unit_amount]": String(checkout.amountMinor),
    "line_items[0][price_data][product_data][name]": plan.name,
  };
  if (monthly) body["line_items[0][price_data][recurring][interval]"] = "month";
  const session = await stripeRequest(env, "checkout/sessions", body, fetcher, `satinlore-checkout-${checkout.id}`);
  const sessionMode = typeof session.id === "string" && /^cs_(test|live)_[a-zA-Z0-9_]+$/u.exec(session.id)?.[1];
  if (sessionMode !== env.STRIPE_MODE || session.object !== "checkout.session" || session.mode !== body.mode || session.client_reference_id !== checkout.id ||
      (requestVersion(env) === LEGACY_STRIPE_VERSION && session.adaptive_pricing?.enabled === true) ||
      session.amount_total !== checkout.amountMinor || session.currency !== body["line_items[0][price_data][currency]"]) {
    throw new Error("Stripe checkout does not match confirmed pricing");
  }
  return hostedUrl(session.url, session.id);
}

export async function stripePendingCheckout(subscription, env, fetcher = fetch) {
  const id = subscription.resumeSessionId;
  if (env.STRIPE_MODE !== "test" || !/^cs_test_[A-Za-z0-9_]+$/u.test(id)) throw new Error("Invalid sandbox session");
  const session = await stripeRequest(env, `checkout/sessions/${id}`, null, fetcher);
  if (session.object !== "checkout.session" || session.id !== id || session.client_reference_id !== subscription.id ||
      session.mode !== "subscription" || session.amount_total !== subscription.rebillAmountMinor ||
      session.currency !== subscription.currency.toLowerCase()) return null;
  if (session.status === "expired") return {status: "expired"};
  if (session.status !== "open" || !Number.isSafeInteger(session.expires_at) || session.expires_at * 1000 <= Date.now()) return null;
  return {status: "open", url: hostedUrl(session.url, id)};
}

const debtOrder = metadata => metadata?.[SOURCE_METADATA] === "v1" && orderId.test(metadata[ORDER_METADATA]) ? metadata[ORDER_METADATA] : null;

async function ownedSubscription(id, order, env, fetcher) {
  const subscription = await stripeRequest(env, `subscriptions/${id}`, null, fetcher);
  if (subscription.object !== "subscription" || subscription.id !== id || debtOrder(subscription.metadata) !== order) {
    throw new Error("Invalid Stripe subscription lookup");
  }
  return subscription;
}

export async function stripeCancelUrl(subscription, env, fetcher = fetch) {
  if (!subscriptionId(subscription.providerSaleId)) throw new Error("Invalid Stripe subscription");
  const live = await ownedSubscription(subscription.providerSaleId, subscription.id, env, fetcher);
  if (!stripeIdentifier(live.customer, "cus") || live.status === "canceled" || live.cancel_at_period_end === true ||
      (requestVersion(env) === STRIPE_API_VERSION && live.cancel_at != null)) {
    throw new Error("Stripe subscription is unavailable");
  }
  const returnUrl = stripeBillingUrl(env);
  const body = {customer: live.customer, return_url: returnUrl, "flow_data[type]": "subscription_cancel",
    "flow_data[subscription_cancel][subscription]": live.id, "flow_data[after_completion][type]": "redirect",
    "flow_data[after_completion][redirect][return_url]": returnUrl,
    ...(env.STRIPE_PORTAL_CONFIGURATION_ID ? {configuration: env.STRIPE_PORTAL_CONFIGURATION_ID} : {})};
  const portal = await stripeRequest(env, "billing_portal/sessions", body, fetcher);
  if (portal.object !== "billing_portal.session" || portal.customer !== live.customer) throw new Error("Invalid Stripe portal");
  return hostedUrl(portal.url);
}

function sameHex(a, b) {
  let difference = 0;
  for (let index = 0; index < b.length; index++) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

async function signatureRejection(header, body, secret) {
  if (!header || header.length > 2048) return "signature_header";
  const timestamps = [], signatures = [];
  for (const item of header.split(",")) {
    const [key, value] = item.trim().split("=", 2);
    if (key === "t") timestamps.push(value);
    if (key === "v1" && signaturePattern.test(value ?? "")) signatures.push(value);
  }
  const [timestamp] = timestamps;
  if (timestamps.length !== 1 || !/^\d{10}$/u.test(timestamp ?? "") || !signatures.length) return "signature_header";
  if (Math.abs(Date.now() - Number(timestamp) * 1000) > 5 * 60_000) return "signature_timestamp";
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`));
  const expected = Array.from(new Uint8Array(signed), byte => byte.toString(16).padStart(2, "0")).join("");
  return signatures.reduce((match, signature) => sameHex(signature, expected) || match, false) ? null : "signature_mismatch";
}

const ledgerFields = (id, providerSaleId, providerTransactionId, amountMinor, iso) => ({id, providerSaleId, providerTransactionId,
  eventId: `stripe:${providerTransactionId}`, amountMinor, currency: iso.toUpperCase()});

async function invoicePayments(filter, env, fetcher) {
  const params = new URLSearchParams({...filter, status: "paid", limit: "2"});
  const list = await stripeRequest(env, `invoice_payments?${params}`, null, fetcher);
  if (list.object !== "list" || list.has_more !== false || !Array.isArray(list.data) || list.data.length > 1) {
    throw new Error("Ambiguous Stripe invoice payments");
  }
  return list.data[0] ?? null;
}

async function invoicePayment(invoice, version, env, fetcher) {
  const modern = version === STRIPE_API_VERSION;
  const details = modern ? (invoice.parent?.type === "subscription_details" ? invoice.parent.subscription_details : null) : invoice.subscription_details;
  const id = debtOrder(details?.metadata);
  if (!id || !["subscription_create", "subscription_cycle"].includes(invoice.billing_reason)) return null;
  const subscription = modern ? details.subscription : invoice.subscription;
  const [line] = invoice.lines?.data ?? [];
  const periodStart = time(line?.period?.start), periodEnd = time(line?.period?.end);
  const lineDetails = line?.parent?.subscription_item_details;
  const validLine = modern ? line?.parent?.type === "subscription_item_details" && lineDetails?.proration === false &&
    lineDetails.subscription === subscription : line?.type === "subscription" && line.proration === false;
  if (invoice.object !== "invoice" || invoice.status !== "paid" || invoice.collection_method !== "charge_automatically" ||
      !invoiceId(invoice.id) || !subscriptionId(subscription) || !positive(invoice.amount_paid) || !currency.test(invoice.currency) ||
      invoice.lines?.has_more !== false || invoice.lines.data.length !== 1 || !validLine || line.amount !== invoice.amount_paid ||
      line.currency !== invoice.currency || !periodStart || !periodEnd || periodStart >= periodEnd) throw new Error("Invalid Stripe invoice");

  let intent = invoice.payment_intent;
  if (modern) {
    // A paid Invoice can include funds received outside Stripe. Bind exactly one paid card intent covering the full amount.
    const payment = await invoicePayments({invoice: invoice.id}, env, fetcher);
    if (payment?.object !== "invoice_payment" || payment.invoice !== invoice.id || payment.status !== "paid" ||
        payment.livemode !== (env.STRIPE_MODE === "live") || payment.payment?.type !== "payment_intent" ||
        payment.currency !== invoice.currency || payment.amount_paid !== invoice.amount_paid) throw new Error("Invalid Stripe invoice payment");
    intent = payment.payment.payment_intent;
  } else if (invoice.paid !== true || invoice.paid_out_of_band === true) {
    throw new Error("Unverified Stripe invoice");
  }
  if (!paymentId(intent)) throw new Error("Invalid Stripe payment intent");
  return {...ledgerFields(id, subscription, invoice.id, invoice.amount_paid, invoice.currency),
    periodStart, periodEnd, renewal: invoice.billing_reason === "subscription_cycle", paymentId: intent};
}

async function reversalTarget(namespace, id, env, fetcher) {
  const result = await readStripePayment(namespace, {paymentId: id});
  if (!result.ok) throw new Error("Payment lookup unavailable");
  const {payment} = await result.json();
  if (payment) return payment;
  // A reversal can precede the payment webhook. Resolve the same order through Stripe's own records.
  const intent = await stripeRequest(env, `payment_intents/${id}`, null, fetcher);
  if (intent.object !== "payment_intent" || intent.id !== id) throw new Error("Invalid payment lookup");
  const ownOrder = debtOrder(intent.metadata);
  if (ownOrder) return {id: ownOrder, kind: "one-time", providerSaleId: id, providerTransactionId: id};
  const version = requestVersion(env);
  let invoiceRef = intent.invoice;
  if (version === STRIPE_API_VERSION) {
    const allocation = await invoicePayments({"payment[type]": "payment_intent", "payment[payment_intent]": id}, env, fetcher);
    if (!allocation) return null;
    if (allocation.object !== "invoice_payment" || allocation.payment?.type !== "payment_intent" ||
        allocation.payment.payment_intent !== id || allocation.status !== "paid" || !invoiceId(allocation.invoice)) {
      throw new Error("Invalid payment allocation");
    }
    invoiceRef = allocation.invoice;
  }
  if (!invoiceId(invoiceRef)) return null;
  const invoice = await stripeRequest(env, `invoices/${invoiceRef}`, null, fetcher);
  if (invoice.id !== invoiceRef) throw new Error("Invalid invoice lookup");
  const paid = await invoicePayment(invoice, version, env, fetcher);
  if (paid && paid.paymentId !== id) throw new Error("Invalid invoice payment lookup");
  return paid && {...paid, kind: "monthly"};
}

export async function handleStripeWebhook(request, env, fetcher = fetch) {
  // Only fixed, local reason codes enter the beta log. Response bodies stay generic in every mode.
  const failure = (status, reason) => {
    if (env.BETA_PREVIEW_PREFIX === "/beta" && env.STRIPE_MODE === "test") {
      console.warn({event: "stripe_webhook_rejected", reason});
    }
    return new Response(status >= 500 ? "Reconciliation unavailable" : "Invalid Stripe event", {status});
  };
  if (env.LAUNCH_PAYMENT_PROVIDER !== "stripe" || !stripeConfigured(env) || !env.COMMERCE) return failure(503, "provider_config");
  if (request.method !== "POST") return new Response("Method not allowed", {status: 405, headers: {Allow: "POST"}});
  if (new URL(request.url).search) return failure(400, "request_query");
  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return failure(400, "request_content_type");
  }
  let raw, event;
  try { raw = await boundedText(request); } catch { return failure(400, "body_read_failed"); }
  try {
    const reason = await signatureRejection(request.headers.get("Stripe-Signature"), raw, env.STRIPE_WEBHOOK_SECRET);
    if (reason) return failure(400, reason);
  } catch { return failure(503, "signature_verifier"); }
  try { event = JSON.parse(raw); } catch { return failure(400, "body_json"); }
  if (event?.object !== "event" || !stripeIdentifier(event.id, "evt") || !time(event.created) ||
      typeof event.type !== "string" || !event.type) return failure(400, "event_shape");
  if (event.livemode !== (env.STRIPE_MODE === "live")) return failure(400, "event_mode");
  if (event.api_version !== requestVersion(env) && event.api_version !== LEGACY_STRIPE_VERSION) return failure(400, "event_api_version");
  if (event.account) return failure(400, "event_account");
  if (!webhookTypes.has(event.type)) return new Response(null, {status: 204});
  const value = event.data?.object;
  if (!value || typeof value !== "object" || Array.isArray(value)) return failure(400, "provider_event");
  const namespace = launchCommerceNamespace(env);
  let result;
  try {
    if (event.type === "payment_intent.succeeded") {
      const id = debtOrder(value.metadata);
      if (id) {
        if (value.object !== "payment_intent" || value.status !== "succeeded" || !paymentId(value.id) || !positive(value.amount_received) ||
            value.amount_received !== value.amount || !currency.test(value.currency)) return failure(400, "provider_event");
        result = await settleCheckout(namespace, {...ledgerFields(id, value.id, value.id, value.amount_received, value.currency), paymentId: value.id});
      }
    } else if (event.type === "invoice.payment_succeeded") {
      const paid = await invoicePayment(value, event.api_version, env, fetcher);
      if (paid) result = await settleSubscription(namespace, paid);
    } else if (event.type === "invoice.payment_failed") {
      // The paid period already expires on schedule. Stripe can retry this invoice and later send a successful payment.
      if (value.object !== "invoice" || !invoiceId(value.id)) return failure(400, "provider_event");
    } else if (["customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)) {
      const id = debtOrder(value.metadata);
      if (id) {
        if (value.object !== "subscription" || !subscriptionId(value.id)) return failure(400, "provider_event");
        const previous = event.data?.previous_attributes ?? {};
        const deletion = event.type === "customer.subscription.deleted";
        const modern = event.api_version === STRIPE_API_VERSION;
        const dateChanged = modern && Object.hasOwn(previous, "cancel_at") && previous.cancel_at !== value.cancel_at;
        const flagChanged = typeof previous.cancel_at_period_end === "boolean" && previous.cancel_at_period_end !== value.cancel_at_period_end;
        if (deletion || dateChanged || flagChanged) {
          let action = "expire", periodEnd = null;
          if (!deletion) {
            const item = value.items?.has_more === false && value.items.data?.length === 1 ? value.items.data[0] : null;
            const itemEnd = time(modern ? item?.current_period_end : value.current_period_end);
            const cancelAt = modern && value.cancel_at != null ? time(value.cancel_at) : null;
            if (typeof value.cancel_at_period_end !== "boolean" || !itemEnd || (modern && value.cancel_at != null && !cancelAt) ||
                (dateChanged && !Object.hasOwn(value, "cancel_at"))) return failure(400, "provider_event");
            if (dateChanged) {
              // Stripe timestamps have one-second precision. Check the current schedule before accepting an out-of-order update.
              const current = await ownedSubscription(value.id, id, env, fetcher);
              if (current.status === "canceled" || current.cancel_at !== value.cancel_at ||
                  current.cancel_at_period_end !== value.cancel_at_period_end) return new Response(null, {status: 204});
            }
            action = cancelAt || value.cancel_at_period_end ? "cancel" : "uncancel";
            periodEnd = cancelAt ?? itemEnd;
          }
          result = await updateSubscriptionLifecycle(namespace, {id, providerSaleId: value.id,
            eventId: `stripe:${event.id}`, occurredAt: time(event.created), event: action, periodEnd});
        }
      }
    } else {
      const dispute = event.type === "charge.dispute.closed";
      const accepted = dispute ? value.status === "lost" : value.status === "succeeded";
      if (accepted) {
        const validId = dispute ? stripeIdentifier(value.id, "du") || stripeIdentifier(value.id, "dp") : stripeIdentifier(value.id, "re");
        if (value.payment_intent === null) return new Response(null, {status: 204});
        if (value.object !== (dispute ? "dispute" : "refund") || !validId ||
            !paymentId(value.payment_intent) || !positive(value.amount) || !currency.test(value.currency)) return failure(400, "provider_event");
        const target = await reversalTarget(namespace, value.payment_intent, env, fetcher);
        if (target) result = await reverseCheckout(namespace, {...ledgerFields(target.id, target.providerSaleId, value.id, value.amount, value.currency),
          kind: target.kind, parentTransactionId: target.providerTransactionId, reason: dispute ? "chargeback" : "refund"});
      }
    }
    if (!result || result.ok) return new Response(null, {status: 204});
    return failure(result.status, "provider_reconciliation");
  } catch { return failure(503, "provider_reconciliation"); }
}
