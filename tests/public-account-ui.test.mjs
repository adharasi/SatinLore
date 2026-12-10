import assert from "node:assert/strict";
import test from "node:test";
import {requestAccount} from "../app/static/reader/public-account.mjs";
import {workspace} from "./helpers/workspace.mjs";

const address = "test@example.invalid";
const originalPassword = "river lantern paper clock";
const replacementPassword = "mint rooftop window tile";
const error = message => Object.assign(Error(message), {retryAfter: 0});

test("auth requests are same-origin and carry only the form fields", async () => {
  const data = {challenge: "synthetic-challenge", code: "123456"};
  await assert.rejects(requestAccount("verify", data, async (path, options) => {
    assert.equal(path, "/api/auth/verify");
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), data);
    return Response.json({error: "Wait before trying again."}, {status: 429, headers: {"Retry-After": "60"}});
  }), {message: "Wait before trying again.", status: 429, retryAfter: 60});
});

for (const basePath of ["", "/beta"]) test(`account menu reads the verified balance under ${basePath || "the public root"}`, async t => {
  const app = workspace({publicAuth: true, launchBilling: true, basePath, browserFetch: async path =>
    path === `${basePath}/api/account/usage`
      ? Response.json({credits: {remaining: 850_000_000}, subscription: {remaining: 150_000_000}})
      : Response.json({}, {status: 404})});
  t.after(() => app.destroy());
  app.access(async () => Response.json({authenticated: true, expiresAt: app.now() + 600_000}));
  await app.settle();
  await app.read("hostedAccess.check({fresh: true})");
  await app.click("public-account");
  await app.settle();
  assert.equal(app.nodes.get("public-credit-balance").textContent, "100 credits remaining");
});

for (const basePath of ["", "/beta"]) test(`the reader sign-in and signup link retain their ${basePath ? "beta" : "production"} billing referral`, async t => {
  let signedIn = false;
  const destinations = [], accountRequests = [];
  const location = {search: "?signin=1&ref=FIXTURE&next=billing", assign: path => destinations.push(path)};
  const app = workspace({publicAuth: true, launchBilling: true, basePath, location, browserFetch: async (path, options) => {
    if (!path.startsWith(`${basePath}/api/auth/`)) return Response.json({error: "Fixture route unavailable."}, {status: 404});
    accountRequests.push(path);
    assert.equal(path, `${basePath}/api/auth/login`);
    assert.equal(JSON.parse(options.body).email, address);
    signedIn = true;
    return Response.json({authenticated: true, expiresAt: app.now() + 600000});
  }});
  t.after(() => app.destroy());
  app.access(async () => Response.json({authenticated: signedIn, expiresAt: signedIn ? app.now() + 600000 : null}));
  await app.settle();
  const node = id => app.nodes.get(id);
  assert.equal(node("public-account-dialog").open, true);
  assert.equal(node("public-login-form").hidden, false);
  assert.equal(node("public-register-form"), undefined);
  assert.equal(node("public-show-register").tagName, "A");
  const signupUrl = new URL(node("public-show-register").href, "https://app.satinlore.com");
  assert.equal(signupUrl.pathname, `${basePath}/signup`);
  assert.equal(signupUrl.searchParams.get("ref"), "FIXTURE");
  assert.equal(signupUrl.searchParams.get("next"), "billing");
  assert.deepEqual(destinations, []);
  node("public-email").value = address;
  node("public-password").value = originalPassword;
  await node("public-login-form").dispatch("submit");
  assert.deepEqual(accountRequests, [`${basePath}/api/auth/login`]);
  assert.deepEqual(destinations, [`${basePath}/billing?ref=FIXTURE`]);
  assert.deepEqual(node("reader-support-links").children.map(link => link.href), []);
});

