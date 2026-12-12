import {appBasePath, appFetch, appPath} from "./access.mjs";

const node = id => document.getElementById(id);
const status = node("billing-status");
const privateView = node("billing-private");
const reconnect = node("billing-reconnect");
const readerPage = document.querySelector('meta[name="satinlore-reader-page"]')?.content;
const sessionKey = (appPath("/") === "/beta/" ? "preview." : "") + "satinlore.public-session-change";
const form = node("plan-form");
const promo = node("promotion");
const checkPrice = node("check-price");
const checkout = node("checkout");
const quoteStatus = node("quote-status");
const refresh = node("refresh-usage");
const resumeCheckout = node("resume-checkout");
const cancel = node("show-cancel-subscription");
const confirmCancel = node("cancel-subscription");
const backCancel = node("back-cancel-subscription");
const cancelPanel = node("subscription-cancel");
const subscriptionMessage = node("subscription-message");

const preview = appBasePath() === "/beta";
const billingReadApi = preview ? "/api/billing" : "/api/account/billing";
const url = new URL(window.location.href);
const referral = url.searchParams.get("ref")?.toUpperCase() ?? "";
const ref = /^[A-Z0-9][A-Z0-9_-]{1,31}$/u.test(referral) ? referral : "";
const orderParam = url.searchParams.get("order") ?? "";
const order = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(orderParam) ? orderParam : "";
const format = new Intl.NumberFormat(undefined, {maximumFractionDigits: 2});
const NANO_USD_PER_CREDIT = 10_000_000;
const plansById = new Map();
let purchasesOpen = false;
let approved = null, sequence = 0, checking = false, subscription = null, signedIn = false;

async function api(path, body) {
  const headers = {};
  if (readerPage) headers["X-SatinLore-Reader-Page"] = readerPage;
  if (body) headers["Content-Type"] = "application/json";
  const response = await appFetch(path, {
    headers,
    credentials: "same-origin", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
    ...(body ? {method: "POST", body: JSON.stringify(body)} : {}),
  });
  const value = await response.json();
  if (!response.ok) {
    const error = new Error(typeof value?.error === "string" && value.error.length <= 200 ? value.error : "Please try again.");
    error.status = response.status;
    throw error;
  }
  return value;
}

function cost(currency, minor) {
  return new Intl.NumberFormat(undefined, {style: "currency", currency}).format(minor / 100);
}

function credits(nanos) {
  const value = nanos / NANO_USD_PER_CREDIT;
  return value > 0 && value < .01 ? `<${format.format(.01)}` : format.format(value);
}

function displayDate(timestamp) {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return "";
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, {timeZone: "UTC", dateStyle: "long"});
}

async function usage() {
  const state = await api("/api/account/usage");
  if (!state.enabled) { node("usage-section").hidden = true; return; }
  if (state.unit !== "nano_usd") throw new Error("Usage could not be loaded.");
  const subscriptionCredits = state.subscription?.remaining ?? 0;
  const packCredits = state.credits.remaining;
  const balance = packCredits + subscriptionCredits;
  node("credit-remaining").textContent = credits(balance);
  const availability = node("analysis-availability");
  availability.hidden = state.available !== false;
  if (!availability.hidden) {
    const reason = balance === 0 ? "You have no credits available for AI analysis." :
      state.month.remaining === 0 ? "You have reached your monthly AI usage limit." : "AI analysis is temporarily unavailable.";
    availability.textContent = reason + " You can keep reading.";
  }
  node("month-used").textContent = credits(state.month.used);
  node("month-limit").textContent = credits(state.month.limit);
  const paidThrough = displayDate(state.subscription?.endsAt);
  const breakdown = node("credit-breakdown");
  breakdown.hidden = !paidThrough;
  breakdown.textContent = paidThrough ?
    `${credits(subscriptionCredits)} subscription credits through ${paidThrough} (UTC). ${credits(packCredits)} other credits.` : "";
  const next = displayDate(state.month.endsAt);
  node("usage-note").textContent = next ?
    `The usage limit resets on ${next} (UTC). Analysis in progress can temporarily reserve credits.` :
    "Analysis in progress can temporarily reserve credits.";
  node("usage-section").hidden = false;
}

