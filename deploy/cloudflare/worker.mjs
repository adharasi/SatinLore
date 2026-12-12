import { createRemoteJWKSet, jwtVerify } from "jose";
import { closeReaderBilling } from "./account-closure.mjs";
import { PRIVATE_ASSET_PATHS, PRIVATE_DOCUMENT_ROUTES, BETA_ONLY_ASSET_PATHS, ALPHA_STATIC_PATHS, ALPHA_SESSION_ASSET_PATHS } from "./assets.mjs";
import { feedbackJson, normalizeFeedback, normalizeFeedbackReview, FeedbackError, FEEDBACK_INBOX_NAME } from "./feedback.mjs";
import { storyImportJson, importPublicStory, StoryImportError } from "./story-import.mjs";
import { emptyLovenseRequest, issueLovenseToken, lovenseConfiguration, lovenseReadiness, lovenseIdentity, LovenseServiceError } from "./lovense.mjs";
import { ACCOUNT_ROUTES, handleAccount } from "./accounts.mjs";
import { handleBetaRecordings } from "./beta-recordings.mjs";
import { alphaConfigured, handleAlphaApi, verifyAlphaSession } from "./alpha-study.mjs";
import { DECISIONS_STORY_STUDY_PATH, WHOLE_STORY_LUNA_STUDY_PATH, handleDecisionsBenchmark, handleSceneAnalysis,
  handleWholeStoryLunaStudy } from "./scene-analysis.mjs";
import { APP_ORIGIN, handlePublicAuth, publicReaderConfiguration, clearedReaderCookie, verifyPublicReader, campaignAuthStore } from "./public-auth.mjs";
import { CORPUS_BATCH_STREAM_TYPE, CORPUS_STUDY_PATH, handleCorpusStudy } from "./corpus-study.mjs";
import { LUNA_CORPUS_PATH, handleLunaCorpus } from "./luna-corpus.mjs";
import { BILLING_API, BILLING_ADMIN_API, BILLING_POSTBACK, handleBilling, handleBillingAdmin, handleBillingPostback } from "./launch-billing.mjs";
import { campaignEnabled, privacyOff, campaignReport, parseDay, validRange } from "./campaign-attribution.mjs";
import { STRIPE_WEBHOOK_PATH, handleStripeWebhook } from "./stripe-billing.mjs";
import { LAUNCH_COST_METERING_FLAG, LAUNCH_USAGE_PATH, betaSandboxAiEnabled, createLaunchUsage, handleLaunchUsage } from "./launch-usage.mjs";
export { PrivateFeedback } from "./feedback.mjs";
export { ReaderAccount } from "./accounts.mjs";
export { BetaRecordings } from "./beta-recordings.mjs";
export { AlphaStudy } from "./alpha-study.mjs";
export { SceneAnalysisBudget } from "./scene-analysis.mjs";
export { PublicReaderAuth } from "./public-auth.mjs";
export { SatinLoreCommerce } from "./commerce.mjs";
export { LaunchUsage } from "./launch-usage.mjs";

const BETA_ORIGIN = "https://beta.satinlore.com";
const ASSET_PATHS = new Set(PRIVATE_ASSET_PATHS);
const ALPHA_ASSET_PATHS = new Set(ALPHA_STATIC_PATHS);
const ALPHA_SESSION_ASSETS = new Set(ALPHA_SESSION_ASSET_PATHS);
const ALPHA_ADMIN_PATHS = new Set(["/admin", "/admin/"]);
const ALPHA_ADMIN_ASSETS = new Set(["/alpha/static/alpha-admin.mjs", "/alpha/static/alpha-admin.css"]);
const BETA_ADMIN_PATHS = new Set(["/admin", "/admin/", "/beta-admin.html", "/static/beta-admin.mjs", "/static/beta-admin.css"]);
const APP_BETA_PATH = "/beta";
const BETA_ONLY_ASSETS = new Set(BETA_ONLY_ASSET_PATHS);
const PUBLIC_ACCOUNT_BILLING_READS = new Map([
  ["/api/account/billing/plans", `${BILLING_API}/plans`],
  ["/api/account/billing/subscription", `${BILLING_API}/subscription`],
]);
const PUBLIC_DOCUMENTS = new Set(["/index.html", "/help.html", "/feedback.html", "/signup.html"]);
const launchUsageEnabled = env => env[LAUNCH_COST_METERING_FLAG] === "true";
const LAUNCH_ADMIN_DOCUMENTS = new Map([["/billing-admin", "/billing-admin.html"], ["/billing-admin.html", "/billing-admin.html"],
  ["/billing-admin/app.mjs", "/billing-admin/app.mjs"]]);
const PUBLIC_ASSET_PATHS = new Set(PRIVATE_ASSET_PATHS.filter(path =>
  (PUBLIC_DOCUMENTS.has(path) && path !== "/index.html") ||
  (path.startsWith("/static/") && path !== "/static/app.mjs" && path !== "/static/billing.mjs" &&
    !BETA_ONLY_ASSETS.has(path) && !BETA_ADMIN_PATHS.has(path))));
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[a-zA-Z]{2,}$/;
const cachedKeys = new Map();
const FEEDBACK_METHODS = new Map([
  ["/api/feedback", ["GET", "POST"]], ["/api/my-data", ["GET"]], ["/api/my-data/delete", ["POST"]],
]);
const FEEDBACK_ADMIN_PATHS = new Map([
  ["/feedback-admin", "/feedback-admin/index.html"],
  ["/feedback-admin/", "/feedback-admin/index.html"],
  ["/feedback-admin/index.html", "/feedback-admin/index.html"],
  ["/feedback-admin/review.mjs", "/feedback-admin/review.mjs"],
]);
const CONTENT_POLICY = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: https://*.lovense-api.com https://*.lovense.com; font-src 'self'; frame-src https://app.satinlore.com/device-bridge https://app.satinlore.com/device-bridge.html; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const BRIDGE_VENDOR_HTTPS = "https://*.lovense.com https://*.lovense-api.com https://*.lovense.club:*";
const BRIDGE_VENDOR_WSS = "wss://*.lovense.com wss://*.lovense-api.com wss://*.lovense.club:*";