test("a locked session supports in-tab sign-in and recovery without losing local work", async t => {
  let signedIn = false, currentPassword = originalPassword;
  const calls = [];
  const app = workspace({publicAuth: true, authRequest: async (action, body) => {
    calls.push({action, body});
    if (action === "forgot") return {challenge: "recover", expiresIn: 600, resendAfter: 60};
    if (action === "reset") { currentPassword = body.password; return {reset: true}; }
    if (action === "login" && body.password !== currentPassword) throw error("The email or password is incorrect.");
    signedIn = action === "login";
    return {authenticated: signedIn, expiresAt: signedIn ? app.now() + 600000 : null};
  }});
  t.after(() => app.destroy());
  app.access(async () => Response.json({authenticated: signedIn, expiresAt: signedIn ? app.now() + 600000 : null}));
  await app.settle();
  const node = id => app.nodes.get(id);
  const submit = id => node(id).dispatch("submit");
  assert.equal(node("public-account").hidden, false);
  assert.equal(node("public-account-dialog").open, false);
  assert.equal(app.read("hasVerifiedAccess()"), false);
  assert.equal(app.read("controller.authorized"), false);
  assert.match(node("message").textContent, /Sign in to continue/);
  assert.equal(app.read("document.documentElement.dataset.readerLocked"), "guest");
  assert.doesNotMatch(node("message").textContent, /expired|simulat/i);
  await app.add();
  assert.equal(app.read("currentStory().title"), "Synthetic story");
  assert.equal(app.read("latest.mode"), "lovense");
  assert.equal(app.read("controller.sim"), undefined);
  assert.equal(node("transport").getAttribute("aria-label"), "Toy playback controls");
  assert.equal(node("connect").getAttribute("aria-label"), "Pair your toy");
  assert.equal(node("empty-practice").hidden, true);
  assert.equal(node("start").disabled, true);
  await assert.rejects(app.read('controller.beginConnection({mode: "simulator"})'), /supported toy and connection/);

  const model = node("scene-model");
  assert.equal(model.disabled, false);
  model.value = "nocturne";
  await model.dispatch("change");
  assert.equal(node("nocturne-run").hidden, true);
  await app.click("nocturne-sign-in");
  assert.equal(node("public-account-dialog").open, true);
  assert.equal(node("login-show-password").hidden, false);
  node("public-password").value = originalPassword;
  await app.click("login-show-password");
  assert.equal(node("public-password").type, "text");
  assert.equal(node("login-show-password").getAttribute("aria-label"), "Hide password");
  await app.visibility(true);
  assert.equal(node("public-password").type, "password");
  assert.equal(node("public-password").value, originalPassword);
  assert.equal(node("public-account-dialog").open, true, "The sign-in dialog stays open when the reader changes tabs.");
  await app.visibility(false);
  node("public-email").value = address;
  node("public-password").value = originalPassword;
  node("public-remember").checked = true;
  await submit("public-login-form");
  await app.settle();
  assert.deepEqual(calls.at(-1), {action: "login", body: {email: address, password: originalPassword, remember: true}});
  assert.equal(node("public-account-dialog").open, false);
  assert.equal(node("public-account-label").textContent, "Account");
  assert.equal(node("public-email").value, "");
  assert.equal(node("public-password").value, "");
  assert.equal(node("nocturne-run").hidden, false);
  assert.equal(app.read("hasVerifiedAccess()"), true);
  assert.equal(node("experience-dialog").open, true);
  await app.click("experience-later");
  assert.equal(node("experience-dialog").open, false);

  await app.click("public-account");
  await app.click("public-sign-out");
  assert.deepEqual(calls.at(-1), {action: "logout", body: {}});
  assert.equal(node("public-account-label").textContent, "Sign in");
  assert.equal(app.read("hasVerifiedAccess()"), false);
  assert.equal(app.read("currentStory().title"), "Synthetic story");
  assert.equal(app.read("canStartHere()"), false);
  assert.equal(node("public-remember").checked, false);

  await app.click("public-show-forgot");
  node("public-forgot-email").value = address;
  await submit("public-forgot-form");
  assert.deepEqual(calls.at(-1), {action: "forgot", body: {email: address}});
  assert.equal(node("public-reset-form").hidden, false);
  const resend = node("public-resend-reset");
  assert.equal(resend.disabled, true);
  assert.equal(resend.textContent, "Resend in 60s");
  await app.advance(59000);
  assert.equal(resend.textContent, "Resend in 1s");
  await app.advance(1000);
  assert.equal(resend.disabled, false);
  assert.equal(resend.textContent, "Resend code");
  node("public-reset-code").value = "123456";
  node("public-reset-password").value = replacementPassword;
  node("public-reset-confirm-password").value = originalPassword;
  await submit("public-reset-form");
  assert.equal(node("public-reset-code").value, "123456");
  assert.equal(calls.some(call => call.action === "reset"), false);
  assert.match(node("public-reset-match-error").textContent, /don’t match/);
  node("public-reset-confirm-password").value = replacementPassword;
  await submit("public-reset-form");
  assert.deepEqual(calls.at(-1), {action: "reset", body: {challenge: "recover", code: "123456", password: replacementPassword}});
  assert.equal(node("public-reset-password").value, "");
  assert.equal(node("public-reset-confirm-password").value, "");
  assert.equal(app.read("hasVerifiedAccess()"), false, "Resetting a password must not sign in.");
  node("public-password").value = originalPassword;
  await submit("public-login-form");
  assert.match(node("public-account-status").textContent, /incorrect/);
  node("public-password").value = replacementPassword;
  await submit("public-login-form");
  await app.settle();
  assert.equal(app.read("hasVerifiedAccess()"), true);
  assert.equal(node("experience-dialog").open, false, "Deferring the choices does not prompt again in the same reader visit.");
  assert.deepEqual(app.errors, []);
});

test("hosted and beta launch accounts can only connect to real devices", async t => {
  const live = workspace({hosted: true, readerMode: "live"});
  const preview = workspace({hosted: true, publicAuth: true, basePath: "/beta"});
  t.after(() => { live.destroy(); preview.destroy(); });
  for (const app of [live, preview]) {
    await app.settle();
    assert.equal(app.read("latest.mode"), "lovense");
    assert.equal(app.read("controller.sim"), undefined);
    assert.equal(app.nodes.get("empty-practice").hidden, true);
    assert.equal(app.nodes.get("reader-support-links").children.length, 0);
  }
});

