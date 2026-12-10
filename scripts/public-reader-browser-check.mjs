// Chromium smoke test against the packaged reader with a synthetic same-origin service.
// No real emails, provider credentials, external requests or physical toys.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {chromium, expect} from "playwright/test";

const origin = "https://app.satinlore.com";
const mime = {html: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css", svg: "image/svg+xml", webp: "image/webp", woff: "font/woff"};
const browser = await chromium.launch({headless: true,
  ...(process.env.SATINLORE_CHROMIUM_EXECUTABLE_PATH ? {executablePath: process.env.SATINLORE_CHROMIUM_EXECUTABLE_PATH} : {}),
});
const email = "reader@example.test", code = "012345", challenge = "a".repeat(64);
const password = "river lantern paper clock", replacementPassword = "mint rooftop window tile";
const signedIn = {authenticated: true, expiresAt: Date.now() + 600_000}, guest = {authenticated: false, expiresAt: null};
const sessionCookie = "__Host-satinlore-reader=fixture; Path=/; Secure; HttpOnly; SameSite=Lax";
const errors = [];

const testOwner = "00000000-0000-4000-8000-000000000001";

async function browserPage(width, account = {pendingPassword: "", savedPassword: "", revision: 0, stories: [], preferences: null}) {
  const context = await browser.newContext({viewport: {width, height: 900}, reducedMotion: "reduce"});
  const posts = [], feedback = [], requestedPaths = [];
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
  await context.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { errors.push(`Unexpected external request to ${url.origin}`); return route.abort(); }
    const authenticated = (await request.headerValue("cookie"))?.includes("__Host-satinlore-reader=fixture");
    const beta = url.pathname.startsWith("/beta/");
    const path = beta ? url.pathname.slice("/beta".length) : url.pathname;
    requestedPaths.push(path);
    if (!authenticated && (path === "/" || path === "/index.html")) {
      const feedback = url.searchParams.get("sign-in") === "feedback" ? "?next=feedback" : "";
      // A browser HTTP redirect would escape Playwright's route interception.
      const target = (beta ? "/beta" : "") + "/login" + feedback;
      return route.fulfill({contentType: "text/html", body: `<meta http-equiv="refresh" content="0;url=${target}">`});
    }
    if (path === "/api/access") {
      const currentPage = await request.headerValue("X-SatinLore-Reader-Page");
      if (authenticated && currentPage && currentPage !== (account.owner ?? testOwner)) {
        return route.fulfill({status: 409, json: {error: "Account changed"}});
      }
      return route.fulfill({json: authenticated ? signedIn : guest});
    }
    if (request.method() === "POST") posts.push({path, body: request.postDataJSON()});
    if (path === "/api/auth/register") {
      account.pendingPassword = request.postDataJSON().password;
      return route.fulfill({status: 202, json: {challenge, expiresIn: 600, resendAfter: 60}});
    }
    if (path === "/api/auth/forgot") return route.fulfill({status: 202, json: {challenge, expiresIn: 600, resendAfter: 60}});
    if (path === "/api/auth/verify") {
      if (request.postDataJSON().code !== code) return route.fulfill({status: 401, json: {error: "That code didn’t match."}});
      account.savedPassword = account.pendingPassword;
      return route.fulfill({json: {verified: true}});
    }
    if (path === "/api/auth/reset") {
      if (request.postDataJSON().code !== code) return route.fulfill({status: 401, json: {error: "That code didn’t match."}});
      account.savedPassword = request.postDataJSON().password;
      return route.fulfill({headers: {"Set-Cookie": sessionCookie + "; Max-Age=0"}, json: {reset: true}});
    }
    if (path === "/api/auth/login") {
      const form = request.postDataJSON();
      if (form.email !== (account.email ?? email) || !account.savedPassword || form.password !== account.savedPassword) {
        return route.fulfill({status: 401, json: {error: "The email or password is incorrect."}});
      }
      return route.fulfill({headers: {"Set-Cookie": sessionCookie + (form.remember ? "; Max-Age=2592000" : "")}, json: signedIn});
    }
    if (path === "/api/auth/logout") return route.fulfill({headers: {"Set-Cookie": sessionCookie + "; Max-Age=0"}, json: guest});
    if (path === "/api/account" && authenticated) return route.fulfill({json: {registered: true, revision: 1, presets: []}});
    if (path === "/api/account/library" && authenticated) {
      if (request.method() === "GET") return route.fulfill({json: {owner: account.owner ?? testOwner, revision: account.revision, stories: account.stories, preferences: account.preferences}});
      const body = request.postDataJSON();
      assert.equal(body.expectedOwner, account.owner ?? testOwner);
      if (body.action === "savePreferences") {
        assert.equal(body.expectedRevision, account.preferences?.revision ?? null);
        account.preferences = {...body.preferences, revision: (account.preferences?.revision ?? 0) + 1};
        return route.fulfill({json: {preferences: account.preferences}});
      }
      assert.equal(body.expectedRevision, account.revision);
      if (body.action === "saveStory") {
        const story = {...body.story, revision: 1, updatedAt: Date.now()};
        account.stories.push(story);
        return route.fulfill({json: {revision: ++account.revision, story}});
      }
      if (body.action === "updateStory") {
        const story = account.stories.find(item => item.id === body.id);
        assert.ok(story);
        assert.equal("text" in body.changes, false, "The story's text does not get sent again when reading progress changes.");
        Object.assign(story, body.changes, {revision: story.revision + 1, updatedAt: Date.now()});
        return route.fulfill({json: {revision: ++account.revision, updatedAt: story.updatedAt, storyRevision: story.revision}});
      }
      if (body.action === "deleteStory") {
        account.stories = account.stories.filter(story => story.id !== body.id);
        return route.fulfill({json: {revision: ++account.revision, deleted: true}});
      }
      return route.fulfill({status: 400, json: {error: "Unsupported account action."}});
    }
    if (path === "/api/lovense/status" && authenticated) return route.fulfill({json: {available: false}});
    if (path === "/api/scene-analysis" && authenticated) {
      if (request.method() === "GET") return route.fulfill({json: {available: true}});
      const labels = request.postDataJSON().cues.map(({id, phase}) => ({id, label: phase === "peak" ? "crest" : "abstain"}));
      return route.fulfill({json: {labels}});
    }
    if (path === "/api/feedback" && authenticated) {
      if (await request.headerValue("X-SatinLore-Reader-Page") !== (account.owner ?? testOwner)) {
        return route.fulfill({status: 409, json: {error: "Account changed"}});
      }
      if (request.method() === "GET") return route.fulfill({json: {feedback}});
      const {category, message, rating} = request.postDataJSON();
      const row = {id: "00000000-0000-4000-8000-000000000001", category, message, rating, createdAt: Date.now(), expiresAt: Date.now() + 86400000};
      feedback.push({...row, status: "new"});
      return route.fulfill({json: {...row, ok: true, duplicate: false}});
    }
    if (path.startsWith("/api/")) return route.fulfill({status: 401, json: {error: "Sign in first."}});
    const file = ({"/": "index.html", "/signup": "signup.html", "/login": "signup.html", "/support": "feedback.html", "/help": "help.html"})[path] ?? path.slice(1);
    if (!/^(?:(?:index|signup|feedback|help)\.html|static\/[A-Za-z0-9_.\/-]+)$/.test(file) || file.includes("..")) return route.fulfill({status: 404});
    let body = await readFile(new URL("../dist/private-app/" + file, import.meta.url));
    if (file.endsWith(".html")) body = body.toString("utf8").replace("</head>", '<meta name="satinlore-public-auth" content="true"><meta name="satinlore-reader-mode" content="live"></head>');
    if (file === "index.html") body = body.replace("<html ", '<html data-reader-locked="checking" ');
    if (authenticated && ["index.html", "feedback.html"].includes(file)) body = body.replace("</head>", `<meta name="satinlore-reader-page" content="${account.owner ?? testOwner}"></head>`);
    if (beta && file === "signup.html") body = body.replace("<head>", '<head><meta name="satinlore-base-path" content="/beta">');
    return route.fulfill({contentType: mime[file.split(".").at(-1)], body});
  });
  return {context, page: await context.newPage(), posts, account, requestedPaths};
}

