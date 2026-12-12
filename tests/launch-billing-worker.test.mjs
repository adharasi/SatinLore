import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { BILLING_ADMIN_API, BILLING_API, BILLING_POSTBACK, flexPaySignature } from "../deploy/cloudflare/launch-billing.mjs";
import { LAUNCH_USAGE_PATH } from "../deploy/cloudflare/launch-usage.mjs";
import { stripeCancelUrl, stripeCheckout, stripeConfigured, STRIPE_WEBHOOK_PATH } from "../deploy/cloudflare/stripe-billing.mjs";
import { createPrivateAppWorker, LaunchUsage, PublicReaderAuth, ReaderAccount, SatinLoreCommerce } from "../deploy/cloudflare/worker.mjs";

const origin = "https://app.satinlore.com";
const beta = "https://beta.satinlore.com";
const fakeHost = "https://satinlore-test.workers.dev";
const plan = { id: "starter-top-up", name: "Starter Top-up", kind: "one-time", currency: "USD", amountMinor: 499, credits: 1_000_000_000 };
const monthly = { id: "monthly-reader", name: "SatinLore Reader", kind: "monthly", currency: "USD", amountMinor: 999,
  rebillAmountMinor: 999, credits: 2_500_000_000 };
const settings = {
  PRIVATE_APP_ENABLED: "true",
  PUBLIC_APP_ORIGIN: origin,
  PUBLIC_READER_ENABLED: "true",
  PUBLIC_READER_OTP_KEY: "1c".repeat(32),
  AUTH_SES_ACCESS_KEY_ID: "A".repeat(20),
  AUTH_SES_SECRET_ACCESS_KEY: "B".repeat(40),
  AUTH_SES_REGION: "eu-north-1",
  AUTH_SES_FROM_EMAIL: "team@example.test",
  ACCESS_TEAM_DOMAIN: "test-billing.cloudflareaccess.com",
  ACCESS_AUD: "1".repeat(64),
  FOUNDER_EMAIL: "founder@example.test",
  BETA_TESTER_EMAILS: "tester@example.test",
  LAUNCH_AI_COST_METERING_ENABLED: "true",
  LAUNCH_AI_MONTHLY_CAP_NANO_USD: "10000000000",
  LAUNCH_AI_TRIAL_NANO_USD: "50000000",
  LAUNCH_BILLING_ENABLED: "true",
  LAUNCH_BILLING_POSTBACK_ENABLED: "true",
  LAUNCH_BILLING_ADMIN_ENABLED: "true",
  VEROTEL_SHOP_ID: "97347",
  VEROTEL_SIGNATURE_KEY: "fictional-verotel-unit-test-key",
  OPENAI_API_KEY: "sk-proj-fixture-openai-key",
};
const digest = value => createHash("sha256").update(value).digest("hex");
const { privateKey, publicKey } = await generateKeyPair("RS256");
const keyResolver = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: "billing-fixture", alg: "RS256" }] });

async function accessAssertion(email) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ type: "app", email }).setIssuer(`https://${settings.ACCESS_TEAM_DOMAIN}`)
    .setAudience(settings.ACCESS_AUD).setSubject(email).setIssuedAt(now).setExpirationTime(now + 600)
    .setProtectedHeader({ alg: "RS256", kid: "billing-fixture" }).sign(privateKey);
}