/** No production defaults can turn a missing Access configuration into a public app. */
export function privateAppConfiguration(env, origin = APP_ORIGIN, { appBeta = false } = {}) {
  if (env.PRIVATE_APP_ENABLED !== "true" || env.PUBLIC_APP_ORIGIN !== APP_ORIGIN) return null;
  if (![APP_ORIGIN, BETA_ORIGIN].includes(origin)) return null;
  const team = typeof env.ACCESS_TEAM_DOMAIN === "string" ? env.ACCESS_TEAM_DOMAIN.trim().toLowerCase() : "";
  // The same Access application can cover both hostnames. A separate beta
  // application may instead supply its own exact audience without accepting
  // both audiences on either hostname.
  const configuredAudience = appBeta ? env.APP_BETA_ACCESS_AUD :
    origin === BETA_ORIGIN && env.BETA_ACCESS_AUD !== undefined ? env.BETA_ACCESS_AUD : env.ACCESS_AUD;
  const audience = typeof configuredAudience === "string" ? configuredAudience.trim() : "";
  const email = typeof env.FOUNDER_EMAIL === "string" ? env.FOUNDER_EMAIL.trim().toLowerCase() : "";
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(team)) return null;
  if (!/^[a-f0-9]{64}$/.test(audience) || /^0+$/.test(audience)) return null;
  if (appBeta && (origin !== APP_ORIGIN || [env.ACCESS_AUD, env.BETA_ACCESS_AUD]
    .some(other => typeof other === "string" && other.trim() === audience))) return null;
  if (!EMAIL.test(email) || email.length > 254) return null;
  const testerValue = env.BETA_TESTER_EMAILS;
  if (testerValue !== undefined && (typeof testerValue !== "string" || testerValue.length > 6000)) return null;
  const testerEmails = (testerValue || "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  if (testerEmails.length > 20 || testerEmails.some(value => value.length > 254 || !EMAIL.test(value))) return null;
  return { origin, issuer: `https://${team}`, audience, email,
    ...(origin === BETA_ORIGIN ? { beta: true } : {}),
    ...(appBeta ? { appBeta: true } : {}),
    ...(testerEmails.length ? { testerEmails: [...new Set(testerEmails)] } : {}) };
}

function secure(response, { head = false, bridgeHash = null, origin = APP_ORIGIN, alphaPage = false, alphaAdmin = false, betaPreview = false } = {}) {
  const result = new Response(head ? null : response.body, response);
  result.headers.set("Cache-Control", "no-store");
  result.headers.set("Referrer-Policy", "no-referrer");
  result.headers.set("X-Content-Type-Options", "nosniff");
  result.headers.set("X-Frame-Options", bridgeHash ? "SAMEORIGIN" : "DENY");
  result.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  result.headers.set("Permissions-Policy", `camera=(), microphone=(), geolocation=(), display-capture=${alphaPage ? "(self)" : "()"}`);
  let pagePolicy = CONTENT_POLICY.replaceAll(APP_ORIGIN, origin);
  if (alphaPage || alphaAdmin) pagePolicy += "; media-src 'self' blob:";
  if (alphaPage) pagePolicy = pagePolicy.replace(/frame-src [^;]+/, `frame-src ${APP_ORIGIN}/alpha/device-bridge`);
  if (betaPreview) pagePolicy = pagePolicy.replace(/frame-src [^;]+/,
    `frame-src ${APP_ORIGIN}/beta/device-bridge ${APP_ORIGIN}/beta/device-bridge.html`);
  result.headers.set("Content-Security-Policy", bridgeHash ?
    `default-src 'none'; sandbox allow-scripts; script-src 'sha256-${bridgeHash}' https://*.lovense.com https://*.lovense-api.com; connect-src ${BRIDGE_VENDOR_HTTPS} ${BRIDGE_VENDOR_WSS}; img-src ${BRIDGE_VENDOR_HTTPS}; object-src 'none'; frame-ancestors ${origin}; base-uri 'none'; form-action 'none'` : pagePolicy);
  return result;
}

function json(body, status = 200) { return Response.json(body, { status }); }

async function campaignBody(request, keys) {
  if(request.headers.get("Origin")!==new URL(request.url).origin ||
      ![null,"same-origin"].includes(request.headers.get("Sec-Fetch-Site")) ||
      !request.headers.get("Content-Type")?.startsWith("application/json")) return null;
  const raw=await request.text();
  if(raw.length>256)return null;
  try {
    const value=JSON.parse(raw);
    return value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k))?value:null;
  } catch {return null;}
}

async function readerCampaign(request,env,config,session,reverify) {
  if(request.method!=="POST")return json({error:"Method not allowed."},405);
  const body=await campaignBody(request,["action"]);
  if(!body||!["status","read","withdraw"].includes(body.action))return json({error:"Invalid campaign request."},400);
  const subject=session.subject;
  if(!campaignEnabled(env))return json({enabled:false});
  try{
    const current=await reverify();
    if(!current||current.subject!==subject||current.billingGeneration!==session.billingGeneration)return json({error:"Sign in again."},409);
    if(body.action==="withdraw"||privacyOff(request)){
      const {reference}=await campaignAuthStore(config,"withdraw",{subject});
      if(reference)try{await env.AUTH_MAILER.withdrawCampaign(reference);}catch{/* Local withdrawal already excludes this account. */}
      return json({enabled:false});
    }
    const {campaign}=await campaignAuthStore(config,"status",{subject});
    if(!campaign)return json({enabled:false});
    const active=await env.AUTH_MAILER.activeCampaigns([campaign.reference]);
    if(!Array.isArray(active))throw Error("Campaign consent unavailable");
    if(!active.some(row=>row.reference===campaign.reference))return json({enabled:false});
    if(body.action==="read"){
      const verified=await reverify();
      if(!verified||verified.subject!==subject||verified.billingGeneration!==session.billingGeneration)return json({error:"Sign in again."},409);
      await campaignAuthStore(config,"read",{subject,page:request.headers.get("X-SatinLore-Reader-Page").split(".")[0]});
    }
    return json({enabled:true});
  }catch{return json({error:"Campaign measurement unavailable."},503);}
}