function selectedPlan() {
  return plansById.get(form.querySelector('input[name="billing-plan"]:checked')?.value)?.plan;
}

function invalidate() {
  ++sequence;
  approved = null;
  checkout.disabled = true;
  quoteStatus.textContent = "";
}

function updatePlans() {
  const before = selectedPlan();
  const monthlyUnavailable = subscription?.renews === true || subscription?.status === "pending" ||
    subscription?.paidThrough > Date.now();
  for (const {plan, input} of plansById.values()) {
    input.disabled = !purchasesOpen || monthlyUnavailable && plan.kind === "monthly";
    if (input.disabled) input.checked = false;
  }
  if (!selectedPlan()) {
    const first = Array.from(plansById.values()).find(({input}) => !input.disabled);
    if (first) first.input.checked = true;
  }
  const selected = selectedPlan();
  if (before?.id !== selected?.id) invalidate();
  node("monthly-plan-note").textContent = monthlyUnavailable ? "Check your current subscription status above." :
    "Renews monthly until canceled.";
  node("billing-promo").hidden = selected?.kind !== "one-time";
  checkPrice.disabled = checking || !selected;
  node("plans-section").hidden = !plansById.size;
}

function planOption(plan, group) {
  const input = document.createElement("input");
  input.type = "radio";
  input.name = "billing-plan";
  input.value = plan.id;

  const details = document.createElement("span");
  const name = document.createElement("strong");
  name.textContent = plan.name;
  const price = document.createElement("span");
  price.className = "billing-option-price";
  price.textContent = cost(plan.currency, plan.amountMinor) + (plan.kind === "monthly" ? " / month" : "");
  const allowance = document.createElement("span");
  allowance.className = "billing-option-credits";
  const perHundred = cost(plan.currency, plan.amountMinor * 100 * NANO_USD_PER_CREDIT / plan.credits);
  allowance.textContent = `${credits(plan.credits)} credits${plan.kind === "monthly" ? " per month" : ""} · ${perHundred} per 100 credits`;
  details.append(name, price, allowance);

  const label = document.createElement(purchasesOpen ? "label" : "div");
  label.className = "billing-option";
  if (purchasesOpen) label.append(input);
  label.append(details);
  node(group).append(label);
  plansById.set(plan.id, {plan, input});
}

async function plans() {
  const state = await api(`${billingReadApi}/plans`);
  const wasOpen = purchasesOpen;
  purchasesOpen = state.purchasesAvailable !== false;
  checkPrice.hidden = checkout.hidden = !purchasesOpen;
  node("billing-payment-terms").hidden = !purchasesOpen;
  node("plans-legend").textContent = purchasesOpen ? "Choose a plan or credit pack" : "Plans and credit packs";
  node("checkout-note").textContent = !purchasesOpen ? "Purchases are not open yet." : state.provider === "stripe" ? "Stripe may offer a local currency at checkout. Credits appear after payment is confirmed." :
    "Credits appear after your payment is confirmed.";
  const groups = {monthly: ["monthly-plans", "monthly-options"], "one-time": ["top-up-plans", "top-up-options"]};
  const preference = selectedPlan()?.id;
  const received = state.plans.map(item => ({...item, kind: item.kind ?? "one-time"})).filter(item => Object.hasOwn(groups, item.kind));
  const current = Array.from(plansById.values(), ({plan}) => plan);
  if (wasOpen === purchasesOpen && JSON.stringify(received) === JSON.stringify(current)) return;
  plansById.clear();
  for (const [section, options] of Object.values(groups)) {
    node(section).hidden = true;
    node(options).replaceChildren();
  }
  for (const item of received) {
    const [section, options] = groups[item.kind];
    planOption(item, options);
    node(section).hidden = false;
  }
  const preferred = plansById.get(preference);
  if (preferred) preferred.input.checked = true;
  invalidate();
  updatePlans();
}