function sqliteNamespace(t, DurableClass) {
  const objects = new Map();
  const get = id => {
    if (objects.has(id)) return objects.get(id);
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    let alarm = null;
    const storage = {
      sql: { exec(query, ...bindings) {
        const statement = db.prepare(query);
        if (!statement.columns().length) {
          statement.run(...bindings);
          return { toArray: () => [] };
        }
        return { toArray: () => statement.all(...bindings), one: () => statement.get(...bindings) };
      } },
      transactionSync(callback) {
        db.exec("BEGIN");
        try {
          const result = callback();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      getAlarm: async () => alarm,
      setAlarm: async value => { alarm = value; },
    };
    const instance = new DurableClass({ storage });
    const entry = { db, fetch: request => instance.fetch(request) };
    objects.set(id, entry);
    return entry;
  };
  return { idFromName: id => id, get };
}

function fixture(t, { sessionLifetime = 60_000, billingFetcher = () => assert.fail("Unexpected billing request.") } = {}) {
  const auth = sqliteNamespace(t, PublicReaderAuth);
  const db = auth.get("public-reader-auth:v1").db;
  function addSession(label, expiresAt = Date.now() + sessionLifetime) {
    const token = digest(`cookie:${label}`);
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(digest(token), `email-v1:${digest(`subject:${label}`)}`, expiresAt);
    return `__Host-satinlore-reader=${token}`;
  }
  const owner = addSession(settings.FOUNDER_EMAIL);
  const other = addSession("other@example.test");
  const expired = addSession("expired@example.test", Date.now() - 1000);
  const env = {
    ...settings,
    PUBLIC_READER_AUTH: auth,
    READER_ACCOUNTS: sqliteNamespace(t, ReaderAccount),
    COMMERCE: sqliteNamespace(t, SatinLoreCommerce),
    LAUNCH_USAGE: sqliteNamespace(t, LaunchUsage),
    SCENE_ANALYSIS_BUDGET: {idFromName() { assert.fail("The billing fixture does not consume AI quota."); }, get() {}},
    ASSETS: { async fetch(request) {
      assert.equal(request.headers.get("Cookie"), null);
      assert.equal(request.headers.get("Cf-Access-Jwt-Assertion"), null);
      return new Response(new URL(request.url).pathname);
    } },
  };
  const worker = createPrivateAppWorker({ keyResolver, billingFetcher,
    emailFetcher: () => assert.fail("The fixture does not send email."),
    analysisFetcher: () => assert.fail("The fixture does not call the analysis provider."),
  });
  function request(path, { body, cookie, host = origin, source = origin, assertion, headers = {}, flags = {},
    method = body === undefined ? "GET" : "POST", } = {}) {
    return worker.fetch(new Request(host + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { Origin: source, "Content-Type": "application/json" }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), { ...env, ...flags });
  }
  return { request, owner, other, expired };
}

async function json(response, status = 200) {
  const result = await response;
  const body = await result.json();
  assert.equal(result.status, status, JSON.stringify(body));
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  return body;
}

function quoteForm(extra = {}) {
  return { planId: plan.id, ...extra };
}

function checkoutForm(extra = {}, selected = plan) {
  return { planId: selected.id, idempotencyKey: randomUUID(), expectedAmountMinor: selected.amountMinor,
    expectedCurrency: selected.currency, expectedCredits: selected.credits, expectedKind: selected.kind,
    ...(selected.kind === "monthly" ? { expectedRebillAmountMinor: selected.rebillAmountMinor } : {}), ...extra };
}

function independentSignature(params) {
  const fields = Object.keys(params).sort().filter(key => params[key] !== "").map(key => `${key}=${params[key]}`);
  return digest([settings.VEROTEL_SIGNATURE_KEY, ...fields].join(":"));
}

function postback(params, signature = independentSignature(params)) {
  return `${BILLING_POSTBACK}?${new URLSearchParams({ ...params, signature })}`;
}

test("FlexPay 4 checkout signature matches Verotel's published example", async () => {
  // Public test vector: https://controlcenter.verotel.com/flexpay-doc/purchase.html#signature-calculation
  assert.equal(await flexPaySignature("BddJxtUBkDgFB9kj7Zwguxde4gAqha", {
    version: "4", type: "purchase", shopID: "64233", priceCurrency: "USD", priceAmount: "9.99",
    description: "Super video download", custom1: "xxyyzz", custom2: "",
  }), "ccaf2357fe330654322a1b0f3f92984b3fe2a1462d6fc5082650a00c5ada2f2a");
});

test("the hosted reader and billing require a verified account before any document is served", async t => {
  const {request, owner, expired} = fixture(t);
  const founder = await accessAssertion(settings.FOUNDER_EMAIL);
  for (const path of ["/", "/index.html", "/billing", "/billing.html"]) {
    for (const method of ["GET", "HEAD"]) {
      for (const cookie of [undefined, expired, `${owner}; ${owner}`]) {
        const response = await request(path, {method, cookie, assertion: founder});
        assert.equal(response.status, 303, path);
        assert.equal(response.headers.get("Location"), path.startsWith("/billing") ? "/login?next=billing" : "/login");
        assert.equal(response.headers.get("Cache-Control"), "no-store");
        assert.equal(await response.text(), "");
      }
      assert.equal((await request(path, {method, cookie: owner})).status, 200);
    }
  }
  for (const path of ["/static/app.mjs", "/static/billing.mjs", "/api/story-import", "/api/account/library"]) {
    await json(request(path, {assertion: founder}), 401);
  }
  const order = randomUUID();
  assert.equal((await request(`/billing?ref=sample&order=${order}&next=https://outside.test/`)).headers.get("Location"),
    `/login?ref=SAMPLE&order=${order}&next=billing`);
  assert.equal((await request("/?sign-in=feedback")).headers.get("Location"), "/login?next=feedback");
  assert.equal((await request("/index.html?next=//outside.test&ref=bad%2Fref")).headers.get("Location"), "/login");
});

test("signup serves its own document and account aliases carry only safe billing intent", async t => {
  const { request } = fixture(t);
  const order = randomUUID();
  const register = await request(`/signup?ref=partner-test&order=${order}&next=https%3A%2F%2Fexample.test`);
  assert.equal(register.status, 200);
  assert.equal(register.headers.get("Location"), null);
  assert.equal(register.headers.get("Cache-Control"), "no-store");
  assert.match(register.headers.get("X-Robots-Tag"), /noindex/);
  assert.equal(await register.text(), "/signup.html");
  const legacy = await request("/?signin=1&mode=register&ref=partner-test&next=https%3A%2F%2Fexample.test");
  assert.equal(legacy.status, 303);
  assert.equal(legacy.headers.get("Location"), "/signup?ref=PARTNER-TEST&next=billing");
  assert.equal((await request("/index.html?signin=1&mode=register&ref=bad%2Fref")).headers.get("Location"), "/signup");
  const head = await request("/signup", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  const signIn = await request(`/login?order=${order}&ref=bad%2Fcode&next=%2F%2Fexample.test`);
  assert.equal(signIn.status, 200);
  assert.equal(signIn.headers.get("Location"), null);
  assert.equal(await signIn.text(), "/signup.html");
  assert.equal((await request("/login?next=billing", { method: "HEAD" })).status, 200);
  assert.equal((await request("/login", { body: {} })).status, 404);
  assert.equal((await request("/signup", { body: {} })).status, 404);
  assert.equal((await request("/signup.html")).status, 404);
  assert.equal((await request("/signup", { host: beta })).status, 404);
  assert.equal((await request("/signup", { flags: { PUBLIC_READER_ENABLED: "false" } })).status, 404);
  assert.equal((await request("/login", { flags: { PUBLIC_READER_ENABLED: "false" } })).status, 404);
});

test("billing requires the configured app host, launch flags and an unexpired reader session", async t => {
  const { request, owner, expired } = fixture(t);
  const assertion = await accessAssertion(settings.FOUNDER_EMAIL);
  const plans = `${BILLING_API}/plans`;
  for (const [path, body] of [[plans], [`${BILLING_API}/quote`, quoteForm()], [`${BILLING_API}/checkout`, checkoutForm()],
    [`${BILLING_API}/order?id=${randomUUID()}`]]) {
    for (const cookie of [undefined, expired, `${owner}; ${owner}`]) await json(request(path, { body, cookie }), 401);
    await json(request(path, { body, assertion }), 401);
  }
  assert.deepEqual((await json(request(plans, { cookie: owner }))).plans, [monthly,
    { id: "monthly-plus", name: "SatinLore Plus", kind: "monthly", currency: "USD", amountMinor: 1999, rebillAmountMinor: 1999, credits: 5_500_000_000 },
    { id: "monthly-max", name: "SatinLore Max", kind: "monthly", currency: "USD", amountMinor: 2999, rebillAmountMinor: 2999, credits: 9_000_000_000 },
    plan,
    { id: "plus-top-up", name: "Plus Top-up", kind: "one-time", currency: "USD", amountMinor: 949, credits: 2_000_000_000 },
    { id: "stock-up", name: "Stock-up", kind: "one-time", currency: "USD", amountMinor: 1799, credits: 4_000_000_000 },
  ]);
  for (const flag of ["LAUNCH_BILLING_POSTBACK_ENABLED", "LAUNCH_AI_COST_METERING_ENABLED"]) {
    await json(request(plans, { cookie: owner, flags: { [flag]: "false" } }), 503);
  }
  await json(request(plans, { cookie: owner, flags: { OPENAI_API_KEY: undefined } }), 503);
  await json(request(plans, { assertion, host: beta }), 404);
  await json(request(plans, { assertion, host: fakeHost }), 403);
  assert.equal((await request("/billing", { host: beta, assertion })).status, 404);
  assert.equal((await request("/billing.html", { cookie: owner, flags: {
    LAUNCH_BILLING_ENABLED: "false", LAUNCH_AI_COST_METERING_ENABLED: "false",
  } })).status, 404);
  assert.equal((await request(BILLING_POSTBACK, { host: beta })).status, 404);
  assert.equal((await request(BILLING_POSTBACK, { flags: { LAUNCH_BILLING_POSTBACK_ENABLED: "false" } })).status, 404);
});

test("public billing reads retain the reader session and canonical response", async t => {
  const {request, owner, expired} = fixture(t);
  for (const resource of ["plans", "subscription"]) {
    const alias = `/api/account/billing/${resource}`;
    const canonical = `${BILLING_API}/${resource}`;
    await json(request(alias), 401);
    await json(request(alias, {cookie: expired}), 401);
    assert.deepEqual(await json(request(alias, {cookie: owner})), await json(request(canonical, {cookie: owner})));
    const unsupported = await request(alias, {cookie: owner, method: "POST"});
    assert.equal(unsupported.status, 405);
    assert.equal(unsupported.headers.get("Allow"), "GET");
  }
  await json(request("/api/account/billing/checkout", {cookie: owner, body: checkoutForm()}), 405);
});

test("the public catalogue is read-only while sales are paused", async t => {
  const {request, owner: cookie} = fixture(t);
  const flags = {LAUNCH_BILLING_ENABLED: "false", LAUNCH_BILLING_POSTBACK_ENABLED: "false",
    OPENAI_API_KEY: undefined, VEROTEL_SIGNATURE_KEY: undefined, LAUNCH_PAYMENT_PROVIDER: "stripe"};
  const canonical = `${BILLING_API}/plans`;
  const alias = "/api/account/billing/plans";
  const {plans} = await json(request(canonical, {cookie}));
  for (const path of [canonical, alias]) {
    await json(request(path, {flags}), 401);
    assert.deepEqual(await json(request(path, {flags, cookie})), {plans, purchasesAvailable: false});
    await json(request(path, {flags: {...flags, LAUNCH_PLAN_CATALOG: "invalid"}, cookie}), 503);
  }
  const betaCookie = cookie.replace("__Host-satinlore-reader", "__Secure-satinlore-beta-reader");
  await json(request(canonical, {cookie: betaCookie, flags: {...flags, BETA_PREVIEW_PREFIX: "/beta"}}), 503);
  await json(request(`${BILLING_API}/quote`, {cookie, flags, body: quoteForm()}), 503);
  await json(request(`${BILLING_API}/checkout`, {cookie, flags, body: checkoutForm()}), 503);
});

test("only founder Access can manage a promotion and checkout rechecks an owner’s quote", async t => {
  const { request, owner, other } = fixture(t);
  const assertion = await accessAssertion(settings.FOUNDER_EMAIL);
  const tester = await accessAssertion(settings.BETA_TESTER_EMAILS);
  const promotionPath = `${BILLING_ADMIN_API}/promotion`;
  const checkoutPath = `${BILLING_API}/checkout`;
  const quotePath = `${BILLING_API}/quote`;
  const now = Date.now();
  const promotion = { code: "FIXTURE", discountBps: 2500, enabled: true, maxRedemptions: 1,
    validFrom: now - 1000, validUntil: now + 60_000, planId: plan.id };
  await json(request(BILLING_ADMIN_API, { cookie: owner }), 403);
  await json(request(BILLING_ADMIN_API, { assertion: tester }), 403);
  await json(request(BILLING_ADMIN_API, { assertion, host: beta }), 404);
  await json(request(BILLING_ADMIN_API, { assertion, flags: { LAUNCH_BILLING_ADMIN_ENABLED: "false" } }), 404);
  assert.equal((await request("/billing-admin", { cookie: owner })).status, 403);
  assert.equal(await (await request("/billing-admin", { assertion })).text(), "/billing-admin.html");
  await json(request(promotionPath, { cookie: owner, body: promotion }), 403);
  await json(request(promotionPath, { assertion, source: beta, body: promotion }), 403);
  await json(request(promotionPath, { assertion, body: promotion }));

  const params = { promo: " fixture " };
  await json(request(quotePath, { cookie: owner, body: quoteForm(params), headers: { "Sec-Fetch-Site": "same-site" } }), 403);
  await json(request(quotePath, { cookie: owner, body: quoteForm({ ...params, expectedAmountMinor: 1 }) }), 400);
  const { quote } = await json(request(quotePath, { cookie: owner, body: quoteForm(params) }));
  assert.equal(quote.amountMinor, 375);
  assert.equal(quote.unit, "nano_usd");
  assert.equal((await json(request(BILLING_ADMIN_API, { assertion }))).promotions[0].claimed, 0);
  const orderForm = checkoutForm({ ...params, expectedAmountMinor: quote.amountMinor });
  await json(request(promotionPath, { assertion, body: { ...promotion, discountBps: 1000 } }));
  await json(request(checkoutPath, { cookie: owner, body: orderForm }), 409);
  assert.equal((await json(request(BILLING_ADMIN_API, { assertion }))).promotions[0].claimed, 0);

  orderForm.expectedAmountMinor = 450;
  const placed = await json(request(checkoutPath, { cookie: owner, body: orderForm }));
  assert.equal(placed.checkout.status, "pending");
  const seller = new URL(placed.checkoutUrl);
  assert.equal(`${seller.origin}${seller.pathname}`, "https://secure.verotel.com/startorder");
  const { signature, ...signed } = Object.fromEntries(seller.searchParams);
  assert.deepEqual(signed, {
    description: plan.name, priceAmount: "4.50", priceCurrency: "USD", referenceID: placed.checkout.id,
    shopID: settings.VEROTEL_SHOP_ID, type: "purchase", version: "4",
    successURL: `${origin}/billing?order=${placed.checkout.id}`, declineURL: `${origin}/billing?cancelled=1`,
  });
  assert.equal(signature, independentSignature(signed));
  assert.deepEqual(await json(request(checkoutPath, { cookie: owner, body: orderForm })), placed);
  const statusPath = `${BILLING_API}/order?id=${placed.checkout.id}`;
  assert.deepEqual((await json(request(statusPath, { cookie: owner }))).checkout, placed.checkout);
  await json(request(statusPath, { cookie: other }), 404);
  await json(request(`${statusPath}&id=${placed.checkout.id}`, { cookie: owner }), 400);
});

test("only the correct signed Verotel postback credits the owner, with duplicate and refund reconciliation", async t => {
  const { request, owner, other } = fixture(t);
  const createOrder = async cookie => (await json(request(`${BILLING_API}/checkout`, { cookie, body: checkoutForm() }))).checkout;
  const [first, second] = await Promise.all([createOrder(owner), createOrder(other)]);
  const status = async ({ id }, cookie = owner) => (await json(request(`${BILLING_API}/order?id=${id}`, { cookie }))).checkout;
  const purchased = async cookie => (await json(request(LAUNCH_USAGE_PATH, { cookie }))).credits.purchased;
  const returned = { shopID: settings.VEROTEL_SHOP_ID, type: "purchase", referenceID: first.id, saleID: "12345",
    priceAmount: "4.99", priceCurrency: "USD", paymentMethod: "CC" };
  const sale = { ...returned, transactionID: "23456" };
  assert.equal((await request(postback(returned))).status, 400);
  assert.equal((await request(postback(sale, "0".repeat(64)))).status, 400);
  assert.equal((await request(postback({ ...sale, shopID: "9911" }))).status, 400);
  assert.equal((await request(postback({ ...sale, priceCurrency: "GBP" }))).status, 409);
  assert.equal((await request(postback({ ...sale, priceAmount: "4.98" }))).status, 409);
  assert.equal((await request(`${postback(sale)}&referenceID=${second.id}`)).status, 400);
  assert.equal((await status(first)).status, "pending");
  assert.equal(await purchased(owner), 0);

  // Existing orders still reconcile while the sales UI is paused.
  const paid = await request(postback(sale), { flags: { LAUNCH_BILLING_ENABLED: "false" } });
  assert.equal(paid.status, 200);
  assert.match(paid.headers.get("Content-Type"), /^text\/plain\b/);
  assert.equal(await paid.text(), "OK");
  const duplicate = await request(postback(sale));
  assert.equal(duplicate.status, 200);
  assert.equal(await duplicate.text(), "OK");
  assert.equal((await status(first)).grantedCredits, plan.credits);
  assert.equal(await purchased(owner), plan.credits);
  assert.equal((await request(postback({ ...sale, referenceID: second.id }))).status, 409);
  assert.equal((await status(second, other)).status, "pending");
  assert.equal(await purchased(other), 0);

  const credit = { ...sale, event: "credit", transactionID: "34567", parentID: sale.transactionID };
  assert.equal((await request(postback({ ...credit, parentID: "99991" }))).status, 409);
  assert.equal(await purchased(owner), plan.credits);
  for (const params of [credit, credit, sale]) {
    const result = await request(postback(params));
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "OK");
  }
  const reversed = await status(first);
  assert.equal(reversed.status, "refunded");
  assert.equal(reversed.refundedMinor, plan.amountMinor);
  assert.equal(reversed.grantedCredits, 0);
  assert.equal(await purchased(owner), 0);
});

test("only founder can look up FlexPay orders and export the same recorded activity", async t => {
  const now = Date.parse("2026-11-17T15:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const { request, owner } = fixture(t);
  const founder = await accessAssertion(settings.FOUNDER_EMAIL);
  const tester = await accessAssertion(settings.BETA_TESTER_EMAILS);
  const lookup = `${BILLING_ADMIN_API}/reconciliation`;
  const download = `${lookup}.csv`;
  const { checkout } = await json(request(`${BILLING_API}/checkout`, { cookie: owner, body: checkoutForm() }));
  const sale = { shopID: settings.VEROTEL_SHOP_ID, type: "purchase", referenceID: checkout.id,
    saleID: "123456789012345678901", transactionID: "234567890123456789012", priceAmount: "4.99", priceCurrency: "USD" };
  assert.equal((await request(postback(sale))).status, 200);
  const credit = { ...sale, event: "credit", transactionID: "345678901234567890123", parentID: sale.transactionID, priceAmount: "1.00" };
  assert.equal((await request(postback(credit))).status, 200);
  assert.equal((await request(postback(credit))).status, 200);

  const dashboard = await json(request(BILLING_ADMIN_API, { assertion: founder }));
  assert.deepEqual(dashboard.activity, [{currency: "USD", charges: 499, refunds: 100, chargebacks: 0}]);
  assert.deepEqual(dashboard.checkout, {sandbox: false, enabled: true});
  await json(request(BILLING_ADMIN_API, { cookie: owner }), 403);

  for (const path of [lookup, download]) {
    await json(request(path, { cookie: owner }), 403);
    await json(request(path, { assertion: tester }), 403);
    await json(request(path, { assertion: founder, host: beta }), 404);
    await json(request(path, { assertion: founder, headers: { "Sec-Fetch-Site": "same-site" } }), 403);
    await json(request(path, { assertion: founder, body: {} }), 405);
  }
  for (const query of ["reference=123&reference=456", "reference=a%25", "subject=other",
    "from=2026-02-30&through=2026-11-17", "from=2025-01-01&through=2026-11-17", "attention=0"]) {
    await json(request(`${lookup}?${query}`, { assertion: founder }), 400);
  }
  for (const reference of [checkout.id, sale.saleID, sale.transactionID, credit.transactionID]) {
    const report = await json(request(`${lookup}?reference=${reference}&from=2026-11-17&through=2026-11-17`, { assertion: founder }));
    assert.equal(report.orders.length, 1);
    assert.equal(report.orders[0].status, "partially-refunded");
    assert.equal(report.orders[0].id, checkout.id);
    assert.equal(report.truncated, false);
    assert.equal(report.transactions.length, 2);
    assert.deepEqual(report.transactions.map(({ kind, amountMinor, parentTransactionId }) => ({ kind, amountMinor, parentTransactionId })), [
      { kind: "refund", amountMinor: -100, parentTransactionId: sale.transactionID },
      { kind: "purchase", amountMinor: 499, parentTransactionId: null },
    ]);
    assert.ok(report.transactions.every(row => row.providerSaleId === sale.saleID && row.receivedAt === now && !row.needsReview));
    assert.doesNotMatch(JSON.stringify(report), /subject|satinlore-reader|@example\.test/iu);
  }
  assert.deepEqual((await json(request(`${lookup}?from=2026-11-16&through=2026-11-16`, { assertion: founder }))).transactions, []);
  assert.deepEqual((await json(request(`${lookup}?attention=1`, { assertion: founder }))).transactions, []);
  const exported = await request(`${download}?reference=${credit.transactionID}`, { assertion: founder });
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("Cache-Control"), "no-store");
  assert.match(exported.headers.get("Content-Type"), /^text\/csv\b/u);
  assert.match(exported.headers.get("Content-Disposition"), /^attachment;/u);
  const [header, refund, purchase, final] = (await exported.text()).split("\r\n");
  assert.match(header, /"currency","amount_minor"/u);
  assert.ok(refund.includes(`"${credit.transactionID}","${sale.transactionID}","refund","${checkout.planId}","USD",-100,`));
  assert.ok(purchase.includes(`"${sale.transactionID}","","purchase","${checkout.planId}","USD",499,`));
  assert.equal(final, "");
  t.mock.timers.setTime(now + 30 * 86_400_000 + 1);
  const nextFounder = await accessAssertion(settings.FOUNDER_EMAIL);
  const afterWindow = await json(request(BILLING_ADMIN_API, { assertion: nextFounder }));
  assert.deepEqual(afterWindow.activity, []);
});

test("every subscription discounts credits against all standalone packs and honors its original grant after a catalogue change", async t => {
  const day = 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-05T12:00:00Z") });
  const {request, owner} = fixture(t);
  const {plans} = await json(request(BILLING_API + "/plans", {cookie: owner}));
  const packs = plans.filter(item => item.kind === "one-time");
  const subscriptions = plans.filter(item => item.kind === "monthly");
  let previousUnitPrice = Math.min(...packs.map(item => item.amountMinor / item.credits));
  for (const item of subscriptions) {
    assert.ok(item.amountMinor / item.credits < previousUnitPrice);
    assert.ok(item.credits <= 10_000_000_000);
    previousUnitPrice = item.amountMinor / item.credits;
  }

  const lowerCap = {LAUNCH_AI_MONTHLY_CAP_NANO_USD: "3000000000"};
  const limited = await json(request(BILLING_API + "/plans", {cookie: owner, flags: lowerCap}));
  assert.deepEqual(limited.plans.map(plan => plan.id), [monthly.id, ...packs.map(pack => pack.id)]);
  await json(request(BILLING_API + "/quote", {cookie: owner, flags: lowerCap, body: {planId: "monthly-max"}}), 400);

  const legacy = {...monthly, id: "monthly", name: "SatinLore Monthly", credits: 2_000_000_000};
  for (const item of [legacy, ...subscriptions]) {
    await t.test(item.id, async child => {
      const {request: api, owner: cookie} = fixture(child, {sessionLifetime: 90 * day});
      const flags = item === legacy ? {LAUNCH_PLAN_CATALOG: JSON.stringify([item])} : {};
      const {checkout} = await json(api(BILLING_API + "/checkout", {cookie, flags, body: checkoutForm({}, item)}));
      const price = (item.amountMinor / 100).toFixed(2);
      const base = {shopID: settings.VEROTEL_SHOP_ID, type: "subscription", subscriptionType: "recurring",
        referenceID: checkout.id, saleID: "53501"};
      const initial = {...base, event: "initial", period: "P1M", nextChargeOn: "2027-02-05",
        priceAmount: price, priceCurrency: "USD", transactionID: "53502"};
      const {quote} = await json(api(BILLING_API + "/quote", {cookie, body: {planId: "starter-top-up"}}));
      assert.equal(quote.kind, "one-time");
      assert.equal((await api(postback(initial))).status, 200);
      assert.equal((await api(postback(initial))).status, 200);
      assert.equal((await json(api(LAUNCH_USAGE_PATH, {cookie}))).subscription.remaining, item.credits);
      t.mock.timers.setTime(Date.parse("2027-02-05T12:00:00Z"));
      assert.equal((await api(postback({...base, event: "rebill", amount: price, currency: "USD",
        nextChargeOn: "2027-03-05", transactionID: "53503"}))).status, 200);
      assert.equal((await json(api(LAUNCH_USAGE_PATH, {cookie}))).subscription.remaining, item.credits);
      t.mock.timers.setTime(Date.parse("2027-01-05T12:00:00Z"));
    });
  }
});

test("monthly checkout grants one paid period at a time and waits for Verotel to confirm cancellation", async t => {
  const day = 86_400_000;
  const endOfFirstPeriod = Date.parse("2027-02-01");
  const endOfRenewedPeriod = Date.parse("2027-03-01");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T12:00:00Z") });
  const { request, owner, other } = fixture(t, { sessionLifetime: 90 * day });
  const quotePath = `${BILLING_API}/quote`;
  const checkoutPath = `${BILLING_API}/checkout`;
  const subscriptionPath = `${BILLING_API}/subscription`;
  const cancelPath = `${BILLING_API}/cancel-subscription`;
  const subscription = async (cookie = owner, flags) => (await json(request(subscriptionPath, { cookie, flags }))).subscription;
  const usage = async (cookie = owner) => json(request(LAUNCH_USAGE_PATH, { cookie }));
  async function accept(params) {
    const result = await request(postback(params));
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "OK");
  }

  await json(request(subscriptionPath), 401);
  assert.equal(await subscription(), null);
  await json(request(`${subscriptionPath}?id=${randomUUID()}`, { cookie: owner }), 400);
  const { quote } = await json(request(quotePath, { cookie: owner, body: { planId: monthly.id } }));
  assert.deepEqual(quote, { planId: monthly.id, kind: "monthly", currency: "USD", amountMinor: 999,
    regularAmountMinor: 999, rebillAmountMinor: 999, credits: 2_500_000_000, unit: "nano_usd",
    promotionCode: null, affiliateCode: null });
  await json(request(quotePath, { cookie: owner, body: { planId: monthly.id, promo: "FIXTURE" } }), 409);
  await json(request(checkoutPath, { cookie: owner, body: checkoutForm({ expectedRebillAmountMinor: 998 }, monthly) }), 409);
  const orderForm = checkoutForm({}, monthly);
  const placed = await json(request(checkoutPath, { cookie: owner, body: orderForm }));
  assert.deepEqual(await json(request(checkoutPath, { cookie: owner, body: orderForm })), placed);
  await json(request(checkoutPath, { cookie: owner, body: checkoutForm({}, monthly) }), 409);
  const { checkout: otherOrder } = await json(request(checkoutPath, { cookie: other, body: checkoutForm({}, monthly) }));
  const { id, expiresAt } = placed.checkout;
  const hosted = new URL(placed.checkoutUrl);
  assert.equal(`${hosted.origin}${hosted.pathname}`, "https://secure.verotel.com/startorder");
  const { signature: checkoutSignature, ...checkoutParams } = Object.fromEntries(hosted.searchParams);
  assert.deepEqual(checkoutParams, { name: monthly.name, type: "subscription", subscriptionType: "recurring", period: "P1M",
    priceAmount: "9.99", priceCurrency: "USD", referenceID: id, shopID: settings.VEROTEL_SHOP_ID, version: "4",
    successURL: `${origin}/billing?order=${id}`, declineURL: `${origin}/billing?cancelled=1` });
  assert.equal(checkoutSignature, independentSignature(checkoutParams));

  const pending = await usage();
  assert.equal(pending.unit, "nano_usd");
  assert.equal(pending.month.limit, 10_000_000_000);
  assert.equal(pending.credits.trial, 50_000_000);
  assert.equal(pending.credits.purchased, 0);
  assert.equal(pending.subscription.remaining, 0);
  const merchant = { shopID: settings.VEROTEL_SHOP_ID, type: "subscription", subscriptionType: "recurring", referenceID: id, saleID: "32101" };
  const returned = { ...merchant, event: "initial", period: "P1M", nextChargeOn: "2027-02-01", priceAmount: "9.99", priceCurrency: "USD" };
  const initial = { ...returned, transactionID: "32102", paymentMethod: "CC", CCBrand: "VISA" };
  assert.equal((await request(postback(returned))).status, 400);
  assert.equal((await request(postback({ ...initial, period: "P1Y" }))).status, 400);

  // A verified sale can arrive after its checkout hold has expired.
  t.mock.timers.setTime(expiresAt + 1000);
  assert.equal((await subscription()).status, "expired");
  await accept(initial);
  await accept(initial);
  assert.equal((await request(postback({ ...initial, referenceID: otherOrder.id }))).status, 409);
  assert.deepEqual((await json(request("/api/account/billing/subscription", {cookie: owner}))).subscription, await subscription());
  const otherSubscription = (await json(request("/api/account/billing/subscription", {cookie: other}))).subscription;
  assert.deepEqual(otherSubscription, await subscription(other));
  assert.notEqual(otherSubscription?.id, id);
  assert.deepEqual(await subscription(), { id, status: "active", planId: monthly.id, currency: "USD", rebillAmountMinor: 999,
    paidThrough: endOfFirstPeriod, renews: true });
  assert.equal((await subscription(other)).status, "expired");
  assert.equal((await usage()).subscription.remaining, monthly.credits);
  assert.equal((await usage(other)).subscription.remaining, 0);

  // An extend callback can represent a retry, with no successful charge.
  await accept({ ...merchant, event: "extend", nextChargeOn: "2027-02-05" });
  assert.equal((await subscription()).paidThrough, endOfFirstPeriod);
  assert.equal((await usage()).subscription.remaining, monthly.credits);
  t.mock.timers.setTime(endOfFirstPeriod + day);
  assert.equal((await subscription()).status, "past-due");
  assert.equal((await usage()).subscription.remaining, 0);
  const { cancelUrl: pastDueCancelUrl } = await json(request(cancelPath, { cookie: owner, body: { id, confirm: true } }));
  assert.equal((await subscription()).renews, true);
  assert.equal((await subscription()).status, "past-due");

  const rebill = { ...merchant, event: "rebill", transactionID: "32103", amount: "9.99", currency: "USD",
    nextChargeOn: "2027-03-01", subscriptionPhase: "normal", paymentMethod: "CC" };
  assert.equal((await request(postback({ ...rebill, amount: "9.98" }))).status, 409);
  await accept(rebill);
  await accept(rebill);
  assert.equal((await subscription()).paidThrough, endOfRenewedPeriod);
  assert.equal((await usage()).subscription.remaining, monthly.credits);
  assert.equal((await usage()).credits.purchased, 0);

  await json(request(cancelPath, { cookie: other, body: { id, confirm: true } }), 404);
  await json(request(cancelPath, { cookie: owner, source: beta, body: { id, confirm: true } }), 403);
  await json(request(cancelPath, { cookie: owner, body: { id, confirm: false } }), 400);
  const pausedSales = { LAUNCH_BILLING_ENABLED: "false" };
  const { cancelUrl } = await json(request(cancelPath, { cookie: owner, flags: pausedSales, body: { id, confirm: true } }));
  assert.equal(cancelUrl, pastDueCancelUrl);
  const cancel = new URL(cancelUrl);
  assert.equal(`${cancel.origin}${cancel.pathname}`, "https://secure.verotel.com/cancel-subscription");
  const { signature: cancelSignature, ...cancelParams } = Object.fromEntries(cancel.searchParams);
  assert.deepEqual(cancelParams, { saleID: merchant.saleID, shopID: merchant.shopID, version: "4" });
  assert.equal(cancelSignature, independentSignature(cancelParams));
  assert.equal((await subscription(owner, pausedSales)).renews, true);
  const cancellation = { ...merchant, event: "cancel", expiresOn: "2027-03-01", cancelledBy: "user" };
  assert.equal((await request(postback(cancellation, "0".repeat(64)))).status, 400);
  assert.equal((await subscription()).status, "active");
  await accept(cancellation);
  await accept(cancellation);
  assert.deepEqual(await subscription(), { id, status: "cancelled", planId: monthly.id, currency: "USD", rebillAmountMinor: 999,
    paidThrough: endOfRenewedPeriod, renews: false });
  assert.equal((await usage()).subscription.remaining, monthly.credits);

  const refund = { ...merchant, event: "credit", transactionID: "32104", parentID: rebill.transactionID,
    priceAmount: "9.99", priceCurrency: "USD", subscriptionPhase: "terminated" };
  assert.equal((await request(postback({ ...refund, referenceID: otherOrder.id }))).status, 409);
  await accept(refund);
  await accept(refund);
  await accept(rebill);
  assert.equal((await subscription()).status, "expired");
  assert.equal((await usage()).subscription.remaining, 0);
  assert.equal((await usage(other)).subscription.remaining, 0);
});

const stripeFlags = {LAUNCH_PAYMENT_PROVIDER: "stripe", STRIPE_MODE: "test", STRIPE_SECRET_KEY: "sk_test_123456Fixture",
  STRIPE_WEBHOOK_SECRET: "whsec_123456FixtureTest", OPENAI_API_KEY: undefined};
const stripeLiveFlags = {...stripeFlags, STRIPE_MODE: "live", STRIPE_SECRET_KEY: "sk_live_123456Fixture",
  OPENAI_API_KEY: settings.OPENAI_API_KEY};
const stripeMetadata = id => ({satinlore_reader: "v1", satinlore_checkout: id});

test("Stripe configuration refuses live billing in the beta preview", () => {
  assert.equal(stripeConfigured({...stripeFlags, BETA_PREVIEW_PREFIX: "/beta"}), true);
  assert.equal(stripeConfigured({...stripeLiveFlags, BETA_PREVIEW_PREFIX: "/beta"}), false);
  assert.equal(stripeConfigured(stripeLiveFlags), true);
});

test("Stripe checkout preserves the hosted session URL and binds it to the returned session and mode", async () => {
  const order = {id: randomUUID(), currency: "USD", amountMinor: 499, expiresAt: Date.now() + 3_600_000};
  const session = {id: "cs_test_Hosted", object: "checkout.session", mode: "payment", client_reference_id: order.id,
    currency: "usd", amount_total: 499, livemode: false};
  const open = (url, changes = {}) => stripeCheckout(order, {kind: "one-time", name: "Starter"}, stripeFlags,
    async () => Response.json({...session, url, ...changes}));
  for (const route of ["c", "g"]) {
    const url = `https://checkout.stripe.com/${route}/pay/cs_test_Hosted#fixture%2Fdetails`;
    assert.equal(await open(url), url);
  }
  const hosted = "https://checkout.stripe.com/g/pay/cs_test_Hosted";
  for (const url of [hosted.replace("https:", "http:"), hosted.replace(".com/", ".com.invalid/"),
    hosted.replace("checkout.", "user@checkout."), hosted.replace("/g/", "/x/"), hosted + "/extra", hosted + "?next=fixture",
    hosted.replace("Hosted", "Other")]) {
    await assert.rejects(open(url), /Unexpected Stripe destination/u);
  }
  for (const changes of [{id: null}, {mode: "subscription"}, {client_reference_id: randomUUID()}]) {
    await assert.rejects(open(hosted, changes), /does not match confirmed pricing/u);
  }
  await assert.rejects(open(hosted.replace("cs_test", "cs_live"), {id: "cs_live_Hosted"}), /does not match confirmed pricing/u);
});

test("Stripe returns from beta subscription cancellation to beta billing", async () => {
  const id = randomUUID();
  const providerSaleId = "sub_BetaPortal";
  const portal = "https://billing.stripe.com/p/session/flow?secret=test_Beta";
  const env = {...stripeFlags, BETA_PREVIEW_PREFIX: "/beta", STRIPE_PORTAL_CONFIGURATION_ID: "bpc_BetaPortal"};
  const open = destination => stripeCancelUrl({id, providerSaleId}, env, async (url, init) => {
    if (url === `https://api.stripe.com/v1/subscriptions/${providerSaleId}`) {
      return Response.json({object: "subscription", id: providerSaleId, customer: "cus_BetaPortal", metadata: stripeMetadata(id),
        status: "active", cancel_at_period_end: false, livemode: false});
    }
    assert.equal(url, "https://api.stripe.com/v1/billing_portal/sessions");
    assert.equal(init.body.get("return_url"), `${origin}/beta/billing`);
    assert.equal(init.body.get("flow_data[after_completion][redirect][return_url]"), `${origin}/beta/billing`);
    assert.equal(init.body.get("configuration"), "bpc_BetaPortal");
    return Response.json({object: "billing_portal.session", customer: "cus_BetaPortal", livemode: false, url: destination});
  });
  assert.equal(await open(portal), portal);
  for (const invalid of [portal + "&extra=x", portal + "#fragment", portal.replace("?secret=test_Beta", ""),
    portal.replace("billing.stripe.com", "billing.stripe.com.invalid")]) {
    await assert.rejects(open(invalid), /Unexpected Stripe destination/u);
  }
  await assert.rejects(stripeCancelUrl({id, providerSaleId}, env, async (url, init) => {
    assert.equal(url, `https://api.stripe.com/v1/subscriptions/${providerSaleId}`);
    assert.equal(init.redirect, "manual");
    return new Response(null, {status: 302, headers: {Location: "https://example.test/stripe-redirect"}});
  }), /Stripe request failed/);
});

function stripeEvent(type, value, changes = {}) {
  return {id: "evt_" + randomUUID().replaceAll("-", ""), object: "event", api_version: "2026-11-18.endive",
    livemode: false, created: Math.floor(Date.now() / 1000), type, data: {object: value}, ...changes};
}

function signedStripe(event, timestamp = Math.floor(Date.now() / 1000)) {
  const hmac = createHmac("sha256", stripeFlags.STRIPE_WEBHOOK_SECRET).update(timestamp + "." + JSON.stringify(event)).digest("hex");
  return {"Stripe-Signature": "t=" + timestamp + ",v1=" + hmac};
}

test("Stripe sandbox quote opens given exact signed-in price, and only a signed matching payment grants isolated test credits", async t => {
  const calls = [];
  let issuedAmount = 499;
  const {request, owner, other} = fixture(t, {billingFetcher: async (url, init) => {
    assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
    assert.equal(init.headers.Authorization, "Bearer " + stripeFlags.STRIPE_SECRET_KEY);
    assert.equal(init.headers["Stripe-Version"], "2026-11-18.endive");
    assert.equal(init.body.get("allowed_payment_method_types[0]"), "card");
    assert.equal(init.body.has("payment_method_types[0]"), false);
    assert.equal(init.redirect, "manual");
    assert.ok(Number(init.body.get("expires_at")) > Math.floor(Date.now() / 1000) + 1800);
    assert.equal(init.body.get("line_items[0][price_data][unit_amount]"), "499");
    assert.equal(init.body.get("payment_intent_data[metadata][satinlore_reader]"), "v1");
    const id = init.body.get("client_reference_id");
    assert.equal(init.body.get("payment_intent_data[metadata][satinlore_checkout]"), id);
    assert.equal(init.body.get("success_url"), `${origin}/billing?order=${id}`);
    assert.equal(init.body.get("cancel_url"), `${origin}/billing?order=${id}&cancelled=1`);
    assert.equal(init.headers["Idempotency-Key"], "satinlore-checkout-" + id);
    calls.push(id);
    return Response.json({object: "checkout.session", id: "cs_test_Fixture", mode: "payment", client_reference_id: id, amount_total: issuedAmount, currency: "usd",
      adaptive_pricing: {enabled: true},
      livemode: false, url: "https://checkout.stripe.com/c/pay/cs_test_Fixture#stripe-fragment"});
  }});
  const use = (path, options = {}) => request(path, {...options, flags: {...stripeFlags, ...options.flags}});
  const notice = (event, options = {}) => use(STRIPE_WEBHOOK_PATH, {body: event, headers: signedStripe(event), ...options});
  const plans = await json(use(BILLING_API + "/plans", {cookie: owner}));
  assert.equal(plans.provider, "stripe");
  assert.equal(plans.plans.find(pack => pack.kind === "monthly").amountMinor, 999);
  const input = checkoutForm();
  const purchase = await json(use(BILLING_API + "/checkout", {cookie: owner, body: input}));
  assert.deepEqual(await json(use(BILLING_API + "/checkout", {cookie: owner, body: input})), purchase);
  assert.deepEqual(calls, [purchase.checkout.id, purchase.checkout.id]);
  assert.equal(purchase.checkoutUrl, "https://checkout.stripe.com/c/pay/cs_test_Fixture#stripe-fragment");
  await json(use(BILLING_API + "/order?id=" + purchase.checkout.id, {cookie: other}), 404);
  assert.equal((await json(use(LAUNCH_USAGE_PATH, {cookie: owner}))).credits.purchased, 0);

  issuedAmount = 498;
  await json(use(BILLING_API + "/checkout", {cookie: owner, body: checkoutForm()}), 503);
  issuedAmount = 499;

  const payment = stripeEvent("payment_intent.succeeded", {object: "payment_intent", status: "succeeded", id: "pi_SandboxTopup",
    currency: "usd", amount: 499, amount_received: 499, metadata: stripeMetadata(purchase.checkout.id),
    presentment_details: {presentment_currency: "gbp", presentment_amount: 395}});
  assert.equal((await notice(payment, {headers: {}})).status, 400);
  assert.equal((await notice(payment, {headers: signedStripe(payment, payment.created - 301)})).status, 400);
  assert.equal((await notice(payment, {host: beta})).status, 404);
  assert.equal((await notice(payment, {flags: {LAUNCH_PAYMENT_PROVIDER: "verotel"}})).status, 503);
  assert.equal((await notice(payment, {flags: stripeLiveFlags})).status, 400);
  const inPresentmentCurrency = stripeEvent("payment_intent.succeeded", {...payment.data.object, currency: "gbp", amount: 395, amount_received: 395});
  assert.equal((await notice(inPresentmentCurrency)).status, 409);
  assert.equal((await json(use(LAUNCH_USAGE_PATH, {cookie: owner}))).credits.purchased, 0);
  assert.equal((await notice(payment, {flags: {LAUNCH_BILLING_ENABLED: "false"}})).status, 204);
  assert.equal((await notice({...payment, id: "evt_StripeReplay"})).status, 204);
  assert.equal((await json(use(LAUNCH_USAGE_PATH, {cookie: owner}))).credits.purchased, 1_000_000_000);
  assert.equal((await json(use(LAUNCH_USAGE_PATH, {cookie: owner, flags: stripeLiveFlags}))).credits.purchased, 0);
  assert.equal((await json(use("/api/scene-analysis", {cookie: owner}))).available, false);
  await json(use("/api/scene-analysis", {cookie: owner, body: {}}), 503);

  const refund = stripeEvent("refund.created", {object: "refund", id: "re_SandboxTopup", payment_intent: "pi_SandboxTopup",
    amount: 499, currency: "usd", status: "succeeded"});
  assert.equal((await notice(refund)).status, 204);
  assert.equal((await notice({...refund, id: "evt_RefundUpdated", type: "refund.updated"})).status, 204);
  assert.equal((await json(use(LAUNCH_USAGE_PATH, {cookie: owner}))).credits.purchased, 0);
});

test("Stripe invoice grants the verified paid period and binds hosted cancellation to the owner", async t => {
  let order;
  const {request, owner, other} = fixture(t, {billingFetcher: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/v1/checkout/sessions") {
      assert.equal(init.body.get("line_items[0][price_data][unit_amount]"), "999");
      assert.equal(init.body.get("line_items[0][price_data][recurring][interval]"), "month");
      order = init.body.get("subscription_data[metadata][satinlore_checkout]");
      assert.equal(init.body.get("subscription_data[metadata][satinlore_reader]"), "v1");
      return Response.json({object: "checkout.session", id: "cs_test_Subscription", mode: "subscription", client_reference_id: order, amount_total: 999,
        currency: "usd", livemode: false, url: "https://checkout.stripe.com/c/pay/cs_test_Subscription#stripe-fragment"});
    }
    if (path === "/v1/subscriptions/sub_SandboxMonthly") {
      assert.equal(init.method, "GET");
      return Response.json({object: "subscription", id: "sub_SandboxMonthly", customer: "cus_Original", metadata: stripeMetadata(order),
        status: "active", cancel_at_period_end: false, livemode: false});
    }
    assert.equal(path, "/v1/billing_portal/sessions");
    assert.equal(init.body.get("flow_data[type]"), "subscription_cancel");
    assert.equal(init.body.get("flow_data[subscription_cancel][subscription]"), "sub_SandboxMonthly");
    assert.equal(init.body.get("customer"), "cus_Original");
    assert.equal(init.body.get("return_url"), `${origin}/billing`);
    assert.equal(init.body.get("flow_data[after_completion][redirect][return_url]"), `${origin}/billing`);
    return Response.json({object: "billing_portal.session", customer: "cus_Original", livemode: false,
      url: "https://billing.stripe.com/p/session?secret=test_Fixture"});
  }});
  const use = (path, options = {}) => request(path, {...options, flags: {...stripeFlags, ...options.flags}});
  const notice = event => use(STRIPE_WEBHOOK_PATH, {body: event, headers: signedStripe(event)});
  const {checkout} = await json(use(BILLING_API + "/checkout", {cookie: owner, body: checkoutForm({}, monthly)}));
  assert.equal(checkout.id, order);
  const start = Math.floor(Date.now() / 1000), end = start + 30 * 86400;
  const invoice = stripeEvent("invoice.payment_succeeded", {object: "invoice", id: "in_SandboxMonthOne", billing_reason: "subscription_create",
    status: "paid", paid: true, paid_out_of_band: false, collection_method: "charge_automatically", amount_paid: 999, currency: "usd",
    subscription: "sub_SandboxMonthly", payment_intent: "pi_SandboxMonthOne", subscription_details: {metadata: stripeMetadata(order)},
    lines: {has_more: false, data: [{type: "subscription", proration: false, amount: 999, currency: "usd", period: {start, end}}]}}, {api_version: "2024-06-20"});
  assert.equal((await notice(invoice)).status, 204);
  const usage = await json(use(LAUNCH_USAGE_PATH, {cookie: owner}));
  assert.equal(usage.subscription.granted, monthly.credits);
  const cancelPath = BILLING_API + "/cancel-subscription";
  await json(use(cancelPath, {cookie: other, body: {id: order, confirm: true}}), 404);
  const cancel = await json(use(cancelPath, {cookie: owner, body: {id: order, confirm: true}}));
  assert.equal(cancel.cancelUrl, "https://billing.stripe.com/p/session?secret=test_Fixture");
  const update = stripeEvent("customer.subscription.updated", {object: "subscription"});
  update.data = {object: {object: "subscription", id: "sub_SandboxMonthly", metadata: stripeMetadata(order),
    cancel_at_period_end: true, items: {object: "list", has_more: false, data: [{id: "si_SandboxMonthly",
      object: "subscription_item", subscription: "sub_SandboxMonthly", current_period_end: end}]}}, previous_attributes: {cancel_at_period_end: false}};
  assert.equal((await notice(update)).status, 204);
  const {subscription} = await json(use(BILLING_API + "/subscription", {cookie: owner}));
  assert.equal(subscription.renews, false);
  assert.equal(subscription.paidThrough, end * 1000);
  assert.equal(Object.hasOwn(subscription, "providerSaleId"), false);
});