async function checkPasswordFields() {
  const {context, page, posts} = await browserPage(320);
  const marker = "dummy clipboard test phrase";
  await context.grantPermissions(["clipboard-write"], {origin});
  for (const path of ["/signup", "/beta/signup", "/login", "/beta/login"]) {
    await page.goto(origin + path);
    await expect(page.getByRole("link", {name: "SatinLore home"})).toHaveAttribute("href", "https://satinlore.com/");
    await expect(page.getByRole("link", {name: "Back to reader"})).toHaveCount(0);
    await expect(page.getByRole("button", {name: /paste|generate/i})).toHaveCount(0);
    const registering = path.endsWith("/signup");
    const field = page.getByLabel("Password", {exact: true}).filter({visible: true});
    await expect(field).toHaveAttribute("autocomplete", registering ? "new-password" : "current-password");
    await page.evaluate(text => navigator.clipboard.writeText(text), marker);
    await field.press("Control+v");
    await expect(field).toHaveValue(marker);
    await page.getByRole("button", {name: "Show password", exact: true}).press("Enter");
    await expect(field).toHaveAttribute("type", "text");
    await expect(field).toHaveAttribute("spellcheck", "false");
    await expect(field).toHaveAttribute("autocorrect", "off");
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", {persisted: true})));
    await expect(field).toHaveAttribute("type", "password");
    await expect(field).toHaveValue(marker);
    await page.getByRole("button", {name: "Show password", exact: true}).press("Enter");
    await page.getByRole("button", {name: "Hide password", exact: true}).press("Enter");
    await expect(field).toHaveAttribute("type", "password");
    if (registering) {
      const confirmation = page.getByLabel("Confirm password", {exact: true});
      await expect(confirmation).toHaveAttribute("autocomplete", "new-password");
      await confirmation.press("Control+v");
      await expect(confirmation).toHaveValue(marker);
      await expect(page.locator("#public-password-help")).toHaveText("Use at least 15 characters.");
      await page.locator("#public-register-email").fill(email);
      await page.locator("#public-adult").check();
      await page.getByRole("checkbox", {name: /I agree to the Terms and Conditions/}).check();
      await field.fill("x".repeat(257));
      await expect(field).toHaveValue("x".repeat(257));
      await page.locator("#public-register").click();
      await expect(page.locator("#public-password-help")).toContainText("128");
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await field.fill(password);
      await page.locator("#public-register").click();
      await expect(confirmation).toBeFocused();
      await expect(page.locator("#public-match-error")).toContainText("don’t match");
    } else {
      await page.locator("#public-email").fill(email);
      await field.fill("x".repeat(257));
      await expect(field).toHaveValue("x".repeat(257));
      await page.locator("#public-login").click();
      await expect(page.locator("#public-account-status")).toContainText("128");
    }
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  }
  assert.equal(posts.length, 0);
  await context.close();
}

