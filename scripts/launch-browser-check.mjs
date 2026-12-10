// Exercise the launch journeys through Chromium, the real Worker and ephemeral SQLite.
// The browser and Worker only receive synthetic email, payment and model responses.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {exportJWK, generateKeyPair, SignJWT} from "jose";
import {Miniflare} from "miniflare";
import {chromium, expect} from "playwright/test";
import {flexPaySignature} from "../deploy/cloudflare/launch-billing.mjs";

const app = "https://app.satinlore.com", checkout = "https://secure.verotel.com";
const issuer = "https://launch-fixture.cloudflareaccess.com", audience = "f".repeat(64);
const betaAudience = "b".repeat(64), testerEmail = "tester@example.test";
const signatureKey = "local-test-flexpay-signature";
const shopId = "81234";
const email = "reader@example.test", founderEmail = "founder@example.test";
const password = "fictional test credentials for launch";
const nextPassword = "changed test credentials for launch";
const {privateKey, publicKey} = await generateKeyPair("RS256");
const jwk = {...await exportJWK(publicKey), kid: "launch-fixture", alg: "RS256"};
const founder = await new SignJWT({email: founderEmail, type: "app"}).setProtectedHeader({alg: "RS256", kid: jwk.kid})
  .setIssuer(issuer).setAudience(audience).setSubject("fixture-founder").setIssuedAt().setExpirationTime("1h").sign(privateKey);
const tester = await new SignJWT({email: testerEmail, type: "app"}).setProtectedHeader({alg: "RS256", kid: jwk.kid})
  .setIssuer(issuer).setAudience(betaAudience).setSubject("fixture-tester").setIssuedAt().setExpirationTime("1h").sign(privateKey);
const packagePath = new URL("../dist/private-app/", import.meta.url);
const assetType = {html: "text/html", mjs: "text/javascript", js: "text/javascript", css: "text/css", svg: "image/svg+xml"};
const codes = [];
let modelCalls = 0, checkoutUrl, cancelUrl;
const compiled = await build({stdin: {resolveDir: fileURLToPath(new URL("../", import.meta.url)), sourcefile: "launch-fixture.mjs", contents: `
  import {createLocalJWKSet} from "jose";
  import {createPrivateAppWorker} from "./deploy/cloudflare/worker.mjs";
  export {PublicReaderAuth, ReaderAccount, SatinLoreCommerce, LaunchUsage, SceneAnalysisBudget} from "./deploy/cloudflare/worker.mjs";
  const worker = createPrivateAppWorker({keyResolver: createLocalJWKSet({keys:[${JSON.stringify(jwk)}]})});
  export default {fetch(request, env, ctx) {
    const bindings = {...env};
    if (request.headers.get("X-Fixture-Purchases") === "paused") bindings.LAUNCH_BILLING_ENABLED = "false";
    if (request.headers.get("X-Fixture-Analysis") === "paused") bindings.LAUNCH_AI_PAUSED = "true";
    if (request.headers.get("X-Fixture-Analysis") === "month-used") bindings.LAUNCH_AI_MONTHLY_CAP_NANO_USD = "240000";
    return worker.fetch(request, bindings, ctx);
  }};`},
  bundle: true, format: "esm", write: false, external: ["node:crypto"]});
const stores = {PUBLIC_READER_AUTH: "PublicReaderAuth", READER_ACCOUNTS: "ReaderAccount",
  COMMERCE: "SatinLoreCommerce", LAUNCH_USAGE: "LaunchUsage", SCENE_ANALYSIS_BUDGET: "SceneAnalysisBudget"};