function modernInvoiceReader(t) {
  const id = "in_SandboxEndive", paymentId = "pi_SandboxEndive", subscription = "sub_SandboxEndive";
  const start = Math.floor(Date.now() / 1000), end = start + 30 * 86400;
  const details = {subscription, subscription_item: "si_SandboxEndive", proration: false};
  const line = {object: "line_item", amount: 999, currency: "usd", period: {start, end},
    parent: {type: "subscription_item_details", subscription_item_details: details}};
  const invoice = {object: "invoice", id, livemode: false, billing_reason: "subscription_create",
    status: "paid", collection_method: "charge_automatically", amount_due: 999, amount_paid: 999, amount_remaining: 0,
    currency: "usd", lines: {object: "list", has_more: false, data: [line]}};
  const payment = {object: "invoice_payment", id: "inpay_SandboxEndive", invoice: id, status: "paid", livemode: false,
    amount_paid: 999, amount_requested: 999, currency: "usd", payment: {type: "payment_intent", payment_intent: paymentId}};
  const calls = [];
  const provider = {subscription: null};
  const {request, owner} = fixture(t, {billingFetcher: async (rawUrl, init) => {
    const {pathname, searchParams} = new URL(rawUrl);
    assert.equal(init.headers["Stripe-Version"], "2026-11-18.endive");
    if (pathname === "/v1/checkout/sessions") {
      const order = init.body.get("subscription_data[metadata][satinlore_checkout]");
      invoice.parent = {type: "subscription_details", subscription_details: {subscription, metadata: stripeMetadata(order)}};
      return Response.json({object: "checkout.session", id: "cs_test_Endive", mode: "subscription", client_reference_id: order,
        currency: "usd", amount_total: 999, livemode: false, adaptive_pricing: {enabled: true},
        url: "https://checkout.stripe.com/c/pay/cs_test_Endive"});
    }
    assert.equal(init.method, "GET");
    if (pathname === "/v1/subscriptions/" + subscription) {
      assert.ok(provider.subscription);
      calls.push("subscription");
      return Response.json(provider.subscription);
    }
    if (pathname === "/v1/invoice_payments") {
      assert.equal(searchParams.get("status"), "paid");
      assert.equal(searchParams.get("limit"), "2");
      const sourceInvoice = searchParams.get("invoice");
      if (sourceInvoice) {
        assert.equal(sourceInvoice, id);
        calls.push("invoice payments");
      } else {
        assert.equal(searchParams.get("payment[type]"), "payment_intent");
        const intent = searchParams.get("payment[payment_intent]");
        if (intent === "pi_Elsewhere") return Response.json({object: "list", has_more: false, data: []});
        assert.equal(intent, paymentId);
        calls.push("payment invoices");
      }
      return Response.json({object: "list", has_more: false, data: [payment]});
    }
    if (pathname.startsWith("/v1/payment_intents/")) {
      const intent = pathname.split("/").at(-1);
      assert.ok([paymentId, "pi_Elsewhere"].includes(intent));
      return Response.json({object: "payment_intent", id: intent, status: "succeeded", livemode: false, metadata: {},
        currency: "usd", amount: 999, amount_received: 999, presentment_details: {presentment_currency: "gbp", presentment_amount: 790}});
    }
    assert.equal(pathname, "/v1/invoices/" + id);
    calls.push("invoice");
    return Response.json(invoice);
  }});
  const use = (path, options = {}) => request(path, {flags: stripeFlags, cookie: owner, ...options});
  const deliver = event => request(STRIPE_WEBHOOK_PATH, {flags: stripeFlags, body: event, headers: signedStripe(event)});
  const notice = (type, value) => deliver(stripeEvent(type, value));
  const openCheckout = () => json(use(BILLING_API + "/checkout", {body: checkoutForm({}, monthly)}));
  const grant = async () => (await json(use(LAUNCH_USAGE_PATH))).subscription;
  return {invoice, payment, calls, notice, openCheckout, grant, deliver, use, provider};
}

