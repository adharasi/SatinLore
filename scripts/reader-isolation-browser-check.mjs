// Run after npm run build:worker. Add --webkit for Playwright WebKit.
// Everything, including outgoing email and analysis, stays in the fixture.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {Miniflare} from "miniflare";
import {chromium, expect, webkit} from "playwright/test";

const app = "https://app.satinlore.com";
const bundle = new URL("../dist/private-app/", import.meta.url);
const mime = {html: "text/html", mjs: "text/javascript", js: "text/javascript", css: "text/css", svg: "image/svg+xml", webp: "image/webp", woff: "font/woff"};
const mail = new Map();
const failures = [];
const readers = [
  {email: "one@example.test", password: "first synthetic passphrase", title: "A Quiet Harbour"},
  {email: "two@example.test", password: "other synthetic passphrase", title: "The Paper Lantern"},
];
const compiled = await build({
  entryPoints: [fileURLToPath(new URL("../deploy/cloudflare/worker.mjs", import.meta.url))],
  bundle: true, format: "esm", write: false, external: ["node:crypto"],
});
const mf = new Miniflare({
  modules: [{type: "ESModule", path: "isolation-fixture.mjs", contents: compiled.outputFiles[0].text}],
  compatibilityDate: "2026-05-22", compatibilityFlags: ["nodejs_compat"], cf: false, port: 0, inspectorPort: 0,
  bindings: {
    PRIVATE_APP_ENABLED: "true", PUBLIC_APP_ORIGIN: app, PUBLIC_READER_ENABLED: "true", PUBLIC_READER_OTP_KEY: "ba".repeat(32),
    AUTH_SES_REGION: "eu-north-1", AUTH_SES_FROM_EMAIL: "team@example.test",
    AUTH_SES_ACCESS_KEY_ID: "A".repeat(20), AUTH_SES_SECRET_ACCESS_KEY: "B".repeat(40),
    LAUNCH_AI_COST_METERING_ENABLED: "true", LAUNCH_AI_TRIAL_NANO_USD: "0", LAUNCH_AI_APP_MONTHLY_CAP_NANO_USD: "100000000000",
    OPENAI_API_KEY: "sk-proj-fixture-openai-key",
  },
  durableObjects: {
    PRIVATE_FEEDBACK: {className: "PrivateFeedback", useSQLite: true},
    PUBLIC_READER_AUTH: {className: "PublicReaderAuth", useSQLite: true},
    READER_ACCOUNTS: {className: "ReaderAccount", useSQLite: true},
    LAUNCH_USAGE: {className: "LaunchUsage", useSQLite: true},
    COMMERCE: {className: "SatinLoreCommerce", useSQLite: true},
    SCENE_ANALYSIS_BUDGET: {className: "SceneAnalysisBudget", useSQLite: true},
  },
  serviceBindings: {ASSETS: async request => {
    const path = new URL(request.url).pathname.slice(1);
    if (!/^[a-zA-Z0-9_./-]+$/u.test(path) || path.includes("..")) return new Response(null, {status: 404});
    const content = await readFile(new URL(path, bundle));
    return new Response(content, {headers: {"Content-Type": mime[path.split(".").at(-1)]}});
  }},
  async outboundService(request) {
    if (request.url === "https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails") {
      const body = await request.json(), [recipient] = body.Destination.ToAddresses;
      assert.ok(readers.some(reader => reader.email === recipient));
      const code = body.Content.Simple.Body.Text.Data.match(/^([0-9]{6})$/mu)?.[1];
      assert.ok(code);
      mail.set(recipient, code);
      return Response.json({MessageId: "fixture-email"});
    }
    if (request.url === "https://api.openai.com/v1/responses") {
      return Response.json({status: "completed", usage: {input_tokens: 200, output_tokens: 200, total_tokens: 400},
        output: [{type: "message", role: "assistant", content: [{type: "output_text", text: JSON.stringify({labels: [{id: 2, label: "accents"}]})}]}]});
    }
    failures.push("Unrecognised service request");
    return new Response(null, {status: 403});
  },
});