const mf = new Miniflare({
  modules: [{type: "ESModule", path: "launch-fixture.mjs", contents: compiled.outputFiles[0].text}],
  compatibilityDate: "2026-05-22", compatibilityFlags: ["nodejs_compat"], cf: false, port: 0, inspectorPort: 0,
  bindings: {
    PRIVATE_APP_ENABLED: "true", PUBLIC_APP_ORIGIN: app, PUBLIC_READER_ENABLED: "true", PUBLIC_READER_OTP_KEY: "ba".repeat(32),
    AUTH_SES_REGION: "eu-north-1", AUTH_SES_FROM_EMAIL: "team@example.test",
    AUTH_SES_ACCESS_KEY_ID: "A".repeat(20), AUTH_SES_SECRET_ACCESS_KEY: "B".repeat(40),
    FOUNDER_EMAIL: founderEmail, ACCESS_TEAM_DOMAIN: new URL(issuer).host, ACCESS_AUD: audience,
    APP_BETA_ACCESS_AUD: betaAudience, BETA_TESTER_EMAILS: testerEmail,
    LAUNCH_BILLING_ENABLED: "true", LAUNCH_BILLING_ADMIN_ENABLED: "true", LAUNCH_BILLING_POSTBACK_ENABLED: "true",
    LAUNCH_AI_COST_METERING_ENABLED: "true", LAUNCH_AI_TRIAL_NANO_USD: "0", LAUNCH_AI_APP_MONTHLY_CAP_NANO_USD: "100000000000",
    VEROTEL_SHOP_ID: shopId, VEROTEL_SIGNATURE_KEY: signatureKey, OPENAI_API_KEY: "sk-proj-fixture-openai-key",
  },
  durableObjects: Object.fromEntries(Object.entries(stores).map(([name, className]) => [name, {className, useSQLite: true}])),
  serviceBindings: {ASSETS: async request => {
    const path = new URL(request.url).pathname.slice(1);
    if (!/^[a-zA-Z0-9_.\/-]+$/u.test(path) || path.includes("..")) return new Response(null, {status: 404});
    try { return new Response(await readFile(new URL(path, packagePath)), {headers: {"Content-Type": assetType[path.split(".").at(-1)]}}); }
    catch { return new Response(null, {status: 404}); }
  }},
  async outboundService(request) {
    if (request.url === "https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails") {
      const body = await request.json();
      assert.deepEqual(body.Destination.ToAddresses, [email]);
      const code = body.Content.Simple.Body.Text.Data.match(/\b\d{6}\b/u)?.[0];
      assert.ok(code);
      codes.push(code);
      return Response.json({MessageId: "fixture-email"});
    }
    if (request.url === "https://api.openai.com/v1/responses") {
      modelCalls++;
      const {model, store, input, service_tier: tier} = await request.json();
      assert.equal(model, "gpt-6-luna"); assert.equal(store, false);
      assert.equal(tier, "default");
      assert.equal(JSON.parse(input).cues[0].id, 2);
      return Response.json({status: "completed", usage: {input_tokens: 200, output_tokens: 200, total_tokens: 400},
        output: [{type: "message", role: "assistant", content: [{type: "output_text", text: JSON.stringify({labels: [{id: 2, label: "accents"}]})}]}]});
    }
    throw new Error("Unexpected external fixture request.");
  },
});

let browser;
const errors = [];
const excludedOrigins = [];
async function context({accessAssertion, width = 1180} = {}) {
  const browserContext = await browser.newContext({viewport: {width, height: 860}, locale: "en-US", reducedMotion: "reduce"});
  await browserContext.route("**/*", async route => {
    const incoming = route.request(), url = new URL(incoming.url());
    if (url.origin === checkout && url.pathname === "/startorder") {
      checkoutUrl = url;
      return route.fulfill({contentType: "text/html", body: "<title>Fixture checkout</title><h1>Fixture checkout</h1>"});
    }
    if (url.origin === checkout && url.pathname === "/cancel-subscription") {
      cancelUrl = url;
      return route.fulfill({contentType: "text/html", body: "<title>Fixture cancellation</title><h1>Fixture cancellation</h1>"});
    }
    if (url.origin !== app) { excludedOrigins.push(url.origin); return route.abort(); }
    const headers = await incoming.allHeaders();
    headers["CF-Connecting-IP"] = "192.0.2.42";
    if (accessAssertion) headers["Cf-Access-Jwt-Assertion"] = accessAssertion;
    const body = incoming.postDataBuffer();
    const response = await mf.dispatchFetch(incoming.url(), {method: incoming.method(), redirect: "manual", headers, ...(body ? {body} : {})});
    return route.fulfill({status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer())});
  });
  const page = await browserContext.newPage();
  page.on("pageerror", error => errors.push(error.message));
  return {page, browserContext};
}

