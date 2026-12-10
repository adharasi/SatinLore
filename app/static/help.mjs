import {appFetch, appBasePath} from "./access.mjs";

const build = document.querySelector('meta[name="satinlore-build"]')?.content;
document.getElementById("help-build").textContent = /^[a-f0-9]{40}$/.test(build ?? "") ? build.slice(0, 12) : "Local development";
const hosted = document.querySelector('meta[name="satinlore-hosted-access"]')?.content === "true";
const publicReader = document.querySelector('meta[name="satinlore-public-auth"]')?.content === "true";
for (const id of ["help-public-account", "help-reader-locked", "help-reader-locked-info",
  "help-account-save", "help-account-save-info", "help-account-backup"]) {
  document.getElementById(id).hidden = !publicReader;
}
for (const id of ["help-private-account", "help-preview-access", "help-preview-access-info"]) {
  document.getElementById(id).hidden = !hosted || publicReader;
}
if (hosted && !publicReader) {
  document.getElementById("help-signout").hidden = false;
  document.getElementById("help-signout-note").hidden = false;
}

const usageEnabled = document.querySelector('meta[name="satinlore-launch-usage"]')?.content === "true";
document.getElementById("help-credits").hidden = !usageEnabled;

function showNavigation(signedIn) {
  document.getElementById("help-reader-link").hidden = !signedIn;
  document.getElementById("help-plans-link").hidden = !signedIn || !usageEnabled;
  document.getElementById("help-login-link").hidden = signedIn;
  document.getElementById("help-signup-link").hidden = signedIn;
  document.getElementById("help-sign-in-instructions").hidden = signedIn;
}

if (!publicReader) {
  showNavigation(true);
} else {
  const sessionKey = (appBasePath() ? "preview." : "") + "satinlore.public-session-change";
  let revision = 0;
  function clearNavigation() {
    ++revision;
    showNavigation(false);
  }
  async function refreshNavigation() {
    if (document.hidden) return;
    const current = ++revision;
    let signedIn = false;
    try {
      const response = await appFetch("/api/access", {credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: AbortSignal.timeout(8000)});
      signedIn = response.ok && (await response.json()).authenticated === true;
    } catch { /* Keep Help and sign-in links available if the session check fails. */ }
    if (current === revision) showNavigation(signedIn);
  }
  window.addEventListener("storage", event => {
    if (event.key !== sessionKey && event.key !== null) return;
    clearNavigation();
    void refreshNavigation();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearNavigation();
    else void refreshNavigation();
  });
  window.addEventListener("pagehide", clearNavigation);
  window.addEventListener("pageshow", event => { if (event.persisted) void refreshNavigation(); });
  showNavigation(false);
  void refreshNavigation();
}