async function founderCampaign(request,env,session,reverify) {
  if(!campaignEnabled(env))return json({error:"Campaign measurement disabled."},404);
  const config=publicReaderConfiguration(env);
  if(!config)return json({error:"Campaign measurement unavailable."},503);
  try{
    if(request.method==="GET"){
      const query=new URL(request.url).searchParams,now=Date.now(),day=86400000,today=Math.floor(now/day)*day;
      if([...query.keys()].some(k=>!["from","until"].includes(k))||query.getAll("from").length>1||query.getAll("until").length>1)return json({error:"Invalid date range."},400);
      const from=query.has("from")?parseDay(query.get("from")):today-29*day;
      const until=query.has("until")?parseDay(query.get("until")):today+day;
      if(!validRange(from,until,now))return json({error:"Use a UTC range of at most 90 days."},400);
      return json(await campaignReport(env,fields=>campaignAuthStore(config,"rows",fields),from,until));
    }
    if(request.method!=="POST")return json({error:"Method not allowed."},405);
    const body=await campaignBody(request,["day","placement","usdCents"]);
    if(!body)return json({error:"Invalid cost entry."},400);
    const current=await reverify();
    if(!current?.isFounder||current.subject!==session.subject)return json({error:"Founder access required."},403);
    const result=await campaignAuthStore(config,"cost",body);
    return json(result);
  }catch{return json({error:"Campaign report or cost entry unavailable."},503);}
}

/** Resolver injection is used by signed-token tests; the deployed export always fetches fixed-team keys. */
export async function verifyFounder(request, config, keyResolver) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || token.length > 16_384) return null;
  try {
    let keys = keyResolver;
    if (!keys) {
      keys = cachedKeys.get(config.issuer);
      if (!keys) {
        keys = createRemoteJWKSet(new URL(`${config.issuer}/cdn-cgi/access/certs`), {
          timeoutDuration: 5000, cooldownDuration: 30_000, cacheMaxAge: 600_000,
        });
        if (cachedKeys.size >= 4) cachedKeys.clear();
        cachedKeys.set(config.issuer, keys);
      }
    }
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"], issuer: config.issuer, audience: config.audience,
      requiredClaims: ["exp", "iat", "sub", "email"],
    });
    if (config.appBeta && Array.isArray(payload.aud) && payload.aud.length !== 1) return null;
    const now = Math.floor(Date.now() / 1000);
    if (payload.type !== "app" || typeof payload.sub !== "string" || !payload.sub || payload.sub.length > 512) return null;
    if (typeof payload.email !== "string" || !EMAIL.test(payload.email) ||
        ![config.email, ...(config.testerEmails || [])].includes(payload.email.toLowerCase())) return null;
    if (!Number.isSafeInteger(payload.iat) || payload.iat > now + 30 || !Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.exp * 1000)) return null;
    return { expiresAt: payload.exp * 1000, subject: payload.sub,
      email: payload.email.toLowerCase(), isFounder: payload.email.toLowerCase() === config.email };
  } catch {
    // Never echo tokens, claims, key URLs or verification exceptions.
    return null;
  }
}

async function handleLovense(request, env, { config, session, reverify, lovenseFetcher }) {
  const url = new URL(request.url);
  const finish = response => secure(response, { head: request.method === "HEAD", origin: config.origin });
  const status = url.pathname.endsWith("/status");
  const methods = status ? ["GET", "HEAD"] : ["POST"];
  if (!methods.includes(request.method)) {
    const response = json({ error: "Use the connection controls on SatinLore." }, 405);
    response.headers.set("Allow", methods.join(", "));
    return finish(response);
  }
  if (url.search) return finish(json({ error: "Use the connection controls on SatinLore." }, 400));
  const vendorConfig = lovenseConfiguration(env);
  const quotaAvailable = env.PRIVATE_FEEDBACK && typeof env.PRIVATE_FEEDBACK.idFromName === "function" && typeof env.PRIVATE_FEEDBACK.get === "function";
  const readiness = lovenseReadiness(env, quotaAvailable);
  const available = Boolean(vendorConfig && readiness.available);
  const unavailable = readiness.message;
  if (status) return finish(json(readiness));
  if (request.headers.get("Origin") !== config.origin ||
      ["cross-site", "same-site"].includes(request.headers.get("Sec-Fetch-Site"))) {
    return finish(json({ error: "Please use the connection controls on SatinLore." }, 403));
  }
  try {
    await emptyLovenseRequest(request);
    if (!available) return finish(json({ error: unavailable }, 503));
    const uid = await lovenseIdentity(session.subject, config.audience, vendorConfig.uidSecret);
    // Separate object namespace: quota state never joins feedback, email or stories.
    const quota = env.PRIVATE_FEEDBACK.get(env.PRIVATE_FEEDBACK.idFromName(`lovense-issue:v1:${uid}`));
    const permission = await quota.fetch(new Request("https://feedback.internal/internal/lovense-rate", {
      method: "POST", headers: { Origin: APP_ORIGIN, "Content-Type": "application/json" }, body: "{}",
    }));
    if (permission.status !== 200) {
      const limited = permission.status === 429;
      const response = json({ error: limited ? "A few connection attempts were made recently. Wait a minute and try again." : "Connection setup is temporarily unavailable. Try again shortly." }, limited ? 429 : 503);
      if (limited) response.headers.set("Retry-After", /^\d+$/.test(permission.headers.get("Retry-After") || "") ? permission.headers.get("Retry-After") : "60");
      return finish(response);
    }
    if (Date.now() >= session.expiresAt) return finish(json({ error: "Sign in again to connect your toy." }, 403));
    const authToken = await issueLovenseToken(vendorConfig, uid, lovenseFetcher ? { fetcher: lovenseFetcher } : {});
    // Authentication can expire/change while the vendor request is in flight.
    const renewed = await reverify();
    if (!renewed || renewed.subject !== session.subject || Date.now() >= renewed.expiresAt) return finish(json({ error: "Sign in again to connect your toy." }, 403));
    return finish(json({ uid, platform: vendorConfig.platform, authToken,
      expires_at: Math.floor(Math.min(renewed.expiresAt, Date.now() + 15 * 60_000) / 1000) }));
  } catch (error) {
    if (error instanceof LovenseServiceError) {
      return finish(json({
        error: error.message,
        ...(session.isFounder && error.diagnostic ? { diagnostic: error.diagnostic } : {}),
      }, error.status));
    }
    return finish(json({ error: "Connection setup is temporarily unavailable. Try again shortly." }, 503));
  }
}