async function readOrder() {
  if (!orderParam && url.searchParams.get("cancelled") !== "1") return;
  node("order-section").hidden = false;
  const result = node("order-status");
  if (!orderParam) {
    result.textContent = "Checkout was closed.";
    return;
  }
  try {
    if (!order) throw new Error();
    const {checkout: saved} = await api(`/api/billing/order?id=${order}`);
    const descriptions = {
      paid: "Payment confirmed.",
      refunded: "This payment was refunded.",
      "charged-back": "This payment was reversed.",
      "partially-refunded": "This payment was partly refunded.",
      pending: url.searchParams.get("cancelled") === "1" ? "You left checkout. Payment hasn’t been confirmed." :
        "Waiting for payment confirmation. Refresh usage to check again.",
    };
    result.textContent = descriptions[saved.status] ?? "This order is closed. Contact support if you were charged.";
  } catch {
    result.textContent = "The order could not be confirmed. Sign in to the account that made the purchase, then refresh usage.";
  }
}

function renderSubscription(value) {
  const priorId = subscription?.id;
  if (priorId !== value?.id || subscription?.canResumeCheckout !== value?.canResumeCheckout) subscriptionMessage.textContent = "";
  subscription = value;
  const state = node("subscription-status"), details = node("subscription-details");
  const paidThrough = displayDate(value?.paidThrough);
  const renews = value?.renews === true;
  const labels = {
    active: "Active",
    pending: "Waiting for payment confirmation",
    "past-due": "Renewal not yet confirmed",
    canceled: "Renewal canceled",
    cancelled: paidThrough ? "Renewal canceled" : "Checkout closed",
    expired: "Ended",
    refunded: "Payment refunded",
    "charged-back": "Payment reversed",
    "requires-review": "Payment needs review",
  };
  state.textContent = value ? labels[value.status] ?? "Subscription status unavailable" : "You have no subscription.";
  // An elapsed period alone cannot tell us why the next payment is unconfirmed.
  const awaitingRenewal = value?.status === "past-due";
  const ended = awaitingRenewal || value?.status === "expired" ||
    (value?.status !== "active" && value?.paidThrough <= Date.now());
  const price = renews ? `${cost(value.currency, value.rebillAmountMinor)} per month.` : "";
  const period = paidThrough ? `Your paid period ${ended ? "ended" : "ends"} on ${paidThrough} (UTC).` : "";
  details.textContent = [price, period].filter(Boolean).join(" ");
  node("subscription-recovery").hidden = !awaitingRenewal;
  if (!renews || priorId !== value.id) cancelPanel.hidden = true;
  cancel.hidden = !renews || !cancelPanel.hidden;
  node("subscription-section").hidden = false;
  updatePlans();
}

async function readSubscription() {
  const state = await api(`${billingReadApi}/subscription`);
  renderSubscription(state.subscription);
}

function providerUrl(value, purpose) {
  const target = typeof value === "string" && value.length <= 4096 ? URL.parse(value) : null;
  if (target && !target.username && !target.password) {
    // Stripe Checkout includes an opaque session fragment in the hosted URL.
    if ((purpose === "checkout" || purpose === "resume") && target.origin === "https://checkout.stripe.com" && !target.search) {
      const mode = /^\/[cg]\/pay\/cs_(test|live)_[A-Za-z0-9_]+$/.exec(target.pathname)?.[1];
      if (mode === (preview ? "test" : "live")) return target.href;
    }
    if (purpose === "cancellation" && target.origin === "https://billing.stripe.com" && !target.hash) {
      if (target.pathname === "/p/session" || target.pathname === "/p/session/flow") {
        const secret = target.searchParams.get("secret");
        if (target.searchParams.size === 1 && /^[A-Za-z0-9_-]+$/.test(secret ?? "")) return target.href;
      } else if (/^\/p\/session\/[A-Za-z0-9_-]+$/.test(target.pathname) && !target.search) return target.href;
    }
    // Existing staged Verotel records can still open their own hosted pages.
    const legacyPath = purpose === "checkout" ? "/startorder" : "/cancel-subscription";
    if (purpose !== "resume" && target.origin === "https://secure.verotel.com" && target.pathname === legacyPath && !target.hash) return target.href;
  }
  throw new Error("The payment page could not be opened. Please try again.");
}

