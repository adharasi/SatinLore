import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {REGISTRATION_TERMS_VERSION} from "../deploy/cloudflare/public-auth.mjs";
import {mountSignupPage} from "../app/static/signup.mjs";
import {signupPath, validPassword} from "../app/static/reader/public-account.mjs";

const page = readFileSync(new URL("../app/static/signup.html", import.meta.url), "utf8");
const address = "reader@example.invalid", passphrase = "river lantern paper clock";
const order = "12345678-1234-1234-1234-123456789012";

function fixture({base = "/beta", billing = true, search = "", pathname = "/signup", signedIn = false, failures = {}, existingAccount = false} = {}) {
  const nodes = new Map(), calls = [], destinations = [], writes = [], timers = new Map();
  let active, timerId = 0, clock = 0, session = signedIn;
  const history = [];
  for (const [, id] of page.matchAll(/\bid="([^"]+)"/gu)) {
    const listeners = new Map();
    nodes.set(id, {value: "", checked: false, textContent: id, hidden: false, disabled: false,
      focus: () => { active = id; }, toggleAttribute() {},
      select() { this.selectionStart = 0; this.selectionEnd = this.value.length; },
      addEventListener: (type, listener) => listeners.set(type, listener),
      dispatch: type => listeners.get(type)({preventDefault() {}})});
  }
  const node = id => nodes.get(`public-${id}`);
  const lifecycle = new Map();
  const addEventListener = (name, handler) => lifecycle.set(name, handler);
  const document = {addEventListener, hidden: false, getElementById: id => nodes.get(id), querySelector: selector => {
    if (base && selector.includes("satinlore-base-path")) return {content: base};
    if (billing && selector.includes("satinlore-launch-usage")) return {content: "enabled"};
    return null;
  }};
  node("terms").value = page.match(/id="public-terms"[^>]+?value="([^"]+)"/u)[1];
  assert.equal(node("terms").value, REGISTRATION_TERMS_VERSION);
  const window = {addEventListener, history: {replaceState: (_state, _title, path) => history.push(path)}, location: {pathname, search, replace: path => destinations.push(path)}, crypto: {randomUUID: () => "session-event"},
    localStorage: {setItem: (...args) => writes.push(args)}};
  mountSignupPage({document, window, fetchSession: async () => Response.json({authenticated: session, expiresAt: Date.now() + 60_000}),
    now: () => clock,
    setTimer: callback => {
      const id = ++timerId;
      timers.set(id, (elapsed = 60000) => { clock += elapsed; timers.delete(id); callback(); });
      return id;
    }, clearTimer: id => timers.delete(id),
    request: async (action, body) => {
      calls.push({action, body});
      if (failures[action]) throw failures[action];
      if (action === "forgot") return {challenge: "reset-initial", resendAfter: 60};
      if (action === "reset") return {reset: true};
      if (action === "register") return {challenge: "initial", resendAfter: 60};
      if (action === "resend") return {challenge: "replacement", resendAfter: 60};
      if (action === "verify") {
        if (body.code === "000000") throw Object.assign(Error("The code didn’t match."), {status: 401, retryAfter: 0});
        return {verified: true, existingAccount};
      }
      assert.equal(action, "login");
      session = true;
      return {authenticated: true, expiresAt: Date.now() + 60_000};
    }});
  return {node, calls, destinations, writes, nodes, timers, history, active: () => active,
    hide: () => { document.hidden = true; lifecycle.get("visibilitychange")(); document.hidden = false; },
    pagehide: () => lifecycle.get("pagehide")()};
}

test("switching apps or leaving the page hides revealed passwords without dropping typed values", async () => {
  for (const [pathname, id, toggle] of [
    ["/signup", "register-password", "signup-show-password"],
    ["/signup", "confirm-password", "confirm-show-password"],
    ["/login", "password", "login-show-password"],
  ]) {
    const {node, nodes, hide, pagehide} = fixture({pathname});
    const field = node(id), button = nodes.get(toggle);
    field.value = passphrase;
    for (const leave of [hide, pagehide]) {
      await button.dispatch("click");
      assert.equal(field.type, "text");
      leave();
      assert.equal(field.type, "password");
      assert.equal(button.ariaPressed, "false");
      assert.equal(field.value, passphrase);
    }
  }
  const {node, hide} = fixture({pathname: "/login"});
  await node("show-forgot").dispatch("click");
  node("forgot-email").value = address;
  await node("forgot-form").dispatch("submit");
  node("reset-password").value = node("reset-confirm-password").value = passphrase;
  await node("reset-show-password").dispatch("click");
  hide();
  for (const id of ["reset-password", "reset-confirm-password"]) {
    assert.equal(node(id).type, "password");
    assert.equal(node(id).value, passphrase);
  }
});