test("closing an account form clears the password and ignores an earlier response", async t => {
  let finish;
  const app = workspace({publicAuth: true, authRequest: () => new Promise(resolve => { finish = resolve; })});
  t.after(() => app.destroy());
  await app.settle();
  const node = id => app.nodes.get(id);
  await app.click("public-account");
  node("public-email").value = address;
  node("public-password").value = originalPassword;
  const login = node("public-login-form").dispatch("submit");
  await app.click("public-account-close");
  assert.equal(node("public-password").value, "");
  await app.click("public-account");
  finish({authenticated: true, expiresAt: app.now() + 600000});
  await login;
  assert.equal(node("public-account-dialog").open, true);
  assert.equal(node("public-login-form").hidden, false);
  assert.equal(app.read("hasVerifiedAccess()"), false);
});

test("password changes and all-device sign-out lock the hosted reader", async t => {
  let signedIn = true, credential = originalPassword;
  const calls = [];
  const app = workspace({publicAuth: true, authRequest: async (action, body) => {
    calls.push({action, body});
    if (action === "change-password") {
      if (body.currentPassword !== credential) throw error("The current password did not match.");
      credential = body.password;
      signedIn = false;
      return {changed: true};
    }
    if (action === "login" && body.password !== credential) throw error("The email or password is incorrect.");
    signedIn = action === "login";
    return {authenticated: signedIn, expiresAt: signedIn ? app.now() + 600000 : null};
  }});
  t.after(() => app.destroy());
  app.access(async () => Response.json({authenticated: signedIn, expiresAt: signedIn ? app.now() + 600000 : null}));
  await app.settle();
  await app.read("hostedAccess.check({fresh: true})");
  const node = id => app.nodes.get(id);
  const current = node("public-current-password"), next = node("public-new-password");
  const form = node("public-change-password-form"), status = node("public-account-status");
  const session = node("public-account-session");
  const confirm = node("public-change-confirm-password"), mismatch = node("public-change-match-error");

  await app.click("public-account");
  assert.equal(session.hidden, false);
  assert.equal(form.hidden, true);
  assert.equal(node("public-billing-link").hidden, true);
  await app.click("public-show-change-password");
  assert.equal(session.hidden, true);
  assert.equal(form.hidden, false);
  current.value = next.value = originalPassword;
  await form.dispatch("submit");
  assert.match(status.textContent, /different from your current password/);
  assert.equal(calls.length, 0);
  for (const exit of ["public-change-password-back", "public-account-close"]) {
    current.value = confirm.value = originalPassword;
    next.value = replacementPassword;
    await app.click("public-show-current");
    assert.equal(current.type, "text");
    assert.equal(node("public-show-current").getAttribute("aria-label"), "Hide current password");
    assert.notEqual(next.type, "text");
    await app.click("public-show-new");
    await app.click("public-show-change-confirm");
    assert.equal(confirm.type, "text");
    await form.dispatch("submit");
    assert.equal(calls.length, 0);
    assert.equal(confirm.ariaInvalid, "true");
    assert.match(mismatch.textContent, /don’t match/);
    assert.equal(app.read("document.activeElement.id"), confirm.id);
    await next.dispatch("input");
    assert.equal(confirm.ariaInvalid, "false");
    assert.equal(mismatch.hidden, true);
    await form.dispatch("submit");
    await app.click(exit);
    assert.equal(session.hidden, false);
    assert.equal(form.hidden, true);
    assert.equal(mismatch.hidden, true);
    for (const field of [current, next, confirm]) {
      assert.equal(field.value, "");
      assert.equal(field.type, "password");
    }
    if (exit === "public-account-close") await app.click("public-account");
    await app.click("public-show-change-password");
  }
  current.value = "an incorrect synthetic password";
  next.value = confirm.value = replacementPassword;
  await app.click("public-show-new");
  await form.dispatch("submit");
  assert.equal(next.type, "password");
  assert.match(status.textContent, /current password did not match/);
  assert.equal(form.hidden, false);
  assert.equal(app.read("hasVerifiedAccess()"), true);
  current.value = originalPassword;
  await form.dispatch("submit");
  assert.deepEqual(calls.at(-1), {action: "change-password", body: {currentPassword: originalPassword, password: replacementPassword}});
  assert.equal(current.value, "");
  assert.equal(next.value, "");
  assert.equal(confirm.value, "");
  assert.equal(session.hidden, true);
  assert.equal(form.hidden, true);
  assert.equal(node("public-login-form").hidden, false);
  assert.match(status.textContent, /Sign in with your new password/);
  assert.equal(app.read("hasVerifiedAccess()"), false);

  node("public-email").value = address;
  node("public-password").value = replacementPassword;
  await node("public-login-form").dispatch("submit");
  await app.settle();
  assert.equal(app.read("hasVerifiedAccess()"), true);
  if (node("experience-dialog").open) await app.click("experience-later");
  await app.click("public-account");
  await app.click("public-sign-out-all");
  assert.deepEqual(calls.at(-1), {action: "logout-all", body: {}});
  assert.equal(app.read("hasVerifiedAccess()"), false);
  assert.match(status.textContent, /signed out on all devices/);
  assert.deepEqual(app.errors, []);
});