form.addEventListener("input", () => {
  invalidate();
  updatePlans();
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  const plan = selectedPlan();
  if (!purchasesOpen || !plan || checking) return;
  invalidate();
  const version = sequence;
  const promotion = plan.kind === "one-time" ? promo.value.trim() : "";
  const body = {planId: plan.id, ...(promotion ? {promo: promotion} : {}), ...(ref ? {ref} : {})};
  checking = true;
  checkPrice.disabled = true;
  try {
    const {quote} = await api("/api/billing/quote", body);
    if (version !== sequence) return;
    const kind = quote?.kind ?? "one-time";
    const monthly = kind === "monthly";
    if (kind !== plan.kind || !Number.isSafeInteger(quote?.amountMinor) || quote.amountMinor < 1 ||
        !Number.isSafeInteger(quote.credits) || quote.credits < 1 || quote.currency !== plan.currency ||
        monthly && (!Number.isSafeInteger(quote.rebillAmountMinor) || quote.rebillAmountMinor < 1)) {
      throw new Error("The plan price could not be confirmed. Please try again.");
    }
    approved = {...body, idempotencyKey: crypto.randomUUID(), expectedAmountMinor: quote.amountMinor,
      expectedCurrency: quote.currency, expectedCredits: quote.credits, expectedKind: kind,
      ...(monthly ? {expectedRebillAmountMinor: quote.rebillAmountMinor} : {})};
    const quantity = credits(quote.credits), price = cost(quote.currency, quote.amountMinor);
    quoteStatus.textContent = monthly ?
      `${quantity} credits per month. ${price} today, then ${cost(quote.currency, quote.rebillAmountMinor)} per month until canceled.` :
      `${quantity} credits for ${price}. One-time payment.`;
    checkout.disabled = false;
  } catch (error) {
    if (version === sequence) quoteStatus.textContent = error.message;
  } finally {
    checking = false;
    checkPrice.disabled = !selectedPlan();
  }
});

checkout.addEventListener("click", async () => {
  if (!purchasesOpen || !approved || checkout.disabled || privateView.hidden) return;
  const request = approved;
  const account = checkVersion;
  checkout.disabled = true;
  try {
    const outcome = await api("/api/billing/checkout", request);
    if (approved === request && account === checkVersion) window.location.assign(providerUrl(outcome.checkoutUrl, "checkout"));
  } catch (error) {
    if (approved !== request) return;
    checkout.disabled = false;
    quoteStatus.textContent = error.message;
  }
});

function canResume() {
  return purchasesOpen && subscription?.provider === "stripe" && subscription.status === "pending" &&
    subscription.canResumeCheckout === true && Boolean(subscription.id);
}

resumeCheckout.addEventListener("click", async () => {
  if (resumeCheckout.hidden || resumeCheckout.disabled || privateView.hidden || !canResume()) return;
  const id = subscription.id;
  const account = checkVersion;
  const current = () => account === checkVersion && subscription?.id === id && !resumeCheckout.hidden && canResume();
  resumeCheckout.disabled = true;
  subscriptionMessage.textContent = "Opening your checkout…";
  try {
    const {checkoutUrl} = await api("/api/billing/resume-checkout", {id});
    if (current()) return window.location.assign(providerUrl(checkoutUrl, "resume"));
  } catch (error) {
    if (current() && (error.status === 404 || error.status === 409)) await refreshAccount();
    if (current()) subscriptionMessage.textContent = error.message;
  }
  if (account === checkVersion) resumeCheckout.disabled = false;
});