test("Endive invoice uses a fully paid Stripe payment and retries without adding a second monthly grant", async t => {
  const {invoice, payment, calls, notice, openCheckout, grant} = modernInvoiceReader(t);
  await openCheckout();
  payment.amount_paid = 900;
  assert.ok((await notice("invoice.payment_succeeded", invoice)).status >= 400);
  assert.equal((await grant()).granted, 0);
  payment.amount_paid = 999;
  assert.equal((await notice("invoice.payment_succeeded", invoice)).status, 204);
  assert.ok(calls.includes("invoice payments"));
  const paid = await grant();
  assert.equal(paid.granted, monthly.credits);
  assert.equal((await notice("invoice.payment_succeeded", invoice)).status, 204);

  const failed = {...invoice, id: "in_SandboxEndiveRenewal", billing_reason: "subscription_cycle", status: "open",
    amount_paid: 0, amount_remaining: 999};
  assert.equal((await notice("invoice.payment_failed", failed)).status, 204);
  assert.deepEqual(await grant(), paid);
});

test("Endive resolves a refund arriving before the monthly invoice and ignores an unrelated payment", async t => {
  const {invoice, payment, calls, notice, openCheckout, grant} = modernInvoiceReader(t);
  await openCheckout();
  const refund = {object: "refund", id: "re_EndiveEarly", status: "succeeded", amount: 999,
    payment_intent: payment.payment.payment_intent, currency: "usd", livemode: false};
  assert.equal((await notice("refund.created", {...refund, id: "re_Elsewhere", payment_intent: "pi_Elsewhere"})).status, 204);
  assert.equal((await notice("refund.created", refund)).status, 204);
  assert.ok(calls.includes("payment invoices"));
  assert.ok(calls.includes("invoice"));
  assert.equal((await notice("invoice.payment_succeeded", invoice)).status, 204);
  assert.equal((await notice("refund.updated", refund)).status, 204);
  assert.equal((await grant()).granted, 0);
});