async function isolatedBrowser(browser) {
  const context = await browser.newContext({serviceWorkers: "block", reducedMotion: "reduce"});
  context.on("page", page => page.on("pageerror", error => failures.push(error.name)));
  await context.route("**/*", async route => {
    const request = route.request();
    if (new URL(request.url()).origin !== app) {
      failures.push("Unexpected navigation");
      return route.abort();
    }
    const headers = await request.allHeaders();
    // WebKit omits HttpOnly cookies from intercepted request headers. Use this
    // isolated context's cookie jar only for the matching fixture URL.
    if (browser.browserType() === webkit && !headers.cookie) {
      const cookies = await context.cookies(request.url());
      if (cookies.length) headers.cookie = cookies.map(c => c.name + "=" + c.value).join("; ");
    }
    headers["CF-Connecting-IP"] = "192.0.2.12";
    const result = await mf.dispatchFetch(request.url(), {method: request.method(), headers, redirect: "manual",
      body: request.postDataBuffer() ?? undefined});
    return route.fulfill({status: result.status, headers: Object.fromEntries(result.headers), body: Buffer.from(await result.arrayBuffer())});
  });
  return context.newPage();
}

async function signIn(page, reader) {
  await page.locator("#public-email").fill(reader.email);
  await page.locator("#public-password").fill(reader.password);
  await page.locator("#public-login").click();
  await expect(page.locator("#public-account")).toHaveAccessibleName("Account, signed in");
  await expect(page.locator("#reader-lock")).toBeHidden();
}

async function register(page, reader) {
  await page.goto(app + "/signup");
  await page.locator("#public-register-email").fill(reader.email);
  await page.locator("#public-register-password").fill(reader.password);
  await page.locator("#public-confirm-password").fill(reader.password);
  await page.locator("#public-adult").check();
  await page.locator("#public-terms").check();
  await page.locator("#public-register").click();
  await expect(page.locator("#public-code")).toBeVisible();
  await page.locator("#public-code").fill(mail.get(reader.email));
  await page.locator("#public-verify-code").click();
  await expect(page.locator("#public-login")).toBeVisible();
  await signIn(page, reader);
  await page.locator("#experience-later").click();
  await page.locator("#draft-title").fill(reader.title);
  await page.locator("#draft-story").fill("A quiet afternoon in the library.");
  await page.locator("#open-draft").click();
  await page.locator("#save-account-story").click();
  await page.locator("#confirm-save").click();
  await expect(page.locator("#save-status")).toHaveText("Saved to your account");
}

const binding = page => page.locator('meta[name="satinlore-reader-page"]').getAttribute("content");
async function api(page, path, {body, pageId, status = 200} = {}) {
  const response = await page.evaluate(async ({path, pageId, body}) => {
    const headers = {};
    if (pageId) headers["X-SatinLore-Reader-Page"] = pageId;
    if (body) headers["Content-Type"] = "application/json";
    const result = await fetch(path, {method: body ? "POST" : "GET", body: JSON.stringify(body), headers, redirect: "error"});
    return {status: result.status, cache: result.headers.get("Cache-Control"), data: await result.json()};
  }, {path, pageId, body});
  assert.equal(response.status, status, path);
  assert.equal(response.cache, "no-store", path);
  if (status >= 400) assert.deepEqual(Object.keys(response.data), ["error"], path);
  return response.data;
}

const library = "/api/account/library", data = "/api/account/data", usage = "/api/account/usage";
const localText = "The bookshop closed at six.";
const unsavedText = "Someone had left a map behind.";

async function addBrowserData(page) {
  async function newStory(title, text) {
    if (await page.locator("#library-panel").isHidden()) await page.locator("#toggle-library").click();
    await page.locator("#new-story").click();
    await page.locator("#draft-title").fill(title);
    await page.locator("#draft-story").fill(text);
  }
  await newStory("Only on this browser", localText);
  await page.locator("#open-draft").click();
  if (await page.locator("#settings-panel").isHidden()) await page.locator("#toggle-settings").click();
  await page.locator("#settings-story-tab").click();
  await page.locator("#save-story").click();
  await page.locator("#confirm-save").click();
  await expect(page.locator("#save-status")).toHaveAttribute("data-state", "saved");
  await page.locator("#close-settings").click();
  await newStory("Work in progress", unsavedText);
}

