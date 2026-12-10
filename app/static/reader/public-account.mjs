const unavailable = 'Account sign-in could not be reached. Try again.';
export const validCode = value => /^[0-9]{6}$/.test(value);
export function prepareCodeEntry(field, status) {
  field.addEventListener('input', () => {
    if (field.ariaInvalid === 'true') {
      field.ariaInvalid = 'false';
      status.textContent = '';
    }
  });
  field.addEventListener('paste', event => {
    const pasted = event.clipboardData?.getData('text/plain')?.trim();
    if (!pasted || !/^[0-9](?:[\s-]*[0-9]){5}$/u.test(pasted)) return;
    event.preventDefault();
    field.setRangeText(pasted.replace(/[\s-]/gu, ''), 0, field.value.length, 'end');
    field.dispatchEvent(new Event('input', {bubbles: true}));
  });
}

export function focusRejectedCode(field) {
  field.ariaInvalid = 'true';
  field.focus();
  field.select();
}

export function passwordError(value, {existing = false} = {}) {
  if (typeof value !== 'string' || !value.isWellFormed()) return 'Enter a valid password.';
  const tooLong = 'Use no more than 128 characters.';
  if (value.length > 256) return tooLong;
  const normalized = value.normalize('NFC');
  const length = [...normalized].length;
  if (!existing && length < 15) return 'Use at least 15 characters.';
  if (length > 128 || new TextEncoder().encode(normalized).length > 512) return tooLong;
  return '';
}

export const validPassword = value => !passwordError(value);

export function startResendCountdown(button, seconds, ready, {now, setTimer, clearTimer}) {
  const until = now() + Math.max(1, Math.min(seconds, 3600)) * 1000;
  let timer;
  function update() {
    const remaining = Math.ceil((until - now()) / 1000);
    button.textContent = remaining > 0 ? 'Resend in ' + remaining + 's' : 'Resend code';
    if (remaining > 0) timer = setTimer(update, 1000);
    else ready();
  }
  update();
  return () => clearTimer(timer);
}

export function mountResetPasswords(document) {
  const node = id => document.getElementById(id);
  const password = node('public-reset-password'), confirmation = node('public-reset-confirm-password');
  const toggle = node('public-reset-show-password'), error = node('public-reset-match-error');
  function reveal(visible) {
    password.type = confirmation.type = visible ? 'text' : 'password';
    toggle.textContent = visible ? 'Hide new passwords' : 'Show new passwords';
    toggle.ariaPressed = String(visible);
  }
  function clearError() {
    confirmation.ariaInvalid = 'false';
    error.textContent = '';
    error.hidden = true;
  }
  toggle.hidden = false;
  toggle.addEventListener('click', () => reveal(password.type !== 'text'));
  for (const field of [password, confirmation]) field.addEventListener('input', clearError);
  return {
    hide: () => reveal(false),
    reset({keepValues = false} = {}) {
      reveal(false);
      clearError();
      if (!keepValues) password.value = confirmation.value = '';
    },
    matches() {
      if (password.value.normalize('NFC') === confirmation.value.normalize('NFC')) return true;
      confirmation.ariaInvalid = 'true';
      error.hidden = false;
      error.textContent = 'Your new passwords don’t match. Enter the same password in both fields.';
      confirmation.focus();
      return false;
    },
  };
}

export function accountContinuation(search = '') {
  const source = new URLSearchParams(search), continuation = new URLSearchParams();
  const ref = source.get('ref'), order = source.get('order');
  if (/^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/u.test(ref ?? '')) continuation.set('ref', ref.toUpperCase());
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(order ?? '')) continuation.set('order', order);
  return continuation;
}

export function signupPath(search = '') {
  const continuation = accountContinuation(search);
  const source = new URLSearchParams(search);
  if (continuation.size || source.get('next') === 'billing') continuation.set('next', 'billing');
  else if (source.get('next') === 'feedback' || source.get('sign-in') === 'feedback') continuation.set('next', 'feedback');
  return `/signup${continuation.size ? `?${continuation}` : ''}`;
}

