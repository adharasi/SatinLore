import {appFetch} from "./access.mjs";

const build = document.querySelector('meta[name="satinlore-build"]')?.content;
document.getElementById("help-build").textContent = /^[a-f0-9]{40}$/.test(build ?? "") ? build.slice(0, 12) : "Local development";
const hosted = document.querySelector('meta[name="satinlore-hosted-access"]')?.content === "true";
const publicReader = document.querySelector('meta[name="satinlore-public-auth"]')?.content === "true";
document.getElementById("help-public-account").hidden = !publicReader;
document.getElementById("help-private-account").hidden = !hosted || publicReader;
if (hosted && !publicReader) {
  document.getElementById("help-signout").hidden = false;
  document.getElementById("help-signout-note").hidden = false;
}

const usageEnabled = document.querySelector('meta[name="satinlore-launch-usage"]')?.content === "true";
document.getElementById("help-credits").hidden = !usageEnabled;

async function updateHelpNavigation() {
  let signedIn = !publicReader;
  if (publicReader) {
    try {
      const response = await appFetch("/api/access", {credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: AbortSignal.timeout(8000)});
      signedIn = response.ok && (await response.json()).authenticated === true;
    } catch { /* Help stays available when a session check fails. */ }
  }
  document.getElementById("help-reader-link").hidden = !signedIn;
  document.getElementById("help-plans-link").hidden = !signedIn || !usageEnabled;
  document.getElementById("help-login-link").hidden = signedIn;
  document.getElementById("help-signup-link").hidden = signedIn;
  document.getElementById("help-sign-in-instructions").hidden = signedIn;
}

void updateHelpNavigation();
window.addEventListener("pageshow", event => { if (event.persisted) void updateHelpNavigation(); });
