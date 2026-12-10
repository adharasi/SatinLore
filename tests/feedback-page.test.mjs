import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { setTimeout as nextTurn } from "node:timers/promises";
import { appPath, HostedAccessGuard } from "../app/static/access.mjs";
import { createStoryId } from "../app/static/reader/identity.mjs";

// Actual page bindings with only DOM/network/timer boundaries replaced. These
// are functional checks; browser layout and hardware are not exercised here.
function feedbackPage(t, {unavailable = false, basePath = "", publicPage = true, marker = "reader-a"} = {}) {
  const nodes = new Map(), writes = [];
  let access = async () => Response.json(publicPage && !marker ? {authenticated: false, expiresAt: null} :
    {authenticated: true, expiresAt: Date.now() + 3600000});
  let write = async () => Response.json({ ok: true, id: crypto.randomUUID(), duplicate: false, createdAt: Date.now(), expiresAt: Date.now() + 2592000000 }, { status: 201 });
  class Element {
    constructor(tag = "div") { this.tagName = tag.toUpperCase(); this.disabled = false; this.checked = false; this.hidden = false; this.value = ""; this.textContent = ""; this.dataset = {}; this.children = []; this.listeners = new Map(); this.attributes = new Map(); this.resetCount = 0; }
    addEventListener(name, callback) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(callback); }
    dispatch(name) { return Promise.all((this.listeners.get(name) || []).map(callback => callback({ target: this, preventDefault() {} }))); }
    click() { return this.disabled ? Promise.resolve() : this.dispatch("click"); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    focus() { if (!this.disabled) document.activeElement = this; }
    reset() { ++this.resetCount; nodes.get("feedback-message").value = ""; nodes.get("feedback-rating").value = ""; nodes.get("feedback-category").value = "bug"; }
  }
  for (const match of readFileSync(new URL("../app/static/feedback.html", import.meta.url), "utf8").matchAll(/<([a-z][a-z0-9]*)\b([^>]*\bid="([^"]+)"[^>]*)>/gi)) nodes.set(match[3], new Element(match[1]));
  nodes.get("feedback-category").value = "bug";
  const document = { hidden: false, activeElement: null, getElementById: id => nodes.get(id) || null, addEventListener() {}, createElement: tag => new Element(tag), createTextNode: text => ({ textContent: text }), createDocumentFragment: () => new Element("fragment"),
    querySelector: selector => ({
      'meta[name="satinlore-base-path"]': {content: basePath},
      'meta[name="satinlore-public-auth"]': publicPage ? {content: "true"} : null,
      'meta[name="satinlore-reader-page"]': publicPage && marker ? {content: marker} : null,
    })[selector] };
  let download = () => Response.json({scope: "SatinLore app feedback", exportedAt: 3000, feedback: []});
  const downloads = [];
  const fetcher = async (path, options) => {
    if (path === `${basePath}/api/access`) return access(options);
    if (path === `${basePath}/api/my-data`) return download();
    if (options.method === "POST") { writes.push({ path, body: JSON.parse(options.body) }); return write(path, options); }
    return unavailable ? Response.json({ error: "Synthetic unavailable service" }, { status: 503 }) : Response.json({ feedback: [] });
  };
  const scopedFetch = (path, options) => fetcher(appPath(path, document), options);
  class Guard extends HostedAccessGuard { constructor(options) { super({ ...options, setTimer: () => 1, clearTimer() {} }); } }
  const source = readFileSync(new URL("../app/static/feedback.mjs", import.meta.url), "utf8")
    .replace(/^import .+;\s*$/gm, "").replace(/^export /gm, "")
    .replace('if (typeof document !== "undefined") initializeFeedbackPage();', "");
  const windowEvents = new Map(), reloads = [];
  const window = {addEventListener: (type, listener) => windowEvents.set(type, listener), location: {reload: () => reloads.push(true)}};
  const context = vm.createContext({ document, window, Blob, URL: {createObjectURL: blob => downloads.push(blob)}, appPath: path => appPath(path, document), appFetch: scopedFetch, HostedAccessGuard: Guard, createStoryId, TextEncoder, AbortController, setTimeout: () => 1, clearTimeout() {}, console });
  vm.runInContext(source + "\nglobalThis.pageFixture = initializeFeedbackPage();", context);
  t.after(() => context.pageFixture.guard.destroy());
  return { document, nodes, writes, reloads, downloads, poll: () => context.pageFixture.guard.check(), download: callback => { download = callback; }, fire: (name, event = {}) => windowEvents.get(name)?.(event), access: callback => { access = callback; }, write: callback => { write = callback; }, async settle() { await nextTurn(0); await nextTurn(0); } };
}

test("the real feedback form locks its draft while saving and resets only after a valid acknowledgement", async t => {
  const page = feedbackPage(t); await page.settle();
  let release;
  page.write(() => new Promise(resolve => { release = resolve; }));
  page.nodes.get("feedback-message").value = "A neutral UI feedback fixture.";
  const pending = page.nodes.get("feedback-form").dispatch("submit"); await page.settle();
  for (const id of ["feedback-category", "feedback-rating", "feedback-message"]) assert.equal(page.nodes.get(id).disabled, true);
  assert.equal(page.nodes.get("feedback-form").resetCount, 0);
  release(Response.json({ ok: true, id: crypto.randomUUID(), duplicate: false, createdAt: 1000, expiresAt: 2000 }, { status: 201 }));
  await pending;
  assert.equal(page.nodes.get("feedback-form").resetCount, 1);
  assert.match(page.nodes.get("feedback-send-status").textContent, /feedback is saved/);
  assert.equal(page.nodes.get("feedback-message").disabled, false);
});
test("beta feedback saves locally scoped records and returns signed-out readers to beta sign-in", async t => {
  const page = feedbackPage(t, {basePath: "/beta"}); await page.settle();
  page.nodes.get("feedback-message").value = "Beta feedback fixture.";
  await page.nodes.get("feedback-form").dispatch("submit");
  assert.equal(page.writes[0].path, "/beta/api/feedback");
  page.access(async () => new Response(null, {status: 401}));
  await page.nodes.get("feedback-refresh").click();
  await page.settle();
  assert.equal(page.nodes.get("feedback-access").children.find(node => node.tagName === "A").href, "/beta/login?next=feedback");
});
test("guest support keeps a single focused sign-in link across repeated session checks", async t => {
  for (const basePath of ["", "/beta"]) {
    const page = feedbackPage(t, {basePath, marker: null});
    await page.settle();
    const access = page.nodes.get("feedback-access");
    assert.equal(page.nodes.get("feedback-members").hidden, true);
    assert.equal(page.nodes.get("feedback-reader-link").hidden, true);
    const login = access.children.find(node => node.tagName === "A");
    assert.equal(login.href, basePath + "/login?next=feedback");
    assert.equal(login.textContent, "Sign in");
    assert.equal(access.children.some(node => node.tagName === "BUTTON"), false);
    login.focus();
    await page.poll();
    assert.equal(access.children.find(node => node.tagName === "A"), login);
    assert.equal(page.document.activeElement, login);
    assert.equal(page.writes.length, 0);
  }
});

test("a failed check offers a retry and restores the signed-in form on recovery", async t => {
  for (const publicPage of [true, false]) {
    const page = feedbackPage(t, {publicPage});
    await page.settle();
    const access = page.nodes.get("feedback-access");
    page.access(async () => new Response(null, {status: 503}));
    await page.poll();
    assert.equal(page.nodes.get("feedback-members").hidden, true);
    const retry = access.children.find(node => node.tagName === "BUTTON");
    assert.equal(retry.textContent, "Try again");
    page.access(async () => Response.json({authenticated: true, expiresAt: Date.now() + 3600000}));
    await retry.click();
    await page.settle();
    assert.equal(access.hidden, true);
    assert.equal(page.nodes.get("feedback-members").hidden, false);
    assert.equal(page.nodes.get("feedback-send").disabled, false);
    assert.equal(page.writes.length, 0);
  }
});

test("a failed guest check returns to sign-in after retry", async t => {
  const page = feedbackPage(t, {marker: null});
  await page.settle();
  const access = page.nodes.get("feedback-access");
  page.access(async () => { throw Error("offline"); });
  await page.poll();
  const retry = access.children.find(node => node.tagName === "BUTTON");
  assert.equal(retry.textContent, "Try again");
  page.access(async () => Response.json({authenticated: false, expiresAt: null}));
  await retry.click();
  await page.settle();
  assert.equal(access.children.find(node => node.tagName === "A").href, "/login?next=feedback");
  assert.equal(access.children.some(node => node.tagName === "BUTTON"), false);
  assert.equal(page.nodes.get("feedback-members").hidden, true);
});
test("a failed real form request preserves the draft and never renders saved feedback", async t => {
  const page = feedbackPage(t); await page.settle();
  page.write(async () => Response.json({ error: "Private database details" }, { status: 503 }));
  page.nodes.get("feedback-message").value = "A neutral unsaved note.";
  await page.nodes.get("feedback-form").dispatch("submit");
  assert.equal(page.nodes.get("feedback-form").resetCount, 0);
  assert.equal(page.nodes.get("feedback-message").value, "A neutral unsaved note.");
  assert.match(page.nodes.get("feedback-send-status").textContent, /could not confirm/);
  assert.doesNotMatch(page.nodes.get("feedback-send-status").textContent, /Private database|is saved/);
});
test("feedback deletion closes the modal and restores the enabled opener before announcing either outcome", async t => {
  for (const success of [true, false]) {
    const page = feedbackPage(t);
    await page.settle();
    const node = id => page.nodes.get("feedback-" + id);
    const messages = [];
    Object.defineProperty(node("data-status"), "textContent", {
      set(text) { messages.push({text, open: node("delete-dialog").open, focused: page.document.activeElement}); },
    });
    page.write(async () => success ? Response.json({ok: true, deleted: true}) : new Response(null, {status: 503}));
    await node("delete-open").click();
    node("delete-confirm").checked = true;
    await node("delete-confirm").dispatch("change");
    node("delete").focus();
    await node("delete").click();
    assert.equal(page.writes.length, 1);
    assert.equal(node("delete-dialog").open, false);
    assert.equal(node("delete-confirm").checked, false);
    assert.equal(node("delete").disabled, true);
    assert.equal(node("delete-open").disabled, false);
    const final = messages.at(-1);
    assert.equal(final.open, false);
    assert.equal(final.focused, node("delete-open"));
    assert.match(final.text, success ? /feedback has been deleted/ : /Deletion has not been confirmed.*Refresh/);
    assert.equal(node("data-status").dataset.error, String(!success));
  }
});

test("native Escape cancels deletion consent and a pending fresh authorization before any mutation", async t => {
  const page = feedbackPage(t); await page.settle();
  await page.nodes.get("feedback-delete-open").click();
  page.nodes.get("feedback-delete-confirm").checked = true;
  await page.nodes.get("feedback-delete-confirm").dispatch("change");
  let release;
  page.access(() => new Promise(resolve => { release = resolve; }));
  const pending = page.nodes.get("feedback-delete").click(); await page.settle();
  await page.nodes.get("feedback-delete-dialog").dispatch("cancel");
  release(Response.json({ authenticated: true, expiresAt: Date.now() + 3600000 }));
  await pending;
  assert.equal(page.nodes.get("feedback-delete-confirm").checked, false);
  assert.equal(page.writes.length, 0);
  assert.match(page.nodes.get("feedback-data-status").textContent, /Deletion has not been confirmed/);
});
test("an unavailable real feedback service keeps send, export and delete disabled", async t => {
  const page = feedbackPage(t, { unavailable: true }); await page.settle();
  for (const id of ["feedback-send", "feedback-download", "feedback-delete-open"]) assert.equal(page.nodes.get(id).disabled, true);
  assert.match(page.nodes.get("feedback-history-status").textContent, /could not confirm/);
  assert.equal(page.writes.length, 0);
});

test("private feedback and pending deletion clear on suspension or an account switch", async t => {
  for (const basePath of ["", "/beta"]) {
    const page = feedbackPage(t, {basePath});
    await page.settle();
    const node = id => page.nodes.get("feedback-" + id);
    node("message").value = "Unsaved draft";
    await node("delete-open").click();
    node("delete-confirm").checked = true;
    assert.equal(node("delete-dialog").open, true);
    page.fire("pagehide");
    assert.equal(node("members").hidden, true);
    assert.equal(node("delete-dialog").open, false);
    assert.equal(node("delete-confirm").checked, false);
    assert.equal(node("list").children.length, 0);
    assert.equal(node("message").value, "Unsaved draft");
    page.fire("pageshow", {persisted: true});
    await page.settle();
    assert.equal(node("members").hidden, false);
    const key = "satinlore.public-session-change";
    page.fire("storage", {key: basePath ? key : "preview." + key});
    assert.equal(page.reloads.length, 0);
    assert.equal(node("message").value, "Unsaved draft");
    page.fire("storage", {key: basePath ? "preview." + key : key});
    assert.equal(node("members").hidden, true);
    assert.equal(node("message").value, "");
    assert.equal(page.reloads.length, 1);
    assert.equal(page.writes.length, 0);
  }
});

test("support clears the old account's draft and blocks a delayed download even without a storage event", async t => {
  for (const basePath of ["", "/beta"]) {
    const page = feedbackPage(t, {basePath});
    await page.settle();
    const node = id => page.nodes.get("feedback-" + id);
    node("message").value = "A private draft";
    let release;
    page.download(() => new Promise(resolve => { release = resolve; }));
    const pending = node("download").click();
    await page.settle();
    let marker;
    page.access(async options => {
      marker = options.headers["X-SatinLore-Reader-Page"];
      return new Response(null, {status: 409});
    });
    release(Response.json({scope: "SatinLore app feedback", exportedAt: 3000, feedback: []}));
    await pending;
    assert.equal(marker, "reader-a");
    assert.equal(node("members").hidden, true);
    assert.equal(node("list").children.length, 0);
    assert.equal(node("message").value, "");
    assert.equal(page.downloads.length, 0);
    const reload = node("access").children.find(node => node.tagName === "BUTTON");
    assert.equal(reload.textContent, "Reload support");
    await reload.click();
    assert.equal(page.reloads.length, 1);
  }
});

test("a newly signed-in guest needs a fresh support document while private preview keeps working", async t => {
  const guest = feedbackPage(t, {marker: null});
  const preview = feedbackPage(t, {publicPage: false});
  await guest.settle();
  await preview.settle();
  guest.access(async () => Response.json({authenticated: true, expiresAt: Date.now() + 3600000}));
  await guest.poll();
  assert.equal(guest.nodes.get("feedback-access").children.find(node => node.tagName === "BUTTON").textContent, "Reload support");
  assert.equal(guest.nodes.get("feedback-members").hidden, true);
  assert.equal(guest.nodes.get("feedback-send").disabled, true);
  assert.equal(preview.nodes.get("feedback-send").disabled, false);
});

test("the feedback page distinguishes an account switch during submission from a note retry", async t => {
  const page = feedbackPage(t);
  await page.settle();
  page.nodes.get("feedback-message").value = "A private draft";
  page.write(async () => {
    page.access(async () => new Response(null, {status: 409}));
    return new Response(null, {status: 409});
  });
  await page.nodes.get("feedback-form").dispatch("submit");
  assert.equal(page.nodes.get("feedback-message").value, "");
  assert.equal(page.nodes.get("feedback-members").hidden, true);
  assert.equal(page.nodes.get("feedback-send-status").textContent, "");
});