export async function requestAccount(action, data, request = fetch) {
  const response = await request(`/api/auth/${action}`, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data),
    signal: AbortSignal.timeout(15000),
  });
  const value = await response.json();
  if (!response.ok || response.redirected) {
    const error = new Error(typeof value?.error === 'string' && value.error.length <= 250 ? value.error : unavailable);
    error.status = response.status;
    error.retryAfter = Number(response.headers.get('Retry-After')) || 0;
    throw error;
  }
  return value;
}

export function mountPublicAccount({document, openDialog, closeDialog, onVerified, onSignOut, onSignedIn = continuation => continuation?.(),
  request = requestAccount, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now}) {
  const node = id => document.getElementById(id);
  const dialog = node('public-account-dialog'), status = node('public-account-status');
  const email = node('public-email'), password = node('public-password'), remember = node('public-remember');
  const forgotEmail = node('public-forgot-email'), resetPassword = node('public-reset-password');
  const resetCode = node('public-reset-code');
  const resetPasswords = mountResetPasswords(document);
  prepareCodeEntry(resetCode, status);
  const changePasswordForm = node('public-change-password-form');
  const currentPassword = node('public-current-password'), newPassword = node('public-new-password');
  const confirmPassword = node('public-change-confirm-password'), matchError = node('public-change-match-error');
  const fields = [
    [currentPassword, node('public-show-current'), 'current password'],
    [newPassword, node('public-show-new'), 'new password'],
    [confirmPassword, node('public-show-change-confirm'), 'password confirmation'],
  ];
  function setVisible([field, button, label], visible) {
    field.type = visible ? 'text' : 'password';
    button.textContent = visible ? 'Hide' : 'Show';
    button.setAttribute('aria-label', button.textContent + ' ' + label);
  }
  const loginField = [password, node('login-show-password'), 'password'];
  loginField[1].hidden = false;
  loginField[1].addEventListener('click', () => setVisible(loginField, password.type !== 'text'));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    setVisible(loginField, false);
    resetPasswords.hide();
    if (changePasswordForm) for (const entry of fields) setVisible(entry, false);
  });
  function clearMismatch() {
    confirmPassword.ariaInvalid = 'false';
    matchError.hidden = true;
    matchError.textContent = '';
  }
  if (changePasswordForm) for (const entry of fields) {
    const [field, button] = entry;
    button.hidden = false;
    button.addEventListener('click', () => setVisible(entry, field.type !== 'text'));
    field.addEventListener('input', () => {
      if (field !== currentPassword) clearMismatch();
      if (!busy) status.textContent = '';
    });
  }
  const trigger = node('public-account');
  const resendButton = node('public-resend-reset');
  const views = {
    login: ['public-login-form', email, 'Sign in to SatinLore'],
    forgot: ['public-forgot-form', forgotEmail, 'Forgot your password?'],
    reset: ['public-reset-form', resetCode, 'Choose a new password'],
  };
  const actions = ['public-login', 'public-forgot', 'public-reset', 'public-show-forgot', 'public-forgot-back',
    'public-reset-back', 'public-sign-out', 'public-show-change-password',
    'public-change-password-back', 'public-change-password', 'public-sign-out-all'].map(node).filter(Boolean);
  let session = false, busy = false, view = 'login', managingPassword = false, challenge = '', challengeEmail = '';
  let canResend = true, stopCountdown, next = null, visit = 0;

  function render() {
    const copy = {
      login: 'Sign in to open your saved stories.',
      forgot: 'Enter the email address you used to create your account.',
      reset: `If ${challengeEmail} is registered, we’ll send a six-digit code. It expires in 10 minutes.`,
    };
    node('public-account-label').textContent = session ? 'Account' : 'Sign in';
    trigger.setAttribute('aria-label', session ? 'Account, signed in' : 'Sign in');
    const accountHeading = managingPassword ? 'Change your password' : 'Your account';
    const accountIntro = managingPassword ? 'Changing your password signs you out on all devices.' : '';
    node('public-account-heading').textContent = session ? accountHeading : views[view][2];
    node('public-account-intro').textContent = session ? accountIntro : copy[view];
    node('public-account-intro').hidden = session && !managingPassword;
    for (const [name, [id]] of Object.entries(views)) node(id).hidden = session || name !== view;
    node('public-account-session').hidden = !session || managingPassword;
    if (changePasswordForm) changePasswordForm.hidden = !session || !managingPassword;
    for (const action of actions) action.disabled = busy;
    resendButton.disabled = busy || !canResend;
    dialog.setAttribute('aria-busy', String(busy));
  }
  function focusView() {
    const accountFocus = managingPassword ? currentPassword : node('public-account-heading');
    if (dialog.open) (session ? accountFocus : views[view][1]).focus();
  }
  function clearChallenge() {
    stopCountdown?.(); stopCountdown = undefined; challenge = ''; challengeEmail = ''; canResend = true;
    resetCode.value = ''; resetCode.ariaInvalid = 'false';
  }
  function clearForm() {
    clearChallenge(); view = 'login';
    setVisible(loginField, false);
    resetPasswordManagement();
    resetPasswords.reset();
    for (const input of [email, password, forgotEmail]) input.value = '';
    remember.checked = false;
  }
  function resetPasswordManagement() {
    managingPassword = false;
    if (!changePasswordForm) return;
    for (const entry of fields) {
      entry[0].value = '';
      setVisible(entry, false);
    }
    clearMismatch();
  }
  function showView(name, inputEmail = '', message = '') {
    password.value = '';
    setVisible(loginField, false);
    resetPasswords.reset({keepValues: name === 'reset' && view === 'reset'});
    if (name !== 'reset') {
      clearChallenge();
      views[name][1].value = inputEmail;
    }
    view = name;
    status.textContent = message;
    render(); focusView();
  }
  function waitToResend(seconds) {
    stopCountdown?.(); canResend = false;
    stopCountdown = startResendCountdown(resendButton, seconds, () => {
      canResend = true; render();
    }, {now, setTimer, clearTimer});
  }
  async function perform(operation, apply, onError) {
    if (busy) return;
    const currentVisit = visit;
    const current = () => currentVisit === visit;
    busy = true; status.textContent = ''; render();
    try {
      const value = await operation();
      if (current()) await apply(value, current);
    } catch (error) {
      if (current()) {
        status.textContent = Number.isFinite(error?.retryAfter) ? error.message : unavailable;
        if (error?.retryAfter > 0 && challenge) waitToResend(error.retryAfter);
        onError?.(error);
      }
    } finally { busy = false; render(); }
  }
  function useChallenge(value, address) {
    if (typeof value?.challenge !== 'string' || !value.challenge || value.challenge.length > 512) throw new Error();
    challenge = value.challenge; challengeEmail = address;
    resetCode.value = ''; resetCode.ariaInvalid = 'false';
    waitToResend(value.resendAfter || 60);
    showView('reset', '', 'Can’t find the email? Check your spam folder.');
  }
  function submit(id, handler) {
    node(id)?.addEventListener('submit', event => { event.preventDefault(); return handler(); });
  }
  function click(id, handler) { node(id)?.addEventListener('click', handler); }

  submit('public-login-form', () => {
    const address = email.value.trim();
    if (!address || !password.value) return;
    const problem = passwordError(password.value, {existing: true});
    if (problem) { status.textContent = problem; password.focus(); return; }
    setVisible(loginField, false);
    return perform(() => request('login', {email: address, password: password.value, remember: remember.checked}), async (value, current) => {
      if (value?.authenticated !== true || !Number.isSafeInteger(value.expiresAt)) throw new Error();
      clearForm();
      const allowed = await onVerified();
      if (!current()) return;
      if (!allowed) { status.textContent = 'You signed in, but your session could not be checked. Try again.'; return; }
      const continuation = dialog.open ? next : null;
      close(); await onSignedIn(continuation);
    }, error => {
      if (error?.status === 401) password.focus();
    });
  });
  submit('public-forgot-form', () => {
    const address = forgotEmail.value.trim();
    if (!address) return;
    return perform(() => request('forgot', {email: address}), value => useChallenge(value, address));
  });
  submit('public-reset-form', () => {
    if (!challenge || !validCode(resetCode.value)) return;
    const problem = passwordError(resetPassword.value);
    if (problem) { status.textContent = problem; resetPassword.focus(); return; }
    if (!resetPasswords.matches()) return;
    resetPasswords.hide();
    return perform(() => request('reset', {challenge, code: resetCode.value, password: resetPassword.value}), value => {
      if (value?.reset !== true) throw new Error();
      showView('login', challengeEmail, 'Password changed. Sign in with your new password.');
      password.focus();
    }, error => {
      if (error?.status === 401) focusRejectedCode(resetCode);
    });
  });
  function resendCode() {
    if (!challenge || !canResend) return;
    const address = challengeEmail;
    return perform(() => request('resend', {challenge, email: address}), value => useChallenge(value, address), error => {
      if (error?.status === 401) showView('forgot', address, 'Check your email address and request a fresh code.');
    });
  }
  click('public-show-forgot', () => showView('forgot', email.value));
  click('public-forgot-back', () => showView('login', forgotEmail.value));
  click('public-reset-back', () => showView('forgot', challengeEmail));
  click('public-resend-reset', resendCode);
  function signOut(requestSignOut, message) {
    return perform(() => onSignOut(requestSignOut), () => {
      clearForm(); status.textContent = message; render(); focusView();
    });
  }
  click('public-sign-out', () => signOut(() => request('logout', {}), 'You’re signed out.'));
  click('public-sign-out-all', () => signOut(() => request('logout-all', {}), 'You’re signed out on all devices.'));
  click('public-show-change-password', () => {
    if (!session || !changePasswordForm) return;
    managingPassword = true; status.textContent = ''; render(); focusView();
  });
  click('public-change-password-back', () => {
    resetPasswordManagement(); status.textContent = ''; render();
    node('public-show-change-password')?.focus();
  });
  submit('public-change-password-form', () => {
    if (!session || !managingPassword || !currentPassword.value) return;
    const current = currentPassword.value, password = newPassword.value;
    clearMismatch();
    status.textContent = '';
    const problem = passwordError(password);
    if (problem) { status.textContent = problem; newPassword.focus(); return; }
    if (current.normalize('NFC') === password.normalize('NFC')) {
      status.textContent = 'Choose a password different from your current password.'; newPassword.focus(); return;
    }
    if (confirmPassword.value.normalize('NFC') !== password.normalize('NFC')) {
      confirmPassword.ariaInvalid = 'true';
      matchError.hidden = false;
      matchError.textContent = 'Your passwords don’t match. Try again.';
      confirmPassword.focus();
      return;
    }
    for (const entry of fields) setVisible(entry, false);
    return signOut(async () => {
      const value = await request('change-password', {currentPassword: current, password});
      if (value?.changed !== true) throw new Error();
      return {authenticated: false};
    }, 'Password changed. Sign in with your new password.');
  });
  function close() {
    ++visit; next = null; clearForm(); render(); closeDialog();
  }
  click('public-account-close', close);
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  function open(opener, continuation = null) {
    next = continuation; status.textContent = '';
    openDialog(opener); focusView();
  }
  trigger.hidden = false;
  click('public-account', () => open(trigger));
  render();
  return {open, close, update(signedIn) {
    if (session === signedIn) return;
    clearForm();
    session = signedIn; render();
    if (!session) focusView();
  }};
}
