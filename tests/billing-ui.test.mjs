import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { appBasePath, appPath } from "../app/static/access.mjs";

async function billingPage({preview = false, search = "", request = () => Response.json({authenticated: false})} = {}) {
  const billing = (await readFile(new URL("../app/static/billing.mjs", import.meta.url), "utf8"))
    .replace(/^import .+;$/gm, "");
  const nodes = new Map();
  const calls = [], destinations = [], listeners = new Map();
  const element = () => ({
    children: [], value: "", hidden: false, disabled: false,
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(name, callback) { this[name] = callback; },
    querySelector() {
      for (const name of ["monthly-options", "top-up-options"]) {
        const chosen = nodes.get(name)?.children.flatMap(row => row.children).find(el => el.checked);
        if (chosen) return chosen;
      }
      return null;
    },
    focus() {},
  });
  const document = {
    hidden: false,
    addEventListener(type, fn) { listeners.set(type, fn); },
    querySelector(selector) {
      if (selector === 'meta[name="satinlore-reader-page"]') return {content: "synthetic-page"};
      return preview && selector === 'meta[name="satinlore-base-path"]' ? {content: "/beta"} : null;
    },
    createElement: element,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    },
  };
  const context = {
    URL,
    URLSearchParams,
    AbortSignal,
    document, crypto,
    window: { location: { href: `https://app.satinlore.com${preview ? "/beta" : ""}/billing${search}`,
      assign: target => destinations.push(target) }, addEventListener(type, fn) { listeners.set(type, fn); } },
    appBasePath: () => appBasePath(document),
    appPath: path => appPath(path, document),
    appFetch: async (path, options) => {
      calls.push({path: appPath(path, document), options});
      return request(path, options);
    },
  };
  const result = await runInNewContext(`(async () => {${billing}\nreturn {providerUrl, billingReadApi};})()`, context);
  return {nodes, calls, destinations, listeners, ...result};
}

test("only public reader billing reads use the account API", async () => {
  assert.equal((await billingPage()).billingReadApi, "/api/account/billing");
  assert.equal((await billingPage({preview: true})).billingReadApi, "/api/billing");
});

test("billing opens only matching hosted payment pages and preserves Stripe Checkout's session fragment", async () => {
  const {providerUrl} = await billingPage();
  const beta = await billingPage({preview: true});
  const portal = "https://billing.stripe.com/p/session?secret=test_FixtureAb1";
  for (const section of ["c", "g"]) {
    for (const mode of ["test", "live"]) {
      const url = `https://checkout.stripe.com/${section}/pay/cs_${mode}_FixtureAb1#fixture%2Fpayload%3D`;
      for (const action of ["checkout", "resume"]) {
        const [accept, reject] = mode === "live" ? [providerUrl, beta.providerUrl] : [beta.providerUrl, providerUrl];
        assert.equal(accept(url, action), url);
        assert.throws(() => reject(url, action), /payment page could not be opened/);
      }
      assert.throws(() => providerUrl(url, "cancellation"), /payment page could not be opened/);
    }
  }
  assert.equal(providerUrl(portal, "cancellation"), portal);
  assert.equal(providerUrl("https://billing.stripe.com/p/session/FixtureAb1", "cancellation"),
    "https://billing.stripe.com/p/session/FixtureAb1");
  assert.equal(providerUrl("https://secure.verotel.com/startorder?referenceID=123", "checkout"),
    "https://secure.verotel.com/startorder?referenceID=123");
  assert.equal(providerUrl("https://secure.verotel.com/cancel-subscription?saleID=123", "cancellation"),
    "https://secure.verotel.com/cancel-subscription?saleID=123");
  assert.throws(() => providerUrl(portal, "checkout"), /payment page could not be opened/);
  assert.throws(() => providerUrl("http://checkout.stripe.com/c/pay/cs_live_FixtureAb1", "checkout"), /payment page could not be opened/);
  for (const url of [
    "https://checkout.stripe.com.example.test/g/pay/cs_live_FixtureAb1",
    "https://checkout.stripe.com/x/pay/cs_live_FixtureAb1",
    "https://checkout.stripe.com/g/pay/cs_other_FixtureAb1",
    "https://checkout.stripe.com/g/pay/cs_live_FixtureAb1/extra",
    "https://checkout.stripe.com/g/pay/cs_live_FixtureAb1?other=value",
    "https://example.test@checkout.stripe.com/g/pay/cs_live_FixtureAb1",
  ]) assert.throws(() => providerUrl(url, "checkout"), /payment page could not be opened/);
  assert.throws(() => providerUrl(portal + "#fixture", "cancellation"), /payment page could not be opened/);
});