test("password guidance matches the server limits after Unicode normalization", () => {
  assert.equal(validPassword("x".repeat(14)), false);
  assert.equal(validPassword("x".repeat(15)), true);
  assert.equal(validPassword("🔐".repeat(128)), true);
  assert.equal(validPassword("x".repeat(129)), false);
  assert.equal(validPassword("e\u0301".repeat(14)), false);
  assert.equal(validPassword("e\u0301".repeat(15)), true);
  assert.equal(validPassword("a".repeat(15) + "\ud800"), false);
});

test("beta registration keeps the reader out of view and verifies the address before sign-in", async () => {
  const {node, calls, destinations, writes, nodes, timers, active} = fixture({search: `?ref=fixture&order=${order}&next=billing`});
  assert.doesNotMatch(page, /<dialog|app\.mjs|id="reader"/u);
  assert.equal(node("register-form").hidden, false);
  assert.equal(node("code-form").hidden, true);
  const visibility = nodes.get("signup-show-password");
  await visibility.dispatch("click");
  assert.equal(node("register-password").type, "text");
  await visibility.dispatch("click");
  assert.equal(node("register-password").type, "password");
  assert.equal(nodes.get("signup-sign-in").href, `/beta/login?ref=FIXTURE&order=${order}&next=billing`);
  node("register-email").value = address;
  node("register-password").value = passphrase;
  await node("register-form").dispatch("submit");
  assert.deepEqual(calls, []);
  node("adult").checked = true;
  node("register-password").value = "short";
  await node("register-form").dispatch("submit");
  assert.equal(node("password-help").textContent, "Use at least 15 characters.");
  node("register-password").value = "x".repeat(129);
  await node("register-form").dispatch("submit");
  assert.equal(node("password-help").textContent, "Use no more than 128 characters.");
  assert.equal(node("register-password").ariaInvalid, "true");
  await node("register-password").dispatch("input");
  assert.equal(node("register-password").ariaInvalid, "false");
  assert.equal(node("password-help").textContent, "Use at least 15 characters.");
  assert.deepEqual(calls, []);
  node("register-password").value = passphrase;
  await node("register-form").dispatch("submit");
  assert.match(node("match-error").textContent, /passwords don’t match/);
  assert.equal(node("confirm-password").ariaInvalid, "true");
  assert.equal(active(), "public-confirm-password");
  node("confirm-password").value = passphrase;
  await node("register-form").dispatch("submit");
  assert.match(node("account-status").textContent, /Terms and Conditions/);
  assert.deepEqual(calls, []);
  node("terms").checked = true;
  await node("register-form").dispatch("submit");
  assert.deepEqual(calls.at(-1), {action: "register", body: {email: address, password: passphrase, adult: true, acceptedTermsVersion: REGISTRATION_TERMS_VERSION}});
  assert.equal(node("confirm-password").value, "");
  assert.equal(node("terms").checked, false);
  assert.equal(node("register-password").value, "");
  assert.equal(node("register-form").hidden, true);
  assert.equal(node("code-form").hidden, false);
  assert.equal(active(), "public-code");
  assert.equal(node("resend-code").disabled, true);
  assert.equal(node("resend-code").textContent, "Resend in 60s");
  timers.values().next().value(40000);
  assert.equal(node("resend-code").textContent, "Resend in 20s");
  await node("resend-code").dispatch("click");
  assert.equal(calls.length, 1);
  timers.values().next().value(90000);
  await node("resend-code").dispatch("click");
  assert.deepEqual(calls.at(-1), {action: "resend", body: {challenge: "initial", email: address}});
  node("code").value = "000000";
  await node("code-form").dispatch("submit");
  assert.match(node("account-status").textContent, /didn’t match/);
  assert.equal(active(), "public-code");
  assert.equal(node("code").ariaInvalid, "true");
  assert.deepEqual([node("code").selectionStart, node("code").selectionEnd], [0, 6]);
  await node("code").dispatch("input");
  assert.equal(node("code").ariaInvalid, "false");
  assert.equal(node("account-status").textContent, "");
  node("code").value = "123456";
  await node("code-form").dispatch("submit");
  assert.deepEqual(calls.at(-1), {action: "verify", body: {challenge: "replacement", code: "123456"}});
  assert.equal(node("code").value, "");
  assert.equal(node("login-form").hidden, false);
  assert.equal(node("email").value, address);
  assert.deepEqual(destinations, []);
  assert.deepEqual(writes, []);
  node("password").value = passphrase;
  await node("login-form").dispatch("submit");
  assert.deepEqual(calls.at(-1), {action: "login", body: {email: address, password: passphrase, remember: false}});
  assert.equal(node("password").value, "");
  assert.deepEqual(destinations, [`/beta/billing?ref=FIXTURE&order=${order}`]);
  assert.deepEqual(writes, [["preview.satinlore.public-session-change", "session-event"]]);
});