function readerSignIn(url, { signup = false, billing = false } = {}) {
  const destination = new URLSearchParams();
  const ref = url.searchParams.get("ref"), order = url.searchParams.get("order");
  if (ref && /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/u.test(ref)) destination.set("ref", ref.toUpperCase());
  if (order && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(order)) destination.set("order", order);
  if (billing || destination.size || url.searchParams.get("next") === "billing") destination.set("next", "billing");
  else if (url.searchParams.get("next") === "feedback" || url.searchParams.get("sign-in") === "feedback") destination.set("next", "feedback");
  const path = signup ? "/signup" : "/login";
  return new Response(null, {status: 303, headers: {Location: path + (destination.size ? `?${destination}` : "")}});
}

// Bound to one document and the verified email subject. It grants no access and
// lets a tab holding private drafts distinguish reauthentication from a switch.
async function readerPageId(session, nonce = crypto.randomUUID()) {
  const account = session.billingGeneration ? `${session.subject}:${session.billingGeneration}` : session.subject;
  const data = new TextEncoder().encode(`reader-page:v1:${nonce}:${account}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return `${nonce}.${btoa(String.fromCharCode(...hash))}`;
}

async function serveAsset(request, env, path, { origin = APP_ORIGIN, alphaPage = false, alphaAdmin = false, publicAuth = false, readerPage = null } = {}) {
  const head = request.method === "HEAD";
  const betaPreview = env.BETA_PREVIEW_PREFIX === "/beta";
  const finish = response => secure(response, { head, origin, alphaPage, alphaAdmin, betaPreview });
  if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") return finish(json({ error: "The private preview is not available." }, 503));
  try {
    const assetUrl = new URL(path, origin);
    // No bearer assertion, cookies, user query values or reader content enter an asset request.
    const bridge = path === "/device-bridge.html";
    const asset = await env.ASSETS.fetch(new Request(assetUrl, { method: bridge ? "GET" : request.method }));
    if (asset.status !== 200) return finish(json({ error: "The preview asset is unavailable." }, 404));
    if (bridge) {
      const document = await asset.text();
      const script = document.match(/<script id="lovense-isolated-bundle">([\s\S]*?)<\/script>/)?.[1];
      if (!script || document.length > 500_000) return finish(json({ error: "The isolated connection bridge is unavailable." }, 503));
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
      const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
      return secure(new Response(document, asset), { head, bridgeHash: hash, origin: origin });
    }
    const publicDocument = publicAuth && PUBLIC_DOCUMENTS.has(path);
    const liveReaderDocument = path === "/index.html";
    const betaReaderDocument = betaPreview && path.endsWith(".html");
    if (!head && (publicDocument || liveReaderDocument || betaReaderDocument || readerPage)) {
      let document = await asset.text();
      const headers = new Headers(asset.headers);
      headers.delete("Content-Length");
      headers.delete("Content-Encoding");
      headers.delete("ETag");
      if (path === "/signup.html" && new URL(request.url).pathname === "/login") {
        document = document.replace("<title>Create your account | SatinLore</title>", "<title>Sign in | SatinLore</title>");
      }
      const meta = [];
      if (publicDocument) {
        meta.push('<meta name="satinlore-public-auth" content="true">');
        if (launchUsageEnabled(env)) meta.push('<meta name="satinlore-launch-usage" content="true">');
      }
      if (readerPage) {
        if (liveReaderDocument) document = document.replace(/<html\b/u, '<html data-reader-locked="checking"');
        meta.push(`<meta name="satinlore-reader-page" content="${readerPage}">`);
      }
      if (liveReaderDocument) meta.push('<meta name="satinlore-reader-mode" content="live">');
      if (betaReaderDocument) {
        document = document.replace(/((?:href|src|action)=["'])(\/(?!\/)[^"']*)/gu, `$1${APP_BETA_PATH}$2`)
          .replace("<head>", `<head><meta name="satinlore-base-path" content="${APP_BETA_PATH}">`);
      }
      return finish(new Response(document.replace("</head>", `${meta.join("")}</head>`), { status: asset.status, headers }));
    }
    return finish(asset);
  } catch {
    return finish(json({ error: "The preview asset is unavailable." }, 503));
  }
}

async function handleAlphaSurface(request, env, url, lovenseFetcher) {
  const { pathname } = url;
  const finish = response => secure(response, { head: request.method === "HEAD" });
  const read = request.method === "GET" || request.method === "HEAD";
  if (env.PRIVATE_APP_ENABLED !== "true" || env.PUBLIC_APP_ORIGIN !== APP_ORIGIN) {
    return finish(json({ error: "Alpha is temporarily unavailable." }, 503));
  }
  if (pathname.startsWith("/alpha/api/alpha/")) {
    const canonical = new URL(url);
    canonical.pathname = pathname.slice("/alpha".length);
    return finish(await handleAlphaApi(new Request(canonical, request), env) ?? json({ error: "Not found." }, 404));
  }
  if (read && (pathname === "/alpha" || pathname === "/alpha/")) {
    return serveAsset(request, env, "/alpha/index.html", { alphaPage: true });
  }
  const sessionAsset = ALPHA_SESSION_ASSETS.has(pathname);
  if (read && ALPHA_ASSET_PATHS.has(pathname) && !ALPHA_ADMIN_ASSETS.has(pathname) && !sessionAsset) {
    return serveAsset(request, env, pathname);
  }
  const admin = ALPHA_ADMIN_PATHS.has(pathname) || ALPHA_ADMIN_ASSETS.has(pathname);
  const vendor = pathname === "/alpha/api/lovense/status" || pathname === "/alpha/api/lovense/session";
  const bridge = pathname === "/alpha/device-bridge";
  const probe = pathname === "/alpha/api/access";
  if (!admin && !vendor && !bridge && !probe && !sessionAsset) return finish(json({ error: "Not found." }, 404));
  if (!vendor && !read) return finish(json({ error: "Use the controls on SatinLore Alpha." }, 405));
  const session = await verifyAlphaSession(request, env);
  if (!session) {
    if (ALPHA_ADMIN_PATHS.has(pathname)) return finish(new Response(null, { status: 303, headers: { Location: "/alpha?next=admin" } }));
    return finish(json({ error: "Sign in to SatinLore Alpha." }, 401));
  }
  if (admin) {
    if (!session.isFounder) return finish(json({ error: "This page is restricted to the Alpha founder." }, 403));
    return serveAsset(request, env, ALPHA_ADMIN_PATHS.has(pathname) ? "/alpha/admin.html" : pathname, { alphaAdmin: true });
  }
  if (probe) return finish(json({ authenticated: true, expiresAt: session.expiresAt }));
  if (sessionAsset) return serveAsset(request, env, pathname);
  if (bridge) return serveAsset(request, env, "/device-bridge.html");
  return handleLovense(request, env, { session, lovenseFetcher,
    config: { origin: APP_ORIGIN, audience: "satinlore-alpha-v1" }, reverify: () => verifyAlphaSession(request, env) });
}

function feedbackRequest(stub, path, method, payload, owner) {
  const headers = new Headers({ Origin: APP_ORIGIN });
  if (owner) headers.set("X-Feedback-Owner", owner);
  if (payload !== undefined) headers.set("Content-Type", "application/json");
  return stub.fetch(new Request(`https://feedback.internal${path}`, {
    method, headers, ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  }));
}