test("Endive portal cancellation timestamps preserve the paid period across retries, clearing and delayed updates", async t => {
  const {invoice, notice, deliver, openCheckout, grant, use, provider} = modernInvoiceReader(t);
  const {checkout} = await openCheckout();
  assert.equal((await notice("invoice.payment_succeeded", invoice)).status, 204);

  const readSubscription = async () => (await json(use(BILLING_API + "/subscription"))).subscription;
  const active = await readSubscription();
  const paid = await grant();
  const {start, end} = invoice.lines.data[0].period;
  assert.equal(active.renews, true);
  assert.equal(active.paidThrough, end * 1000);
  assert.equal(paid.granted, monthly.credits);

  const id = invoice.parent.subscription_details.subscription;
  const current = {object: "subscription", id, livemode: false, status: "active", customer: "cus_SandboxEndive",
    metadata: stripeMetadata(checkout.id), cancel_at_period_end: false,
    items: {object: "list", has_more: false, data: [{id: "si_SandboxEndive", object: "subscription_item",
      subscription: id, current_period_start: start, current_period_end: end}]}};
  const scheduledAt = Math.floor(Date.now() / 1000) - 10;
  const scheduled = {...current, cancel_at: end, canceled_at: scheduledAt,
    cancellation_details: {comment: null, feedback: null, reason: "cancellation_requested"}};
  const resumed = {...current, cancel_at: null, canceled_at: null, cancellation_details: {comment: null, feedback: null, reason: null}};
  const update = (object, previous, created) => stripeEvent("customer.subscription.updated", object,
    {created, data: {object, previous_attributes: {cancel_at: previous, canceled_at: previous === null ? null : scheduledAt,
      cancellation_details: {reason: previous === null ? null : "cancellation_requested"}}}});
  const cancellation = update(scheduled, null, scheduledAt);
  const cleared = update(resumed, end, scheduledAt + 5);

  const apiCalls = [];
  await assert.rejects(stripeCancelUrl({id: checkout.id, providerSaleId: id}, stripeFlags, async (url, init) => {
    apiCalls.push([init.method, new URL(url).pathname]);
    return Response.json(scheduled);
  }), /Stripe subscription is unavailable/u);
  assert.deepEqual(apiCalls, [["GET", "/v1/subscriptions/" + id]]);

  provider.subscription = {...scheduled, metadata: stripeMetadata(randomUUID())};
  assert.equal((await deliver(cancellation)).status, 503);
  assert.deepEqual(await readSubscription(), active);
  assert.deepEqual(await grant(), paid);

  provider.subscription = scheduled;
  for (const delivery of [cancellation, cancellation]) {
    assert.equal((await deliver(delivery)).status, 204);
    assert.deepEqual(await readSubscription(), {...active, renews: false, status: "cancelled"});
    assert.deepEqual(await grant(), paid);
  }
  provider.subscription = resumed;
  const delayedSameSecond = update(scheduled, null, cleared.created);
  for (const delivery of [cleared, cancellation, update(scheduled, null, scheduledAt - 1), delayedSameSecond]) {
    assert.equal((await deliver(delivery)).status, 204);
    assert.deepEqual(await readSubscription(), active);
    assert.deepEqual(await grant(), paid);
  }
});