cancel.addEventListener("click", () => {
  cancelPanel.hidden = false;
  cancel.hidden = true;
  subscriptionMessage.textContent = "";
  confirmCancel.focus();
});
backCancel.addEventListener("click", () => {
  cancelPanel.hidden = true;
  cancel.hidden = false;
  cancel.focus();
});
confirmCancel.addEventListener("click", async () => {
  if (subscription?.renews !== true || confirmCancel.disabled || privateView.hidden) return;
  const account = checkVersion;
  const id = subscription.id;
  confirmCancel.disabled = backCancel.disabled = true;
  subscriptionMessage.textContent = "";
  try {
    const {cancelUrl} = await api("/api/billing/cancel-subscription", {id, confirm: true});
    if (account === checkVersion && subscription?.id === id && subscription.renews) {
      return window.location.assign(providerUrl(cancelUrl, "cancellation"));
    }
  } catch (error) {
    if (account === checkVersion && subscription?.id === id) subscriptionMessage.textContent = error.message;
  }
  if (account === checkVersion) confirmCancel.disabled = backCancel.disabled = false;
});

function accountStatus([usageResult, subscriptionResult, , plansResult]) {
  // Both requests must agree before we offer to reopen an existing payment.
  resumeCheckout.hidden = plansResult.status !== "fulfilled" || subscriptionResult.status !== "fulfilled" || !canResume();
  if (!resumeCheckout.hidden) node("subscription-status").textContent = "Monthly checkout started";
  const messages = [];
  if (usageResult.status === "rejected") messages.push("Usage could not be loaded. Try again shortly.");
  if (subscriptionResult.status === "rejected") messages.push("Subscription status could not be loaded.");
  if (plansResult.status === "rejected") messages.push("Purchases are currently unavailable.");
  status.textContent = messages.join(" ");
}

async function refreshAccount() {
  refresh.disabled = true;
  try { accountStatus(await Promise.allSettled([usage(), readSubscription(), readOrder(), plans()])); }
  finally { refresh.disabled = false; }
}

refresh.addEventListener("click", refreshAccount);
// Keep old account information hidden until the Worker confirms this page still belongs to the reader.
let checkVersion = 0;
function concealAccount() {
  ++checkVersion;
  privateView.hidden = true;
  invalidate();
  resumeCheckout.disabled = confirmCancel.disabled = backCancel.disabled = false;
  subscriptionMessage.textContent = "";
}

async function recheckAccount() {
  if (!signedIn || document.hidden) return;
  const current = ++checkVersion;
  reconnect.hidden = true;
  try {
    // Older Worker responses lack a page binding. Reload them through the authenticated route.
    if (!readerPage) return window.location.reload();
    const access = await api("/api/access");
    if (current !== checkVersion || document.hidden) return;
    if (!access.authenticated) return window.location.reload();
    privateView.hidden = false;
    await refreshAccount();
  } catch (error) {
    if (current !== checkVersion) return;
    if ([401, 403, 409].includes(error.status)) return window.location.reload();
    status.textContent = "We couldn’t check your sign-in. Try again to view your credits.";
    reconnect.hidden = false;
  }
}

reconnect.addEventListener("click", () => window.location.reload());
window.addEventListener("storage", event => {
  if (event.key !== sessionKey) return;
  concealAccount();
  window.location.reload();
});
window.addEventListener("pagehide", concealAccount);
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  void recheckAccount();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) concealAccount();
  else void recheckAccount();
});

try {
  const access = await api("/api/access");
  signedIn = access.authenticated === true;
  node("billing-reader-link").hidden = !signedIn;
  if (!signedIn) {
    const parameters = new URLSearchParams({next: "billing", ...(ref ? {ref} : {}), ...(order ? {order} : {})});
    const signIn = node("billing-sign-in-link");
    signIn.href = appPath(`/login?${parameters}`);
    if (order) signIn.textContent = "Sign in to check your order";
    parameters.delete("order");
    node("billing-sign-up-link").href = appPath(`/signup?${parameters}`);
    node("billing-sign-up-link").hidden = Boolean(order);
    node("billing-sign-in").hidden = false;
    status.textContent = order ? "Sign in with the account that placed this order." : "Create an account or sign in to view plans and manage AI credits.";
  } else {
    refresh.hidden = false;
    privateView.hidden = document.hidden;
    await refreshAccount();
  }
} catch (error) {
  if (readerPage && error.status === 409) window.location.reload();
  else {
    status.textContent = "Plans and usage are temporarily unavailable.";
    reconnect.hidden = false;
  }
}