async function handleFeedbackAdmin(request, env, url, config, session) {
  if (config.origin !== BETA_ORIGIN || !session.isFounder) return json({ error: "Feedback review requires founder access." }, 403);
  if (url.pathname !== "/feedback-admin/api") {
    const asset = FEEDBACK_ADMIN_PATHS.get(url.pathname);
    if (!asset || !["GET", "HEAD"].includes(request.method)) return json({ error: "Not found." }, 404);
    return serveAsset(request, env, asset, { origin: config.origin });
  }
  if (!["GET", "PATCH"].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: "GET, PATCH" } });
  if (request.method === "PATCH" && (request.headers.get("Origin") !== BETA_ORIGIN ||
      ["cross-site", "same-site"].includes(request.headers.get("Sec-Fetch-Site")))) {
    return json({ error: "Use the feedback review page to update notes." }, 403);
  }
  try {
    let update;
    if (request.method === "PATCH") {
      const headers = new Headers(request.headers);
      headers.set("Origin", APP_ORIGIN);
      update = normalizeFeedbackReview(await feedbackJson(new Request(request, { headers })));
    }
    if (Date.now() >= session.expiresAt) return json({ error: "Feedback review requires founder access." }, 403);
    const inbox = env.PRIVATE_FEEDBACK.get(env.PRIVATE_FEEDBACK.idFromName(FEEDBACK_INBOX_NAME));
    return await feedbackRequest(inbox, "/internal/inbox/review", request.method, update);
  } catch (error) {
    if (error instanceof FeedbackError) return json({ error: error.message }, error.status);
    return json({ error: "Feedback review is temporarily unavailable." }, 503);
  }
}

async function runWholeStoryLunaComparison(options) {
  const { runBuiltInWholeStoryLunaComparison } = await import("../../scripts/compare-whole-story-luna.mjs");
  return runBuiltInWholeStoryLunaComparison(options);
}