async function fillRegistration(signup, address) {
  await signup.locator("#public-register-email").fill(address);
  await signup.locator("#public-register-password").fill(password);
  await signup.getByLabel("Confirm password", {exact: true}).fill(password);
  await expect(signup.getByRole("link", {name: "Terms and Conditions"})).toHaveAttribute("href", "https://satinlore.com/terms");
  await expect(signup.getByRole("link", {name: "Privacy Policy", exact: true})).toHaveAttribute("href", "https://satinlore.com/privacy");
  await expect(signup.locator("#public-terms")).not.toBeChecked();
  await signup.locator("#public-adult").check();
  await signup.locator("#public-terms").check();
  await signup.locator("#public-register").click();
}

async function checkCodeCorrection(page, field, submit) {
  await field.fill("000000");
  await submit.click();
  await expect(page.locator("#public-account-status")).toContainText("didn’t match");
  await expect(field).toBeFocused();
  assert.deepEqual(await field.evaluate(input => [input.selectionStart, input.selectionEnd]), [0, 6]);

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {origin});
  await field.fill("");
  await page.evaluate(() => navigator.clipboard.writeText("0123456"));
  await field.press("Control+v");
  await expect(field).not.toHaveValue(/^[0-9]{6}$/u);
  await field.fill("");
  await page.evaluate(() => navigator.clipboard.writeText("012 345"));
  await field.press("Control+v");
  await expect(field).toHaveValue(code);
}

async function checkResetConfirmation(page, posts) {
  const first = page.locator("#public-reset-password");
  const confirm = page.locator("#public-reset-confirm-password");
  const show = page.locator("#public-reset-show-password");
  const resetCode = page.locator("#public-reset-code");
  for (const field of [first, confirm]) {
    await expect(field).toHaveAttribute("autocomplete", "new-password");
    await expect(field).toHaveAttribute("type", "password");
  }
  await resetCode.fill(code);
  await first.fill(replacementPassword);
  await confirm.fill("different synthetic passphrase");
  await show.focus();
  await show.press("Space");
  for (const field of [first, confirm]) await expect(field).toHaveAttribute("type", "text");
  await show.press("Space");
  for (const field of [first, confirm]) await expect(field).toHaveAttribute("type", "password");

  const priorRequests = posts.filter(entry => entry.path === "/api/auth/reset").length;
  await page.locator("#public-reset").click();
  await expect(confirm).toBeFocused();
  await expect(page.locator("#public-reset-match-error")).toHaveText(/match|same password/i);
  await expect(resetCode).toHaveValue(code);
  await expect(first).toHaveValue(replacementPassword);
  assert.equal(posts.filter(entry => entry.path === "/api/auth/reset").length, priorRequests,
    "A local mismatch cannot consume a reset code.");
  await confirm.fill(replacementPassword);
}

async function checkExpiredResends() {
  const {context, page} = await browserPage(375);
  let limited = true;
  await page.route("**/api/auth/resend", route => limited
    ? route.fulfill({status: 429, headers: {"Retry-After": "10"}, json: {error: "Wait before requesting another code."}})
    : route.fulfill({status: 401, json: {error: "This code is incorrect, expired, or already used."}}));
  try {
    await page.clock.install();
    await page.goto(origin + "/signup");
    const typo = "reader@exmaple.test";
    await fillRegistration(page, typo);
    const codeInput = page.locator("#public-code"), resend = page.locator("#public-resend-code");
    await expect(codeInput).toBeFocused();
    await page.clock.fastForward(61_000);
    await resend.click();
    await expect(page.locator("#public-account-status")).toContainText("Wait");
    await expect(codeInput).toBeVisible();
    await expect(resend).toBeDisabled();

    limited = false;
    await page.clock.fastForward(11_000);
    await resend.click();
    const emailInput = page.locator("#public-register-email");
    await expect(emailInput).toBeFocused();
    await expect(emailInput).toHaveValue(typo);
    await expect(page.locator("#public-register-password")).toHaveValue("");
    await fillRegistration(page, email);
    await expect(page.locator("#public-account-intro")).toContainText(email);
    await page.goto(origin + "/login");
    await page.locator("#public-email").fill(typo);
    await page.locator("#public-show-forgot").click();
    await page.locator("#public-forgot").click();
    await expect(page.locator("#public-reset-code")).toBeFocused();
    await page.clock.fastForward(61_000);
    await page.locator("#public-resend-reset").click();
    const resetEmail = page.locator("#public-forgot-email");
    await expect(resetEmail).toBeFocused();
    await expect(resetEmail).toHaveValue(typo);
    await resetEmail.fill(email);
    await page.locator("#public-forgot").click();
    await expect(page.locator("#public-account-intro")).toContainText(email);
  } finally {
    await context.close();
  }
}