test("Stripe portal flow links require one session secret", async () => {
  const {providerUrl} = await billingPage();
  const base = "https://billing.stripe.com/p/session/flow";
  const url = base + "?secret=test_FixtureAb1";
  assert.equal(providerUrl(url, "cancellation"), url);
  assert.throws(() => providerUrl(url, "checkout"), /payment page could not be opened/);
  for (const invalid of [base, base + "?secret=", base + "?session=test_FixtureAb1", url + "&next=fixture",
    url + "&secret=test_Second", url + "#fixture", url.replace("/flow?", "/other?")]) {
    assert.throws(() => providerUrl(invalid, "cancellation"), /payment page could not be opened/);
  }
});

test("beta billing keeps access, signup and order sign-in paths under beta", async () => {
  const order = "00000000-0000-4000-8000-000000000001";
  const {nodes, calls, providerUrl} = await billingPage({preview: true, search: `?ref=BETA1&order=${order}`});
  assert.deepEqual(calls.map(value => value.path), ["/beta/api/access"]);
  assert.equal(calls[0].options.credentials, "same-origin");
  assert.equal(nodes.get("billing-sign-in-link").href, `/beta/login?next=billing&ref=BETA1&order=${order}`);
  assert.equal(nodes.get("billing-sign-up-link").href, "/beta/signup?next=billing&ref=BETA1");
  const checkout = "https://checkout.stripe.com/g/pay/cs_test_FixtureAb1#fixture%2Fpayload";
  assert.equal(providerUrl(checkout, "checkout"), checkout);
});

async function pendingCheckoutPage(resume, {preview = false, open = true} = {}) {
  const id = "00000000-0000-4000-8000-000000000001";
  let subscription = {id, provider: "stripe", status: "pending", canResumeCheckout: true};
  const read = preview ? "/api/billing" : "/api/account/billing";
  const page = await billingPage({preview, request(path) {
    switch (path) {
      case "/api/access": return Response.json({authenticated: true});
      case "/api/account/usage": return Response.json({enabled: false});
      case read + "/subscription": return Response.json({subscription});
      case read + "/plans": return Response.json({plans: [], provider: "stripe", purchasesAvailable: open});
      case "/api/billing/resume-checkout": return resume();
      default: throw new Error(`Unexpected request ${path}`);
    }
  }});
  assert.equal(page.nodes.get("billing-status").textContent, "");
  return {...page, id, async setSubscription(value) {
    subscription = value;
    await page.nodes.get("refresh-usage").click();
  }};
}

for (const preview of [false, true]) test(`resuming a ${preview ? "beta" : "live"} subscription reuses its checkout once`, async () => {
  const response = Promise.withResolvers();
  const {nodes, calls, destinations, id} = await pendingCheckoutPage(() => response.promise, {preview});
  const button = nodes.get("resume-checkout");
  assert.equal(button.hidden, false);
  const opening = button.click();
  assert.equal(button.disabled, true);
  await button.click();
  const submits = calls.filter(call => call.options.method === "POST");
  assert.deepEqual(submits.map(call => call.path), [preview ? "/beta/api/billing/resume-checkout" : "/api/billing/resume-checkout"]);
  assert.equal(submits[0].options.headers["X-SatinLore-Reader-Page"], "synthetic-page");
  assert.deepEqual(JSON.parse(submits[0].options.body), {id});
  const checkoutUrl = `https://checkout.stripe.com/g/pay/cs_${preview ? "test" : "live"}_Existing#fixture%2Fpayload`;
  response.resolve(Response.json({checkoutUrl}));
  await opening;
  assert.deepEqual(destinations, [checkoutUrl]);
});

test("resume errors preserve the page and the action disappears after payment is confirmed", async () => {
  let attempts = 0;
  const {nodes, destinations, id, setSubscription} = await pendingCheckoutPage(() => {
    attempts++;
    return Response.json({checkoutUrl: "https://secure.verotel.com/startorder?referenceID=123"});
  });
  const button = nodes.get("resume-checkout");
  await button.click();
  assert.deepEqual(destinations, []);
  assert.match(nodes.get("subscription-message").textContent, /payment page could not be opened/);
  assert.equal(button.disabled, false);
  await setSubscription({id, status: "active", renews: true, currency: "USD", rebillAmountMinor: 999});
  assert.equal(button.hidden, true);
  assert.equal(nodes.get("subscription-message").textContent, "");
  await button.click();
  assert.equal(attempts, 1);
});