async function pendingBetaCheckout(t, selected = monthly) {
  const commerce = sqliteNamespace(t, SatinLoreCommerce);
  const flags = {...stripeFlags, COMMERCE: commerce, BETA_PREVIEW_PREFIX: "/beta"};
  const sessionId = "cs_test_ResumeFixture";
  const hosted = "https://checkout.stripe.com/g/pay/" + sessionId + "#provider-session";
  let stripeSession, changes = {}, responseStatus = 200;
  const calls = [];
  const { request, owner, other } = fixture(t, { billingFetcher: async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({method: init.method, path});
    if (path === "/v1/checkout/sessions" && init.method === "POST") {
      stripeSession = {object: "checkout.session", id: sessionId, url: hosted, client_reference_id: init.body.get("client_reference_id"),
        mode: selected.kind === "monthly" ? "subscription" : "payment", status: "open", expires_at: Number(init.body.get("expires_at")),
        livemode: false, amount_total: selected.amountMinor, currency: selected.currency.toLowerCase()};
      return Response.json(stripeSession);
    }
    if (path === "/v1/checkout/sessions/" + sessionId && init.method === "GET") {
      return Response.json({...stripeSession, ...changes}, {status: responseStatus});
    }
    return new Response(null, {status: 404});
  } });
  const betaCookie = cookie => cookie.replace("__Host-satinlore-reader=", "__Secure-satinlore-beta-reader=");
  const use = (path, options = {}) => request(BILLING_API + "/" + path, {flags, cookie: betaCookie(owner), ...options});
  const purchase = await json(use("checkout", {body: checkoutForm({}, selected)}));
  const id = purchase.checkout.id;
  return { id, hosted, sessionId, calls, use, other: betaCookie(other), ledger: commerce.get("stripe-test:launch").db,
    resume: (options = {}) => use("resume-checkout", {body: {id}, ...options}),
    setProvider: (overrides, status = 200) => { changes = overrides; responseStatus = status; },
  };
}