test("already signed-in visitors only continue to known locations in the current environment", async () => {
  assert.equal(signupPath(`?ref=tester&order=${order}&next=//example.invalid`), `/signup?ref=TESTER&order=${order}&next=billing`);
  assert.equal(signupPath("?ref=ßß&order=bad&next=//example.invalid"), "/signup");
  assert.equal(signupPath("?next=billing"), "/signup?next=billing");
  assert.equal(signupPath("?sign-in=feedback"), "/signup?next=feedback");
  const beta = fixture({signedIn: true, billing: false, search: "?next=billing&ref=tester"});
  const live = fixture({signedIn: true, base: "", search: "?next=//example.invalid"});
  const feedback = fixture({signedIn: true, search: "?next=feedback"});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(beta.destinations, ["/beta/"]);
  assert.deepEqual(live.destinations, ["/"]);
  assert.equal(feedback.nodes.get("signup-sign-in").href, "/beta/login?next=feedback");
  assert.deepEqual(feedback.destinations, ["/beta/support"]);
});

test("direct login offers account recovery and preserves an allowlisted return target", async () => {
  const {node, calls, destinations, nodes, timers} = fixture({pathname: "/beta/login", search: "?next=feedback"});
  assert.equal(node("login-form").hidden, false);
  assert.equal(node("register-form").hidden, true);
  assert.equal(nodes.get("signup-sign-in").href, "/beta/signup?next=feedback");
  node("email").value = address;
  await node("show-forgot").dispatch("click");
  assert.equal(node("forgot-email").value, address);
  await node("forgot-form").dispatch("submit");
  assert.deepEqual(calls.at(-1), {action: "forgot", body: {email: address}});
  timers.values().next().value(90000);
  node("reset-password").value = node("reset-confirm-password").value = passphrase;
  await node("reset-show-password").dispatch("click");
  assert.equal(node("reset-confirm-password").type, "text");
  await node("resend-reset").dispatch("click");
  assert.equal(node("reset-confirm-password").value, passphrase);
  assert.equal(node("reset-confirm-password").type, "password");
  assert.equal(node("reset-password").value, passphrase, "Renewing a code for the same email preserves the typed password.");
  assert.deepEqual(calls.at(-1), {action: "resend", body: {challenge: "reset-initial", email: address}});
  node("reset-code").value = "123456"; node("reset-password").value = passphrase;
  await node("reset-form").dispatch("submit");
  assert.equal(node("reset-password").value, "");
  assert.equal(node("reset-confirm-password").value, "");
  assert.deepEqual(calls.at(-1), {action: "reset", body: {challenge: "replacement", code: "123456", password: passphrase}});
  assert.match(node("account-status").textContent, /Password changed/);
  node("password").value = passphrase;
  await node("login-form").dispatch("submit");
  assert.deepEqual(destinations, ["/beta/support"]);
});

for (const registering of [true, false]) test(`a stale ${registering ? "verification" : "reset"} code returns to the editable email and honors rate limits`, async () => {
  const failures = {};
  const {node, timers, active} = fixture({failures, pathname: registering ? "/signup" : "/login"});
  if (registering) {
    node("register-email").value = address;
    node("register-password").value = node("confirm-password").value = passphrase;
    node("adult").checked = node("terms").checked = true;
    await node("register-form").dispatch("submit");
  } else {
    node("email").value = address;
    await node("show-forgot").dispatch("click");
    await node("forgot-form").dispatch("submit");
    node("reset-password").value = passphrase;
  }
  const resend = node(registering ? "resend-code" : "resend-reset");
  timers.values().next().value(90000);
  failures.resend = Object.assign(Error("Wait before asking again."), {status: 429, retryAfter: 90});
  await resend.dispatch("click");
  assert.equal(resend.disabled, true);
  assert.equal(node(registering ? "code-form" : "reset-form").hidden, false);
  timers.values().next().value(90000);
  failures.resend = Object.assign(Error("This code expired."), {status: 401, retryAfter: 0});
  await resend.dispatch("click");
  const emailField = registering ? "register-email" : "forgot-email";
  assert.equal(node(registering ? "register-form" : "forgot-form").hidden, false);
  assert.equal(active(), "public-" + emailField);
  assert.equal(node(emailField).value, address);
  assert.match(node("account-status").textContent, /fresh/);
  assert.equal(node("reset-password").value, "");
  assert.equal(node("adult").checked, false);
  assert.equal(node("terms").checked, false);
});

test("repeated signup explains the existing password only after inbox verification", async () => {
  const {node, history, destinations} = fixture({existingAccount: true, search: "?next=feedback&email=ignore"});
  node("register-email").value = address;
  node("register-password").value = node("confirm-password").value = passphrase;
  node("adult").checked = node("terms").checked = true;
  await node("register-form").dispatch("submit");
  assert.equal(node("account-status").textContent, "");
  node("code").value = "123456";
  await node("code-form").dispatch("submit");
  assert.deepEqual(history, ["/beta/login?next=feedback"]);
  assert.match(node("account-status").textContent, /existing password/);
  assert.equal(node("password").value, "");
  assert.deepEqual(destinations, []);
  await node("show-forgot").dispatch("click");
  assert.equal(node("forgot-email").value, address);
});