test("paused sales suppress a pending checkout even when the subscription still has a resume flag", async () => {
  const {nodes, calls} = await pendingCheckoutPage(() => assert.fail(), {open: false});
  assert.equal(nodes.get("resume-checkout").hidden, true);
  assert.equal(nodes.get("checkout").hidden, true);
  await nodes.get("resume-checkout").click();
  assert.ok(calls.every(c => !c.options.method));
});

test("an unsettled resume response cannot redirect after a tab switch or payment confirmation", async () => {
  for (const switched of [true, false]) {
    const response = Promise.withResolvers();
    const {nodes, destinations, listeners, setSubscription, id} = await pendingCheckoutPage(() => response.promise);
    const opening = nodes.get("resume-checkout").click();
    if (switched) listeners.get("pagehide")();
    else await setSubscription({id, status: "active", renews: true, currency: "USD", rebillAmountMinor: 999});
    response.resolve(Response.json({checkoutUrl: "https://checkout.stripe.com/g/pay/cs_live_Existing"}));
    await opening;
    assert.deepEqual(destinations, []);
  }
});

test("live checkout requires an approved quote and returns to read-only when sales pause", async () => {
  const plan = {kind: "one-time", name: "Starter", id: "starter", amountMinor: 499, currency: "USD", credits: 1_000_000_000};
  const checkoutUrl = "https://checkout.stripe.com/g/pay/cs_live_Starter#fixture";
  let open = true;
  const {calls, nodes, destinations} = await billingPage({request(path) {
    switch (path) {
      case "/api/access": return Response.json({authenticated: true});
      case "/api/account/usage": return Response.json({enabled: false});
      case "/api/account/billing/subscription": return Response.json({subscription: null});
      case "/api/account/billing/plans": return Response.json({plans: [plan], provider: "stripe", purchasesAvailable: open});
      case "/api/billing/quote": return Response.json({quote: plan});
      case "/api/billing/checkout": return Response.json({checkoutUrl});
      default: throw Error("Unexpected request");
    }
  }});
  const button = nodes.get("checkout"), form = nodes.get("plan-form");
  assert.equal(button.disabled, true);
  await button.click();
  assert.deepEqual(destinations, []);
  await form.submit({preventDefault() {}});
  assert.match(nodes.get("quote-status").textContent, /100 credits for .*4.99.*One-time payment/);
  await button.click();
  assert.deepEqual(destinations, [checkoutUrl]);
  const quoted = JSON.parse(calls.at(-1).options.body);
  assert.equal(quoted.expectedAmountMinor, 499);
  assert.equal(quoted.expectedCurrency, "USD");
  assert.equal(quoted.expectedCredits, plan.credits);
  open = false;
  await nodes.get("refresh-usage").click();
  assert.equal(button.hidden, true);
  assert.equal(nodes.get("check-price").hidden, true);
  assert.equal(nodes.get("plans-section").hidden, false);
  await form.submit({preventDefault() {}});
  await button.click();
  assert.equal(calls.filter(c => c.options.method === "POST").length, 2);
});

test("a live subscriber can still open cancellation in Stripe when purchases are paused", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const cancelUrl = "https://billing.stripe.com/p/session/flow?secret=synthetic_fixture";
  const {nodes, calls, destinations} = await billingPage({request(path) {
    switch (path) {
      case "/api/access": return Response.json({authenticated: true});
      case "/api/account/usage": return Response.json({enabled: false});
      case "/api/account/billing/subscription": return Response.json({subscription: {
        id, provider: "stripe", status: "active", renews: true, currency: "USD", rebillAmountMinor: 999,
      }});
      case "/api/account/billing/plans": return Response.json({plans: [], purchasesAvailable: false});
      case "/api/billing/cancel-subscription": return Response.json({cancelUrl});
      default: throw Error("Unexpected request");
    }
  }});
  assert.equal(nodes.get("resume-checkout").hidden, true);
  assert.equal(nodes.get("show-cancel-subscription").hidden, false);
  nodes.get("show-cancel-subscription").click();
  assert.equal(nodes.get("subscription-cancel").hidden, false);
  assert.deepEqual(destinations, []);
  await nodes.get("cancel-subscription").click();
  assert.deepEqual(destinations, [cancelUrl]);
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {id, confirm: true});
});