test("beta reader resumes their pending monthly order twice through its original Stripe session", async t => {
  const { use, resume, hosted, sessionId, other, calls } = await pendingBetaCheckout(t);
  const {subscription} = await json(use("subscription"));
  assert.equal(subscription.canResumeCheckout, true);
  assert.equal(subscription.resumeSessionId, undefined);
  assert.equal((await json(use("subscription", {cookie: other}))).subscription, null);
  await json(resume({cookie: other}), 404);
  await json(resume({cookie: undefined}), 401);
  await json(resume({source: "https://outside.example.test"}), 403);
  assert.deepEqual(calls, [{method: "POST", path: "/v1/checkout/sessions"}]);
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await json(resume()), {checkoutUrl: hosted});
  assert.deepEqual(calls.slice(1), Array(2).fill({method: "GET", path: "/v1/checkout/sessions/" + sessionId}));
});

test("beta resume refuses an expired, completed, mismatched or unavailable Stripe session", async t => {
  const { use, id, resume, hosted, calls, sessionId, setProvider } = await pendingBetaCheckout(t);
  for (const changes of [{status: "complete"}, {expires_at: Math.floor(Date.now() / 1000) - 1},
    {mode: "payment"}, {amount_total: 100}, {currency: "gbp"}, {client_reference_id: randomUUID()}, {object: "subscription"}, {id: "cs_test_Other"},
    {url: hosted.replace("ResumeFixture", "Other")}, {url: hosted.replace("checkout.stripe.com", "checkout.stripe.com.invalid")},
    {amount_total: 299}, {currency: "eur"}, {livemode: true}]) {
    setProvider(changes);
    const callsBefore = calls.length;
    const response = await resume();
    assert.deepEqual(calls.slice(callsBefore), [{method: "GET", path: "/v1/checkout/sessions/" + sessionId}]);
    assert.ok([409, 503].includes(response.status), JSON.stringify(changes));
    const body = await response.json();
    assert.ok(body.error, JSON.stringify(changes));
    assert.equal(body.checkoutUrl, undefined);
    assert.equal((await json(use("order?id=" + id))).checkout.status, "pending");
  }
  setProvider({}, 503);
  await json(resume(), 503);
  assert.equal((await json(use("order?id=" + id))).checkout.status, "pending");
  setProvider({status: "expired"});
  await json(resume(), 409);
  assert.equal((await json(use("order?id=" + id))).checkout.status, "cancelled");
  assert.notEqual((await json(use("subscription"))).subscription.canResumeCheckout, true);
  assert.equal(calls.filter(call => call.method === "POST").length, 1);
});