async function registerAndSignIn(signup, {wrongFirst = false, remember = false} = {}) {
  await expect(signup.locator("#public-login-form")).toBeVisible();
  await expect(signup.locator("#workspace-header, #draft-story")).toHaveCount(0);
  await signup.locator("#signup-sign-in").click();
  await expect(signup.locator("#public-register-form")).toBeVisible();
  await expect(signup.locator("#workspace-header, #draft-story, script[src$='/app.mjs']")).toHaveCount(0);
  const fits = await signup.locator("body").evaluate(body => body.scrollWidth <= document.documentElement.clientWidth);
  assert.equal(fits, true, "Standalone signup fits the browser viewport.");
  await fillRegistration(signup, email);
  if (wrongFirst) await checkCodeCorrection(signup, signup.locator("#public-code"), signup.locator("#public-verify-code"));
  else await signup.locator("#public-code").fill(code);
  await signup.locator("#public-verify-code").click();
  await expect(signup.locator("#public-account-status")).toContainText("Email verified");
  assert.ok(new URL(signup.url()).pathname.endsWith("/login"));
  await expect(signup.locator("#public-email")).toHaveValue(email);
  await expect(signup.locator("#public-register-password")).toHaveValue("");
  await signup.locator("#public-password").fill(password);
  await signup.locator("#public-remember").setChecked(remember);
  await signup.locator("#public-login").click();
}

async function setMaximum(page, maximum) {
  const slider = page.locator("#experience-maximum");
  await slider.press("Home");
  for (let level = 1; level < maximum; level++) await slider.press("ArrowRight");
  await expect(slider).toHaveValue(String(maximum));
}

async function checkDeviceSetupDeferral() {
  const {context, page, account, requestedPaths} = await browserPage(800);
  account.savedPassword = password;
  async function login(tab, address) {
    await tab.waitForURL(origin + "/login");
    await tab.locator("#public-email").fill(address);
    await tab.locator("#public-password").fill(password);
    await tab.locator("#public-login").click();
  }
  try {
    await page.goto(origin);
    await login(page, email);
    await expect(page.getByRole("heading", {name: "How should your toy feel?"})).toBeVisible();
    await page.locator("#experience-rhythm").selectOption("gentle");
    await page.getByRole("button", {name: "Not now"}).click();
    await expect(page.locator("#experience-dialog")).toBeHidden();

    const sibling = await context.newPage();
    await sibling.goto(origin);
    await expect(sibling.locator("#reader-preferences-note")).toContainText("will be saved to your account");
    await expect(sibling.locator("#experience-dialog")).toBeHidden();
    await sibling.reload();
    await expect(sibling.locator("#reader-preferences-note")).toContainText("will be saved to your account");
    await sibling.getByRole("button", {name: "Settings", exact: true}).click();
    await sibling.getByRole("button", {name: "Edit device preferences"}).click();
    await expect(sibling.locator("#experience-rhythm")).toHaveValue("scene");
    await sibling.getByRole("button", {name: "Cancel", exact: true}).click();
    await sibling.locator("#close-app-settings").click();
    assert.equal(account.preferences, null, "Deferring makes no account preference changes.");
    assert.equal(requestedPaths.some(path => path.startsWith("/api/lovense/")), false);

    await sibling.locator("#public-account").click();
    await sibling.locator("#public-sign-out").click();
    await expect(sibling.locator("#public-account-status")).toContainText("signed out");
    await sibling.locator("#public-account-close").click();
    account.email = "another.reader@example.test";
    account.owner = "00000000-0000-4000-8000-000000000002";
    await sibling.goto(origin);
    await login(sibling, account.email);
    await expect(sibling.getByRole("heading", {name: "How should your toy feel?"})).toBeVisible();
  } finally {
    await context.close();
  }
}

async function completeExperience(page) {
  await expect(page.locator("#experience-dialog")).toBeVisible();
  await page.locator("#experience-quiet").selectOption("continuous");
  await page.locator("#experience-edging").selectOption("yes");
  await setMaximum(page, 7);
  await page.locator("#experience-rhythm").selectOption("gentle");
  await page.locator("#experience-save").click();
  await expect(page.locator("#experience-dialog")).toBeHidden();
}

async function checkUnavailablePairing(page, requestedPaths) {
  await expect(page.locator("#setup-mode-simulator")).toHaveCount(0);
  await expect(page.locator("#setup-model")).toHaveValue("flexer");
  await expect(page.locator("#setup-step-label")).toContainText(/step 1 of 3.+pair/i);
  await expect(page.locator("#setup-primary")).toHaveText("Connect Flexer");
  await expect(page.locator("#setup-qr")).toBeHidden();
  await page.locator("#setup-primary").click();
  await expect(page.locator("#setup-qr-placeholder")).toContainText("Live connection is not configured");
  await expect(page.locator("#setup-pairing-note")).toContainText("Lovense pairing is unavailable");
  await expect(page.locator("#setup-qr")).toBeHidden();
  await expect(page.locator("#setup-primary")).toBeDisabled();
  assert.equal(requestedPaths.filter(path => path === "/api/lovense/status").length, 1);
  assert.equal(requestedPaths.includes("/api/lovense/session"), false);
  await page.locator("#setup-close").click();
  await expect(page.locator("#setup-dialog")).toBeHidden();
  await expect(page.locator("#output")).toHaveText("0 / 20");
}