export function createPrivateAppWorker({ keyResolver, storyFetcher, storyParser, lovenseFetcher, analysisFetcher, emailFetcher, billingFetcher,
  wholeStoryLunaComparison = runWholeStoryLunaComparison } = {}) {
  return {
    async fetch(request, env, ctx) {
      const head = request.method === "HEAD";
      let responseOrigin = APP_ORIGIN;
      const finish = response => secure(response, { head, origin: responseOrigin });
      const url = new URL(request.url);
      if (url.origin === APP_ORIGIN && (url.pathname === "/alpha" || url.pathname.startsWith("/alpha/") ||
          (ALPHA_ADMIN_PATHS.has(url.pathname) && alphaConfigured(env)))) {
        return handleAlphaSurface(request, env, url, lovenseFetcher);
      }
      // A valid token must not make workers.dev, version URLs or another hostname an origin bypass.
      if (![APP_ORIGIN, BETA_ORIGIN].includes(url.origin)) return finish(json({ error: "Founder access required." }, 403));
      if (url.origin === APP_ORIGIN && (url.pathname === APP_BETA_PATH || url.pathname.startsWith(`${APP_BETA_PATH}/`))) {
        // The /beta deployment uses a separate Worker and isolated bindings.
        return finish(json({ error: "Not found." }, 404));
      }
      const path = PRIVATE_DOCUMENT_ROUTES[url.pathname] ?? url.pathname;
      if ((BETA_ONLY_ASSETS.has(path) && (url.origin === APP_ORIGIN || !ASSET_PATHS.has(path))) ||
          ["/simulator", "/simulator-lab"].includes(path)) return finish(json({ error: "Not found." }, 404));
      const billingAdmin = url.pathname === BILLING_ADMIN_API || url.pathname.startsWith(`${BILLING_ADMIN_API}/`) ||
        LAUNCH_ADMIN_DOCUMENTS.has(url.pathname);
      if (billingAdmin && (url.origin !== APP_ORIGIN || env.LAUNCH_BILLING_ADMIN_ENABLED !== "true")) {
        return finish(json({error: "Not found."}, 404));
      }
      if (url.pathname === BILLING_POSTBACK || url.pathname === STRIPE_WEBHOOK_PATH) {
        if (url.origin !== APP_ORIGIN || env.PRIVATE_APP_ENABLED !== "true" || env.LAUNCH_BILLING_POSTBACK_ENABLED !== "true") {
          return finish(json({error: "Not found."}, 404));
        }
        return finish(url.pathname === STRIPE_WEBHOOK_PATH ? await handleStripeWebhook(request, env, billingFetcher) :
          await handleBillingPostback(request, env));
      }
      const wholeStoryStudy = url.pathname === WHOLE_STORY_LUNA_STUDY_PATH;
      const corpusStudy = url.pathname === CORPUS_STUDY_PATH || url.pathname.startsWith(CORPUS_STUDY_PATH+"/");
      const lunaCorpus = url.pathname === LUNA_CORPUS_PATH || url.pathname.startsWith(`${LUNA_CORPUS_PATH}/`);
      if ((wholeStoryStudy || corpusStudy || lunaCorpus) && (url.origin !== APP_ORIGIN || env.WHOLE_STORY_LUNA_STUDY_ENABLED !== "true")) {
        return finish(json({ error: "Not found." }, 404));
      }
      const decisionsBenchmark = ["/api/scene-analysis/decisions-benchmark", DECISIONS_STORY_STUDY_PATH].includes(url.pathname);
      const publicAuth = !billingAdmin && !decisionsBenchmark && !wholeStoryStudy && !corpusStudy && !lunaCorpus && url.origin === APP_ORIGIN && env.PUBLIC_READER_ENABLED === "true";
      const config = publicAuth ? publicReaderConfiguration(env) : privateAppConfiguration(env, url.origin);
      if (!config) return finish(json({ error: publicAuth ? "Email sign-in is temporarily unavailable." : "The private preview is not available." }, 503));
      responseOrigin = config.origin;
      if (publicAuth) {
        const authResponse = await handlePublicAuth(request, env, config, emailFetcher, ctx);
        if (authResponse) return finish(authResponse);
      }
      const read = ["GET", "HEAD"].includes(request.method);
      if (path === "/signup.html" && (!publicAuth || !read || !["/signup", "/login"].includes(url.pathname))) {
        return finish(json({error: "Not found."}, 404));
      }
      const legacySignup = publicAuth && path === "/index.html" && url.searchParams.get("signin") === "1" &&
        url.searchParams.get("mode") === "register";
      if (legacySignup) {
        if (!publicAuth || !read) return finish(json({error: "Not found."}, 404));
        return finish(readerSignIn(url, { signup: true }));
      }
      if (publicAuth && BETA_ADMIN_PATHS.has(url.pathname)) return finish(json({ error: "Not found." }, 404));
      const billingPage = path === "/billing.html";
      if (billingPage && (!publicAuth || !launchUsageEnabled(env) || !read)) return finish(json({error: "Not found."}, 404));
      if (publicAuth && read && PUBLIC_ASSET_PATHS.has(path)) {
        // Support stays public. Only signed-in pages can request private feedback.
        const reader = path === "/feedback.html" && !head ? await verifyPublicReader(request, config) : null;
        return serveAsset(request, env, path, { origin: config.origin, publicAuth: true,
          readerPage: reader ? await readerPageId(reader) : null });
      }
      const reverify = publicAuth ? () => verifyPublicReader(request, config) : () => verifyFounder(request, config, keyResolver);
      const session = await reverify();
      if (publicAuth && read && (path === "/index.html" || billingPage)) {
        if (!session) return finish(readerSignIn(url, {billing: billingPage}));
        return serveAsset(request, env, path, {origin: config.origin, publicAuth: !billingPage,
          readerPage: head ? null : await readerPageId(session)});
      }
      // The cookie can change in a sibling tab after the last access check.
      // Bind writes, feedback, billing and exports to the account that opened this document.
      const probe = read && url.pathname === "/api/access";
      const exporting = publicAuth && read && url.pathname === "/api/account/data";
      const feedbackRoute = FEEDBACK_METHODS.has(url.pathname);
      const campaignRoute = url.pathname === "/api/account/campaign";
      const billingRead = !env.BETA_PREVIEW_PREFIX && PUBLIC_ACCOUNT_BILLING_READS.get(url.pathname);
      const billingRoute = billingRead || url.pathname.startsWith(`${BILLING_API}/`);
      // Existing billing clients may omit the marker. Reject any supplied stale marker.
      const checkBillingPage = billingRoute && request.headers.has("X-SatinLore-Reader-Page");
      if (publicAuth && (probe || feedbackRoute || campaignRoute || checkBillingPage || ACCOUNT_ROUTES.includes(url.pathname))) {
        const pageId = request.headers.get("X-SatinLore-Reader-Page");
        const source = request.headers.get("Sec-Fetch-Site");
        if (session && (exporting || feedbackRoute || campaignRoute || request.method === "POST") && (!pageId ||
            (source && source !== "same-origin") || (request.headers.has("Origin") && request.headers.get("Origin") !== url.origin))) {
          if (feedbackRoute) return finish(json({error: "Reload the support page to manage your feedback."}, 403));
          return finish(json({error: exporting ? "Download your data from Settings in the reader." :
            "Reload the reader before changing your account."}, 403));
        }
        if (session && (pageId || checkBillingPage)) {
          const nonce = pageId.split(".")[0];
          if (!/^[a-f0-9-]{36}$/.test(nonce) || pageId !== await readerPageId(session, nonce)) {
            return finish(json({error: "A different account is signed in."}, 409));
          }
        }
        if (probe) {
          if(session&&campaignEnabled(env)&&privacyOff(request)){
            try{const {reference}=await campaignAuthStore(config,"withdraw",{subject:session.subject});
              if(reference)await env.AUTH_MAILER.withdrawCampaign(reference);
            }catch{/* Never block sign-in for optional measurement. */}
          }
          return finish(json({ authenticated: Boolean(session), expiresAt: session?.expiresAt ?? null }));
        }
      }
      if (publicAuth && !session) return finish(json({ error: "Sign in to SatinLore to continue." }, 401));
      if (!session) return finish(json({ error: "Founder access required." }, 403));
      if (billingAdmin) {
        if (!session.isFounder) return finish(json({error: "Founder access required."}, 403));
        if(url.pathname===`${BILLING_ADMIN_API}/campaign`)return finish(await founderCampaign(request,env,session,reverify));
        const asset = LAUNCH_ADMIN_DOCUMENTS.get(url.pathname);
        if (asset) return read ? serveAsset(request, env, asset, {origin: config.origin}) : finish(json({error: "Not found."}, 404));
        return finish(await handleBillingAdmin(request, env, session, reverify));
      }
      if(publicAuth&&campaignRoute)return finish(await readerCampaign(request,env,config,session,reverify));
      if (publicAuth && url.pathname === LAUNCH_USAGE_PATH) {
        return finish(await handleLaunchUsage(request, env, {config, session}));
      }
      if (publicAuth && billingRoute) {
        let billingRequest = request;
        if (billingRead) {
          if (request.method !== "GET") {
            const response = json({error: "Use GET to view your billing information."}, 405);
            response.headers.set("Allow", "GET");
            return finish(response);
          }
          url.pathname = billingRead;
          billingRequest = new Request(url, request);
        }
        return finish(await handleBilling(billingRequest, env, {config, session, reverify, billingFetcher}));
      }
      if (decisionsBenchmark || wholeStoryStudy || corpusStudy || lunaCorpus) {
        const context = { config, session, analysisFetcher, reverify };
        const result = lunaCorpus ? await handleLunaCorpus(request, env, context) : corpusStudy ? await handleCorpusStudy(request, env, context) :
          wholeStoryStudy ? await handleWholeStoryLunaStudy(request, env, { ...context, runComparison: wholeStoryLunaComparison }) :
            await handleDecisionsBenchmark(request, env, context);
        const response = finish(result);
        if (corpusStudy && response.headers.get("Content-Type")?.split(";", 1)[0] === CORPUS_BATCH_STREAM_TYPE) {
          response.headers.set("Cache-Control", "no-store, no-transform");
        }
        // Same-origin form navigation must send the actual Origin for the POST check.
        if (read && response.ok) response.headers.set("Referrer-Policy", "same-origin");
        return response;
      }
      if (url.pathname === "/feedback-admin" || url.pathname.startsWith("/feedback-admin/")) {
        return finish(await handleFeedbackAdmin(request, env, url, config, session));
      }
      // These services select identity only from the verified session context.
      // Pausing sales does not end existing subscriptions. Check the ledger even when
      // the checkout or webhook flags are off, including during provider changes.
      const beforeDelete = publicAuth && (env.COMMERCE || env.LAUNCH_PAYMENT_PROVIDER === "stripe") ? async () => {
        const current = await reverify();
        if (!current || current.subject !== session.subject || current.billingGeneration !== session.billingGeneration) {
          return json({error: "Sign in again to finish deleting your account."}, 401);
        }
        // A production rollback to test mode must not hide a live subscription.
        // Check the main ledger without forwarding test credentials to any live order.
        if (env.LAUNCH_PAYMENT_PROVIDER === "stripe" && env.STRIPE_MODE === "test" && !env.BETA_PREVIEW_PREFIX) {
          const blocked = await closeReaderBilling({COMMERCE: env.COMMERCE}, config, current, billingFetcher);
          if (blocked) return blocked;
        }
        return closeReaderBilling(env, config, current, billingFetcher);
      } : null;
      const accountResponse = await handleAccount(request, env, { config, session, beforeDelete });
      if (accountResponse) {
        if (exporting && accountResponse.ok) {
          const current = await reverify();
          if (!current || current.subject !== session.subject || current.expiresAt <= Date.now()) {
            await accountResponse.body?.cancel();
            return finish(json({error: "Sign in again to download your data."}, 401));
          }
        }
        if (publicAuth && url.pathname === "/api/account/delete" && accountResponse.ok) {
          const response = new Response(accountResponse.body, accountResponse);
          response.headers.set("Set-Cookie", clearedReaderCookie(config));
          return finish(response);
        }
        return finish(accountResponse);
      }
      const recordingResponse = await handleBetaRecordings(request, env, { config, session });
      if (recordingResponse) return finish(recordingResponse);
      if (BETA_ADMIN_PATHS.has(url.pathname) &&
          (config.origin !== BETA_ORIGIN || !session.isFounder)) return finish(json({ error: "This page is restricted to the beta administrator." }, 403));
      if (["/api/lovense/status", "/api/lovense/session"].includes(url.pathname)) {
        return handleLovense(request, env, { config, session, lovenseFetcher, reverify });
      }
      if (url.pathname === "/api/scene-analysis") {
        const launchUsage = session.authMode === "email" && launchUsageEnabled(env) ? createLaunchUsage(env, {config, session}) : null;
        const stripeSandbox = env.LAUNCH_PAYMENT_PROVIDER === "stripe" && env.STRIPE_MODE === "test";
        const sandboxAiEnabled = stripeSandbox && Boolean(launchUsage) && betaSandboxAiEnabled(env);
        const analysisEnv = stripeSandbox ? { ...env, OPENAI_API_KEY: sandboxAiEnabled ? env.BETA_OPENAI_API_KEY : undefined,
          LAUNCH_AI_PAUSED: sandboxAiEnabled ? env.LAUNCH_AI_PAUSED : "true" } : env;
        return finish(await handleSceneAnalysis(request, analysisEnv, { config, session, analysisFetcher, reverify, launchUsage }));
      }
      if (url.pathname === "/api/story-import") {
        const expired = () => finish(json({ error: publicAuth ? "Sign in again to import a story." : "Founder access required." }, 403));
        if (request.method !== "POST") {
          const response = json({ error: "Use the story-link form to import a story." }, 405);
          response.headers.set("Allow", "POST");
          return finish(response);
        }
        if (request.headers.get("Origin") !== config.origin ||
            ["cross-site", "same-site"].includes(request.headers.get("Sec-Fetch-Site"))) {
          return finish(json({ error: "Please use the story-link form on the SatinLore app." }, 403));
        }
        try {
          // Exact public Origin was checked above; the parser keeps its existing
          // canonical internal contract on both authenticated reader hosts.
          const internalHeaders = new Headers(request.headers); internalHeaders.set("Origin", APP_ORIGIN);
          const source = await storyImportJson(new Request(request, { headers: internalHeaders }));
          if (Date.now() >= session.expiresAt) return expired();
          // Deliberate link imports are the sole exception to local-only story processing.
          // Only a canonical public AO3 URL enters this fetch; no cookies, assertions or local story data.
          const story = await importPublicStory(source, { ...(storyFetcher ? { fetcher: storyFetcher } : {}), ...(storyParser ? { parse: storyParser } : {}) });
          const renewed = await reverify();
          if (!renewed || renewed.subject !== session.subject || Date.now() >= renewed.expiresAt) return expired();
          return finish(json(story));
        } catch (error) {
          if (error instanceof StoryImportError) return finish(json({ error: error.message }, error.status));
          return finish(json({ error: "The story link could not be opened. Try an AO3 HTML download instead." }, 503));
        }
      }
      if (feedbackRoute) {
        const allowed = FEEDBACK_METHODS.get(url.pathname);
        if (!allowed.includes(request.method)) {
          const response = json({ error: "This action is not available." }, 405);
          response.headers.set("Allow", allowed.join(", "));
          return finish(response);
        }
        if (request.method === "POST" && (request.headers.get("Origin") !== config.origin ||
            ["cross-site", "same-site"].includes(request.headers.get("Sec-Fetch-Site")))) {
          return finish(json({ error: "Please use the form on the SatinLore app." }, 403));
        }
        if (!env.PRIVATE_FEEDBACK || typeof env.PRIVATE_FEEDBACK.idFromName !== "function" || typeof env.PRIVATE_FEEDBACK.get !== "function") {
          return finish(json({ error: "Feedback is temporarily unavailable. Your note has not been confirmed as sent." }, 503));
        }
        try {
          let payload;
          if (request.method === "POST") {
            // Outer request passed the selected host's exact-Origin check.
            // Keep the existing internal feedback store's canonical protocol.
            const internalHeaders = new Headers(request.headers); internalHeaders.set("Origin", APP_ORIGIN);
            const value = await feedbackJson(new Request(request, { headers: internalHeaders }));
            if (url.pathname === "/api/feedback") payload = normalizeFeedback(value);
            else {
              if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || value.confirm !== true) {
                return finish(json({ error: "Confirm deletion before removing your app feedback." }, 400));
              }
              payload = { confirm: true };
            }
          }
          const expired = () => finish(publicAuth ? json({ error: "Sign in again to manage your feedback." }, 401) :
            json({ error: "Founder access required." }, 403));
          if (Date.now() >= session.expiresAt) return expired();
          const ownerScope = session.authMode === "email" ? "email" : config.audience;
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`satinlore:feedback:v1:${ownerScope}:${session.subject}`));
          const name = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
          const inbox = env.PRIVATE_FEEDBACK.get(env.PRIVATE_FEEDBACK.idFromName(FEEDBACK_INBOX_NAME));
          const legacy = session.authMode === "email" ? null : env.PRIVATE_FEEDBACK.get(env.PRIVATE_FEEDBACK.idFromName(name));
          // No email, cookies, JWT, request query values or story context reach either store.
          if (request.method === "POST" && url.pathname === "/api/feedback") {
            if (legacy) {
              const prior = await feedbackRequest(legacy, "/internal/legacy-retry", "POST", payload);
              if (prior.status !== 404) return finish(prior);
            }
            return finish(await feedbackRequest(inbox, "/internal/inbox/feedback", "POST", payload, name));
          }
          if (request.method === "POST") {
            const cleared = await feedbackRequest(inbox, "/internal/inbox/delete", "POST", payload, name);
            if (!cleared.ok || !legacy) return finish(cleared);
            return finish(await feedbackRequest(legacy, "/api/my-data/delete", "POST", payload));
          }
          const current = await feedbackRequest(inbox, "/internal/inbox/feedback", "GET", undefined, name);
          if (!current.ok) return finish(current);
          const { feedback } = await current.json();
          if (legacy) {
            const previous = await feedbackRequest(legacy, "/api/feedback", "GET");
            if (!previous.ok) return finish(previous);
            feedback.push(...(await previous.json()).feedback);
            feedback.sort((first, second) => second.createdAt - first.createdAt);
          }
          if (publicAuth) {
            const renewed = await reverify();
            if (!renewed || renewed.subject !== session.subject || Date.now() >= renewed.expiresAt) return expired();
          }
          if (url.pathname === "/api/my-data") {
            const exported = json({ scope: "SatinLore app feedback", exportedAt: Date.now(), feedback });
            exported.headers.set("Content-Disposition", 'attachment; filename="satinlore-feedback.json"');
            return finish(exported);
          }
          return finish(json({ feedback }));
        } catch (error) {
          if (error instanceof FeedbackError) return finish(json({ error: error.message }, error.status));
          return finish(json({ error: "Feedback is temporarily unavailable. Please retry the same note." }, 503));
        }
      }
      if (!["GET", "HEAD"].includes(request.method)) {
        const denied = json({ error: "This preview is read-only." }, 405);
        denied.headers.set("Allow", "GET, HEAD");
        return finish(denied);
      }
      if (url.pathname === "/api/access") return finish(json({ authenticated: true, expiresAt: session.expiresAt }));
      if (url.pathname === "/api/health") return finish(json({ status: "ok", device_mode: "lovense", beta_ready: false }));
      if (!ASSET_PATHS.has(path)) return finish(json({ error: "Not found." }, 404));
      return serveAsset(request, env, path, { origin: config.origin });
    },
  };
}

export default createPrivateAppWorker();