test("local expiration, closure or missing provider ID disables beta resume before contacting Stripe", async t => {
  const { use, id, sessionId, resume, ledger, calls } = await pendingBetaCheckout(t);
  const original = ledger.prepare("SELECT expires_at FROM commerce_orders WHERE id=?").get(id);
  const expiry = ledger.prepare("UPDATE commerce_orders SET expires_at=? WHERE id=?");
  expiry.run(Date.now() - 1, id);
  const noResume = async () => {
    assert.notEqual((await json(use("subscription"))).subscription.canResumeCheckout, true);
    await json(resume(), 409);
    assert.equal(calls.length, 1);
  };
  await noResume();
  expiry.run(original.expires_at, id);
  const stored = ledger.prepare("UPDATE commerce_checkout_closures SET session_id=? WHERE order_id=?");
  stored.run(null, id);
  await noResume();
  stored.run(sessionId, id);
  const {subject} = ledger.prepare("SELECT subject FROM commerce_orders WHERE id=?").get(id);
  ledger.prepare("INSERT INTO commerce_account_closures(subject,started_at) VALUES(?,?)").run(subject, Date.now());
  await noResume();
  ledger.prepare("DELETE FROM commerce_account_closures WHERE subject=?").run(subject);
  for (const status of ["cancelled", "paid"]) {
    ledger.prepare("UPDATE commerce_orders SET status=? WHERE id=?").run(status, id);
    await noResume();
  }
});

test("a one-time Stripe order cannot be resumed through the monthly subscription endpoint", async t => {
  const {resume, calls} = await pendingBetaCheckout(t, plan);
  await json(resume(), 404);
  assert.equal(calls.length, 1);
});
