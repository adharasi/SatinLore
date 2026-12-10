// Keep the response in the confirmed request only. Never read local drafts or browser storage.
export function mountAccountDownload({document, pageId, owner, verify, request, pause, feedbackUrl}) {
  const byId = id => document.getElementById(id);
  const settings = byId("app-settings-dialog"), panel = byId("account-download");
  const confirm = byId("account-download-confirm"), status = byId("account-download-status");
  byId("account-download-feedback").href = feedbackUrl;
  let pending = null;

  function reset() {
    pending?.abort();
    pending = null;
    confirm.disabled = false;
    status.textContent = "";
    panel.open = false;
  }
  panel.addEventListener("toggle", () => { if (!panel.open) reset(); });
  settings.addEventListener("close", reset);
  settings.addEventListener("cancel", reset);
  document.addEventListener("visibilitychange", () => { if (document.hidden) reset(); });
  byId("account-download-cancel").addEventListener("click", () => {
    reset();
    panel.querySelector("summary").focus();
  });

  confirm.addEventListener("click", async () => {
    if (pending || panel.hidden || !settings.open || !panel.open || document.hidden) return;
    const id = owner();
    if (!id) {
      status.textContent = "Your account is still loading. Try again in a moment.";
      return;
    }
    const operation = new AbortController();
    const current = () => pending === operation && !operation.signal.aborted && !document.hidden &&
      settings.open && panel.open && !panel.hidden && id === owner();
    pending = operation;
    confirm.disabled = true;
    status.textContent = "Preparing your file…";
    const timeout = setTimeout(() => operation.abort(), 30000);
    try {
      pause();
      if (!await verify() || !current()) throw new Error();
      const response = await request("/api/account/data", {
        method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: {"X-SatinLore-Reader-Page": pageId}, signal: operation.signal,
      });
      if (!response.ok || response.redirected || !current()) throw new Error();
      const data = await response.json();
      if (!current() || data?.format !== "satinlore-account-v1" || data.registered !== true ||
          data.account?.id !== id || !Array.isArray(data.presets) || !Array.isArray(data.library?.stories)) throw new Error();
      if (!await verify() || !current()) throw new Error();
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: "application/json"}));
      const link = document.createElement("a");
      link.href = url;
      link.download = "satinlore-account.json";
      try {
        panel.append(link);
        link.click();
        status.textContent = "Download requested. Check your browser’s downloads.";
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
    } catch {
      if (pending === operation) status.textContent = "We couldn’t prepare your file. Check your sign-in and try again.";
    } finally {
      clearTimeout(timeout);
      if (pending === operation) {
        pending = null;
        confirm.disabled = false;
      }
    }
  });

  return signedIn => {
    panel.hidden = !signedIn;
    if (!signedIn) reset();
  };
}
