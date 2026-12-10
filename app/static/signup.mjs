import {appBasePath, appFetch, appPath} from "./access.mjs";
import {accountContinuation, focusRejectedCode, mountResetPasswords, prepareCodeEntry, requestAccount, validCode, validPassword} from "./reader/public-account.mjs";

const unavailable = "SatinLore couldn’t check your account. Try again.";

export function mountSignupPage({document, window, request = (action, body) => requestAccount(action, body, appFetch),
  fetchSession = () => appFetch("/api/access", {cache: "no-store", credentials: "same-origin", redirect: "error",
    signal: AbortSignal.timeout(15000)}), setTimer = setTimeout, clearTimer = clearTimeout}) {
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
  const showPassword = node("signup-show-password");
  showPassword.hidden = false;
  function revealPassword(show) {
    registrationPassword.type = show ? "text" : "password";
    showPassword.textContent = show ? "Hide" : "Show";
    showPassword.ariaPressed = String(show);
    showPassword.ariaLabel = show ? "Hide password" : "Show password";
  }
  showPassword.addEventListener("click", () => revealPassword(registrationPassword.type !== "text"));
  const forms = {
    register: [node("public-register-form"), registrationEmail, heading.textContent, intro.textContent],
    verify: [node("public-code-form"), code, "Verify your email"],
    login: [node("public-login-form"), email, "Welcome back.", "Sign in to open your saved stories."],
    forgot: [node("public-forgot-form"), forgotEmail, "Reset your password.", "Enter your account email to request a reset code."],
    reset: [node("public-reset-form"), resetCode, "Choose a new password."],
  };
  const actions = ["public-register", "public-verify-code", "public-change-email", "public-login", "public-show-forgot",
    "public-forgot", "public-forgot-back", "public-reset", "public-reset-back"].map(node);
  const search = window.location.search;
  const continuation = accountContinuation(search);
  const next = new URLSearchParams(search).get("next");
  const billing = document.querySelector('meta[name="satinlore-launch-usage"]') &&
    (continuation.size > 0 || next === "billing");
  const feedback = !billing && next === "feedback";
  const billingSuffix = continuation.size ? `?${continuation}` : "";
  if (billing) continuation.set("next", "billing");
  else if (feedback) continuation.set("next", "feedback");
  const accountSuffix = billing || feedback ? `?${continuation}` : "";
  const destination = appPath(billing ? `/billing${billingSuffix}` : feedback ? "/support" : "/", document);
  let view = initialView, challenge = "", challengeEmail = "", busy = false, canResend = false, timer;
  let passwordEdit = 0;

  node("register-password-actions").hidden = false;
  node("confirm-paste").hidden = false;
  node("login-paste").hidden = false;
  function fillPassword(field, value) {
    field.value = value;
    field.dispatchEvent(new window.Event("input", {bubbles: true}));
    field.focus();
  }
  for (const [name, field, form] of [["register", registrationPassword, "register"], ["confirm", confirmation, "register"], ["login", password, "login"]]) {
    const paste = node(name + "-paste"), notice = node(name + "-password-status");
    actions.push(paste);
    field.addEventListener("input", () => { passwordEdit++; notice.textContent = ""; });
    paste.addEventListener("click", async () => {
      const edit = ++passwordEdit;
      let text;
      try { text = await window.navigator.clipboard.readText(); }
      catch { /* Browser permissions can require pasting directly into the input. */ }
      if (edit !== passwordEdit || view !== form || busy) return;
      if (!text) {
        field.focus();
        notice.textContent = text === "" ? "Your browser clipboard is empty. Copy your password, then paste it in this field."
          : "Paste in the password field using your keyboard, or touch and hold the field and choose Paste.";
        return;
      }
      fillPassword(field, text);
      notice.textContent = "Password pasted.";
    });
  }
  const generate = node("register-generate");
  if (typeof window.crypto?.getRandomValues === "function") {
    generate.hidden = false;
    actions.push(generate);
    generate.addEventListener("click", () => {
      const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
      const bytes = window.crypto.getRandomValues(new Uint8Array(25));
      const characters = Array.from(bytes, byte => alphabet[byte % alphabet.length]).join("");
      revealPassword(false);
      const generated = characters.match(/.{5}/gu).join("-");
      fillPassword(confirmation, generated);
      fillPassword(registrationPassword, generated);
      node("register-password-status").textContent = "Password generated. Use Show to save it in your password manager before creating your account.";
    });
  }

  function report(message, error = false) {
    status.textContent = message;
    status.toggleAttribute("data-error", error);
  }
  function render() {
    for (const [name, [form]] of Object.entries(forms)) form.hidden = view !== name;
    const signInLink = node("signup-sign-in");
    const newAccount = view === "login" || view === "forgot" || view === "reset";
    node("signup-account-prompt").textContent = newAccount ? "New to SatinLore?" : "Already have an account?";
    signInLink.textContent = newAccount ? "Create account" : "Sign in";
    signInLink.href = appPath(`${newAccount ? "/signup" : "/login"}${accountSuffix}`, document);
    node("signup-existing-account").hidden = false;
    node("account-panel").hidden = false;
    const title = forms[view][2];
    if (heading.textContent !== title) {
      const lastWord = title.lastIndexOf(" ") + 1;
      node("signup-heading-lead").textContent = title.slice(0, lastWord);
      node("signup-heading-accent").textContent = title.slice(lastWord);
    }
    if (view === "verify") intro.textContent = `Check ${challengeEmail} for a six-digit code. Enter it within 10 minutes to finish signup. New readers get 100 free credits.`;
    else if (view === "reset") intro.textContent = `If an account uses ${challengeEmail}, its inbox will receive a six-digit code. The code expires after 10 minutes.`;
    else intro.textContent = forms[view][3];
    document.title = `${title.replace(/\.$/u, "")} | SatinLore`;
    for (const action of actions) action.disabled = busy;
    resend.disabled = resetResend.disabled = busy || !canResend;
  }
  function show(nextView, message = "") {
    passwordEdit++;
    node("register-password-status").textContent = node("login-password-status").textContent = "";
    node("confirm-password-status").textContent = "";
    revealPassword(false);
    code.ariaInvalid = resetCode.ariaInvalid = "false";
    view = nextView;
    report(message);
    render();
    forms[view][1].focus();
  }
  function waitToResend(seconds) {
    clearTimer(timer);
    canResend = false;
    timer = setTimer(() => { canResend = true; render(); }, Math.max(1, Math.min(seconds, 3600)) * 1000);
  }
  async function perform(message, operation, onError) {
    if (busy) return;
    passwordEdit++;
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
    show(nextView, "If the code doesn’t arrive, check your spam folder or request another code after a minute.");
  }
  function clearChallenge() {
    clearTimer(timer); challenge = ""; challengeEmail = ""; code.value = ""; resetCode.value = ""; resetPasswords.reset(); canResend = false;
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
    if (!validPassword(registrationPassword.value)) {
      report("Choose a password with 15 to 128 characters.", true); registrationPassword.focus(); return;
    }
    if (confirmation.value.normalize("NFC") !== registrationPassword.value.normalize("NFC")) {
      report("Your passwords don’t match. Enter the same password in both fields.", true); confirmation.focus(); return;
    }
    if (!terms.checked) {
      report("Agree to the Terms of Service to create your account.", true); terms.focus(); return;
    }
    return perform("Sending your verification code…", async () => {
      const value = await request("register", {email: address, password: registrationPassword.value, adult: true, acceptedTermsVersion: terms.value});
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
      const result = await request("verify", {challenge, code: code.value});
      if (result?.verified !== true) throw Error();
      email.value = challengeEmail; registrationEmail.value = "";
      clearChallenge(); show("login", "Email verified. Sign in with the password you chose."); password.focus();
    }, codeRejected);
  });
  function resendCode() {
    if (busy || !challenge || !canResend) return;
    return perform("Sending another code…", async () => useChallenge(
      await request("resend", {challenge, email: challengeEmail}), challengeEmail, view), error => {
      if (error?.status === 401 || error?.status === 409) restartChallenge(view === "verify"
        ? "Re-enter your password and confirm the checkboxes to request a fresh verification code."
        : "Request a fresh reset code for this email address.");
    });
  }
  resend.addEventListener("click", resendCode);
  resetResend.addEventListener("click", resendCode);
  node("public-change-email").addEventListener("click", () => {
    if (busy || view !== "verify") return;
    restartChallenge("Correct your email address, then re-enter your password and confirm the checkboxes.");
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
    if (!validPassword(resetPassword.value)) {
      report("Choose a password with 15 to 128 characters.", true); resetPassword.focus(); return;
    }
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