async function checkDeletionChoice(page) {
  const disclosure = page.locator("#account-delete-panel > summary");
  const choice = page.locator("#confirm-account-delete");
  const confirm = page.locator("#account-delete-confirm");
  let requests = 0;
  const count = request => { if (request.url() === app + "/api/account/delete") requests++; };
  page.on("request", count);
  await page.locator("#open-app-settings").click();
  for (const action of ["cancel", "collapse", "escape"]) {
    await disclosure.click();
    await expect(choice).not.toBeChecked();
    await expect(confirm).toBeDisabled();
    await expect(page.locator("#account-delete-feedback")).toHaveAttribute("href", "/support#data-heading");
    await choice.check();
    await expect(confirm).toBeEnabled();
    if (action === "escape") {
      await page.keyboard.press("Escape");
      await expect(page.locator("#app-settings-dialog")).toBeHidden();
      await page.locator("#open-app-settings").click();
    } else if (action === "cancel") {
      await page.locator("#account-delete-cancel").click();
      await expect(disclosure).toBeFocused();
    } else await disclosure.click();
    await expect(choice).toBeHidden();
    await expect(choice).not.toBeChecked();
    await expect(confirm).toBeDisabled();
  }
  await page.locator("#close-app-settings").click();
  page.off("request", count);
  assert.equal(requests, 0, "Dismissing a choice should never submit a deletion.");
}

async function checkCompletedDeletion(page) {
  await page.locator("#open-app-settings").click();
  await page.locator("#account-delete-panel > summary").click();
  await page.locator("#confirm-account-delete").check();
  await page.locator("#account-delete-confirm").click();
  const heading = page.getByRole("heading", {name: "Account deleted"});
  await expect(heading).toBeFocused();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(page.locator("#reader-lock-login")).toBeHidden();
  await expect(page.locator("#reader-lock-retry")).toBeHidden();
  await expect(page.locator("#draft-story")).toBeHidden();
  await api(page, library, {status: 401});
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", {persisted: true}));
    window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true}));
  });
  await expect(heading).toBeVisible();
  const home = page.getByRole("link", {name: "Home", exact: true});
  await expect(home).toHaveAttribute("href", "https://satinlore.com/");
  await home.focus();
  await expect(home).toBeFocused();
  await home.click({trial: true}); // Check real pointer access without leaving the fixture.
}

async function openDownload(page) {
  if (await page.locator("#app-settings-dialog").isHidden()) await page.locator("#open-app-settings").click();
  await page.locator("#account-download > summary").click({timeout: 8000});
  await expect(page.locator("#account-download a")).toHaveAttribute("href", "/support#data-heading");
  await expect(page.locator("#account-download-confirm")).toBeEnabled();
  assert.ok(await page.locator("#app-settings-dialog").evaluate(dialog =>
    dialog.scrollWidth <= dialog.clientWidth + 1), "Settings must fit the available width.");
}

async function checkDownload(page, own) {
  let requested = 0;
  const count = request => { if (request.url() === app + data) requested++; };
  page.on("request", count);
  await openDownload(page);
  await page.locator("#account-download-cancel").click();
  await expect(page.locator("#account-download-confirm")).toBeHidden();
  await openDownload(page);
  assert.equal(requested, 0, "Viewing or cancelling the warning must not request private data.");
  const [download] = await Promise.all([
    page.waitForEvent("download", {timeout: 8000}),
    page.locator("#account-download-confirm").click(),
  ]);
  page.off("request", count);
  assert.equal(requested, 1);
  assert.equal(download.suggestedFilename(), "satinlore-account.json");
  const raw = await readFile(await download.path(), "utf8");
  await download.delete();
  const file = JSON.parse(raw);
  assert.equal(file.format, "satinlore-account-v1");
  assert.equal(file.account.id, own.owner);
  assert.deepEqual(file.library.stories.map(s => [s.id, s.title, s.text]), own.stories.map(s => [s.id, s.title, s.text]));
  assert.ok(Array.isArray(file.presets) && Object.hasOwn(file.library, "preferences"));
  for (const excluded of [localText, unsavedText, ...readers.flatMap(reader => [reader.email, reader.password])]) {
    assert.ok(!raw.includes(excluded), "A download contained data outside the saved account.");
  }
  await expect(page.locator("#account-download-status")).not.toBeEmpty();
  await page.locator("#close-app-settings").click();
  return file;
}

