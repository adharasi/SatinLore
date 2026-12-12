import {appBasePath, appFetch, appPath} from "./access.mjs";
import {accountContinuation, focusRejectedCode, mountResetPasswords, passwordError, prepareCodeEntry, requestAccount, startResendCountdown, validCode} from "./reader/public-account.mjs";

const unavailable = "SatinLore couldn’t check your account. Try again.";

export function mountSignupPage({document, window, request = (action, body) => requestAccount(action, body, appFetch),
  fetchSession = () => appFetch("/api/access", {cache: "no-store", credentials: "same-origin", redirect: "error",
    signal: AbortSignal.timeout(15000)}), setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now}) {
  const node = id => document.getElementById(id);
  const status = node("public-account-status"), heading = node("public-account-heading"), intro = node("public-account-intro");
  const registrationEmail = node("public-register-email"), registrationPassword = node("public-register-password");
  const confirmation = node("public-confirm-password"), terms = node("public-terms");
  const adult = node("public-adult"), code = node("public-code"), resend = node("public-resend-code");
  const email = node("public-email"), password = node("public-password"), remember = node("public-remember");
  const forgotEmail = node("public-forgot-email"), resetCode = node("public-reset-code"), resetPassword = node("public-reset-password");
  const resetResend = node("public-resend-reset");
  const resetPasswords = mountResetPasswords(document);
  for (const field of [code, resetCode]) prepareCodeEntry(field, status);
  const initialView = window.location.pathname?.endsWith("/login") ? "login" : "register";
  const passwordFields = [
    [node("signup-show-password"), registrationPassword, "password"],
    [node("confirm-show-password"), confirmation, "confirmation"],
    [node("login-show-password"), password, "password"],
  ];
  function setVisibility(button, field, description, visible) {
    field.type = visible ? "text" : "password";
    button.textContent = visible ? "Hide" : "Show";
    button.ariaPressed = String(visible);
    button.ariaLabel = button.textContent + " " + description;
  }
  for (const [button, field, description] of passwordFields) {
    button.hidden = false;
    button.addEventListener("click", () => setVisibility(button, field, description, field.type !== "text"));
  }
  const matchError = node("public-match-error");
  const passwordHints = new Map([[registrationPassword, node("public-password-help")], [resetPassword, node("reset-password-help")]]);
  function passwordFeedback(field, problem = "") {
    const hint = passwordHints.get(field);
    field.ariaInvalid = String(Boolean(problem));
    hint.textContent = problem || "Use at least 15 characters.";
    hint.toggleAttribute("data-error", Boolean(problem));
  }
  function validNewPassword(field) {
    const problem = passwordError(field.value);
    if (!problem) {
      if (field.ariaInvalid === "true") passwordFeedback(field);
      return true;
    }
    report("");
    passwordFeedback(field, problem);
    field.focus();
    return false;
  }
  function clearMismatch() {
    matchError.hidden = true;
    matchError.textContent = "";
    confirmation.ariaInvalid = "false";
  }
  for (const field of [registrationPassword, confirmation, resetPassword]) field.addEventListener("input", () => {
    if (field !== resetPassword) clearMismatch();
    if (passwordHints.has(field) && field.ariaInvalid === "true") passwordFeedback(field);
  });
  const forms = {
    register: [node("public-register-form"), registrationEmail, heading.textContent, intro.textContent],
    verify: [node("public-code-form"), code, "Verify your email"],
    login: [node("public-login-form"), email, "Sign in", "Welcome back to SatinLore."],
    forgot: [node("public-forgot-form"), forgotEmail, "Reset your password", "Enter your email and we’ll send you a reset code."],
    reset: [node("public-reset-form"), resetCode, "Choose a new password"],
  };
  const actions = ["public-register", "public-verify-code", "public-change-email", "public-login", "public-show-forgot",
    "public-forgot", "public-forgot-back", "public-reset", "public-reset-back"].map(node);
  // The website supplies a short-lived opaque fragment, never an affiliate ref.
  // Keep it only in memory; strip it from the address immediately.
  const fragment = new URLSearchParams((window.location.hash || "").slice(1));
  const candidate = fragment.getAll("campaign").length===1 ? fragment.get("campaign") : null;
  const campaignChoice=node("campaign-choice"), campaignOptIn=node("campaign-opt-in");
  const privateSignal=()=>window.navigator?.globalPrivacyControl===true||window.navigator?.doNotTrack==="1";
  let campaignToken=/^[a-f0-9]{64}$/.test(candidate||"")&&!privateSignal()&&!appBasePath(document)?candidate:null;
  if(campaignChoice)campaignChoice.hidden=!campaignToken;
  if(fragment.has("campaign")){try{window.history?.replaceState(null,"",window.location.pathname+window.location.search);}catch{/* Do not persist or log token. */}}
  const search = window.location.search;
  const continuation = accountContinuation(search);
  const next = new URLSearchParams(search).get("next");
  const billing = document.querySelector('meta[name="satinlore-launch-usage"]') &&
    (continuation.size > 0 || next === "billing");
  const feedback = !billing && next === "feedback";
  if (billing) forms.login[3] = "Sign in to view your plan and credits.";
  if (feedback) forms.login[3] = "Sign in to send feedback.";
  const billingSuffix = continuation.size ? `?${continuation}` : "";
  if (billing) continuation.set("next", "billing");
  else if (feedback) continuation.set("next", "feedback");
  const accountSuffix = billing || feedback ? `?${continuation}` : "";
  const destination = appPath(billing ? `/billing${billingSuffix}` : feedback ? "/support" : "/", document);
  let view = initialView, challenge = "", challengeEmail = "", busy = false, canResend = false, stopCountdown;

  function report(message, error = false) {
    status.textContent = message;
    status.toggleAttribute("data-error", error);
  }
  function render() {
    for (const [name, [form]] of Object.entries(forms)) form.hidden = view !== name;
    if(campaignChoice)campaignChoice.hidden=!campaignToken||!["register","verify"].includes(view);
    const signInLink = node("signup-sign-in");
    const newAccount = view === "login" || view === "forgot" || view === "reset";
    node("signup-account-prompt").textContent = newAccount ? "New to SatinLore?" : "Already have an account?";
    signInLink.textContent = newAccount ? "Sign up" : "Sign in";
    signInLink.href = appPath(`${newAccount ? "/signup" : "/login"}${accountSuffix}`, document);
    node("signup-existing-account").hidden = false;
    node("account-panel").hidden = false;
    const title = forms[view][2];
    if (heading.textContent !== title) {
      const lastWord = title.lastIndexOf(" ") + 1;
      node("signup-heading-lead").textContent = title.slice(0, lastWord);
      node("signup-heading-accent").textContent = title.slice(lastWord);
    }
    if (view === "verify") intro.textContent = `Enter the code we sent to ${challengeEmail}. It expires in 10 minutes.`;
    else if (view === "reset") intro.textContent = `If ${challengeEmail} is registered, we’ll send a code. It expires in 10 minutes.`;
    else intro.textContent = forms[view][3];
    intro.hidden = view === "login" && Boolean(status.textContent);
    document.title = `${title.replace(/\.$/u, "")} | SatinLore`;
    for (const action of actions) action.disabled = busy;
    resend.disabled = resetResend.disabled = busy || !canResend;
  }
  function hidePasswords() {
    for (const [button, field, description] of passwordFields) setVisibility(button, field, description, false);
    resetPasswords.hide();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hidePasswords();
  });
  window.addEventListener("pagehide", hidePasswords);
  function show(nextView, message = "") {
    hidePasswords();
    clearMismatch();
    for (const field of passwordHints.keys()) {
      if (field.ariaInvalid === "true") passwordFeedback(field);
    }
    code.ariaInvalid = resetCode.ariaInvalid = "false";
    view = nextView;
    report(message);
    render();
    forms[view][1].focus();
  }
  function waitToResend(seconds) {
    stopCountdown?.();
    canResend = false;
    const button = view === "reset" || view === "forgot" ? resetResend : resend;
    stopCountdown = startResendCountdown(button, seconds, () => {
      canResend = true; render();
    }, {now, setTimer, clearTimer});
  }
  async function perform(message, operation, onError) {
    if (busy) return;
    hidePasswords();
    busy = true; report(message); render();
    try { await operation(); }
    catch (error) {
      const serviceError = Number.isFinite(error?.retryAfter);
      report(serviceError ? error.message : unavailable, true);
      if (serviceError && error.retryAfter > 0 && challenge) waitToResend(error.retryAfter);
      onError?.(error);
    } finally { busy = false; render(); }
  }
  function useChallenge(value, address, nextView) {
    if (typeof value?.challenge !== "string" || !value.challenge || value.challenge.length > 512) throw Error();
    const renewingReset = view === "reset" && nextView === "reset" && challengeEmail === address;
    challenge = value.challenge; challengeEmail = address;
    registrationPassword.value = ""; confirmation.value = ""; code.value = ""; adult.checked = false; terms.checked = false;
    resetCode.value = "";
    resetPasswords.reset({keepValues: renewingReset});
    waitToResend(value.resendAfter || 60);
    show(nextView);
  }
  function clearChallenge() {
    stopCountdown?.(); stopCountdown = undefined; challenge = ""; challengeEmail = ""; code.value = ""; resetCode.value = ""; resetPasswords.reset(); canResend = false;
  }
  function submit(form, handler) {
    forms[form][0].addEventListener("submit", event => {
      event.preventDefault();
      if (view === form && !busy) return handler();
    });
  }
  async function readerIsSignedIn() {
    const response = await fetchSession();
    if (!response.ok || response.redirected) throw Error();
    const session = await response.json();
    return session?.authenticated === true && Number.isSafeInteger(session.expiresAt) && session.expiresAt > Date.now();
  }

  submit("register", () => {
    const address = registrationEmail.value.trim();
    if (!address || !adult.checked) return;
    if (!validNewPassword(registrationPassword)) return;
    if (confirmation.value.normalize("NFC") !== registrationPassword.value.normalize("NFC")) {
      report("");
      confirmation.ariaInvalid = "true";
      matchError.hidden = false;
      matchError.textContent = "Your passwords don’t match. Try again.";
      confirmation.focus();
      return;
    }
    if (!terms.checked) {
      report("Please agree to the Terms and Conditions.", true); terms.focus(); return;
    }
    return perform("Sending your verification code…", async () => {
      const measurement=Boolean(campaignToken&&campaignOptIn?.checked&&!privateSignal());
      const value = await request("register", {email: address, password: registrationPassword.value, adult: true, acceptedTermsVersion: terms.value,...(measurement?{campaignMeasurement:true}:{})});
      if(!measurement)campaignToken=null;
      useChallenge(value, address, "verify");
    });
  });
  function restartChallenge(message) {
    const registering = view === "verify";
    (registering ? registrationEmail : forgotEmail).value = challengeEmail;
    clearChallenge();
    show(registering ? "register" : "forgot", message);
  }
  function codeRejected(error) {
    if (view === "verify" && error?.status === 409) {
      restartChallenge("Review the current Terms and re-enter your password to request a new code.");
    } else if (error?.status === 401) {
      focusRejectedCode(view === "verify" ? code : resetCode);
    }
  }
  submit("verify", () => {
    if (!challenge || !validCode(code.value)) return;
    return perform("Checking your code…", async () => {
      const result = await request("verify", {challenge, code: code.value, ...(campaignToken && campaignOptIn?.checked && !privateSignal() ? {campaignToken} : {})});
      campaignToken=null;
      if(campaignChoice)campaignChoice.hidden=true;
      if (result?.verified !== true) throw Error();
      email.value = challengeEmail; registrationEmail.value = "";
      clearChallenge();
      // Refreshing after verification should open sign-in. Keep the email and code out of the URL.
      try { window.history?.replaceState(null, "", appPath("/login" + accountSuffix, document)); }
      catch { /* A browser blocking history changes can still show the login form. */ }
      show("login", result.existingAccount === true
        ? "This email already has an account. Use your existing password or reset it."
        : "Email verified. Sign in to get started.");
      password.focus();
    }, codeRejected);
  });
  function resendCode() {
    if (busy || !challenge || !canResend) return;
    return perform("Sending another code…", async () => useChallenge(
      await request("resend", {challenge, email: challengeEmail}), challengeEmail, view), error => {
      if (error?.status === 401 || error?.status === 409) restartChallenge(view === "verify"
        ? "Enter your password again to request a fresh code."
        : "Check your email address and request a fresh code.");
    });
  }
  resend.addEventListener("click", resendCode);
  resetResend.addEventListener("click", resendCode);
  node("public-change-email").addEventListener("click", () => {
    if (busy || view !== "verify") return;
    restartChallenge("Check your email address and enter your password again.");
  });
  node("public-show-forgot").addEventListener("click", () => {
    if (busy) return;
    forgotEmail.value = email.value; password.value = "";
    show("forgot");
  });
  node("public-forgot-back").addEventListener("click", () => {
    if (busy) return;
    email.value = forgotEmail.value;
    show("login");
  });
  node("public-reset-back").addEventListener("click", () => {
    if (busy) return;
    restartChallenge("Check your email address, then request a new reset code.");
  });
  submit("forgot", () => {
    const address = forgotEmail.value.trim();
    if (!address) return;
    return perform("Requesting your reset code…", async () => {
      useChallenge(await request("forgot", {email: address}), address, "reset");
    });
  });
  submit("reset", () => {
    if (!challenge || !validCode(resetCode.value)) return;
    if (!validNewPassword(resetPassword)) return;
    if (!resetPasswords.matches()) return;
    return perform("Saving your new password…", async () => {
      const result = await request("reset", {challenge, code: resetCode.value, password: resetPassword.value});
      if (result?.reset !== true) throw Error();
      email.value = challengeEmail;
      clearChallenge(); show("login", "Password changed. Sign in with your new password."); password.focus();
    }, codeRejected);
  });
  submit("login", () => {
    const address = email.value.trim();
    if (!address || !password.value) return;
    const problem = passwordError(password.value, {existing: true});
    if (problem) { report(problem, true); password.focus(); return; }
    return perform("Signing in…", async () => {
      const result = await request("login", {email: address, password: password.value, remember: remember.checked});
      if (result?.authenticated !== true || !Number.isSafeInteger(result.expiresAt)) throw Error();
      password.value = "";
      if (!await readerIsSignedIn()) throw Error();
      try {
        const scope = appBasePath(document) ? "preview." : "";
        window.localStorage.setItem(`${scope}satinlore.public-session-change`, window.crypto.randomUUID());
      } catch { /* The reader checks its session when the tab becomes visible. */ }
      window.location.replace(destination);
    }, error => {
      if (error?.status === 401) password.focus();
    });
  });

  render();
  void readerIsSignedIn().then(signedIn => {
    if (signedIn && view === initialView && !busy) window.location.replace(destination);
  }).catch(() => {});
}

if (typeof document !== "undefined") mountSignupPage({document, window});