async function postback(fields) {
  const params = {shopID: shopId, referenceID: checkoutUrl.searchParams.get("referenceID"), ...fields};
  params.signature = await flexPaySignature(signatureKey, params);
  return mf.dispatchFetch(`${app}/api/billing/verotel/postback?${new URLSearchParams(params)}`);
}
async function confirmPayment(fields) {
  const response = await postback(fields);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "OK");
}
const sceneRequest = page => page.evaluate(async () => (await fetch("/api/scene-analysis", {method: "POST", headers: {"Content-Type": "application/json"},
  body: JSON.stringify({cues: [{id: 2, phase: "peak", rhythm: "dynamic", previous: "sustain", next: "recover", movementCount: 2, shape: "accented"}]})})).status);
const readUsage = page => page.evaluate(async () => (await fetch("/api/account/usage")).json());

try {
  browser = await chromium.launch({headless: true, ...(process.env.SATINLORE_CHROMIUM_EXECUTABLE_PATH ?
    {executablePath: process.env.SATINLORE_CHROMIUM_EXECUTABLE_PATH} : {})});
  const admin = await context({accessAssertion: founder});
  await admin.page.goto(`${app}/billing-admin`);
  await expect(admin.page.locator("#admin-status")).toHaveText("");
  const time = offset => new Date(Date.now() + offset).toISOString().slice(0, 16);
  await admin.page.locator("#promo-code").fill("FIXTURE20");
  await admin.page.locator("#promo-discount").fill("20");
  await admin.page.locator("#promo-limit").fill("2");
  await admin.page.locator("#promo-start").fill(time(-3_600_000));
  await admin.page.locator("#promo-end").fill(time(3_600_000));
  await admin.page.getByRole("button", {name: "Save promotion"}).click();
  await expect(admin.page.locator("#promotions-list")).toContainText("FIXTURE20");
  await admin.page.locator("#affiliate-code").fill("FIXTURE-PARTNER");
  await admin.page.locator("#affiliate-rate").fill("20");
  await admin.page.getByRole("button", {name: "Save affiliate"}).click();
  await expect(admin.page.locator("#affiliates-list")).toContainText("FIXTURE-PARTNER");
  const link = await admin.page.locator("#affiliates-list a").getAttribute("href");

  const reader = await context({width: 390});
  const page = reader.page;
  async function visitGuestRoute(path) {
    // Resolve the Worker redirect manually so the browser stays inside the isolated fixture.
    const redirect = await mf.dispatchFetch(app + path, {redirect: "manual"});
    assert.equal(redirect.status, 303);
    assert.equal(await redirect.text(), "");
    const target = new URL(redirect.headers.get("Location"), app);
    assert.equal(target.origin, app);
    assert.equal(target.pathname, "/login");
    await page.goto(target.href);
  }
  for (const path of ["/", "/index.html"]) {
    await visitGuestRoute(path);
    await page.waitForURL(app + "/login");
    await expect(page.locator("#workspace-header, #draft-story, script[src$='/app.mjs']")).toHaveCount(0);
  }
  await page.goto(app + "/help");
  await expect(page.locator("#help-login-link")).toBeVisible();
  await expect(page.locator("#help-reader-link")).toBeHidden();
  await expect(page.locator("#help-credits")).toContainText("100 credits");
  await page.locator(".help-header a[href='/support']").click();
  await expect(page.locator("#feedback-access a")).toHaveAttribute("href", "/login?next=feedback");
  await expect(page.locator("#feedback-members")).toBeHidden();
  await expect(page.getByRole("link", {name: "team@satinlore.com"})).toBeVisible();
  await visitGuestRoute(link);
  await page.waitForURL(url => url.pathname === "/login" && url.searchParams.get("next") === "billing" &&
    url.searchParams.get("ref") === "FIXTURE-PARTNER");
  await page.locator("#signup-sign-in").click();
  await page.waitForURL(url => url.origin === app && url.pathname === "/signup" &&
    url.searchParams.get("ref") === "FIXTURE-PARTNER" && url.searchParams.get("next") === "billing");
  await expect(page.locator("#public-register-form")).toBeVisible();
  await expect(page.locator("#workspace-header, #draft-story, script[src$='/app.mjs']")).toHaveCount(0);
  await page.locator("#public-register-email").fill(email);
  await page.locator("#public-register-password").fill(password);
  await page.locator("#public-confirm-password").fill(password);
  await page.locator("#public-adult").check();
  await page.locator("#public-terms").check();
  await page.locator("#public-register").click();
  await expect(page.locator("#public-code")).toBeVisible();
  assert.equal(codes.length, 1);
  await page.locator("#public-code").fill(codes[0]);
  await page.locator("#public-verify-code").click();
  await expect(page.locator("#public-account-status")).toContainText("Email verified");
  assert.equal(new URL(page.url()).pathname, "/login");
  await page.locator("#public-password").fill(password);
  await page.locator("#public-login").click();
  await page.waitForURL(`${app}${link}`);
  await expect(page.locator("#credit-remaining")).toHaveText("100");
  await expect(page.locator("#month-limit")).toHaveText("1,000");
  await expect(page.locator("#billing-payment-terms")).toBeVisible();
  const help = await page.context().newPage();
  await help.goto(app + "/help");
  await expect(help.locator("#help-reader-link")).toBeVisible();
  await expect(help.locator("#help-plans-link")).toBeVisible();
  await expect(help.locator("#help-login-link")).toBeHidden();
  await help.close();
  assert.equal((await readUsage(page)).credits.trial, 1_000_000_000);
  assert.equal(await sceneRequest(page), 200);
  assert.equal(modelCalls, 1);

  const monthlyOption = page.locator('input[name="billing-plan"][value="monthly-reader"]');
  const packOption = id => page.locator(`input[name="billing-plan"][value="${id}"]`);
  await expect(page.locator("#monthly-options")).toContainText("$9.99 / month");
  await expect(page.locator("#monthly-options")).toContainText("250 credits per month");
  for (const [name, price, credits] of [["Starter Top-up", "$4.99", "100 credits"],
    ["Plus Top-up", "$9.49", "200 credits"], ["Stock-up", "$17.99", "400 credits"]]) {
    const card = page.locator("#top-up-options label").filter({hasText: name});
    await expect(card).toContainText(price);
    await expect(card).toContainText(credits);
  }
  await packOption("starter-top-up").check();
  await page.locator("#promotion").fill("fixture20");
  await page.getByRole("button", {name: "Check price"}).click();
  await expect(page.locator("#quote-status")).toContainText("100 credits for $4.00. One-time payment.");
  await page.getByRole("button", {name: "Continue to secure checkout"}).click();
  await expect(page.getByRole("heading", {name: "Fixture checkout"})).toBeVisible();
  assert.equal(checkoutUrl.searchParams.get("type"), "purchase");
  assert.equal(checkoutUrl.searchParams.get("priceAmount"), "4.00");
  const orderUrl = checkoutUrl.searchParams.get("successURL");
  await page.goto(orderUrl);
  await expect(page.locator("#order-status")).toContainText("Waiting for payment confirmation");
  await expect(page.locator("#credit-remaining")).toHaveText("99.99");
  const packPayment = {type: "purchase", saleID: "4422", transactionID: "4423", priceAmount: "4.00", priceCurrency: "USD"};
  for (let attempt = 0; attempt < 2; attempt++) await confirmPayment(packPayment);
  await page.getByRole("button", {name: "Refresh usage"}).click();
  await expect(page.locator("#order-status")).toContainText("Payment confirmed");
  await expect(page.locator("#credit-remaining")).toHaveText("199.99");
  assert.equal(await sceneRequest(page), 200);
  assert.equal(modelCalls, 2);
  await page.getByRole("button", {name: "Refresh usage"}).click();
  await expect(page.locator("#month-used")).toHaveText("0.02");
  await expect(page.locator("#credit-remaining")).toHaveText("199.98");
  const charged = await readUsage(page);
  assert.equal(charged.unit, "nano_usd");
  assert.equal(charged.month.used, 240_000);
  assert.equal(charged.credits.remaining, 1_999_760_000);

  await admin.page.getByRole("button", {name: "Refresh records"}).click();
  await expect(admin.page.locator("#orders-list")).toContainText("FIXTURE-PARTNER: $0.80 commission");
  await confirmPayment({...packPayment, event: "credit", transactionID: "4424", parentID: "4423"});
  await page.getByRole("button", {name: "Refresh usage"}).click();
  await expect(page.locator("#order-status")).toContainText("refunded");
  await expect(page.locator("#credit-remaining")).toHaveText("99.98");
  assert.equal((await readUsage(page)).credits.purchased, 0);
  assert.equal(modelCalls, 2);
  await admin.page.getByRole("button", {name: "Refresh records"}).click();
  await expect(admin.page.locator("#orders-list")).toContainText("FIXTURE-PARTNER: $0.00 commission");
  await expect(admin.page.locator("#payment-totals")).toContainText("Refunds $4.00");
  await expect(admin.page.locator("#payment-totals")).toContainText("After reversals $0.00");

  await monthlyOption.check();
  await expect(page.locator("#promotion")).toBeHidden();
  await page.getByRole("button", {name: "Check price"}).click();
  await expect(page.locator("#quote-status")).toContainText("250 credits per month. $9.99 today, then $9.99 per month until canceled.");
  await page.getByRole("button", {name: "Continue to secure checkout"}).click();
  await expect(page.getByRole("heading", {name: "Fixture checkout"})).toBeVisible();
  assert.equal(checkoutUrl.searchParams.get("type"), "subscription");
  assert.equal(checkoutUrl.searchParams.get("subscriptionType"), "recurring");
  assert.equal(checkoutUrl.searchParams.get("period"), "P1M");
  assert.equal(checkoutUrl.searchParams.get("priceAmount"), "9.99");
  const subscriptionOrder = checkoutUrl.searchParams.get("successURL");
  await page.goto(subscriptionOrder);
  await expect(page.locator("#subscription-status")).toContainText("Waiting for payment confirmation");
  await expect(page.locator("#credit-remaining")).toHaveText("99.98");
  const nextChargeOn = new Date(Date.now() + 28 * 86400000).toISOString().slice(0, 10);
  const subscriptionPayment = {type: "subscription", subscriptionType: "recurring", saleID: "5522", transactionID: "5523",
    event: "initial", period: "P1M", priceAmount: "9.99", priceCurrency: "USD", nextChargeOn};
  for (let attempt = 0; attempt < 2; attempt++) await confirmPayment(subscriptionPayment);
  await page.getByRole("button", {name: "Refresh usage"}).click();
  await expect(page.locator("#subscription-status")).toHaveText("Active");
  await expect(page.locator("#credit-remaining")).toHaveText("349.98");
  await expect(page.locator("#credit-breakdown")).toContainText("250 subscription credits");
  await expect(monthlyOption).toBeDisabled();
  await expect(packOption("starter-top-up")).toBeEnabled();
  await admin.page.getByRole("button", {name: "Refresh records"}).click();
  await expect(admin.page.locator("#subscription-charges-list")).toContainText("$9.99 · 250 credits");

  await page.getByRole("button", {name: "Cancel renewal"}).click();
  await page.getByRole("button", {name: "Continue to cancellation"}).click();
  await expect(page.getByRole("heading", {name: "Fixture cancellation"})).toBeVisible();
  assert.equal(cancelUrl.searchParams.get("saleID"), subscriptionPayment.saleID);
  assert.equal(cancelUrl.searchParams.get("shopID"), shopId);
  await page.goto(subscriptionOrder);
  await expect(page.locator("#subscription-status")).toHaveText("Active");
  await confirmPayment({type: "subscription", subscriptionType: "recurring", saleID: subscriptionPayment.saleID,
    event: "cancel", expiresOn: nextChargeOn});
  await page.getByRole("button", {name: "Refresh usage"}).click();
  await expect(page.locator("#subscription-status")).toHaveText("Renewal canceled");
  await expect(page.getByRole("button", {name: "Cancel renewal"})).toBeHidden();
  await expect(page.locator("#credit-remaining")).toHaveText("349.98");
  await expect(monthlyOption).toBeDisabled();
  await page.context().setExtraHTTPHeaders({"X-Fixture-Purchases": "paused", "X-Fixture-Analysis": "paused"});
  await page.goto(`${app}/billing`);
  await expect(page.locator("#checkout-note")).toHaveText("Purchases are not open yet.");
  await expect(page.locator("#billing-payment-terms")).toBeHidden();
  await expect(page.locator("#monthly-options .billing-option")).toHaveCount(3);
  await expect(page.locator("#top-up-options .billing-option")).toHaveCount(3);
  await expect(page.locator("#monthly-options")).toContainText("$9.99 / month");
  await expect(page.locator("#top-up-options")).toContainText("400 credits");
  await expect(page.locator("#subscription-status")).toHaveText("Renewal canceled");
  await expect(page.locator("#credit-remaining")).toHaveText("349.98");
  await expect(page.locator("#plans-section input:visible, #plans-section button:visible")).toHaveCount(0);
  await expect(page.locator("#analysis-availability")).toHaveText("AI analysis is temporarily unavailable. You can keep reading.");
  await expect(page.locator("#credit-remaining")).toHaveText("349.98");
  await page.context().setExtraHTTPHeaders({"X-Fixture-Analysis": "month-used"});
  await page.getByRole("button", {name: "Refresh usage"}).click();
  await expect(page.locator("#analysis-availability")).toHaveText("You have reached your monthly AI usage limit. You can keep reading.");
  await page.context().setExtraHTTPHeaders({});
  await page.getByRole("link", {name: "Open reader", exact: true}).click();
  await expect(page.locator("#public-account")).toBeVisible();
  const onboarding = page.locator("#experience-dialog");
  await expect(onboarding).toBeVisible();
  await page.locator("#experience-later").click();
  await expect(onboarding).toBeHidden();
  await expect(page.locator("body")).not.toContainText(/simulat[eo]/i, {useInnerText: true});
  const retiredPaths = ["/beta", "/beta/simulator", "/beta/simulator-lab", "/simulator-lab", "/static/simulation.mjs"];
  const beta = await context({accessAssertion: tester});
  await beta.page.goto(app + "/login");
  for (const profile of [page, beta.page]) {
    const statuses = await profile.evaluate(paths => Promise.all(paths.map(async path => (await fetch(path)).status)), retiredPaths);
    assert.deepEqual(statuses, retiredPaths.map(() => 404));
  }
  await page.locator("#draft-title").fill("My visit-only story");
  await page.locator("#draft-story").fill("The morning light reached the library.");
  const currentCookies = await page.context().cookies(app);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", {persisted: true})));
  await expect(page.locator("#draft-story")).toBeHidden();
  await page.context().clearCookies();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true})));
  await expect(page.locator("#reader-lock-login")).toBeVisible();
  await expect(page.locator("#workspace-header, #reading-workspace, #empty-workspace").filter({visible: true})).toHaveCount(0);
  await page.keyboard.press("Alt+n");
  await expect(page.locator("#draft-story")).toBeHidden();
  await page.context().addCookies(currentCookies);
  await page.locator("#reader-lock-retry").click();
  await expect(page.locator("#reader-lock")).toBeHidden();
  await expect(page.locator("#draft-title")).toHaveValue("My visit-only story");
  await expect(page.locator("#draft-story")).toHaveValue("The morning light reached the library.");
  await page.locator("#open-draft").click();
  await expect(page.locator("#story-title")).toHaveText("My visit-only story");
  await page.locator("#public-account").click();
  const plansLink = page.locator("#public-billing-link");
  await expect(plansLink).toHaveAttribute("target", "_blank");
  const [billingTab] = await Promise.all([page.waitForEvent("popup"), plansLink.click()]);
  await expect(billingTab.locator("#credit-remaining")).toHaveText("349.98");
  await expect(billingTab.locator("#analysis-availability")).toBeHidden();
  await billingTab.close();
  await expect(page.locator("#story-title")).toHaveText("My visit-only story");
  await page.locator("#public-show-change-password").click();
  await page.locator("#public-current-password").fill(password);
  await page.locator("#public-new-password").fill(nextPassword);
  const confirm = page.locator("#public-change-password-form").getByLabel("Confirm new password", {exact: true});
  await expect(confirm).toHaveAttribute("autocomplete", "new-password");
  await confirm.fill(password);
  await page.getByRole("button", {name: "Show password confirmation"}).click();
  await expect(confirm).toHaveAttribute("type", "text");
  await expect(page.locator("#public-current-password")).toHaveAttribute("type", "password");
  await page.locator("#public-change-password").click();
  await expect(confirm).toBeFocused();
  await expect(page.locator("#public-change-match-error")).toContainText("don’t match");
  await confirm.fill(nextPassword);
  await expect(page.locator("#public-change-match-error")).toBeHidden();
  await page.locator("#public-change-password").click();
  await expect(page.locator("#public-account-status")).toContainText(/password changed/i);
  assert.deepEqual(errors, []);
  assert.deepEqual(excludedOrigins, []);
  console.log(`Launch browser checks passed in Chromium ${browser.version()}: signup and referral return, promo top-up and refund, cost metering, monthly enrollment, duplicate callbacks, provider-confirmed cancellation and password change. No real provider requests.`);
} finally {
  await browser?.close();
  await mf.dispose();
}