// Deliver a previously authorised response late, even if the original tab is now locked.
async function holdDownload(page, file) {
  await openDownload(page);
  const gate = Promise.withResolvers();
  await page.route(app + data, async route => {
    await gate.promise;
    await route.fulfill({json: file});
  }, {times: 1});
  await Promise.all([
    page.waitForRequest(app + data, {timeout: 5000}),
    page.locator("#account-download-confirm").click(),
  ]);
  return gate.resolve;
}

let browser;
try {
  browser = process.argv.includes("--webkit") ? await webkit.launch() :
    await chromium.launch({headless: true, executablePath: process.env.SATINLORE_CHROMIUM_EXECUTABLE_PATH});
  const [a, b] = await Promise.all([isolatedBrowser(browser), isolatedBrowser(browser)]);
  await Promise.all([register(a, readers[0]), register(b, readers[1])]);
  const [first, second, firstPage, secondPage] = await Promise.all([api(a, library), api(b, library), binding(a), binding(b)]);
  assert.ok(firstPage && secondPage);
  assert.notEqual(first.owner, second.owner);
  assert.equal(first.revision, second.revision);
  for (const [i, snapshot] of [first, second].entries()) {
    assert.deepEqual(snapshot.stories.map(s => s.title), [readers[i].title]);
  }
  // Give the two accounts distinguishable credit balances, without real model usage.
  await api(a, "/api/scene-analysis", {body: {cues: [{id: 2, phase: "peak", rhythm: "dynamic", previous: "sustain",
    next: "recover", movementCount: 2, shape: "accented"}]}});
  const [usageA, usageB] = await Promise.all([api(a, usage), api(b, usage)]);
  assert.ok(usageA.credits.remaining < usageB.credits.remaining);
  assert.equal(usageB.credits.remaining, 1_000_000_000);
  for (const [page, pageId, own, other] of [[a, firstPage, first, second], [b, secondPage, second, first]]) {
    await api(page, data, {status: 403});
    await api(page, data, {pageId: "invalid", status: 409});
    const file = await api(page, data, {pageId});
    assert.equal(file.account.id, own.owner);
    assert.deepEqual(file.library.stories, own.stories);
    // A page for the wrong reader must be rejected before any deletion input is processed.
    await api(page, "/api/account/delete", {pageId: page === a ? secondPage : firstPage,
      body: {confirm: false, expectedRevision: file.revision}, status: 409});
    const stale = {expectedOwner: other.owner, expectedRevision: other.revision};
    await api(page, library, {pageId, body: {...stale, action: "deleteStory", id: own.stories[0].id}, status: 409});
    await api(page, library, {pageId, body: {...stale, action: "savePreferences", expectedRevision: null,
      preferences: {appearance: "dark", width: "wide", fontSize: "normal", spacing: "normal", follow: true}}, status: 409});
    assert.deepEqual(await api(page, library), own);
  }

  await addBrowserData(b);
  await b.setViewportSize({width: 375, height: 812});
  await checkDeletionChoice(b);
  const [fileA] = await Promise.all([checkDownload(a, first), checkDownload(b, second)]);
  await b.setViewportSize({width: 1280, height: 720});
  await expect(b.locator("#draft-story")).toHaveValue(unsavedText);
  a.on("download", () => failures.push("An interrupted download produced a file."));
  // Malformed, stale or expired results must be recoverable without ever creating a file.
  for (const result of [
    {json: {...fileA, account: {id: second.owner}}},
    {json: {...fileA, library: null}},
    {status: 401, json: {error: "Sign in again."}},
  ]) {
    await openDownload(a);
    await a.route(app + data, route => route.fulfill(result), {times: 1});
    await a.locator("#account-download-confirm").click();
    await expect(a.locator("#account-download-status")).toContainText("try again");
    await expect(a.locator("#account-download-confirm")).toBeEnabled();
    await a.locator("#account-download-cancel").click();
  }
  for (const dismiss of ["#account-download-cancel", "#close-app-settings"]) {
    const release = await holdDownload(a, fileA);
    await a.locator(dismiss).click();
    await expect(a.locator("#account-download-confirm")).toBeHidden();
    release();
  }
  // Retain a support tab across logout and a new sign-in in the same browser profile.
  const support = await a.context().newPage();
  await support.goto(app + "/support");
  const oldNote = "The labels on the first page were easy to follow.";
  await support.locator("#feedback-message").fill(oldNote);
  await support.locator("#feedback-send").click();
  await expect(support.locator("#feedback-list")).toContainText(oldNote);
  await support.locator("#feedback-message").fill("An unfinished note for the original reader.");
  const sibling = await a.context().newPage();
  await sibling.goto(app + "/");
  await expect(sibling.locator("#story-title")).toHaveText(readers[0].title);
  const releaseAfterSignOut = await holdDownload(a, fileA);
  await sibling.locator("#public-account").click();
  await sibling.locator("#public-sign-out").click();
  await expect(sibling.locator("#public-account-status")).toContainText("signed out");
  await expect(a.locator("#reader-lock")).toBeVisible();
  releaseAfterSignOut();
  await expect(support.locator("#feedback-members")).toBeHidden();
  await expect(support.locator("#feedback-list")).toBeEmpty();
  await expect(support.locator("#feedback-message")).toHaveValue("");
  await expect(a.locator("#story-title")).toBeHidden();
  await expect(a.locator("#story-list")).toBeEmpty();
  for (const path of [library, usage, data]) await api(a, path, {status: 401, pageId: firstPage});

  await sibling.goto(app + "/login");
  await signIn(sibling, readers[1]);
  await expect(sibling.locator("#story-title")).toHaveText(readers[1].title);
  await expect(support.locator("#feedback-send")).toBeEnabled();
  await expect(support.locator("#feedback-message")).toHaveValue("");
  await expect(support.locator("#feedback-list")).toBeEmpty();
  await support.close();
  await expect(sibling.locator("#story-list")).not.toContainText(readers[0].title);
  await expect(a.locator("#reader-lock-switch")).toBeVisible();
  await expect(a.locator("#public-credit-balance")).toBeHidden();
  await expect(a.locator("#story-title")).toBeHidden();
  await api(a, "/api/access", {status: 409, pageId: firstPage});
  await api(a, data, {status: 409, pageId: firstPage});
  assert.equal((await api(sibling, usage)).credits.remaining, usageB.credits.remaining);

  // The former tab must stay locked after page restoration even if a storage event was missed.
  await a.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", {persisted: true}));
    window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true}));
  });
  await expect(a.locator("#reader-lock-switch")).toBeVisible();
  await expect(a.locator("#story-title")).toBeHidden();

  await sibling.locator("#experience-later").click();
  await sibling.locator("#public-account").click();
  await sibling.locator("#public-sign-out-all").click();
  await expect(sibling.locator("#public-account-status")).toContainText("signed out");
  await b.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted: true})));
  await expect(b.locator("#reader-lock-login")).toBeVisible();
  await expect(b.locator("#story-title")).toBeHidden();
  await api(b, library, {status: 401});
  await a.locator("#reader-lock-login").click();
  await signIn(a, readers[0]);
  await expect(a.locator("#story-title")).toHaveText(readers[0].title);
  assert.equal((await api(a, usage)).credits.remaining, usageA.credits.remaining);
  // An open modal makes the confirmation page inert even when CSS hides Settings.
  if (await a.locator("#library-panel").isHidden()) await a.locator("#toggle-library").click();
  await a.locator("#new-story").click();
  await expect(a.locator("#draft-story")).toHaveValue("");
  await checkCompletedDeletion(a);
  await b.setViewportSize({width: 320, height: 640});
  await b.locator("#reader-lock-login").click();
  const reveal = b.locator("#login-show-password");
  await reveal.press("Enter");
  await expect(b.locator("#public-password")).toHaveAttribute("type", "text");
  await expect(reveal).toHaveAccessibleName("Hide password");
  assert.ok(await b.locator("#public-account-dialog").evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1));
  await b.keyboard.press("Escape");
  await b.locator("#reader-lock-login").click();
  await expect(b.locator("#public-password")).toHaveAttribute("type", "password");
  await signIn(b, readers[1]);
  await b.setViewportSize({width: 375, height: 812});
  await expect(b.locator("#draft-story")).toHaveValue(unsavedText);
  await checkCompletedDeletion(b);
  assert.deepEqual(failures, []);
  console.log("Local Worker isolation, account downloads and deletion passed for two verified accounts, two browser contexts and a shared tab.");
} finally {
  await browser?.close();
  await mf.dispose();
}
