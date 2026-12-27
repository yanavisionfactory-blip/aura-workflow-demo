// The vendor's one-time session URI is kept only in this page's memory.
export function takeComposioSession(browser) {
  const url = new URL(browser.location.href);
  const values = url.searchParams.getAll("session_uri");
  if (!values.length) return null;
  url.searchParams.delete("session_uri");
  browser.history.replaceState(browser.history.state, "", url.pathname + url.search + url.hash);
  if (values.length !== 1 || !values[0] || values[0].length > 4096 || /\s|[\x00-\x1f\x7f]/.test(values[0])) return null;
  return values[0];
}

// Keep in sync with the backend's exact Google provider registry. The server
// verifies account ownership, pending grant, auth config and identity before
// reporting success. Never accept arbitrary provider or redirect values.
const GOOGLE_CALLBACK_PROVIDERS = new Set([
  "google-composio",
  "google-ads-composio",
  "gmail-composio",
  "google-drive-composio",
  "google-calendar-composio",
  "google-docs-composio",
  "google-sheets-composio",
  "google-slides-composio",
  "google-analytics-composio",
  "google-business-profile-composio",
  "youtube-analytics-composio",
  "youtube-composio",
  "google-search-console-composio",
  "google-tasks-composio",
  "google-meet-composio",
  "google-chat-composio",
  "google-classroom-composio",
  "google-bigquery-composio",
  "google-photos-composio",
  "google-contacts-composio",
  "google-adsense-composio",
  "google-tag-manager-composio",
  "google-admin-composio",
  "google-keep-composio",
  "google-data-studio-composio",
  "google-cloud-console-composio",
  "google-forms-composio",
  "google-apps-script-composio"
]);
export function isComposioCallbackProvider(provider) {
  return typeof provider === "string" && (GOOGLE_CALLBACK_PROVIDERS.has(provider)
    || /^composio-app-[a-z0-9][a-z0-9-]{0,99}$/.test(provider));
}

// A failed callback may remain open; immediately release the waiting marketplace.
// Never forward vendor payloads, session URIs, credentials, or a success signal.
export function notifyComposioFailure(browser) {
  try {
    if (!browser.opener || browser.opener.closed) return false;
    browser.opener.postMessage({ source: "aura-oauth", provider: "installation", status: "error",
      message: "App access could not be verified. Your previous connection was kept. You can connect another app." }, browser.location.origin);
    return true;
  } catch {
    // Browser isolation can remove the opener; the user can still return or cancel.
    return false;
  }
}