try {
  await checkPasswordFields();
  await checkExpiredResends();
  await checkDeviceSetupDeferral();
  const desktop = await browserPage(1440), {page, posts} = desktop;
  await page.goto(origin);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await registerAndSignIn(page, {wrongFirst: true, remember: true});
  await page.waitForURL(origin + "/");
  await completeExperience(page);
  await page.locator("#setup-close").click();
  await expect(page.locator("#public-account")).toHaveAccessibleName("Account, signed in");
  await expect(page.locator("#public-account-dialog")).not.toBeVisible();
  await page.locator("#toggle-settings").click();
  await expect(page.locator("#scene-model")).toBeEnabled();
  await expect(page.locator('#scene-model option[value="loom"]')).toHaveText("Loom");
  await page.locator("#scene-model").selectOption("nocturne");
  await expect(page.locator("#scene-model")).toHaveValue("nocturne");
  await expect(page.locator("#nocturne-panel")).toBeHidden();
  await page.locator("#scene-model").selectOption("loom");
  await page.locator("#draft-title").fill("Synthetic browser story");
  await page.locator("#draft-story").fill(["They drew closer. She held her breath.",
    "Their tender romantic kiss expressed affection. The toy flexed.", "Their passionate, tender kiss and romantic embrace expressed affection.",
    "They slowed and relaxed."].join("\n\n"));
  await page.locator("#open-draft").click();
  await expect(page.locator("#scene-model")).toBeEnabled();
  await expect(page.locator("#scene-model")).toHaveValue("loom");
  const recommendations = page.locator("#story-toy-recommendations-summary");
  await expect(recommendations).toBeHidden();
  await page.locator("#story-toy-recommendations-toggle").click();
  await expect(recommendations).toBeVisible();
  await expect(recommendations).toContainText("Flexer");
  await expect(recommendations).toContainText(/fingering/i);
  await page.locator("#story-toy-recommendations-toggle").click();
  await expect(page.locator("#story-title")).toHaveText("Synthetic browser story");
  for (const [id, name] of [["connect", "Pair your toy"], ["choose-toy", "Connect your toy"]]) {
    const action = page.locator("#" + id);
    await expect(action).toHaveText(name);
    await expect(action).toHaveAccessibleName(name);
  }
  await expect(page.locator("#story-list")).toHaveRole("group");
  await expect(page.locator("#start")).toBeDisabled();
  await expect(page.locator("#reader-lock")).toBeHidden();
  await expect(page.getByText(/simulator/i)).toHaveCount(0);
  assert.equal(desktop.requestedPaths.some(path => /beta-toolkit|profile-simulator|simulator-view/.test(path)), false);
  await page.locator("#scene-model").selectOption("nocturne");
  await expect(page.locator("#nocturne-sign-in")).toBeHidden();
  await page.locator("#choose-toy").click();
  await page.locator("#setup-model").selectOption("flexer");

  await expect.poll(() => desktop.account.preferences?.experience).toEqual({
    quiet: "continuous", edging: true, maximum: 7, rhythm: "gentle", peakPattern: "steady",
  });
  await checkUnavailablePairing(page, desktop.requestedPaths);
  await expect(page.locator("#cap")).toHaveValue("5");
  await expect(page.locator("#nocturne-peak-settings")).toBeHidden();
  await page.locator("#settings-reader-tab").click();
  await expect(page.locator("#feel-mode")).toHaveValue("continuous");
  await expect(page.locator("#public-account")).toHaveAccessibleName("Account, signed in");
  await page.locator("#nocturne-run").click();
  await expect(page.locator("#nocturne-status")).toContainText("Nocturne applied");
  assert.deepEqual(Object.keys(posts.find(entry => entry.path === "/api/scene-analysis").body), ["cues"]);
  assert.deepEqual(posts.find(entry => entry.path === "/api/auth/register").body, {email, password, adult: true, acceptedTermsVersion: "2026-12-10"});
  assert.deepEqual(posts.filter(entry => entry.path === "/api/auth/verify").at(-1).body, {challenge, code});
  assert.deepEqual(posts.find(entry => entry.path === "/api/auth/login").body, {email, password, remember: true});
  assert.ok((await desktop.context.cookies(origin)).find(cookie => cookie.name === "__Host-satinlore-reader")?.expires > Date.now() / 1000);
  const [feedback] = await Promise.all([desktop.context.waitForEvent("page"), page.getByRole("link", {name: /Send feedback/}).first().click()]);
  await expect(feedback.locator("#feedback-send")).toBeEnabled();
  await feedback.locator("#feedback-message").fill("Synthetic feedback for the launch smoke test.");
  await feedback.locator("#feedback-send").click();
  await expect(feedback.locator("#feedback-send-status")).toContainText("Your feedback is saved");
  await expect(feedback.locator("#feedback-list")).toContainText("Received");
  await feedback.close();
  await page.locator("#public-account").click();
  await expect(page.locator("#public-account-heading")).toBeFocused();
  await expect(page.locator("#public-account-intro")).toBeHidden();
  await page.locator("#public-sign-out").click();
  await expect(page.locator("#public-account-status")).toContainText("You’re signed out");
  await expect(page.locator("#public-email")).toHaveValue("");
  await page.locator("#public-show-forgot").click();
  await page.locator("#public-forgot-email").fill(email);
  await page.locator("#public-forgot").click();
  await expect(page.locator("#public-resend-reset")).toHaveText(/^Resend in [0-9]+s$/);
  await expect(page.locator("#public-resend-reset")).toBeDisabled();
  await checkResetConfirmation(page, posts);
  await checkCodeCorrection(page, page.locator("#public-reset-code"), page.locator("#public-reset"));
  await page.locator("#public-reset").click();
  await expect(page.locator("#public-account-status")).toContainText("Password changed");
  await expect(page.locator("#reader-lock")).toBeVisible();
  await page.locator("#public-password").fill(password);
  await page.locator("#public-login").click();
  await expect(page.locator("#public-account-status")).toContainText("incorrect");
  await expect(page.locator("#public-password")).toBeFocused();
  await page.locator("#public-account-close").click();
  await expect(page.locator("#story-title")).toBeHidden();
  await expect(page.locator("#draft-story")).toBeHidden();
  await expect(page.locator("#reader-lock")).toBeVisible();
  assert.equal(posts.some(entry => entry.path === "/api/account/library" && entry.body.action === "saveStory"), false, "Reading, signing in and onboarding never save stories to an account automatically.");

  await page.locator("#reader-lock-login").click();
  await page.locator("#public-email").fill(email);
  await page.locator("#public-password").fill(replacementPassword);
  await page.locator("#public-login").click();
  await expect(page.locator("#story-title")).toHaveText("Synthetic browser story");
  await page.locator("#save-account-story").click();
  await expect(page.locator("#save-dialog")).toBeVisible();
  await expect(page.locator("#save-heading")).toHaveText("Save to your account?");
  assert.equal(posts.some(entry => entry.path === "/api/account/library" && entry.body.action === "saveStory"), false, "An account save still needs explicit confirmation after login.");
  await page.locator("#confirm-save").click();
  await expect(page.locator("#save-status")).toHaveText("Saved to your account");
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  await page.locator("#next").click();
  await expect(page.locator("#save-status")).toHaveText("Saving to your account…");
  assert.equal(desktop.account.stories[0].position, 0, "The server has not received the debounced progress save.");
  await page.reload();
  await page.clock.resume();
  await expect(page.locator("#position")).toHaveText("Section 2 of 4");
  await expect(page.locator("#output")).toHaveText("0 / 20");
  await expect.poll(() => desktop.account.stories[0].position).toBe(1);
  await page.locator("#toggle-dark-mode").click();
  await expect.poll(() => desktop.account.preferences?.appearance).toBe("light");
  await page.locator("#font-size").selectOption("large");
  await expect.poll(() => desktop.account.preferences?.fontSize).toBe("large");
  assert.equal(await page.evaluate(() => localStorage.getItem("satinlore.library.v1")), null, "Account-only story text never enters the browser library.");
  assert.equal(await page.evaluate(() => localStorage.getItem("satinlore.appearance")), null, "Account-only appearance never overwrites the guest preference.");

  await page.reload();
  await expect(page.locator("#story-title")).toHaveText("Synthetic browser story");
  await expect(page.locator("#position")).toHaveText("Section 2 of 4");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  for (const startedTyping of [false, true]) {
    const draft = await browserPage(390, startedTyping ? {...desktop.account, preferences: null} : desktop.account);
    await draft.context.addCookies([{name: "__Host-satinlore-reader", value: "fixture", url: origin, secure: true}]);
    const responseGate = Promise.withResolvers();
    await draft.page.route("**/api/account/library", async route => {
      if (route.request().method() === "GET") await responseGate.promise;
      return route.fallback();
    });
    await draft.page.goto(origin);
    await expect(draft.page.locator("#public-account")).toHaveAccessibleName("Account, signed in");
    if (!await draft.page.locator("#library-panel").isVisible()) await draft.page.locator("#toggle-library").click();
    await draft.page.getByRole("button", {name: "Add a story", exact: true}).click();
    const title = draft.page.getByRole("textbox", {name: "Story title"});
    const body = draft.page.getByRole("textbox", {name: "Write or paste your story"});
    if (startedTyping) {
      await title.fill("Morning train");
      await body.fill("I saw the dawn from my seat.");
    }
    responseGate.resolve();
    await expect(draft.page.locator("#story-list")).toContainText("Synthetic browser story");
    await expect(title).toBeVisible();
    await expect(draft.page.locator("#experience-dialog")).toBeHidden();
    await expect(title).toHaveValue(startedTyping ? "Morning train" : "");
    await expect(body).toHaveValue(startedTyping ? "I saw the dawn from my seat." : "");
    await expect(body).toBeFocused();
    if (startedTyping) {
      await draft.page.locator("#open-draft").click();
      await expect(draft.page.locator("#story-title")).toHaveText("Morning train");
    }
    assert.equal(draft.posts.some(entry => entry.body.action === "saveStory"), false);
    await draft.context.close();
  }

  const recovery = await browserPage(390, desktop.account);
  await recovery.context.addCookies([{name: "__Host-satinlore-reader", value: "fixture", url: origin, secure: true}]);
  let libraryOnline = false;
  await recovery.page.route("**/api/account/library", route => {
    if (!libraryOnline && route.request().method() === "GET") return route.fulfill({status: 503, json: {error: "Unavailable"}});
    return route.fallback();
  });
  await recovery.page.goto(origin);
  await expect(recovery.page.locator("#account-library-status")).toHaveText("Your account stories could not load.");
  await expect(recovery.page.locator("#library-status")).not.toContainText("No stories yet");
  await recovery.page.locator("#draft-title").fill("Visit-only story");
  await recovery.page.locator("#draft-story").fill("A reader watched a lantern sway.");
  await recovery.page.locator("#open-draft").click();
  await expect(recovery.page.locator("#story-title")).toHaveText("Visit-only story");
  const originalOwner = recovery.account.owner;
  recovery.account.owner = "00000000-0000-4000-8000-000000000003";
  const recheck = () => recovery.page.evaluate(() => {
    window.dispatchEvent(new StorageEvent("storage", {key: "satinlore.public-session-change"}));
  });
  await recheck();
  await expect(recovery.page.locator("#reader-lock-switch")).toBeVisible();
  await expect(recovery.page.locator("#story-title")).toBeHidden();
  await expect(recovery.page.locator("#paragraph")).toBeHidden();
  recovery.account.owner = originalOwner;
  await recheck();
  await expect(recovery.page.locator("#story-title")).toBeVisible();
  if (!await recovery.page.locator("#library-panel").isVisible()) await recovery.page.locator("#toggle-library").click();
  await expect(recovery.page.locator("#account-library-status")).toContainText("could not load");
  libraryOnline = true;
  await recovery.page.getByRole("button", {name: "Try again to load account stories"}).click();
  await expect(recovery.page.locator("#story-list")).toContainText("Synthetic browser story");
  await expect(recovery.page.locator("#story-title")).toHaveText("Visit-only story");
  await recovery.page.locator("#library-search").fill("Synthetic browser");
  await recovery.page.locator("#story-list .story-item").click();
  await expect(recovery.page.locator("#position")).toHaveText("Section 2 of 4");
  assert.equal(recovery.posts.some(entry => entry.body.action === "saveStory"), false);
  assert.equal(await recovery.page.evaluate(() => localStorage.getItem("satinlore.library.v1")), null);
  await recovery.context.close();

  const second = await browserPage(1440, desktop.account);
  await second.page.goto(origin);
  await expect(second.page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(second.page.locator("#story-list")).toHaveCount(0);
  await second.page.waitForURL(origin + "/login");
  await second.page.locator("#public-email").fill(email);
  await second.page.locator("#public-password").fill(replacementPassword);
  await second.page.locator("#public-login").click();
  await expect(second.page.locator("#story-title")).toHaveText("Synthetic browser story");
  await expect(second.page.locator("#position")).toHaveText("Section 2 of 4");
  await expect(second.page.locator("#font-size")).toHaveValue("large");
  await expect(second.page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(second.page.locator("#experience-dialog")).toBeHidden();
  await expect(second.page.locator("#nocturne-peak-settings")).toBeHidden();
  await second.page.locator("#open-app-settings").click();
  const preview = second.page.getByRole("button", {name: "Preview setup"});
  const savedExperience = {...second.account.preferences.experience};
  await preview.click();
  await expect(second.page.getByRole("heading", {name: "How should your toy feel?"})).toBeVisible();
  await expect(second.page.locator("#experience-maximum")).toHaveValue("10");
  await expect(second.page.locator("#experience-quiet-help")).toBeHidden();
  await second.page.locator("#experience-quiet").selectOption("edging");
  await expect(second.page.locator("#experience-quiet-help")).toBeVisible();
  await second.page.locator("#experience-save").click();
  await expect(second.page.getByRole("heading", {name: "Setup preview complete"})).toBeVisible();
  await expect(second.page.locator("#setup-dialog")).toBeHidden();
  assert.deepEqual(second.account.preferences.experience, savedExperience, "The onboarding preview does not write account preferences.");
  await second.page.getByRole("button", {name: "Back to Settings"}).click();
  await expect(preview).toBeFocused();
  await second.page.locator("#open-experience").click();
  await expect(second.page.locator("#experience-dialog")).toBeVisible();
  await expect(second.page.locator("#experience-quiet")).toHaveValue("continuous");
  await expect(second.page.locator("#experience-edging")).toHaveValue("yes");
  await expect(second.page.locator("#experience-maximum")).toHaveValue("7");
  await expect(second.page.locator("#experience-rhythm")).toHaveValue("gentle");
  await second.page.locator("#experience-quiet").selectOption("edging");
  await second.page.locator("#experience-rhythm").selectOption("steady");
  await second.page.locator("#experience-save").click();
  await expect(second.page.locator("#experience-dialog")).toBeHidden();
  await expect(second.page.locator("#setup-dialog")).toBeHidden();
  await expect.poll(() => second.account.preferences?.experience).toEqual({
    quiet: "edging", edging: true, maximum: 7, rhythm: "steady", peakPattern: "steady",
  });
  if (await second.page.locator("#app-settings-dialog").isVisible()) await second.page.locator("#close-app-settings").click();
  const sibling = await second.context.newPage();
  await sibling.goto(origin);
  await expect(sibling.locator("#story-title")).toHaveText("Synthetic browser story");
  await second.page.locator("#public-account").click();
  await second.page.locator("#public-sign-out").click();
  await expect(second.page.locator("#story-list")).toBeEmpty();
  await expect(second.page.locator("#paragraph")).toBeEmpty();
  await expect(second.page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(sibling.locator("#story-list")).toBeEmpty();
  await expect(sibling.locator("#paragraph")).toBeEmpty();
  await expect(sibling.locator("#reader-lock-login")).toBeVisible();
  await expect(sibling.locator("#empty-workspace")).toBeHidden();
  await expect(second.page.locator("#workspace-header")).toBeHidden();
  await second.page.locator("#public-account-close").click();
  await second.page.keyboard.press("Escape");
  await expect(second.page.locator("#reader-lock")).toBeVisible();
  await expect(second.page.locator("#draft-story")).toBeHidden();
  await second.context.close();

  await page.locator("#settings-story-tab").click();
  await page.once("dialog", dialog => dialog.accept());
  await page.locator("#delete-story").click();
  await expect(page.locator("#story-list")).toBeEmpty();
  assert.deepEqual(desktop.account.stories, []);
  await desktop.context.close();

  const mobile = await browserPage(320);
  await mobile.page.goto(origin + "/support");
  await expect(mobile.page.locator("#feedback-access a")).toHaveText("Sign in");
  await expect(mobile.page.locator("#feedback-access button")).toHaveCount(0);
  const aligned = await mobile.page.locator(".feedback-header").evaluate(header => {
    const [logo, nav] = header.children;
    return logo.getBoundingClientRect().bottom > nav.getBoundingClientRect().top && header.scrollWidth <= header.clientWidth;
  });
  assert.ok(aligned, "A guest can reach Help beside the wordmark at 320px.");
  await mobile.page.getByRole("link", {name: /sign in/i}).click();
  await mobile.page.waitForURL(origin + "/login?next=feedback");
  await registerAndSignIn(mobile.page);
  await mobile.page.waitForURL(origin + "/support");
  await expect(mobile.page.locator("#feedback-send")).toBeEnabled();
  await mobile.page.goto(origin);
  const headerFits = await mobile.page.locator("#workspace-header").evaluate(node => node.scrollWidth <= node.clientWidth);
  assert.equal(headerFits, true, "Reader controls fit a 320px viewport.");
  await expect(mobile.page.locator("#public-account-label")).toBeVisible();
  await expect(mobile.page.locator(".header-feedback-link span")).toBeVisible();
  const onboarding = mobile.page.locator("#experience-dialog");
  await expect(onboarding).toBeVisible();
  assert.equal(await onboarding.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth), true, "Onboarding fits a 320px viewport.");
  await completeExperience(mobile.page);
  await expect(mobile.page.locator("#setup-step-label")).toContainText(/step 1 of 3.+pair/i);
  await expect(mobile.page.locator("#setup-primary")).toHaveText("Connect Lush");
  await expect(mobile.page.locator("#setup-mode-simulator")).toHaveCount(0);
  await mobile.page.locator("#setup-close").click();
  await mobile.page.setViewportSize({width: 320, height: 568});
  await mobile.page.evaluate(() => window.scrollTo(0, 0));
  const home = mobile.page.getByRole("link", {name: "SatinLore home", exact: true});
  await expect(home).toHaveAttribute("href", "https://satinlore.com/");
  await expect(home).toHaveAttribute("target", "_blank");
  await expect(mobile.page.locator("#draft-title")).toHaveAttribute("placeholder", /optional/);
  await expect(mobile.page.locator("#empty-new-story")).toHaveText("Open file");
  const draftAction = await mobile.page.locator("#open-draft").boundingBox();
  const dock = await mobile.page.locator("#transport").boundingBox();
  assert.ok(draftAction.y + draftAction.height <= dock.y, `A short phone shows Read story above the dock (${draftAction.y + draftAction.height} ≤ ${dock.y}).`);
  for (const [width, height] of [[390, 844], [421, 740], [540, 720], [700, 760], [1024, 768], [1280, 720], [1366, 768]]) {
    await mobile.page.setViewportSize({width, height});
    await mobile.page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(() => mobile.page.evaluate(() => {
      const action = document.getElementById("open-draft").getBoundingClientRect();
      const dock = document.getElementById("transport").getBoundingClientRect();
      return document.documentElement.scrollWidth <= innerWidth && action.bottom <= dock.top;
    }), {message: "Story action fits above playback controls at " + width}).toBe(true);
  }
  await mobile.page.setViewportSize({width: 320, height: 568});
  await mobile.page.locator("#draft-story").fill("The receipt listed three cab fares and their payment dates.");
  await mobile.page.locator("#open-draft").click();
  await expect(mobile.page.locator("#save-status")).toHaveText("Not saved");
  await expect(mobile.page.locator("#session-only")).toBeHidden();
  await expect(mobile.page.locator("#analysis-status")).toHaveText("No scene changes detected");
  await expect(mobile.page.locator("#story-toy-recommendations")).toBeHidden();
  await mobile.page.goto(origin + "/help");
  await expect(mobile.page.locator("#help-signout")).not.toBeVisible();
  await expect(mobile.page.locator("#public-guides")).toHaveCount(0);
  await expect(mobile.page.getByText(/simulator/i)).toHaveCount(0);
  await mobile.context.close();
  const direct = await browserPage(375);
  direct.account.savedPassword = password;
  await direct.page.goto(origin + "/login");
  await expect(direct.page.locator("#public-login-form")).toBeVisible();
  await expect(direct.page.locator("#workspace-header, #draft-story, script[src$='/app.mjs']")).toHaveCount(0);
  await direct.page.locator("#public-email").fill(email);
  await direct.page.locator("#public-show-forgot").click();
  await expect(direct.page.locator("#public-forgot-email")).toHaveValue(email);
  await direct.page.locator("#public-forgot").click();
  await checkResetConfirmation(direct.page, direct.posts);
  await direct.page.locator("#public-reset").click();
  await expect(direct.page.locator("#public-account-status")).toContainText("Password changed");
  const resets = direct.posts.filter(entry => entry.path === "/api/auth/reset");
  assert.deepEqual(resets.map(entry => entry.body), [{challenge, code, password: replacementPassword}]);
  await direct.page.locator("#public-password").fill(replacementPassword);
  await direct.page.locator("#public-login").click();
  await direct.page.waitForURL(origin + "/");
  await direct.context.close();
  assert.deepEqual(errors, []);
  console.log("Public reader Chromium smoke passed: model selection, movement-based toy recommendations, verified entry, session locking, email verification and password recovery, onboarding, unavailable Lovense pairing, Nocturne analysis, feedback, cross-context story and preference sync, sign-out, and 320px onboarding.");
} finally { await browser.close(); }
