import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {setImmediate as settle} from "node:timers/promises";

const markup = readFileSync(new URL("../app/static/help.html", import.meta.url), "utf8");
const source = readFileSync(new URL("../app/static/help.mjs", import.meta.url), "utf8").replace(/^import .+;$/m, "");

function help({publicReader = true, base = ""} = {}) {
  const nodes = new Map([...markup.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)]
    .map(([tag, id]) => [id, {hidden: tag.includes(" hidden")}]));
  const events = new Map(), requests = [];
  const window = {addEventListener: (name, handler) => events.set(name, handler)};
  const document = {...window, hidden: false, getElementById: id => nodes.get(id),
    querySelector: name => name.includes("hosted-access") || (publicReader && /public-auth|launch-usage/.test(name))
      ? {content: "true"} : null};
  runInNewContext(source, {document, window, AbortSignal, appBasePath: () => base,
    appFetch: () => new Promise(resolve => requests.push(authenticated => resolve(Response.json({authenticated}))))});
  return {document, requests, visible: id => !nodes.get("help-" + id).hidden,
    fire: (name, event) => events.get(name)?.(event)};
}

test("Help rechecks sign-in across tabs and ignores an older reply after sign-out", async () => {
  const page = help();
  const [stale] = page.requests;
  page.fire("storage", {key: "preview.satinlore.public-session-change"});
  assert.equal(page.requests.length, 1);
  page.fire("storage", {key: "satinlore.public-session-change"});
  page.requests[1](false);
  await settle();
  stale(true);
  await settle();
  assert.ok(page.visible("login-link") && page.visible("signup-link"));
  assert.ok(!page.visible("reader-link") && !page.visible("plans-link"));
  assert.ok(page.visible("reader-locked") && !page.visible("preview-access"));
  assert.ok(page.visible("account-save") && page.visible("account-save-info"));
});

test("Help refreshes after a tab returns and after back navigation", async () => {
  const page = help({base: "/beta"});
  page.requests.shift()(true);
  await settle();
  assert.ok(page.visible("reader-link") && page.visible("plans-link"));
  page.document.hidden = true;
  page.fire("visibilitychange");
  page.fire("storage", {key: "preview.satinlore.public-session-change"});
  assert.equal(page.requests.length, 0);
  assert.equal(page.visible("reader-link"), false);
  page.document.hidden = false;
  page.fire("visibilitychange");
  page.requests.shift()(true);
  await settle();
  assert.equal(page.visible("login-link"), false);
  page.fire("pagehide");
  page.fire("pageshow", {persisted: true});
  page.requests.shift()(false);
  await settle();
  assert.ok(page.visible("sign-in-instructions") && !page.visible("plans-link"));
});

test("Help separates private preview recovery from public account features", () => {
  const page = help({publicReader: false});
  assert.equal(page.requests.length, 0);
  assert.ok(page.visible("preview-access") && page.visible("preview-access-info"));
  assert.ok(!page.visible("reader-locked") && !page.visible("account-save") && !page.visible("account-backup"));
});