test("billing hides private details on suspension and reloads an account switch before showing them", async () => {
  const billing = (await readFile(new URL("../app/static/billing.mjs", import.meta.url), "utf8")).replace(/^import .+;$/gm, "");
  const listeners = new Map(), nodes = new Map();
  let switched = false, reloads = 0;
  const listen = (type, fn) => listeners.set(type, fn);
  const document = {
    hidden: false, addEventListener: listen,
    querySelector: name => name === 'meta[name="satinlore-reader-page"]' ? {content: "synthetic-page"} : null,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, {addEventListener() {}, querySelector() { return null; }});
      return nodes.get(id);
    },
  };
  const context = {
    URL, URLSearchParams, AbortSignal, document,
    window: {location: {href: "https://app.satinlore.com/billing", reload: () => ++reloads}, addEventListener: listen},
    appPath: path => path, appBasePath: () => "",
    appFetch: async (path, options) => {
      if (path !== "/api/access") return Response.json({enabled: false, plans: [], subscription: null});
      assert.equal(options.headers["X-SatinLore-Reader-Page"], "synthetic-page");
      return switched ? Response.json({error: "Different reader"}, {status: 409}) : Response.json({authenticated: true});
    },
  };
  await runInNewContext(`(async () => {${billing}})()`, context);
  const details = nodes.get("billing-private");
  assert.equal(details.hidden, false);
  document.hidden = true;
  listeners.get("visibilitychange")();
  assert.equal(details.hidden, true);
  switched = true;
  document.hidden = false;
  listeners.get("visibilitychange")();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(details.hidden, true);
  assert.equal(reloads, 1);
  listeners.get("storage")({key: "preview.satinlore.public-session-change"});
  assert.equal(reloads, 1);
  listeners.get("storage")({key: "satinlore.public-session-change"});
  assert.equal(reloads, 2);
});

test("an unconfirmed renewal shows recovery help until refreshed and preserves one-time credits", async () => {
  const now = Date.now(), past = now - 86_400_000, future = now + 86_400_000;
  const subscription = {id: "fixture", currency: "USD", rebillAmountMinor: 999, renews: true,
    status: "past-due", paidThrough: past};
  const {nodes, calls} = await billingPage({preview: true, request(path) {
    switch (path) {
      case "/api/access": return Response.json({authenticated: true});
      case "/api/account/usage": return Response.json({enabled: true, unit: "nano_usd",
        credits: {remaining: 700_000_000}, month: {used: 0, limit: 1_000_000_000},
        subscription: subscription.status === "active" ? {remaining: 100_000_000, endsAt: future} : null});
      case "/api/billing/subscription": return Response.json({subscription});
      case "/api/billing/plans": return Response.json({plans: []});
      default: throw Error("Unexpected request");
    }
  }});
  const recovery = nodes.get("subscription-recovery"), details = nodes.get("subscription-details");
  const refresh = () => nodes.get("refresh-usage").click();
  assert.equal(nodes.get("subscription-status").textContent, "Renewal not yet confirmed");
  assert.match(details.textContent, /per month\. Your paid period ended on/);
  assert.equal(recovery.hidden, false);
  assert.equal(nodes.get("credit-remaining").textContent, "70");
  assert.equal(nodes.get("show-cancel-subscription").hidden, false);

  Object.assign(subscription, {status: "active", paidThrough: future});
  await refresh();
  assert.equal(recovery.hidden, true);
  assert.match(details.textContent, /paid period ends on/);
  assert.equal(nodes.get("credit-remaining").textContent, "80");

  Object.assign(subscription, {status: "canceled", renews: false});
  await refresh();
  assert.match(details.textContent, /^Your paid period ends on/);
  assert.equal(nodes.get("show-cancel-subscription").hidden, true);
  subscription.paidThrough = past;
  await refresh();
  assert.match(details.textContent, /^Your paid period ended on/);
  assert.equal(recovery.hidden, true);
  Object.assign(subscription, {status: "expired", paidThrough: null});
  await refresh();
  assert.equal(details.textContent, "");
  assert.equal(recovery.hidden, true);
  assert.ok(calls.every(({options}) => !options.method || options.method === "GET"));
});
